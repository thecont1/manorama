//! V1: canonical UTF-8 JSON, ASCII field names in byte order. Only typed
//! integers and strings; re-encoding must reproduce the exact stored bytes.
//! No signing command is exported to the webview.
use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

const DOMAIN: &[u8] = b"manorama.library-lock.v1/record\0";
pub(super) const MAX_SAFE: u64 = 9_007_199_254_740_991;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Kdf {
    pub(super) alg: String,
    pub(super) dk_len: u64,
    pub(super) hash: String,
    pub(super) iterations: u64,
    pub(super) normalization: String,
    pub(super) salt: String,
    pub(super) version: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Body {
    pub(super) account: String,
    pub(super) backend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) blocked: Option<Vec<String>>,
    pub(super) device: String,
    pub(super) digest: String,
    pub(super) exp: u64,
    pub(super) failed_attempts: u64,
    pub(super) fingerprint: String,
    pub(super) highest_iat: u64,
    pub(super) iat: u64,
    pub(super) kdf: Kdf,
    pub(super) next_attempt_at: u64,
    pub(super) observed_at: u64,
    pub(super) origin: String,
    pub(super) password_generation: u64,
    pub(super) snapshot_generation: u64,
    pub(super) state: String,
    pub(super) trusted_at: u64,
    pub(super) verifier: String,
    pub(super) version: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Record {
    pub(super) body: Body,
    pub(super) tag: String,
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

pub(super) fn binary(value: &str, size: usize) -> bool {
    STANDARD
        .decode(value)
        .is_ok_and(|v| v.len() == size && STANDARD.encode(v) == value)
}

fn valid_blocked(blocked: &Option<Vec<String>>) -> bool {
    let Some(values) = blocked else {
        return true;
    };
    if values.len() == 1 && values[0] == "*" {
        return true;
    }
    if values.is_empty() || values.len() > 24 {
        return false;
    }
    let mut previous: Option<&str> = None;
    values.iter().all(|value| {
        let valid = value.len() == 32
            && value
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c));
        // `map_or` rather than `is_none_or` — the crate's declared minimum is
        // Rust 1.77.2, and the shorter spelling only stabilised in 1.82.
        let ordered = previous.map_or(true, |before| before < value.as_str());
        previous = Some(value.as_str());
        valid && ordered
    })
}

pub(super) fn authenticated(raw: &[u8], key: &[u8]) -> Option<Body> {
    if raw.len() > 2400 {
        return None;
    }
    let record: Record = serde_json::from_slice(raw).ok()?;
    if serde_json::to_vec(&record).ok()? != raw {
        return None;
    }
    let b = record.body;
    mac(&b, key)?
        .verify_slice(&STANDARD.decode(&record.tag).ok()?)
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
        || !binary(&record.tag, 32)
        || !valid_blocked(&b.blocked)
        || b.account.trim().is_empty()
        || b.device.trim().is_empty()
        || !matches!(b.state.as_str(), "active" | "revoked")
        || b.origin != "https://manorama.xyz"
        || b.highest_iat != b.iat
        || b.iat >= b.exp
        || b.iat > b.trusted_at
        || !(b.exp <= b.iat.saturating_add(604800)
            || b.exp
                == b.trusted_at
                    .checked_add(2592000)
                    .filter(|exp| *exp <= MAX_SAFE)
                    .unwrap_or(MAX_SAFE))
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

/// The content-addressed slot name a record publishes under: the account
/// hash plus the hash of the exact canonical bytes. Same inputs, same slot.
pub(super) fn slot_name(account: &str, raw: &[u8]) -> String {
    use sha2::Digest;
    format!(
        "account-{:x}-{:x}",
        Sha256::digest(account.as_bytes()),
        Sha256::digest(raw)
    )
}

/// The base64 HMAC tag authenticating `body` under the record domain.
pub(super) fn tag_for(body: &Body, key: &[u8]) -> Option<String> {
    Some(STANDARD.encode(mac(body, key)?.finalize().into_bytes()))
}

/// Canonical `{"body":…,"tag":…}` bytes in the exact v1 layout.
pub(super) fn encode(body: &Body, tag: &str) -> Option<Vec<u8>> {
    serde_json::to_vec(&Record {
        body: body.clone(),
        tag: tag.into(),
    })
    .ok()
}

/// `authenticated` plus the binding checks: this backend, this device and
/// the slot the bytes actually hash to. Returns the body on success.
pub(super) fn authenticated_active(
    raw: &[u8],
    key: &[u8],
    backend: &str,
    device: &str,
    slot: &str,
) -> Option<Body> {
    let body = authenticated(raw, key)?;
    (body.backend == backend && body.device == device && slot_name(&body.account, raw) == slot)
        .then_some(body)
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
    authenticated_active(raw, key, backend, device, slot).is_some()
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

    #[test]
    fn blocked_list_validation_is_canonical_and_bounded() {
        let raw = include_str!("../tests/library-record-v1.json").trim();
        let key = [7; 32];
        let mut record: Record = serde_json::from_str(raw).unwrap();
        let encode = |record: &Record| serde_json::to_vec(record).unwrap();
        let seal = |record: &mut Record| {
            record.tag = STANDARD.encode(mac(&record.body, &key).unwrap().finalize().into_bytes());
        };

        record.body.blocked = Some(vec!["0".repeat(32), "f".repeat(32)]);
        seal(&mut record);
        assert!(authenticated(&encode(&record), &key).is_some());

        for values in [
            vec!["0".repeat(32), "0".repeat(32)],
            vec!["f".repeat(32), "0".repeat(32)],
            vec!["A".repeat(32)],
            vec!["0".repeat(31)],
            (0..25).map(|i| format!("{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}{i:02x}")).collect::<Vec<_>>(),
            vec!["*".into(), "0".repeat(32)],
            vec![],
        ] {
            let mut invalid: Record = serde_json::from_str(raw).unwrap();
            invalid.body.blocked = Some(values);
            seal(&mut invalid);
            assert!(authenticated(&encode(&invalid), &key).is_none());
        }

        let mut wildcard: Record = serde_json::from_str(raw).unwrap();
        wildcard.body.blocked = Some(vec!["*".into()]);
        seal(&mut wildcard);
        assert!(authenticated(&encode(&wildcard), &key).is_some());
    }
}
