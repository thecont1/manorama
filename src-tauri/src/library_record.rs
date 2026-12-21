//! V1: canonical UTF-8 JSON, ASCII field names in byte order. Only typed
//! integers and strings; re-encoding must reproduce the exact stored bytes.
//! No signing command is exported to the webview.
use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

const DOMAIN: &[u8] = b"manorama.library-lock.v1/record\0";
const MAX_SAFE: u64 = 9_007_199_254_740_991;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Kdf {
    alg: String,
    dk_len: u64,
    hash: String,
    iterations: u64,
    normalization: String,
    salt: String,
    version: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Body {
    account: String,
    backend: String,
    device: String,
    digest: String,
    exp: u64,
    failed_attempts: u64,
    fingerprint: String,
    highest_iat: u64,
    iat: u64,
    kdf: Kdf,
    next_attempt_at: u64,
    observed_at: u64,
    origin: String,
    password_generation: u64,
    snapshot_generation: u64,
    state: String,
    trusted_at: u64,
    verifier: String,
    version: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    body: Body,
    tag: String,
}

fn mac(body: &Body, key: &[u8]) -> Option<Hmac<Sha256>> {
    if key.len() != 32 {
        return None;
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(key).ok()?;
    mac.update(DOMAIN);
    mac.update(&serde_json::to_vec(body).ok()?);
    Some(mac)
}

fn binary(value: &str, size: usize) -> bool {
    STANDARD
        .decode(value)
        .is_ok_and(|v| v.len() == size && STANDARD.encode(v) == value)
}

fn authenticated(raw: &[u8], key: &[u8]) -> Option<Body> {
    if raw.len() > 2400 {
        return None;
    }
    let record: Record = serde_json::from_slice(raw).ok()?;
    if serde_json::to_vec(&record).ok()? != raw {
        return None;
    }
    let b = record.body;
    mac(&b, key)?
        .verify_slice(&STANDARD.decode(record.tag).ok()?)
        .ok()?;
    let k = &b.kdf;
    if b.version != 1
        || k.version != 1
        || k.alg != "PBKDF2"
        || k.hash != "SHA-256"
        || k.normalization != "NFKC"
        || k.iterations != 600000
        || k.dk_len != 32
        || !binary(&k.salt, 16)
        || !binary(&b.verifier, 32)
        || !binary(&b.digest, 32)
        || !binary(&b.fingerprint, 32)
        || b.account.trim().is_empty()
        || b.device.trim().is_empty()
        || !matches!(b.state.as_str(), "active" | "revoked")
        || b.origin != "https://manorama.xyz"
        || b.highest_iat != b.iat
        || b.iat >= b.exp
        || b.exp - b.iat > 604800
        || b.iat > b.trusted_at
        || b.trusted_at > b.observed_at
        || b.password_generation == 0
        || b.snapshot_generation == 0
        || [
            b.exp,
            b.observed_at,
            b.failed_attempts,
            b.next_attempt_at,
            b.password_generation,
            b.snapshot_generation,
        ]
        .iter()
        .any(|n| *n > MAX_SAFE)
    {
        return None;
    }
    Some(b)
}

// The protected pointer pins the entire signed record, including its
// generation. No identifier from an unauthenticated file is a key name.
pub(super) fn matches_active(
    raw: &[u8],
    key: &[u8],
    backend: &str,
    device: &str,
    slot: &str,
) -> bool {
    use sha2::Digest;
    let Some(body) = authenticated(raw, key) else {
        return false;
    };
    let expected = format!(
        "account-{:x}-{:x}",
        Sha256::digest(body.account.as_bytes()),
        Sha256::digest(raw)
    );
    body.backend == backend && body.device == device && expected == slot
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn isolated_fixture(key: &[u8], device: &str) -> (String, Vec<u8>) {
    use sha2::Digest;
    let mut record: Record =
        serde_json::from_str(include_str!("../tests/library-record-v1.json")).unwrap();
    record.body.device = device.into();
    record.body.backend = "sync-secret-service".into();
    record.tag = STANDARD.encode(mac(&record.body, key).unwrap().finalize().into_bytes());
    let raw = serde_json::to_vec(&record).unwrap();
    let slot = format!(
        "account-{:x}-{:x}",
        Sha256::digest(record.body.account.as_bytes()),
        Sha256::digest(&raw)
    );
    (slot, raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn canonical_fixture_rejects_every_field_change() {
        let raw = include_str!("../tests/library-record-v1.json").trim();
        let key = [7; 32];
        assert!(authenticated(raw.as_bytes(), &key).is_some());
        assert!(authenticated(raw.as_bytes(), &[8; 32]).is_none());
        assert!(authenticated(
            raw.replace("\"version\":1", "\"version\":1,\"version\":1")
                .as_bytes(),
            &key
        )
        .is_none());
        for i in 0..raw.len() {
            let mut changed = raw.as_bytes().to_vec();
            changed[i] ^= 1;
            assert!(
                authenticated(&changed, &key).is_none(),
                "accepted change at {i}"
            );
        }
        let mut invalid: Record = serde_json::from_str(raw).unwrap();
        invalid.body.kdf.iterations = 1;
        invalid.tag = STANDARD.encode(mac(&invalid.body, &key).unwrap().finalize().into_bytes());
        assert!(authenticated(&serde_json::to_vec(&invalid).unwrap(), &key).is_none());
    }
}
