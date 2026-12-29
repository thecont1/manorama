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
    io::{self, Cursor, Read},
    path::Path,
};
use trustmark::{Trustmark, Variant, Version};
use uuid::Uuid;

type Result<T> = std::result::Result<T, &'static str>;
const MIME: &str = "image/jpeg";
const LIMIT: u64 = 128 * 1024 * 1024;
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
    let mut pos = 2;
    let mut rgb = false;
    let mut profile = None;
    while bytes.get(pos) == Some(&255) {
        let code = *bytes.get(pos + 1).ok_or("unreadable")?;
        if code == 218 || code == 217 {
            break;
        }
        let len = bytes.get(pos + 2..pos + 4).ok_or("unreadable")?;
        let end = pos + 2 + u16::from_be_bytes([len[0], len[1]]) as usize;
        let seg = bytes.get(pos + 4..end).ok_or("unreadable")?;
        if matches!(code, 192 | 194) {
            rgb = seg.first() == Some(&8) && seg.get(5) == Some(&3)
        }
        gps |= contains(seg, b"GPSLatitude") || contains(seg, b"GPSLongitude");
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
        pos = end;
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
fn run() -> Result<Value> {
    let mut data = Vec::new();
    io::stdin()
        .take(LIMIT + 1)
        .read_to_end(&mut data)
        .map_err(|_| "input")?;
    if data.len() as u64 > LIMIT {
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
}
