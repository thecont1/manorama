//! Private, single-request Mac helper. Only the native shell owns the pipes.
//! No network backend, paths from the renderer, disk staging or production keys.
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use c2pa::{Builder, Context, Ingredient, Reader, Signer};
use image::{codecs::jpeg::JpegEncoder, DynamicImage, ImageEncoder, ImageFormat, ImageReader};
use rand::{rngs::OsRng, RngCore};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{self, Cursor, Read, Write},
    path::Path,
};
use trustmark::{Trustmark, Variant, Version};
use uuid::Uuid;

type Result<T> = std::result::Result<T, &'static str>;
const MIME: &str = "image/jpeg";
const LIMIT: u64 = 128 * 1024 * 1024;
// A resolve request is a 4-byte length header, the manifest store — bounded
// at 256 KiB by the fetcher — and then the photo, which may itself fill the
// photo limit. The stdin budget makes room for both; every other command
// carries photo bytes alone and keeps the plain limit.
const STORE_ALLOWANCE: u64 = 4 + 256 * 1024;
fn digest(b: &[u8]) -> String {
    format!("{:x}", Sha256::digest(b))
}
const ANCHORS: &str = include_str!("../trust/C2PA-TRUST-LIST.pem");
// C2PA signing list sequence 8, next update 2027-02-24 00:12:13 UTC.
// A stale snapshot is not a reason to dismiss a valid file signature.
fn current_list() -> bool {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .is_ok_and(|now| now.as_secs() < 1_803_427_933)
}
fn context() -> Result<Context> {
    let settings = json!({
        "builder":{"thumbnail":{"enabled":false}},
        "verify":{"verify_after_reading":true,"verify_trust":true,"remote_manifest_fetch":false,"ocsp_fetch":false},
        "trust":{"anchors":[{"trust_kind":"manifest","trust_uri":"manifest_system_anchors","trust_anchors":ANCHORS}]}
    });
    Context::new()
        .with_settings(settings.to_string())
        .map_err(|_| "settings")
}
fn manifest(bytes: &[u8]) -> Result<Option<Value>> {
    match Reader::from_context(context()?).with_stream(MIME, Cursor::new(bytes)) {
        Ok(r) => serde_json::from_str(&r.json_checked().map_err(|_| "unreadable")?)
            .map(Some)
            .map_err(|_| "unreadable"),
        Err(c2pa::Error::JumbfNotFound) => Ok(None),
        Err(_) => Err("unreadable"),
    }
}
fn contains(b: &[u8], word: &[u8]) -> bool {
    b.windows(word.len()).any(|w| w.eq_ignore_ascii_case(word))
}
fn has_gps(v: &Value) -> bool {
    match v {
        Value::Object(m) => m.iter().any(|(k, v)| {
            let key = k.to_ascii_lowercase();
            key.contains("gps")
                || key.ends_with("latitude")
                || key.ends_with("longitude")
                || has_gps(v)
        }),
        Value::Array(a) => a.iter().any(has_gps),
        _ => false,
    }
}
fn check(bytes: &[u8]) -> Result<Value> {
    inspect(bytes).map(|(report, _)| report)
}
// The pre-SOS segment scan, separated so the privacy gate's parser is
// testable without the image pipeline: upstream decoders mishandle
// standalone markers in their own ways, and a scan that can only be
// exercised end-to-end is a scan whose regressions cannot be pinned.
// Returns (marker code, content start, content end) per length-bearing
// segment; standalone markers (TEM, RSTn, SOI) carry no length and are
// skipped over exactly, fill bytes before any marker code included.
fn scan_segments(bytes: &[u8]) -> Result<Vec<(u8, usize, usize)>> {
    let mut out = Vec::new();
    let mut pos = 2;
    while bytes.get(pos) == Some(&255) {
        let mut marker = pos + 1;
        while bytes.get(marker) == Some(&255) {
            marker += 1;
        }
        let code = *bytes.get(marker).ok_or("unreadable")?;
        if code == 218 || code == 217 {
            break;
        }
        if code == 1 || (0xd0..=0xd8).contains(&code) {
            pos = marker + 1;
            continue;
        }
        let len = bytes.get(marker + 1..marker + 3).ok_or("unreadable")?;
        let end = marker + 1 + u16::from_be_bytes([len[0], len[1]]) as usize;
        if bytes.get(marker + 3..end).is_none() {
            return Err("unreadable");
        }
        out.push((code, marker + 3, end));
        pos = end;
    }
    Ok(out)
}
fn inspect(bytes: &[u8]) -> Result<(Value, Option<&[u8]>)> {
    if !bytes.starts_with(&[255, 216, 255]) {
        return Err("format");
    }
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Jpeg);
    reader.limits(image::Limits::default());
    let (w, h) = reader.into_dimensions().map_err(|_| "unreadable")?;
    if u64::from(w) * u64::from(h) > 48_000_000 {
        return Err("large");
    }
    let store = manifest(bytes)?;
    let mut gps = false;
    let mut complete = true;
    let mut eligible;
    match exif::Reader::new().read_from_container(&mut Cursor::new(bytes)) {
        Ok(ex) => {
            gps |= ex.fields().any(|f| f.tag.context() == exif::Context::Gps);
            let field = |tag| {
                ex.get_field(tag, exif::In::PRIMARY)
                    .and_then(|f| f.value.get_uint(0))
            };
            eligible = field(exif::Tag::Orientation).unwrap_or(1) == 1
                && field(exif::Tag::ColorSpace) == Some(1);
        }
        Err(exif::Error::NotFound(_)) => eligible = false,
        Err(_) => {
            complete = false;
            eligible = false;
        }
    }
    let mut status = "none";
    let mut issues = Vec::new();
    if let Some(s) = &store {
        for entry in s["validation_status"].as_array().into_iter().flatten() {
            if let Some(code) = entry["code"].as_str() {
                if !issues.contains(&code) {
                    issues.push(code);
                }
            }
        }
        gps |= has_gps(&s["manifests"]);
        let success = |code: &str| {
            s.pointer("/validation_results/activeManifest/success")
                .and_then(Value::as_array)
                .is_some_and(|list| list.iter().any(|entry| entry["code"] == code))
        };
        status = match s["validation_state"].as_str() {
            Some("Trusted" | "Valid")
                if success("claimSignature.validated")
                    && (success("assertion.dataHash.match")
                        || success("assertion.boxesHash.match")) =>
            {
                if s["validation_state"] == "Trusted" && current_list() {
                    "trusted"
                } else {
                    "unlisted"
                }
            }
            Some("Invalid")
                if issues.contains(&"cawg.ica.did_unavailable")
                    && issues.iter().all(|i| {
                        matches!(
                            *i,
                            "signingCredential.untrusted" | "cawg.ica.did_unavailable"
                        )
                    })
                    && success("claimSignature.validated")
                    && success("assertion.dataHash.match") =>
            {
                "identityOffline"
            }
            Some("Invalid") => "invalid",
            _ => "unverified",
        };
    }
    // The first pilot accepts only explicit sRGB with no custom ICC or alternate renditions.
    let mut rgb = false;
    let mut profile = None;
    for (code, start, end) in scan_segments(bytes)? {
        let seg = &bytes[start..end];
        if matches!(code, 192 | 194) {
            rgb = seg.first() == Some(&8) && seg.get(5) == Some(&3)
        }
        gps |= contains(seg, b"GPSLatitude") || contains(seg, b"GPSLongitude");
        // Every EXIF segment before SOS carries weight: the container reader
        // answers for the first only, and a GPS-free first segment must not
        // launder a GPS-bearing second into invisibility. An unreadable one
        // means the answer is not reliably known — the file is incomplete,
        // never silently clean.
        if code == 225 && seg.starts_with(b"Exif\0\0") {
            match exif::Reader::new().read_raw(seg[6..].to_vec()) {
                Ok(ex) => gps |= ex.fields().any(|f| f.tag.context() == exif::Context::Gps),
                Err(_) => complete = false,
            }
        }
        // FlashPix extension bytes are not an ICC profile or a second picture.
        if code == 226 && seg != b"FPXR\0\0\0\0" {
            match seg.strip_prefix(b"ICC_PROFILE\0\x01\x01") {
                // IEC 61966-2.1 default sRGB. Use the actual bytes, never the profile name.
                Some(p) if profile.is_none() && digest(p)=="2b3aa1645779a9e634744faf9b01e9102b0c9b88fd6deced7934df86b949af7e"=>profile=Some(p),
                _=>eligible=false,
            }
        }
        if code == 235
            || (code == 238 && seg != b"Adobe\0d\xc0\0\0\0\x01")
            || [
                b"hdrgm".as_slice(),
                b"gainmap",
                b"motionphoto",
                b"microvideo",
                b"c2pa",
                b"provenance",
            ]
            .iter()
            .any(|k| contains(seg, k))
        {
            eligible = false
        }
    }
    Ok((
        json!({"status":status,"location":gps,"complete":complete,"eligible":eligible&&rgb&&store.is_none(),
        "width":w,"height":h,"issues":issues}),
        profile,
    ))
}
fn load(dir: &Path) -> Result<Trustmark> {
    for (file, hash) in [
        (
            "encoder_P.onnx",
            "053441c9c9f05fc158ccba71c610d9d58fcd2c82d1912bf0ffcee988cf2f74c8",
        ),
        (
            "decoder_P.onnx",
            "be6d7c33f8a7b376f179e75f3f7c58ff816a9ac7bb6d37fd0a729a635f624c35",
        ),
    ] {
        if digest(&std::fs::read(dir.join(file)).map_err(|_| "models")?) != hash {
            return Err("models");
        }
    }
    Trustmark::new(dir, Variant::P, Version::Bch5).map_err(|_| "models")
}
fn iid() -> String {
    format!("xmp:iid:{}", Uuid::new_v4())
}
// --- The framed protocol of the signing command -------------------------
// Single-shot commands are write-close-read; signing cannot be, because the
// pause happens mid-command. Every message in either direction is one frame:
// a big-endian u32 length covering a one-byte type and the payload. The frame
// format is transport-agnostic — pipes on desktop, FFI buffers wherever the
// crate links as a library. Types are ASCII for readability in a hex dump.
const FRAME_PARAMS: u8 = b'P'; // host -> helper: JSON {challenge, chain}
const FRAME_PHOTO: u8 = b'D'; // host -> helper: the source JPEG
const FRAME_ENVELOPE: u8 = b'E'; // helper -> host: the MCS1 pause envelope
const FRAME_SIGNATURE: u8 = b'S'; // host -> helper: the service's signature
const FRAME_OUTPUT: u8 = b'O'; // helper -> host: the final JSON result
const FRAME_LIMIT: u64 = LIMIT + STORE_ALLOWANCE;

fn write_frame(mut w: impl Write, type_: u8, payload: &[u8]) -> Result<()> {
    let len = (payload.len() + 1) as u32;
    w.write_all(&len.to_be_bytes()).map_err(|_| "output")?;
    w.write_all(&[type_]).map_err(|_| "output")?;
    w.write_all(payload).map_err(|_| "output")?;
    w.flush().map_err(|_| "output")
}

// Reading is exact-length and strict: a frame over the cap or a truncated
// one is protocol failure, never a partial read.
fn read_frame(mut r: impl Read, expect: u8) -> Result<Vec<u8>> {
    let mut head = [0; 4];
    r.read_exact(&mut head).map_err(|_| "input")?;
    let len = u32::from_be_bytes(head) as u64;
    if len < 1 || len > FRAME_LIMIT + 1 {
        return Err("input");
    }
    let mut body = vec![0; len as usize];
    r.read_exact(&mut body).map_err(|_| "input")?;
    if body[0] != expect {
        return Err("input");
    }
    Ok(body.split_off(1))
}

fn hex_decode(text: &str) -> Option<Vec<u8>> {
    // Byte indexing below is only sound on ASCII: a multi-byte character
    // makes len() even while its bytes straddle the slice boundaries, and
    // str indexing panics on a non-boundary cut. Untrusted input, so the
    // check comes first.
    if !text.is_ascii() || text.len() % 2 != 0 {
        return None;
    }
    (0..text.len() / 2)
        .map(|i| u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).ok())
        .collect()
}

// The pause speaks frames through a channel: stdin/stdout pipes in the
// shipped process, memory in tests. The trait is the seam that lets the
// exchange be proven without models, photographs or subprocesses.
trait PauseChannel {
    fn send(&self, type_: u8, payload: &[u8]) -> Result<()>;
    fn receive(&self, expect: u8) -> Result<Vec<u8>>;
}

struct StdioChannel;
impl PauseChannel for StdioChannel {
    fn send(&self, type_: u8, payload: &[u8]) -> Result<()> {
        write_frame(io::stdout().lock(), type_, payload)
    }
    fn receive(&self, expect: u8) -> Result<Vec<u8>> {
        read_frame(io::stdin().lock(), expect)
    }
}

// The pause itself. c2pa-rs calls sign() once, mid-build, with the exact
// Sig_structure bytes; the frozen claim and assertions are already in the
// capture (proven by the handoff probes). What leaves the process is the
// MCS1 envelope — claim and assertions, never the photograph — and what
// comes back is the service's signature. Networking belongs to the host;
// this struct knows frames, nothing else.
struct PausingSigner<'a> {
    chain: Vec<Vec<u8>>,
    challenge: Vec<u8>,
    channel: &'a dyn PauseChannel,
}

impl PausingSigner<'_> {
    fn envelope(&self, claim: &[u8], assertions: &[Vec<u8>]) -> Result<Vec<u8>> {
        if assertions.len() != 5 || self.challenge.len() != 32 {
            return Err("capture");
        }
        let leaf = self.chain.first().ok_or("certificate")?;
        let total: usize = 69 + assertions.iter().map(|a| a.len() + 2).sum::<usize>() + claim.len() + 2;
        if total - 69 > 4096 {
            return Err("capture");
        }
        let mut out = Vec::with_capacity(total);
        out.extend(b"MCS1");
        out.extend(&self.challenge);
        out.extend(Sha256::digest(leaf));
        out.push(5u8);
        for payload in std::iter::once(claim).chain(assertions.iter().map(Vec::as_slice)) {
            if payload.is_empty() || payload.len() > 0xffff {
                return Err("capture");
            }
            out.extend((payload.len() as u16).to_be_bytes());
            out.extend(payload);
        }
        Ok(out)
    }
}

impl Signer for PausingSigner<'_> {
    fn sign(&self, _tbs: &[u8]) -> c2pa::Result<Vec<u8>> {
        let capture = c2pa::signing_capture()
            .ok_or_else(|| c2pa::Error::BadParam("no freeze-point capture".to_owned()))?;
        let envelope = self
            .envelope(&capture.claim, &capture.assertions)
            .map_err(|e| c2pa::Error::BadParam(format!("envelope: {e}")))?;
        self.channel
            .send(FRAME_ENVELOPE, &envelope)
            .map_err(|e| c2pa::Error::BadParam(format!("output: {e}")))?;
        let signature = self
            .channel
            .receive(FRAME_SIGNATURE)
            .map_err(|e| c2pa::Error::BadParam(format!("signature: {e}")))?;
        if signature.is_empty() {
            return Err(c2pa::Error::BadParam("empty signature".to_owned()));
        }
        Ok(signature)
    }
    fn alg(&self) -> c2pa::SigningAlg {
        c2pa::SigningAlg::Es256
    }
    fn certs(&self) -> c2pa::Result<Vec<Vec<u8>>> {
        Ok(self.chain.clone())
    }
    fn reserve_size(&self) -> usize {
        // Mirror of the crate's cose_reserve_size for this exact posture:
        // DER can reach 72 bytes before conversion, the chain is measured,
        // 1024 framing overhead, 10000 held for the timestamp the production
        // path requires. Padding beyond the real size is zero-filled.
        72 + self.chain.iter().map(Vec::len).sum::<usize>() + 1024 + 10000
    }
}

fn sign(
    jpeg: &[u8],
    bits: &str,
    commitment: &str,
    signer: &dyn Signer,
) -> Result<(Vec<u8>, Vec<u8>)> {
    let parent = iid();
    let binding = json!({"alg":"com.adobe.trustmark.P","blocks":[{"scope":{},"value":format!("1*{bits}").as_bytes()}]});
    let def = json!({
      "claim_version":2,"claim_generator_info":[{"name":"Manorama","version":env!("CARGO_PKG_VERSION")}],
      "title":"photograph.jpg","format":MIME,"instance_id":iid(),
      "assertions":[
        {"label":"c2pa.actions.v2","data":{"actions":[
          {"action":"c2pa.opened","parameters":{"ingredientIds":[parent]}},
          {"action":"c2pa.transcoded"},
          {"action":"c2pa.watermarked.bound"}
        ]}},
        {"label":"c2pa.soft-binding","data":binding},
        {"label":"im.creds.withdrawal","data":{"alg":"sha256","hash":commitment}}
      ]
    });
    let mut builder = Builder::from_context(context()?)
        .with_definition(def.to_string())
        .map_err(|_| "definition")?;
    let ingredient =
        json!({"title":"source.jpg","format":MIME,"relationship":"parentOf","instance_id":parent});
    builder
        .add_ingredient(Ingredient::from_json(&ingredient.to_string()).map_err(|_| "ingredient")?);
    let mut out = Cursor::new(Vec::new());
    let store = builder
        .sign(signer, MIME, &mut Cursor::new(jpeg), &mut out)
        .map_err(|_| "sign")?;
    let signed = out.into_inner();
    if !matches!(
        check(&signed)?["status"].as_str(),
        Some("trusted" | "unlisted")
    ) {
        return Err("verification");
    }
    Ok((signed, store))
}
fn preview(source: &[u8], model: &Trustmark, signer: &dyn Signer) -> Result<Value> {
    let (report, profile) = inspect(source)?;
    if report["eligible"] != true {
        return Err("ineligible");
    }
    let bits = format!("{:061b}", OsRng.next_u64() >> 3);
    let mut secret = [0; 32];
    OsRng.fill_bytes(&mut secret);
    let token = URL_SAFE_NO_PAD.encode(secret);
    let decoded = image::load_from_memory(source).map_err(|_| "unreadable")?;
    let dimensions = (decoded.width(), decoded.height());
    let marked = model
        .encode(bits.clone(), decoded, 0.95)
        .map_err(|_| "mark")?
        .into_rgb8();
    let mut jpeg = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut jpeg, 98);
    if let Some(icc) = profile {
        encoder
            .set_icc_profile(icc.to_vec())
            .map_err(|_| "profile")?;
    }
    encoder.encode_image(&marked).map_err(|_| "encode")?;
    drop(marked);
    let read = |bytes: &[u8]| -> Result<DynamicImage> {
        let img = image::load_from_memory(bytes).map_err(|_| "readback")?;
        if (img.width(), img.height()) != dimensions {
            return Err("dimensions");
        }
        Ok(img)
    };
    if model.decode(read(&jpeg)?).as_ref().ok() != Some(&bits) {
        return Err("readback");
    }
    let (signed, store) = sign(&jpeg, &bits, &digest(token.as_bytes()), signer)?;
    let finished = read(&signed)?;
    let (final_report, final_profile) = inspect(&signed)?;
    if finished.as_bytes() != read(&jpeg)?.as_bytes()
        || final_profile != profile
        || final_report["location"] != false
        || final_report["complete"] != true
    {
        return Err("verification");
    }
    if model.decode(finished).as_ref().ok() != Some(&bits) {
        return Err("readback");
    }
    // A local forwarding simulation. Never treat a candidate alone as recovery.
    let original = read(&jpeg)?;
    let smaller = if dimensions.0.max(dimensions.1) > 2048 {
        original.resize(2048, 2048, image::imageops::FilterType::Lanczos3)
    } else {
        original
    };
    let mut forwarded = Vec::new();
    JpegEncoder::new_with_quality(&mut forwarded, 85)
        .encode_image(&smaller)
        .map_err(|_| "encode")?;
    let recovered = model
        .decode(image::load_from_memory(&forwarded).map_err(|_| "readback")?)
        .as_ref()
        .ok()
        == Some(&bits);
    let certs = signer.certs().map_err(|_| "certificate")?;
    Ok(
        json!({"jpeg":STANDARD.encode(&signed),"store":STANDARD.encode(&store),"issuer":STANDARD.encode(certs.last().ok_or("certificate")?),
        "id":digest(&store),"secret":token,"bits":bits,"digest":digest(&signed),"recovered":recovered}),
    )
}
fn candidate(bytes: &[u8], model: &Trustmark) -> Result<Option<String>> {
    if check(bytes)?["status"] != "none" {
        return Err("embedded");
    }
    match model.decode(image::load_from_memory(bytes).map_err(|_| "unreadable")?) {
        Ok(bits) if bits.len() == 61 && bits.bytes().all(|c| matches!(c, b'0' | b'1')) => {
            Ok(Some(bits))
        }
        Ok(_) | Err(trustmark::Error::CorruptWatermark) => Ok(None),
        Err(_) => Err("decode"),
    }
}
// Only a verified declaration referring to this exact decoded value counts.
// A hard-binding mismatch can indicate a derivative, never an intact file.
fn resolve(bytes: &[u8], store: &[u8], model: &Trustmark) -> Result<Value> {
    let bits = candidate(bytes, model)?.ok_or("absent")?;
    let reader = Reader::from_context(context()?)
        .with_manifest_data_and_stream(store, MIME, Cursor::new(bytes))
        .map_err(|_| "verification")?;
    let s: Value = serde_json::from_str(&reader.json_checked().map_err(|_| "verification")?)
        .map_err(|_| "verification")?;
    let label = s["active_manifest"].as_str().ok_or("verification")?;
    let assertions = s["manifests"][label]["assertions"]
        .as_array()
        .ok_or("verification")?;
    let mut bindings = assertions
        .iter()
        .filter(|a| a["label"] == "c2pa.soft-binding");
    let binding = &bindings.next().ok_or("binding")?["data"];
    let expected = format!("1*{bits}");
    let value = &binding["blocks"][0]["value"];
    if bindings.next().is_some()
        || binding["alg"] != "com.adobe.trustmark.P"
        || binding["blocks"].as_array().map(Vec::len) != Some(1)
        || binding["blocks"][0]["scope"] != json!({})
        || (*value != json!(expected.as_bytes())
            && *value != format!("b64'{}'", STANDARD.encode(expected)))
    {
        return Err("binding");
    }
    let ok = |code: &str| {
        s.pointer("/validation_results/activeManifest/success")
            .and_then(Value::as_array)
            .is_some_and(|a| a.iter().any(|e| e["code"] == code))
    };
    if !ok("claimSignature.validated")
        || !ok("claimSignature.insideValidity")
        || !ok("assertion.hashedURI.match")
    {
        return Err("verification");
    }
    let mut mismatch = false;
    for issue in s["validation_status"].as_array().into_iter().flatten() {
        match issue["code"].as_str() {
            Some("signingCredential.untrusted") => (),
            Some("assertion.dataHash.mismatch") => mismatch = true,
            _ => return Err("verification"),
        }
    }
    if !mismatch
        && !(ok("assertion.dataHash.match")
            && matches!(s["validation_state"].as_str(), Some("Valid" | "Trusted")))
    {
        return Err("verification");
    }
    Ok(json!({"fileMatches":!mismatch,"trusted":current_list()&&ok("signingCredential.trusted")}))
}
// The signing command's own IO path. Everything is framed, errors included:
// the host reads exactly one output frame whatever happens, and nothing else
// may write to stdout while the exchange is in progress.
fn sign_framed() {
    let result = sign_inner().unwrap_or_else(|code| json!({"error": code}));
    let stdout = io::stdout();
    let _ = write_frame(stdout.lock(), FRAME_OUTPUT, result.to_string().as_bytes());
}

fn sign_inner() -> Result<Value> {
    let stdin = io::stdin();
    let mut input = stdin.lock();
    let params = read_frame(&mut input, FRAME_PARAMS)?;
    let params: Value = serde_json::from_slice(&params).map_err(|_| "input")?;
    let challenge = hex_decode(params["challenge"].as_str().ok_or("input")?).ok_or("input")?;
    let chain: Result<Vec<Vec<u8>>> = params["chain"]
        .as_array()
        .ok_or("input")?
        .iter()
        .map(|c| {
            STANDARD
                .decode(c.as_str().ok_or("input")?)
                .map_err(|_| "input")
        })
        .collect::<std::result::Result<_, _>>()
        .map_err(|e| e);
    let chain = chain?;
    if chain.is_empty() || challenge.len() != 32 {
        return Err("input");
    }
    let jpeg = read_frame(&mut input, FRAME_PHOTO)?;
    if jpeg.len() as u64 > LIMIT {
        return Err("large");
    }
    drop(input);
    let signer = PausingSigner {
        chain,
        challenge,
        channel: &StdioChannel,
    };
    let dir = std::env::args_os().nth(2).ok_or("models")?;
    preview(&jpeg, &load(Path::new(&dir))?, &signer)
}

fn run() -> Result<Value> {
    let mut data = Vec::new();
    io::stdin()
        .take(LIMIT + STORE_ALLOWANCE + 1)
        .read_to_end(&mut data)
        .map_err(|_| "input")?;
    let cap = match std::env::args().nth(1).as_deref() {
        Some("resolve") => LIMIT + STORE_ALLOWANCE,
        _ => LIMIT,
    };
    if data.len() as u64 > cap {
        return Err("large");
    }
    match std::env::args().nth(1).as_deref() {
        Some("check") => check(&data),
        Some("candidate") => {
            let dir = std::env::args_os().nth(2).ok_or("models")?;
            Ok(json!({"bits":candidate(&data,&load(Path::new(&dir))?)?}))
        }
        Some(mode @ ("resolve" | "compare")) => {
            let dir = std::env::args_os().nth(2).ok_or("models")?;
            let header: [u8; 4] = data
                .get(..4)
                .ok_or("input")?
                .try_into()
                .map_err(|_| "input")?;
            let n = u32::from_be_bytes(header) as usize;
            if n == 0 || data.len() <= 4 + n {
                return Err("input");
            }
            let (reference, photo) = data[4..].split_at(n);
            if mode == "compare" {
                if reference == photo {
                    return Ok(json!({"identical":true}));
                }
                let report = check(reference)?;
                if !matches!(report["status"].as_str(), Some("trusted" | "unlisted")) {
                    return Err("reference");
                }
                let store = c2pa::jumbf_io::load_jumbf_from_memory(MIME, reference)
                    .map_err(|_| "reference")?;
                return resolve(photo, &store, &load(Path::new(&dir))?);
            }
            if n > 262144 {
                return Err("input");
            }
            resolve(photo, reference, &load(Path::new(&dir))?)
        }
        Some("trial") => {
            let dir = std::env::args_os().nth(2).ok_or("models")?;
            let signer = c2pa::EphemeralSigner::new("preview.invalid").map_err(|_| "signer")?;
            preview(&data, &load(Path::new(&dir))?, &signer)
        }
        _ => Err("command"),
    }
}
fn main() {
    if std::env::args().nth(1).as_deref() == Some("sign") {
        sign_framed();
        return;
    }
    let value = run().unwrap_or_else(|code| json!({"error":code}));
    println!("{value}");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trust_snapshot_is_pinned() {
        assert_eq!(
            digest(ANCHORS.as_bytes()),
            "62673a9e68e30f953eda65b4171e980ee111e1f12385989b1230fdfe787bfae8"
        );
        assert_eq!(ANCHORS.matches("BEGIN CERTIFICATE").count(), 34);
    }
    fn fixture() -> Vec<u8> {
        let mut bytes = Vec::new();
        JpegEncoder::new_with_quality(&mut bytes, 98)
            .encode_image(&DynamicImage::new_rgb8(64, 48))
            .unwrap();
        bytes
    }
    #[test]
    fn unknown_colour_is_not_an_invitation_to_convert() {
        let report = check(&fixture()).unwrap();
        assert_eq!(report["eligible"], false);
        assert_eq!(report["status"], "none");
        assert_eq!(report["width"], 64);
        assert_eq!(report["height"], 48);
    }
    #[test]
    fn refuse_opaque_and_truncated_inputs() {
        assert_eq!(check(b"not a jpeg"), Err("format"));
        assert!(check(&[255, 216, 255, 225, 0, 255]).is_err());
    }
    #[test]
    fn signed_files_are_never_treated_as_ordinary_inputs() {
        let signer = c2pa::EphemeralSigner::new("preview.invalid").unwrap();
        let (mut signed, store) =
            sign(&fixture(), &"1".repeat(61), &digest(b"test"), &signer).unwrap();
        assert_eq!(
            store,
            c2pa::jumbf_io::load_jumbf_from_memory(MIME, &signed).unwrap()
        );
        let report = check(&signed).unwrap();
        assert_eq!(report["status"], "unlisted");
        assert_eq!(report["eligible"], false);
        let len = signed.len();
        signed[len - 8] ^= 1;
        assert_eq!(check(&signed).unwrap()["status"], "invalid");
    }
    #[test]
    fn structured_location_checks_do_not_expose_coordinates() {
        assert!(has_gps(&json!({"claims":[{"exif:GPSLongitude":1}]})));
        assert!(!has_gps(&json!({"title":"GPSLongitude"})));
    }

    // Minimal TIFF bytes. Empty: header + zero-entry IFD0. GPS-bearing:
    // IFD0 with a GPSInfo pointer to a GPS IFD holding a latitude reference.
    fn empty_exif() -> Vec<u8> {
        let mut tiff = vec![0x49, 0x49, 0x2a, 0, 8, 0, 0, 0];
        tiff.extend([0, 0]); // zero entries
        tiff.extend([0, 0, 0, 0]); // no next IFD
        tiff
    }
    fn gps_exif() -> Vec<u8> {
        let mut tiff = vec![0x49, 0x49, 0x2a, 0, 8, 0, 0, 0];
        tiff.extend([1, 0]); // one IFD0 entry
        tiff.extend([0x25, 0x88, 4, 0, 1, 0, 0, 0, 26, 0, 0, 0]); // GPSInfo -> offset 26
        tiff.extend([0, 0, 0, 0]); // no next IFD
        tiff.extend([1, 0]); // one GPS IFD entry
        tiff.extend([1, 0, 2, 0, 2, 0, 0, 0, 0x4e, 0, 0, 0]); // GPSLatitudeRef ASCII "N\0"
        tiff.extend([0, 0, 0, 0]);
        tiff
    }
    // A photograph the test suite owns outright: deterministic
    // photograph-like content the watermark measurably survives in, plus
    // the one EXIF fact eligibility requires — ColorSpace sRGB, in the
    // EXIF sub-IFD where the tag's context makes it readable. Synthesizing
    // it here means the end-to-end test never depends on a file outside
    // the repository, which is what makes the pause loop runnable in CI
    // at all.
    fn synthesized_photo() -> Vec<u8> {
        let (w, h) = (768u32, 512u32);
        let mut img = image::RgbImage::new(w, h);
        for (x, y, px) in img.enumerate_pixels_mut() {
            // Smooth large-scale structure with texture — the watermark is
            // designed for photograph-like content, and harsh per-pixel
            // noise loses it to JPEG quantization (measured: noise loses
            // the roundtrip, structured content keeps it, solid included).
            let cx = (x as i32 - 384) as f32 / 200.0;
            let cy = (y as i32 - 256) as f32 / 200.0;
            let d = (cx * cx + cy * cy).sqrt();
            let b = ((d.sin() * 0.5 + 0.5) * 200.0) as u8;
            *px = image::Rgb([b, 255 - b, (x % 128) as u8]);
        }
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 98)
            .encode_image(&DynamicImage::ImageRgb8(img))
            .unwrap();
        // ColorSpace is an EXIF-context tag: it only reads as sRGB from the
        // EXIF sub-IFD, never from IFD0, where the same number is a
        // different tag entirely. Orientation absent means upright by the
        // helper's own rule. Layout: IFD0 one entry (ExifIFDPointer,
        // offset 26), then the sub-IFD with ColorSpace SHORT 1.
        let mut tiff = vec![0x49, 0x49, 0x2a, 0, 8, 0, 0, 0];
        tiff.extend([1, 0]); // one IFD0 entry
        tiff.extend([0x69, 0x87, 4, 0, 1, 0, 0, 0, 26, 0, 0, 0]); // ExifIFDPointer -> 26
        tiff.extend([0, 0, 0, 0]); // no next IFD
        tiff.extend([1, 0]); // one EXIF sub-IFD entry
        tiff.extend([0x01, 0xa0, 3, 0, 1, 0, 0, 0, 1, 0, 0, 0]); // ColorSpace = sRGB
        tiff.extend([0, 0, 0, 0]);
        let app1 = app1_exif(tiff);
        // splice the EXIF segment in right after the SOI marker
        let mut out = jpeg[..2].to_vec();
        out.extend(&app1);
        out.extend(&jpeg[2..]);
        out
    }

    fn app1_exif(tiff: Vec<u8>) -> Vec<u8> {
        let mut seg = b"Exif\0\0".to_vec();
        seg.extend(&tiff);
        let len = (seg.len() + 2) as u16;
        let mut out = vec![0xff, 0xe1];
        out.extend(len.to_be_bytes());
        out.extend(seg);
        out
    }

    #[test]
    fn a_gps_free_exif_segment_cannot_hide_a_gps_bearing_one() {
        // Two EXIF APP1s: the first carries no GPS, the second does. The
        // container reader answers for the first and stops — the sweep over
        // every pre-SOS EXIF segment is what keeps the answer honest.
        let jpeg = fixture();
        let mut adversarial = jpeg[..2].to_vec();
        adversarial.extend(app1_exif(empty_exif()));
        adversarial.extend(app1_exif(gps_exif()));
        adversarial.extend(&jpeg[2..]);
        let report = check(&adversarial).unwrap();
        assert_eq!(report["location"], true);
        // Control: the GPS-free segment alone reports no location.
        let mut control = jpeg[..2].to_vec();
        control.extend(app1_exif(empty_exif()));
        control.extend(&jpeg[2..]);
        assert_eq!(check(&control).unwrap()["location"], false);
    }

    #[test]
    fn standalone_markers_carry_no_length_in_the_segment_scan() {
        // FF 01 is TEM — a standalone marker. A scan that reads a length
        // after it takes the next segment's marker bytes (FF E2) as a
        // length of 65506 and jumps past everything the privacy gate
        // exists to inspect: the measured custom-ICC bypass. The scan must
        // consume exactly the TEM and deliver the segments that follow.
        let mut jpeg = vec![0xff, 0xd8, 0xff, 0x01];
        let text = b"xxGPSLatitudeyy";
        let len = (text.len() + 2) as u16;
        jpeg.extend([0xff, 0xe2]);
        jpeg.extend(len.to_be_bytes());
        jpeg.extend(text.iter().copied());
        jpeg.extend([0xff, 0xd9]);
        let segments = scan_segments(&jpeg).unwrap();
        assert_eq!(segments.len(), 1);
        let (code, start, end) = segments[0];
        assert_eq!(code, 0xe2);
        assert_eq!(&jpeg[start..end], text);
        // RSTn and the TEM fill-byte form scan the same way.
        let mut padded = vec![0xff, 0xd8, 0xff, 0xff, 0xd5, 0xff, 0x01];
        padded.extend(&jpeg[4..]);
        assert_eq!(scan_segments(&padded).unwrap().len(), 1);
    }

    #[test]
    fn marker_fill_bytes_are_skipped_before_the_segment_length() {
        // JPEG permits any number of 0xFF fill bytes between the prefix and
        // the marker code. A padded file must inspect exactly like the same
        // file unpadded — the length field belongs to the marker.
        let plain = fixture();
        let mut padded = plain.clone();
        // The first marker after SOI begins at byte 2 (0xFF). Insert three
        // fill bytes after it, before the real marker code.
        padded.splice(3..3, [255, 255, 255]);
        let before = check(&plain).unwrap();
        let after = check(&padded).unwrap();
        assert_eq!(before["eligible"], after["eligible"]);
        assert_eq!(before["width"], after["width"]);
        assert_eq!(before["complete"], after["complete"]);
    }

    // ---- Hand-off interception probes -------------------------------------
    // The pause-and-hand-off design (docs/credentials-handoff-design.md)
    // rests on source-level readings of c2pa-rs. These tests prove them
    // empirically so the design never rests on reading alone.
    //
    // The key and certificate below are PROBE-ONLY throwaway material for a
    // nonexistent host, generated 1 January 2027 and never used anywhere
    // else. c2pa-rs itself ships equivalent test keys; nothing here is a
    // secret in any meaningful sense.
    const PROBE_KEY: &str = concat!(
        "-----BEGIN EC PRIVATE KEY-----\n",
        "MHcCAQEEIGI1QFua72afUxII7JmjxprtuZnomg1OHKR7bdkBJNwqoAoGCCqGSM49\n",
        "AwEHoUQDQgAEKo72iF2N8cbMcZOxUXHyThsDWKb8t/imFZvaSpVlsNdzCSlMrrt5\n",
        "MjYS1vt/4tdbu2Hn1w7UyVYkLUaNtrFXUA==\n",
        "-----END EC PRIVATE KEY-----\n",
    );
    const PROBE_CERT: &str = concat!(
        "-----BEGIN CERTIFICATE-----\n",
        "MIIBujCCAWCgAwIBAgIUD3zeuxstwY0xKxzI8wvNhgoRfWkwCgYIKoZIzj0EAwIw\n",
        "IzEhMB8GA1UEAwwYaGFuZG9mZi1wcm9iZS1jYS5pbnZhbGlkMB4XDTI3MDEwMTA4\n",
        "MzkxMVoXDTM2MTIyOTA4MzkxMVowIDEeMBwGA1UEAwwVaGFuZG9mZi1wcm9iZS5p\n",
        "bnZhbGlkMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEKo72iF2N8cbMcZOxUXHy\n",
        "ThsDWKb8t/imFZvaSpVlsNdzCSlMrrt5MjYS1vt/4tdbu2Hn1w7UyVYkLUaNtrFX\n",
        "UKN1MHMwDAYDVR0TAQH/BAIwADAOBgNVHQ8BAf8EBAMCB4AwEwYDVR0lBAwwCgYI\n",
        "KwYBBQUHAwQwHQYDVR0OBBYEFMVZ4fzPjyQhTqLKadEjUIeEI1AVMB8GA1UdIwQY\n",
        "MBaAFKSVLP3Kvto9caNfUs3Gi+kiWXgdMAoGCCqGSM49BAMCA0gAMEUCIHOhOv7j\n",
        "bjUCLgit154gO8O7ZhP9lT/UmzmiXCYpsTvkAiEAnKcezDg8vnG2aqCH4Ym26OH2\n",
        "rvG+RraZNeGtAuPpyUQ=\n",
        "-----END CERTIFICATE-----\n",
        "-----BEGIN CERTIFICATE-----\n",
        "MIIBijCCATCgAwIBAgIUKd71vx9sSWvHTyi8WpOr6m51RKAwCgYIKoZIzj0EAwIw\n",
        "IzEhMB8GA1UEAwwYaGFuZG9mZi1wcm9iZS1jYS5pbnZhbGlkMB4XDTI3MDEwMTA4\n",
        "Mzg0NFoXDTM2MTIyOTA4Mzg0NFowIzEhMB8GA1UEAwwYaGFuZG9mZi1wcm9iZS1j\n",
        "YS5pbnZhbGlkMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEgMZAfHPkVYnpNkF1\n",
        "ReUo3X5xosa7o8YSzn/habOIoRg4n0Ixm6s9t3mQ+sMaRLGjZs1a08mdJFW3GapE\n",
        "nePLCaNCMEAwDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAQYwHQYDVR0O\n",
        "BBYEFKSVLP3Kvto9caNfUs3Gi+kiWXgdMAoGCCqGSM49BAMCA0gAMEUCIFfopvaL\n",
        "RdydpKI55kz/j5V4Cl8hVlViQgEbUB6PLG3pAiEA6uoueT/GaqXR4rHR9vht+OOq\n",
        "oinFZvjwbVw8dAjoqTg=\n",
        "-----END CERTIFICATE-----\n",
    );

    /// Minimal definite-length CBOR cursor — just enough for Sig_structure.
    struct Cbor<'a> {
        bytes: &'a [u8],
        pos: usize,
    }
    impl<'a> Cbor<'a> {
        fn head(&mut self) -> Option<(u8, usize)> {
            let first = *self.bytes.get(self.pos)?;
            self.pos += 1;
            let major = first >> 5;
            let info = first & 31;
            let len = match info {
                n @ 0..=23 => n as usize,
                24 => {
                    let v = *self.bytes.get(self.pos)? as usize;
                    self.pos += 1;
                    v
                }
                25 => {
                    let v = u16::from_be_bytes([*self.bytes.get(self.pos)?, *self.bytes.get(self.pos + 1)?]) as usize;
                    self.pos += 2;
                    v
                }
                26 => {
                    let v = u32::from_be_bytes([
                        *self.bytes.get(self.pos)?,
                        *self.bytes.get(self.pos + 1)?,
                        *self.bytes.get(self.pos + 2)?,
                        *self.bytes.get(self.pos + 3)?,
                    ]) as usize;
                    self.pos += 4;
                    v
                }
                _ => return None,
            };
            Some((major, len))
        }
        fn text(&mut self) -> Option<&'a str> {
            let (major, len) = self.head()?;
            if major != 3 {
                return None;
            }
            let s = std::str::from_utf8(self.bytes.get(self.pos..self.pos + len)?).ok()?;
            self.pos += len;
            Some(s)
        }
        fn bytes(&mut self) -> Option<&'a [u8]> {
            let (major, len) = self.head()?;
            if major != 2 {
                return None;
            }
            let b = self.bytes.get(self.pos..self.pos + len)?;
            self.pos += len;
            Some(b)
        }
        /// Skip one whole value of any definite-length shape.
        fn skip(&mut self) -> Option<()> {
            let (major, len) = self.head()?;
            match major {
                0 | 1 => Some(()),
                2 | 3 => {
                    self.pos = self.pos.checked_add(len)?;
                    if self.pos <= self.bytes.len() { Some(()) } else { None }
                }
                4 => {
                    for _ in 0..len {
                        self.skip()?;
                    }
                    Some(())
                }
                5 => {
                    for _ in 0..len * 2 {
                        self.skip()?;
                    }
                    Some(())
                }
                6 => self.skip(),
                7 => Some(()),
                _ => None,
            }
        }
    }

    /// Encode a fixed-width P1363 ECDSA signature as DER — producing locally
    /// the shape a managed-key service response arrives in.
    fn p1363_to_der(sig: &[u8]) -> Vec<u8> {
        fn integer(x: &[u8]) -> Vec<u8> {
            let mut x = x;
            while x.len() > 1 && x[0] == 0 {
                x = &x[1..];
            }
            let pad = x[0] & 0x80 != 0;
            let len = x.len() + usize::from(pad);
            let mut out = vec![2, len as u8];
            if pad {
                out.push(0);
            }
            out.extend_from_slice(x);
            out
        }
        let half = sig.len() / 2;
        let r = integer(&sig[..half]);
        let s = integer(&sig[half..]);
        let mut out = vec![0x30, (r.len() + s.len()) as u8];
        out.extend_from_slice(&r);
        out.extend_from_slice(&s);
        out
    }

    /// A signer that delegates cryptography to a real ES256 signer but
    /// intercepts the exact bytes-to-be-signed, records them, and asserts
    /// the cryptographic output is genuinely DER — the shape a managed-key
    /// service response arrives in.
    struct ProbeSigner {
        inner: c2pa::BoxedSigner,
        seen: std::sync::Mutex<Option<Vec<u8>>>,
        der: std::sync::Mutex<Option<Vec<u8>>>,
        capture: std::sync::Mutex<Option<c2pa::SigningCapture>>,
    }
    impl ProbeSigner {
        fn new() -> Self {
            let inner = c2pa::create_signer::from_keys(
                PROBE_CERT.as_bytes(),
                PROBE_KEY.as_bytes(),
                c2pa::SigningAlg::Es256,
                None,
            )
            .expect("probe signer constructs");
            ProbeSigner {
                inner,
                seen: std::sync::Mutex::new(None),
                der: std::sync::Mutex::new(None),
                capture: std::sync::Mutex::new(None),
            }
        }
    }
    impl c2pa::Signer for ProbeSigner {
        fn sign(&self, data: &[u8]) -> c2pa::Result<Vec<u8>> {
            *self.seen.lock().unwrap() = Some(data.to_vec());
            // The pause reads the freeze-point capture here — inside the
            // callback, exactly where a real hand-off would need it.
            *self.capture.lock().unwrap() = c2pa::signing_capture();
            let sig = self.inner.sign(data)?;
            assert_eq!(sig.len(), 64, "the local signer emits fixed-width P1363");
            let der = p1363_to_der(&sig);
            *self.der.lock().unwrap() = Some(der.clone());
            Ok(der)
        }
        fn alg(&self) -> c2pa::SigningAlg {
            self.inner.alg()
        }
        fn certs(&self) -> c2pa::Result<Vec<Vec<u8>>> {
            self.inner.certs()
        }
        fn reserve_size(&self) -> usize {
            self.inner.reserve_size()
        }
    }

    fn probe_sign() -> (Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>) {
        let (signed, store, tbs, der, _capture) = probe_sign_full();
        (signed, store, tbs, der)
    }

    fn probe_sign_full() -> (Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>, Option<c2pa::SigningCapture>) {
        let probe = ProbeSigner::new();
        // We need access to the probe after sign() consumes the borrow — so
        // sign through a reference and copy the witnesses afterwards.
        let (signed, store) = {
            let p = &probe;
            sign(&fixture(), &"1".repeat(61), &digest(b"test"), p).unwrap()
        };
        let tbs = probe.seen.lock().unwrap().clone().expect("callback fired");
        let der = probe.der.lock().unwrap().clone().expect("signature seen");
        let capture = probe.capture.lock().unwrap().clone();
        (signed, store, tbs, der, capture)
    }

    #[test]
    fn handoff_callback_receives_sig_structure_carrying_the_claim() {
        let (signed, store, tbs, _der) = probe_sign();

        // 1. The intercepted bytes parse as a COSE Sig_structure:
        //    array(4) — "Signature1", protected, external_aad, payload.
        let mut cbor = Cbor { bytes: &tbs, pos: 0 };
        let (major, len) = cbor.head().expect("array head");
        assert_eq!((major, len), (4, 4), "Sig_structure is a 4-array");
        assert_eq!(cbor.text(), Some("Signature1"));
        let protected = cbor.bytes().expect("protected header bytes");
        assert!(!protected.is_empty());
        let aad = cbor.bytes().expect("external aad bytes");
        assert!(aad.is_empty(), "c2pa uses empty external aad");
        let payload = cbor.bytes().expect("payload bytes");
        assert_eq!(cbor.pos, tbs.len(), "no trailing bytes after the structure");

        // 2. The payload is the claim in raw form, carrying the keys the
        //    extraction proof established.
        assert!(payload.len() > 100, "a claim is a substantial structure");
        for key in ["dc:title", "instanceID", "alg", "signature", "claim_generator_info"] {
            assert!(
                payload.windows(key.len()).any(|w| w == key.as_bytes()),
                "claim payload carries {key}"
            );
        }

        // 3. The exact payload bytes are embedded verbatim in the final
        //    store — validation input and signed output are one build.
        assert!(
            store.windows(payload.len()).any(|w| w == payload),
            "the claim inside tbs is byte-identical to the embedded claim"
        );

        // 4. The output validates end to end.
        let report = check(&signed).unwrap();
        assert_eq!(report["status"], "unlisted");
        assert_eq!(
            store,
            c2pa::jumbf_io::load_jumbf_from_memory(MIME, &signed).unwrap()
        );
    }

    #[test]
    fn handoff_capture_carries_the_frozen_bytes_at_callback_time() {
        let (_signed, store, tbs, _der, capture) = probe_sign_full();
        // 1. Ordering: the capture is already present inside the callback —
        //    the freeze point is upstream of the signing call, not after it.
        let capture = capture.expect("capture present at callback time");

        // 2. The captured claim is byte-identical to the payload inside the
        //    Sig_structure the callback was handed — one freeze, one build.
        let mut cbor = Cbor { bytes: &tbs, pos: 0 };
        cbor.head().expect("array head");
        cbor.text();
        cbor.bytes();
        cbor.bytes();
        let payload = cbor.bytes().expect("payload");
        assert_eq!(capture.claim, payload, "captured claim is the signed claim");

        // 3. Exactly the five assertions the spec pins, each carrying its
        //    label in the description box.
        assert_eq!(capture.assertions.len(), 5, "exactly five assertions");
        let labels = [
            "c2pa.hash.data",
            "c2pa.actions",
            "c2pa.soft-binding",
            "im.creds.withdrawal",
            "c2pa.ingredient",
        ];
        for label in labels {
            assert!(
                capture
                    .assertions
                    .iter()
                    .any(|a| a.windows(label.len()).any(|w| w == label.as_bytes())),
                "an assertion carries the label {label}"
            );
        }

        // 4. The extraction-proof property at capture time: every payload's
        //    sha256 digest appears verbatim in the claim — the salted
        //    references recompute over the captured bytes.
        for (i, payload) in capture.assertions.iter().enumerate() {
            use sha2::Digest as _;
            let raw = sha2::Sha256::digest(payload);
            assert!(
                capture.claim.windows(raw.len()).any(|w| w == raw.as_slice()),
                "assertion {i}'s digest is declared in the claim"
            );
        }

        // 5. And the same payloads are embedded in the final store — capture,
        //    validation input and signed output are one set of bytes.
        for (i, payload) in capture.assertions.iter().enumerate() {
            assert!(
                store.windows(payload.len()).any(|w| w == payload.as_slice()),
                "assertion {i}'s payload is embedded verbatim in the store"
            );
        }
    }

    // --- The sign command, end to end through real frames ----------------
    // The subprocess IS the helper; the test plays the host. Reconstruction
    // ground truth comes from a probe signing in this process: same probe
    // chain, so the protected-header bytes witnessed there are the bytes a
    // correct reconstruction must reproduce here.

    fn cbor_bstr(out: &mut Vec<u8>, bytes: &[u8]) {
        let len = bytes.len();
        if len < 24 {
            out.push(0x40 | len as u8);
        } else if len < 0x100 {
            out.extend([0x58, len as u8]);
        } else if len < 0x10000 {
            out.extend([0x59, (len >> 8) as u8, len as u8]);
        } else {
            out.extend([0x5a, (len >> 24) as u8, (len >> 16) as u8, (len >> 8) as u8, len as u8]);
        }
        out.extend(bytes);
    }

    fn sig_structure(protected: &[u8], payload: &[u8]) -> Vec<u8> {
        let mut out = vec![0x84, 0x6a];
        out.extend(b"Signature1");
        cbor_bstr(&mut out, protected);
        cbor_bstr(&mut out, b"");
        cbor_bstr(&mut out, payload);
        out
    }

    // Parse an MCS1 envelope into (challenge, cert digest, count, payloads).
    fn parse_envelope(bytes: &[u8]) -> (Vec<u8>, Vec<Vec<u8>>) {
        assert_eq!(&bytes[..4], b"MCS1", "envelope magic");
        let count = bytes[68] as usize;
        let mut payloads = Vec::new();
        let mut pos = 69;
        for _ in 0..=count {
            let len = ((bytes[pos] as usize) << 8) | bytes[pos + 1] as usize;
            payloads.push(bytes[pos + 2..pos + 2 + len].to_vec());
            pos += 2 + len;
        }
        assert_eq!(pos, bytes.len(), "no trailing bytes");
        (bytes[4..36].to_vec(), payloads)
    }

    // A scripted in-process service: the channel answers the pause the way
    // share-minimal-v1 says the service must — reconstruct the signing input
    // from the pinned protected bytes and the envelope's claim, never from
    // client-supplied signing bytes. No models, no photographs, no
    // subprocess: the pause exchange itself, provable in CI.
    struct ScriptChannel {
        service: ProbeSigner,
        protected: Vec<u8>,
        envelope: std::sync::Mutex<Option<Vec<u8>>>,
        response: std::sync::Mutex<Option<Vec<u8>>>,
        challenge: Vec<u8>,
    }
    impl PauseChannel for ScriptChannel {
        fn send(&self, type_: u8, payload: &[u8]) -> Result<()> {
            assert_eq!(type_, FRAME_ENVELOPE, "the pause sends exactly the envelope");
            let (_ch, payloads) = parse_envelope(payload);
            let reconstructed = sig_structure(&self.protected, &payloads[0]);
            let signature = self
                .service
                .inner
                .sign(&reconstructed)
                .expect("service signs");
            *self.envelope.lock().unwrap() = Some(payload.to_vec());
            *self.response.lock().unwrap() = Some(signature);
            Ok(())
        }
        fn receive(&self, expect: u8) -> Result<Vec<u8>> {
            assert_eq!(expect, FRAME_SIGNATURE);
            self.response.lock().unwrap().take().ok_or("no response scripted")
        }
    }

    #[test]
    fn memory_channel_pause_signs_a_verifying_photo() {
        // The script channel borrows inside memory_pause's scope; restructure:
        // run the whole flow in one scope here instead.
        let (_s, _store, tbs, _der, _cap) = probe_sign_full();
        let mut cbor = Cbor { bytes: &tbs, pos: 0 };
        cbor.head().expect("array");
        cbor.text();
        let protected = cbor.bytes().expect("protected");
        let challenge = vec![0x11; 32];
        let channel = ScriptChannel {
            service: ProbeSigner::new(),
            protected: protected.to_vec(),
            envelope: std::sync::Mutex::new(None),
            response: std::sync::Mutex::new(None),
            challenge: challenge.clone(),
        };
        let signer = PausingSigner {
            chain: ProbeSigner::new().certs().unwrap(),
            challenge: challenge.clone(),
            channel: &channel,
        };
        let (signed, _store) = sign(&fixture(), &"1".repeat(61), &digest(b"test"), &signer).unwrap();

        // 1. The signature verifies end to end — reconstruction, signing and
        //    embedding agree cryptographically.
        assert_eq!(check(&signed).unwrap()["status"], "unlisted");

        // 2. The envelope the pause emitted is well-formed MCS1: magic, the
        //    exact challenge passed in, sha256 of the leaf cert, count 5,
        //    claim plus five payloads, nothing trailing.
        let envelope = channel.envelope.lock().unwrap().clone().expect("pause fired");
        assert_eq!(&envelope[..4], b"MCS1");
        assert_eq!(&envelope[4..36], challenge.as_slice());
        let leaf = &ProbeSigner::new().certs().unwrap()[0];
        assert_eq!(&envelope[36..68], Sha256::digest(leaf).as_slice());
        assert_eq!(envelope[68], 5);
        let (_ch, payloads) = parse_envelope(&envelope);
        assert_eq!(payloads.len(), 6);

        // 3. The pause never leaks what it must not: the photograph's bytes
        //    are nowhere in the envelope.
        let photo = fixture();
        assert!(
            !envelope.windows(photo.len()).any(|w| w == photo.as_slice()),
            "the envelope carries no photograph bytes"
        );
    }

    #[test]
    fn memory_channel_pause_rejects_a_wrongly_typed_answer() {
        struct WrongType;
        impl PauseChannel for WrongType {
            fn send(&self, _t: u8, _p: &[u8]) -> Result<()> {
                Ok(())
            }
            fn receive(&self, _e: u8) -> Result<Vec<u8>> {
                Err("input")
            }
        }
        let signer = PausingSigner {
            chain: ProbeSigner::new().certs().unwrap(),
            challenge: vec![0x11; 32],
            channel: &WrongType,
        };
        assert!(sign(&fixture(), &"1".repeat(61), &digest(b"test"), &signer).is_err());
    }

    // Unit tests inside a binary get no CARGO_BIN_EXE; resolve the release
    // binary built alongside, honouring a custom target dir — the CI lane
    // sets CARGO_TARGET_DIR and the path must follow it.
    fn helper_exe() -> String {
        std::env::var("CARGO_TARGET_DIR")
            .map(|d| format!("{d}/release/manorama-credentials"))
            .unwrap_or_else(|_| {
                concat!(env!("CARGO_MANIFEST_DIR"), "/target/release/manorama-credentials").to_owned()
            })
    }

    #[test]
    fn sign_command_error_paths_are_framed() {
        // No models, no photo needed: malformed input must come back as one
        // output frame carrying the error — never a bare exit, never stdout
        // noise that would corrupt the frame stream.
        let exe = helper_exe();
        if !Path::new(&exe).exists() {
            eprintln!("helper binary unavailable — skipping");
            return;
        }
        let mut child = std::process::Command::new(exe)
            .args(["sign", "/nonexistent-models"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("helper spawns");
        let mut cin = child.stdin.take().unwrap();
        let mut cout = child.stdout.take().unwrap();
        let params = json!({"challenge": "11".repeat(32), "chain": ["anVuaw=="]});
        write_frame(&mut cin, FRAME_PARAMS, params.to_string().as_bytes()).unwrap();
        write_frame(&mut cin, FRAME_PHOTO, b"not a jpeg").unwrap();
        let output = read_frame(&mut cout, FRAME_OUTPUT).expect("output frame arrives");
        let report: Value = serde_json::from_slice(&output).unwrap();
        // Models load before the photo is inspected — resource ordering,
        // honestly pinned: the point here is the framing, not which error.
        assert_eq!(report["error"], "models");
        // The frame stream ends there: no trailing bytes corrupting the protocol.
        let mut rest = Vec::new();
        cout.read_to_end(&mut rest).unwrap();
        assert!(rest.is_empty(), "nothing follows the output frame");
        child.wait().unwrap();
    }

    #[test]
    fn sign_command_non_ascii_challenge_errors_without_panicking() {
        // "€a" is four bytes in UTF-8 — even length, so it passes the
        // odd-length check, and byte slicing into it straddles the
        // character boundary: the regression this pins is a panic in
        // hex_decode, not a bad-encoding rejection.
        let exe = helper_exe();
        if !Path::new(&exe).exists() {
            eprintln!("helper binary unavailable — skipping");
            return;
        }
        let mut child = std::process::Command::new(exe)
            .args(["sign", "/nonexistent-models"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("helper spawns");
        let mut cin = child.stdin.take().unwrap();
        let mut cout = child.stdout.take().unwrap();
        let params = json!({"challenge": "€a", "chain": ["anVuaw=="]});
        write_frame(&mut cin, FRAME_PARAMS, params.to_string().as_bytes()).unwrap();
        write_frame(&mut cin, FRAME_PHOTO, b"not a jpeg").unwrap();
        let output = read_frame(&mut cout, FRAME_OUTPUT).expect("output frame arrives");
        let report: Value = serde_json::from_slice(&output).unwrap();
        assert_eq!(report["error"], "input", "framed rejection, never a panic");
        let status = child.wait().unwrap();
        assert!(status.success(), "the helper exits cleanly after the framed error");
    }

    #[test]
    fn sign_command_completes_the_pause_loop_with_a_real_signature() {
        // Ground truth: probe-sign in process, parse the witnessed tbs for
        // its protected header bytes. Same chain throughout.
        let (_s, _store, tbs, _der, _cap) = probe_sign_full();
        let mut cbor = Cbor { bytes: &tbs, pos: 0 };
        cbor.head().expect("array");
        cbor.text();
        let protected = cbor.bytes().expect("protected");

        // Spawn the real helper binary at the sign command.
        // Unit tests inside a binary get no CARGO_BIN_EXE; resolve the
        // release binary built alongside, honouring a custom target dir —
        // the CI lane sets CARGO_TARGET_DIR and the path must follow it.
        let exe = helper_exe();
        let models = std::env::var("MANORAMA_TEST_MODELS")
            .unwrap_or_else(|_| "/Users/home/DEV/tools/c2pa-viewer/spikes/trustmark/models".into());
        if !Path::new(&models).exists() {
            // Skipping is a convenience for checkouts without the models.
            // CI downloads them and sets MANORAMA_E2E_REQUIRED precisely so
            // that a silent skip there is a failure instead — an untested
            // pause loop must never look green.
            assert!(
                std::env::var("MANORAMA_E2E_REQUIRED").is_err(),
                "models unavailable but the end-to-end pause test is required"
            );
            eprintln!("models unavailable — skipping end-to-end");
            return;
        }
        let photo = synthesized_photo();
        let mut child = std::process::Command::new(exe)
            .args(["sign", &models])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("helper spawns");
        let mut cin = child.stdin.take().unwrap();
        let mut cout = child.stdout.take().unwrap();

        // Host writes: params frame (probe chain, fixed test challenge),
        // then the photo frame.
        let challenge = "11".repeat(32);
        let chain: Vec<String> = ProbeSigner::new()
            .certs()
            .unwrap()
            .iter()
            .map(|c| STANDARD.encode(c))
            .collect();
        let params = json!({"challenge": challenge, "chain": chain});
        write_frame(&mut cin, FRAME_PARAMS, params.to_string().as_bytes()).unwrap();
        write_frame(&mut cin, FRAME_PHOTO, &photo).unwrap();

        // The pause: read the envelope frame.
        let envelope = read_frame(&mut cout, FRAME_ENVELOPE).expect("envelope frame");
        let (_ch, payloads) = parse_envelope(&envelope);
        assert_eq!(payloads.len(), 6, "claim plus five assertions");

        // The service side, in miniature: reconstruct the signing input from
        // the pinned protected bytes and the envelope's claim — never from
        // client-supplied signing bytes — and sign it.
        let claim = &payloads[0];
        let reconstructed = sig_structure(&protected, claim);
        let service = ProbeSigner::new();
        let signature = service.inner.sign(&reconstructed).expect("service signs");
        write_frame(&mut cin, FRAME_SIGNATURE, &signature).unwrap();

        // The loop completes: exactly one output frame, no error, and the
        // signed jpeg verifies — the cryptographic proof that reconstruction,
        // signature and embedding agree.
        let output = read_frame(&mut cout, FRAME_OUTPUT).expect("output frame");
        let report: Value = serde_json::from_slice(&output).expect("output json");
        assert!(report.get("error").is_none(), "no error in output: {report}");
        let signed = STANDARD.decode(report["jpeg"].as_str().unwrap()).unwrap();
        let verdict = check(&signed).unwrap();
        assert_eq!(verdict["status"], "unlisted", "signature valid, signer unlisted");
        child.wait().unwrap();
    }

    #[test]
    fn handoff_der_signatures_are_converted_to_p1363_in_the_embedded_store() {
        let (_signed, store, _tbs, der) = probe_sign();

        // 1. What the signer produced is genuinely DER: an ASN.1 SEQUENCE of
        //    two integers, 68-72 bytes for P-256 — the KMS response shape.
        assert_eq!(der[0], 0x30, "DER signatures open with a SEQUENCE tag");
        assert!(
            (68..=72).contains(&der.len()),
            "P-256 DER signatures span 68-72 bytes, got {}",
            der.len()
        );

        // 2. Parse the c2pa.signature box's COSE_Sign1 properly and read the
        //    embedded signature length directly: fixed-width P1363 is
        //    exactly 64 bytes for P-256. The box sits inside the manifest
        //    superbox as a cbor box following the c2pa.signature label.
        let label_pos = store
            .windows(14)
            .position(|w| w == b"c2pa.signature")
            .expect("signature box present");
        let after_label = &store[label_pos..];
        let cbor_type = after_label
            .windows(4)
            .position(|w| w == b"cbor")
            .expect("cbor box follows the signature label");
        // Box header is length(4) + type(4); content follows the type field.
        let content_start = label_pos + cbor_type + 4;
        let mut cose = Cbor {
            bytes: &store[content_start..],
            pos: 0,
        };
        // Optional COSE_Sign1 tag (major 6), then array(4).
        let (mut major, mut len) = cose.head().expect("cose head");
        if major == 6 {
            let head = cose.head().expect("array after tag");
            major = head.0;
            len = head.1;
        }
        assert_eq!((major, len), (4, 4), "Cose_Sign1 is a 4-array");
        cose.skip().expect("protected header skipped"); // protected bstr
        cose.skip().expect("unprotected header skipped"); // unprotected map
        cose.skip().expect("detached payload skipped"); // payload (nil)
        let signature = cose.bytes().expect("signature byte string");
        assert_eq!(
            signature.len(),
            64,
            "the embedded signature is fixed-width P1363, not DER (which would span 68-72)"
        );
    }
}