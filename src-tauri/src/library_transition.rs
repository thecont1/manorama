//! Authenticated record transitions over the protected library-lock store.
//!
//! `transition` serializes every mutation behind one process-wide boundary
//! and publishes through a durable pending intent: the new content-addressed
//! slot is staged and re-read, an authenticated pending record binds the old
//! and new slots under a separate HMAC domain, the active pointer is
//! published only after the intent verifies, and the intent is removed only
//! after the publish verifies. `recover_pending` finishes or refuses an
//! interrupted intent, including the one authenticated reactivation path.
//!
//! Enrollment uses the same boundary but writes its authenticated intent
//! before staging, so a crash before the record exists can be cleaned up
//! without ever having granted access. The pre-release pending schema
//! deliberately moved to version 2 to authenticate an enroll/update kind;
//! nothing has shipped, so there is no compatibility path for the older
//! update-only bytes.
//!
//! Nothing here is reachable from the renderer — mutation IPC waits for the
//! authorized lifecycle, so these functions have no command wrapper yet.

use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::sync::{Mutex, MutexGuard};

use crate::library_record;

const ACTIVE: &str = "active";
const PENDING: &str = "pending";
const SERVICE: &str = "manorama.library-lock.v1";
const PENDING_DOMAIN: &[u8] = b"manorama.library-lock.v1/pending\0";
const PENDING_MAX: usize = 1200;
const SLOT_LEN: usize = 137;

/// What one password verification may be used for. The verifier is shared
/// by design, but only a Library attempt may satisfy the expiring offline
/// grant; Hidden-gallery reauthentication remains valid after that grant
/// expires or is revoked and can never itself reactivate it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum AttemptPurpose {
    Library,
    Hidden,
}

/// A newly verified session binding. The existing authenticated record is
/// still the account binding; carrying the account here lets the native core
/// refuse cross-account proof rather than trusting the caller's comparison.
#[derive(Clone)]
pub struct SessionRebinding {
    pub account: String,
    pub fingerprint: String,
    pub iat: u64,
    pub exp: u64,
}

/// Authenticated password rotation. The candidate proves possession of the
/// old verifier in the same atomic transition that installs the new KDF,
/// verifier and snapshot digest; a wrong candidate is an ordinary persistent
/// failure and rotates nothing.
#[derive(Clone)]
pub struct PasswordRotation {
    pub session: SessionRebinding,
    pub candidate: [u8; 32],
    pub kdf: EnrollmentKdf,
    pub verifier: String,
    pub digest: String,
}

/// Password-confirmed refresh of the encrypted snapshot digest. The same
/// password verifier and KDF stay in place; only the snapshot generation,
/// digest, session binding and mutation-protection state move.
#[derive(Clone)]
pub struct SnapshotRefresh {
    pub session: SessionRebinding,
    pub candidate: [u8; 32],
    pub digest: String,
}

/// Forgotten-password reset after fresh online proof for the same account.
/// The session binding is carried into the same transaction so the reset
/// cannot be replayed against an older issuance. The record's active or
/// revoked state is preserved exactly.
#[derive(Clone)]
pub struct PasswordReset {
    pub session: SessionRebinding,
    pub kdf: EnrollmentKdf,
    pub verifier: String,
    pub digest: String,
}

/// The mutation a caller asks the record to undergo.
pub enum Change {
    /// A password-verification attempt. `candidate` is the derived 32-byte
    /// verifier candidate; it is compared against the stored verifier in
    /// constant time and never persisted.
    Attempt {
        candidate: [u8; 32],
        purpose: AttemptPurpose,
    },
    /// Replace the session binding for the same account while the grant is
    /// active. This is the approved fresh-sign-in exception and moves the
    /// absolute expiry only because the server proved a new token.
    RebindSession(SessionRebinding),
    /// Explicitly re-enable offline access after revocation using a newly
    /// verified same-account session. Hidden verification alone can never
    /// perform this transition.
    Reactivate(SessionRebinding),
    /// Rotate password verifier and encrypted snapshot material while
    /// installing the fresh server-verified session binding atomically.
    RotatePassword(PasswordRotation),
    /// Reset a forgotten password after fresh online proof, preserving the
    /// record's active/revoked state.
    ResetPassword(PasswordReset),
    /// Replace rebuilt snapshot evidence after password confirmation while
    /// preserving the password verifier and KDF exactly.
    RefreshSnapshot(SnapshotRefresh),
    /// Revoke the offline grant. Commits even after expiry or clock
    /// rollback; preserves the verifier and the failure counters.
    Revoke,
    /// Add one stable-gallery-id hash to the authenticated mutation block
    /// list. The transition is additive only and preserves every other
    /// authenticated fact, including active/revoked state.
    BlockGallery(String),
}

/// The fixed v1 password-KDF parameters carried by enrollment proof
/// material. They are inputs only so the proof can be checked as presented;
/// enrollment accepts exactly the authenticated v1 parameters and never
/// treats them as configurable.
#[derive(Clone)]
pub struct EnrollmentKdf {
    pub alg: String,
    pub dk_len: u64,
    pub hash: String,
    pub iterations: u64,
    pub normalization: String,
    pub salt: String,
    pub version: u64,
}

/// The validated proof material needed for the initial v1 record. This is
/// deliberately only account/proof data: backend, device, lifecycle state,
/// counters, generations and the trusted/observed timestamps are supplied by
/// native code, never by the caller. `iat` and `exp` are part of the proof;
/// the transaction's separate `now` becomes both native timestamps.
#[derive(Clone)]
pub struct EnrollmentProof {
    pub account: String,
    pub origin: String,
    pub fingerprint: String,
    pub iat: u64,
    pub exp: u64,
    pub kdf: EnrollmentKdf,
    pub verifier: String,
    pub digest: String,
}

/// What a committed transition leaves behind. `slot` is the
/// content-addressed revision the active pointer now names — the slot name
/// embeds the record hash, so it is the revision. `accepted` reports the
/// verifier result for an attempt and is always true for a committed
/// revocation. No secrets cross this boundary.
#[derive(Debug, PartialEq, Serialize)]
pub struct Outcome {
    pub slot: String,
    pub accepted: bool,
}

/// What a committed enrollment leaves behind. There is no verifier result:
/// enrollment writes the initial record but does not authenticate a password
/// attempt.
#[derive(Debug, PartialEq, Serialize)]
pub struct EnrollmentOutcome {
    pub slot: String,
}

/// Strict failures. No variant carries record contents or key material.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockError {
    /// The secure store refused a read or write.
    Unavailable,
    /// A required credential or record is confirmed absent.
    Absent,
    /// Stored bytes fail authentication, canonical form or binding.
    Corrupt,
    /// The active pointer does not name `expected_slot`.
    Stale,
    /// An unfinished transaction occupies the pending slot; run
    /// `recover_pending` before retrying.
    Pending,
    /// A transition precondition failed: state, clock or rate limit.
    Invalid,
    /// Recovery found a pending intent it must not roll forward.
    Repair,
    /// Checked arithmetic left the safe-integer range.
    Overflow,
}

/// The serialized native storage boundary. Reads distinguish confirmed
/// absence from refusal; writes are durable on return. Implementations must
/// not mint, migrate or delete credentials outside the names they are given.
pub trait LockStore {
    /// The 32-byte device MAC key, read fresh from the native store.
    fn mac_key(&self) -> Result<[u8; 32], LockError>;
    /// Persist a minted 32-byte device MAC key in the native store. This is
    /// never a memory or file fallback; the transaction core reads the value
    /// back and refuses the enrollment unless the bytes round-trip exactly.
    fn write_mac_key(&self, key: &[u8; 32]) -> Result<(), LockError>;
    /// The stable device identifier records must be bound to.
    fn device_id(&self) -> Result<String, LockError>;
    /// The backend name this build reports.
    fn backend(&self) -> &str;
    /// Slot bytes; `Ok(None)` only on confirmed absence.
    fn read_slot(&self, slot: &str) -> Result<Option<Vec<u8>>, LockError>;
    /// Persist slot bytes; durable before returning.
    fn write_slot(&self, slot: &str, bytes: &[u8]) -> Result<(), LockError>;
    /// Remove a slot; removing an absent slot succeeds.
    fn delete_slot(&self, slot: &str) -> Result<(), LockError>;
}

/// One process-wide boundary: every transition and recovery serializes
/// here, so a pending intent can never be observed half-written by a
/// sibling call.
static SERIAL: Mutex<()> = Mutex::new(());

fn serial() -> MutexGuard<'static, ()> {
    // A poisoned guard means an earlier call panicked mid-write; the store,
    // not the mutex, is the source of truth, so recovery must still run.
    SERIAL.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum PendingKind {
    Enroll,
    Update,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PendingBody {
    // Declaration order is part of the canonical byte format. It is also
    // alphabetical, matching the Swift encoder's sorted-key output exactly.
    kind: PendingKind,
    new_slot: String,
    old_slot: String,
    version: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pending {
    body: PendingBody,
    tag: String,
}

fn pending_mac(body: &PendingBody, key: &[u8]) -> Option<Hmac<Sha256>> {
    if key.len() != 32 {
        return None;
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(key).ok()?;
    mac.update(PENDING_DOMAIN);
    mac.update(&serde_json::to_vec(body).ok()?);
    Some(mac)
}

/// `account-<64 lowercase hex>-<64 lowercase hex>` — the only shape a slot
/// name may take, whether it arrives as a pointer or inside a pending
/// intent.
pub(crate) fn slot_name_ok(slot: &str) -> bool {
    let b = slot.as_bytes();
    let hex = |range: &[u8]| {
        range
            .iter()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c))
    };
    b.len() == SLOT_LEN
        && b.starts_with(b"account-")
        && hex(&b[8..72])
        && b[72] == b'-'
        && hex(&b[73..])
}

pub(crate) fn pointer_slot(raw: &[u8]) -> Result<String, LockError> {
    let text = std::str::from_utf8(raw).map_err(|_| LockError::Corrupt)?;
    if !slot_name_ok(text) {
        return Err(LockError::Corrupt);
    }
    Ok(text.to_string())
}

/// Decode and authenticate a pending intent. Any failure is `Corrupt` and
/// the intent is left in place — a half-trusted intent is a repair state,
/// never something to guess at.
fn decode_pending(raw: &[u8], key: &[u8]) -> Result<PendingBody, LockError> {
    if raw.len() > PENDING_MAX {
        return Err(LockError::Corrupt);
    }
    let pending: Pending = serde_json::from_slice(raw).map_err(|_| LockError::Corrupt)?;
    if serde_json::to_vec(&pending).map_err(|_| LockError::Corrupt)? != raw {
        return Err(LockError::Corrupt);
    }
    let tag = STANDARD
        .decode(&pending.tag)
        .map_err(|_| LockError::Corrupt)?;
    if tag.len() != 32 || STANDARD.encode(&tag) != pending.tag {
        return Err(LockError::Corrupt);
    }
    pending_mac(&pending.body, key)
        .ok_or(LockError::Corrupt)?
        .verify_slice(&tag)
        .map_err(|_| LockError::Corrupt)?;
    let body = &pending.body;
    if body.version != 2 || !slot_name_ok(&body.new_slot) {
        return Err(LockError::Corrupt);
    }
    match body.kind {
        // Enrollment has no old revision to retire. The empty old slot is
        // explicit canonical padding in the pre-release schema, authenticated
        // like every other byte rather than an optional encoding branch.
        PendingKind::Enroll => {
            if !body.old_slot.is_empty() {
                return Err(LockError::Corrupt);
            }
        }
        // Distinct valid slots bound to the same account — the first 73
        // bytes are `account-<64 lowercase hex>-`. A cross-account intent is
        // corrupt before anything publishes or retires on its word.
        PendingKind::Update => {
            if !slot_name_ok(&body.old_slot)
                || body.old_slot == body.new_slot
                || body.old_slot.get(..73) != body.new_slot.get(..73)
            {
                return Err(LockError::Corrupt);
            }
        }
    }
    Ok(body.clone())
}

fn encode_pending(
    kind: PendingKind,
    old_slot: &str,
    new_slot: &str,
    key: &[u8],
) -> Result<Vec<u8>, LockError> {
    let body = PendingBody {
        kind,
        new_slot: new_slot.into(),
        old_slot: old_slot.into(),
        version: 2,
    };
    let tag = STANDARD.encode(
        pending_mac(&body, key)
            .ok_or(LockError::Unavailable)?
            .finalize()
            .into_bytes(),
    );
    serde_json::to_vec(&Pending { body, tag }).map_err(|_| LockError::Unavailable)
}

/// Fixed-length constant-time equality for the 32-byte verifier candidate.
fn constant_time_eq(candidate: &[u8; 32], verifier: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= candidate[i] ^ verifier[i];
    }
    diff == 0
}

/// Write-once staging: an existing slot must already hold these exact
/// bytes — content addressing makes any other payload a collision, never
/// an overwrite.
fn stage(store: &impl LockStore, slot: &str, raw: &[u8]) -> Result<(), LockError> {
    match store.read_slot(slot)? {
        Some(existing) if existing == raw => Ok(()),
        Some(_) => Err(LockError::Corrupt),
        None => {
            store.write_slot(slot, raw)?;
            verify_slot(store, slot, raw)
        }
    }
}

fn verify_slot(store: &impl LockStore, slot: &str, expected: &[u8]) -> Result<(), LockError> {
    match store.read_slot(slot)? {
        Some(bytes) if bytes == expected => Ok(()),
        _ => Err(LockError::Unavailable),
    }
}

/// Finish a published transaction: retire the exact old slot the
/// authenticated intent names — never anything else — then clear the
/// intent. `active` must name `new` when this runs: a pointer that differs
/// means the publish never landed or something else moved it, and nothing
/// is retired. Both slots must be valid, distinct and bound to the same
/// account — the intent codec enforces the same shape, so a violation
/// here is a repair state, never a deletion. An absent old slot is a
/// retry of an interrupted retirement, not an error.
fn finish_publish(store: &impl LockStore, old: &str, new: &str) -> Result<(), LockError> {
    verify_slot(store, ACTIVE, new.as_bytes())?;
    if old == new || !slot_name_ok(old) || !slot_name_ok(new) || old.get(..73) != new.get(..73) {
        return Err(LockError::Repair);
    }
    if store.read_slot(old)?.is_some() {
        store.delete_slot(old)?;
    }
    if store.read_slot(old)?.is_some() {
        return Err(LockError::Unavailable);
    }
    store.delete_slot(PENDING)?;
    match store.read_slot(PENDING)? {
        None => Ok(()),
        Some(_) => Err(LockError::Unavailable),
    }
}

/// Finish a published enrollment. There is deliberately no old-slot step:
/// enrollment has no predecessor, and the only removal it may perform is the
/// authenticated pending intent itself.
fn finish_enrollment_publish(store: &impl LockStore, new: &str) -> Result<(), LockError> {
    verify_slot(store, ACTIVE, new.as_bytes())?;
    if !slot_name_ok(new) {
        return Err(LockError::Repair);
    }
    store.delete_slot(PENDING)?;
    match store.read_slot(PENDING)? {
        None => Ok(()),
        Some(_) => Err(LockError::Unavailable),
    }
}

fn valid_kdf(kdf: &EnrollmentKdf) -> bool {
    kdf.version == 1
        && kdf.alg == "PBKDF2"
        && kdf.hash == "SHA-256"
        && kdf.normalization == "NFKC"
        && kdf.iterations == 600000
        && kdf.dk_len == 32
        && library_record::binary(&kdf.salt, 16)
}

fn validate_password_material(
    kdf: &EnrollmentKdf,
    verifier: &str,
    digest: &str,
) -> Result<(), LockError> {
    if !valid_kdf(kdf)
        || !library_record::binary(verifier, 32)
        || !library_record::binary(digest, 32)
    {
        return Err(LockError::Invalid);
    }
    Ok(())
}

fn validate_session(session: &SessionRebinding, now: u64) -> Result<(), LockError> {
    if session.iat > library_record::MAX_SAFE
        || session.exp > library_record::MAX_SAFE
        || now > library_record::MAX_SAFE
    {
        return Err(LockError::Overflow);
    }
    if session.account.trim().is_empty()
        || !library_record::binary(&session.fingerprint, 32)
        || session.iat >= session.exp
    {
        return Err(LockError::Invalid);
    }
    let latest_exp = session.iat.checked_add(604800).ok_or(LockError::Overflow)?;
    if session.exp > latest_exp || now >= session.exp || session.iat > now {
        return Err(LockError::Invalid);
    }
    Ok(())
}

fn offline_expiry(trusted_at: u64) -> u64 {
    trusted_at.checked_add(2_592_000)
        .filter(|exp| *exp <= library_record::MAX_SAFE)
        .unwrap_or(library_record::MAX_SAFE)
}

fn apply_session(body: &mut library_record::Body, session: SessionRebinding, now: u64) {
    body.fingerprint = session.fingerprint;
    body.iat = session.iat;
    body.highest_iat = session.iat;
    body.trusted_at = now;
    body.exp = offline_expiry(now);
    body.observed_at = now;
}

fn apply_failed_attempt(
    body: &mut library_record::Body,
    old: &library_record::Body,
    now: u64,
) -> Result<(), LockError> {
    let count = old
        .failed_attempts
        .checked_add(1)
        .filter(|n| *n <= library_record::MAX_SAFE)
        .ok_or(LockError::Overflow)?;
    // min(2^count, 60) seconds, all in checked arithmetic.
    let delay = if count >= 6 { 60 } else { 1u64 << count };
    body.failed_attempts = count;
    body.next_attempt_at = now
        .checked_add(delay)
        .filter(|n| *n <= library_record::MAX_SAFE)
        .ok_or(LockError::Overflow)?;
    Ok(())
}

fn stored_verifier(body: &library_record::Body) -> Result<[u8; 32], LockError> {
    STANDARD
        .decode(&body.verifier)
        .ok()
        .and_then(|v| v.try_into().ok())
        .ok_or(LockError::Corrupt)
}

fn record_kdf(kdf: EnrollmentKdf) -> library_record::Kdf {
    library_record::Kdf {
        alg: kdf.alg,
        dk_len: kdf.dk_len,
        hash: kdf.hash,
        iterations: kdf.iterations,
        normalization: kdf.normalization,
        salt: kdf.salt,
        version: kdf.version,
    }
}

fn increment_generation(value: u64) -> Result<u64, LockError> {
    value
        .checked_add(1)
        .filter(|n| *n <= library_record::MAX_SAFE)
        .ok_or(LockError::Overflow)
}

/// Strictly validate proof material before any write — including the
/// possible device-key write — may occur. This mirrors the authenticated v1
/// record gate rather than broadening it: fixed KDF parameters, canonical
/// fixed-length base64, the production origin and the one-week online proof window.
fn validate_enrollment(proof: &EnrollmentProof, now: u64) -> Result<(), LockError> {
    validate_password_material(&proof.kdf, &proof.verifier, &proof.digest)?;
    validate_session(
        &SessionRebinding {
            account: proof.account.clone(),
            fingerprint: proof.fingerprint.clone(),
            iat: proof.iat,
            exp: proof.exp,
        },
        now,
    )?;
    if proof.account.trim().is_empty() || proof.origin != "https://manorama.xyz" {
        return Err(LockError::Invalid);
    }
    Ok(())
}

fn os_random_key() -> Result<[u8; 32], LockError> {
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|_| LockError::Unavailable)?;
    Ok(key)
}

/// Use the existing device MAC key, or mint exactly one while the store is
/// known to have neither an active pointer nor a pending transaction. The
/// write is durable only after a fresh read returns the identical 32 bytes;
/// there is no memory or file fallback.
fn enrollment_mac_key(
    store: &impl LockStore,
    random: impl FnOnce() -> Result<[u8; 32], LockError>,
) -> Result<[u8; 32], LockError> {
    match store.mac_key() {
        Ok(key) => Ok(key),
        Err(LockError::Absent) => {
            let minted = random()?;
            store.write_mac_key(&minted)?;
            if store.mac_key()? == minted {
                Ok(minted)
            } else {
                Err(LockError::Unavailable)
            }
        }
        Err(error) => Err(error),
    }
}

/// Commit the initial authenticated record. `now` is the native transaction
/// clock in seconds since the Unix epoch, not proof input: it becomes both
/// `trustedAt` and `observedAt`. Backend and device come from the store;
/// state, counters and generations are fixed by the core.
pub fn enroll(
    store: &impl LockStore,
    proof: EnrollmentProof,
    now: u64,
) -> Result<EnrollmentOutcome, LockError> {
    enroll_with_random(store, proof, now, os_random_key)
}

fn enroll_with_random(
    store: &impl LockStore,
    proof: EnrollmentProof,
    now: u64,
    random: impl FnOnce() -> Result<[u8; 32], LockError>,
) -> Result<EnrollmentOutcome, LockError> {
    let _guard = serial();
    validate_enrollment(&proof, now)?;

    // A pending transaction belongs to recovery. Any active pointer — even
    // malformed bytes — means enrollment is no longer the first write and
    // must refuse rather than replace or reinterpret it.
    if store.read_slot(PENDING)?.is_some() {
        return Err(LockError::Pending);
    }
    if store.read_slot(ACTIVE)?.is_some() {
        return Err(LockError::Invalid);
    }

    let device = store.device_id()?;
    if device.trim().is_empty() {
        return Err(LockError::Corrupt);
    }
    let backend = store.backend();

    let body = library_record::Body {
        account: proof.account,
        backend: backend.into(),
        blocked: None,
        device,
        digest: proof.digest,
        exp: offline_expiry(now),
        failed_attempts: 0,
        fingerprint: proof.fingerprint,
        highest_iat: proof.iat,
        iat: proof.iat,
        kdf: library_record::Kdf {
            alg: proof.kdf.alg,
            dk_len: proof.kdf.dk_len,
            hash: proof.kdf.hash,
            iterations: proof.kdf.iterations,
            normalization: proof.kdf.normalization,
            salt: proof.kdf.salt,
            version: proof.kdf.version,
        },
        next_attempt_at: 0,
        observed_at: now,
        origin: proof.origin,
        password_generation: 1,
        snapshot_generation: 1,
        state: "active".into(),
        trusted_at: now,
        verifier: proof.verifier,
        version: 1,
    };
    // Prove the key-independent canonical record shape before the first
    // write of any kind. The all-zero key never leaves memory and is not a
    // fallback: a real HMAC key is required below before staging. This catches
    // oversized or otherwise unencodable v1 records without minting a device
    // key for input that could never enroll.
    let validation_key = [0u8; 32];
    let validation_tag =
        library_record::tag_for(&body, &validation_key).ok_or(LockError::Unavailable)?;
    let validation_raw =
        library_record::encode(&body, &validation_tag).ok_or(LockError::Unavailable)?;
    if library_record::authenticated(&validation_raw, &validation_key).is_none() {
        return Err(LockError::Invalid);
    }

    let key = enrollment_mac_key(store, random)?;
    let account = body.account.clone();
    let tag = library_record::tag_for(&body, &key).ok_or(LockError::Unavailable)?;
    let raw = library_record::encode(&body, &tag).ok_or(LockError::Unavailable)?;
    // The generated bytes must pass the same authenticated() gate every
    // stored record passes before anything is staged — a self-check, not a
    // trust assumption.
    if library_record::authenticated(&raw, &key).is_none() {
        return Err(LockError::Corrupt);
    }
    let new_slot = library_record::slot_name(&account, &raw);

    // A valid enrollment can never leave its record behind without either
    // the active pointer or the pending intent: the intent is written first
    // and cleanup happens only after publish. Finding the content-addressed
    // record in an otherwise empty store is therefore not a retry case; it
    // is evidence of tampering or an externally removed pointer, so refuse.
    if store.read_slot(&new_slot)?.is_some() {
        return Err(LockError::Invalid);
    }

    // Enrollment writes the authenticated intent before the record. If the
    // stage never happens, recovery can prove no access was granted (no
    // active pointer, no staged record) and clear exactly this intent.
    let intent = encode_pending(PendingKind::Enroll, "", &new_slot, &key)?;
    store.write_slot(PENDING, &intent)?;
    verify_slot(store, PENDING, &intent)?;
    stage(store, &new_slot, &raw)?;
    store.write_slot(ACTIVE, new_slot.as_bytes())?;
    verify_slot(store, ACTIVE, new_slot.as_bytes())?;
    finish_enrollment_publish(store, &new_slot)?;
    Ok(EnrollmentOutcome { slot: new_slot })
}

fn valid_blocked_id_hash(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn add_blocked(blocked: &mut Option<Vec<String>>, id_hash: &str) -> bool {
    if blocked.as_deref().is_some_and(|values| {
        (values.len() == 1 && values[0] == "*") || values.iter().any(|value| value == id_hash)
    }) {
        return false;
    }
    let mut values = blocked.take().unwrap_or_default();
    if values.len() >= 24 {
        *blocked = Some(vec!["*".into()]);
        return true;
    }
    values.push(id_hash.into());
    values.sort();
    *blocked = Some(values);
    true
}

/// Commit one authenticated transition against the current record.
///
/// `expected_slot` is the caller's compare-and-swap revision: the active
/// pointer must name it exactly or the call fails `Stale` without writing.
/// `now` is seconds since the Unix epoch, supplied by the caller — the core
/// never reads a clock. Device, backend and the MAC key come from the store,
/// never from arguments.
pub fn transition(
    store: &impl LockStore,
    expected_slot: &str,
    change: Change,
    now: u64,
) -> Result<Outcome, LockError> {
    let _guard = serial();
    let key = store.mac_key()?;
    let device = store.device_id()?;
    let backend = store.backend();

    // An unfinished intent must be resolved before any new mutation.
    if store.read_slot(PENDING)?.is_some() {
        return Err(LockError::Pending);
    }
    let pointer = pointer_slot(&store.read_slot(ACTIVE)?.ok_or(LockError::Absent)?)?;
    if pointer != expected_slot {
        return Err(LockError::Stale);
    }
    let raw = store.read_slot(&pointer)?.ok_or(LockError::Corrupt)?;
    let old = library_record::authenticated_active(&raw, &key, backend, &device, &pointer)
        .ok_or(LockError::Corrupt)?;

    if now > library_record::MAX_SAFE {
        return Err(LockError::Overflow);
    }
    let mut new_body = old.clone();
    let mut accepted = true;
    match change {
        Change::Attempt { candidate, purpose } => {
            // Clock rollback and the persistent deadline apply to both
            // prompts. The expiring offline grant applies only to a Library
            // attempt: Hidden reauthentication is the same password but not
            // a way back into offline viewing after expiry or revocation.
            if now < old.observed_at || now < old.next_attempt_at {
                return Err(LockError::Invalid);
            }
            if purpose == AttemptPurpose::Library && (old.state != "active" || now >= old.exp) {
                return Err(LockError::Invalid);
            }
            let verifier = stored_verifier(&old)?;
            accepted = constant_time_eq(&candidate, &verifier);
            new_body.observed_at = now;
            if accepted {
                new_body.failed_attempts = 0;
                new_body.next_attempt_at = 0;
            } else {
                apply_failed_attempt(&mut new_body, &old, now)?;
            }
        }
        Change::RebindSession(session) => {
            // Fresh server proof may replace the binding of an active grant.
            // It never revives a revoked grant and never rewinds issuance or
            // the observed clock; throttling is irrelevant because this is
            // not a password attempt.
            if old.state != "active" || now < old.observed_at {
                return Err(LockError::Invalid);
            }
            validate_session(&session, now)?;
            if session.account != old.account || session.iat < old.highest_iat {
                return Err(LockError::Invalid);
            }
            apply_session(&mut new_body, session, now);
        }
        Change::Reactivate(session) => {
            // Explicit online reactivation is the one revoked -> active
            // transition. It requires fresh same-account proof in the same
            // transaction; Hidden verification has no path here.
            if old.state != "revoked" || now < old.observed_at {
                return Err(LockError::Invalid);
            }
            validate_session(&session, now)?;
            if session.account != old.account || session.iat < old.highest_iat {
                return Err(LockError::Invalid);
            }
            new_body.state = "active".into();
            apply_session(&mut new_body, session, now);
        }
        Change::RotatePassword(rotation) => {
            // Rotation is itself a password attempt, so rollback and the
            // persistent deadline apply. A wrong candidate only increments
            // the ordinary counter: no session binding, verifier, digest or
            // generation moves. A correct one installs the fresh online
            // binding and rotation atomically while preserving active or
            // revoked state exactly.
            if now < old.observed_at || now < old.next_attempt_at {
                return Err(LockError::Invalid);
            }
            validate_session(&rotation.session, now)?;
            if rotation.session.account != old.account || rotation.session.iat < old.highest_iat {
                return Err(LockError::Invalid);
            }
            validate_password_material(&rotation.kdf, &rotation.verifier, &rotation.digest)?;
            let verifier = stored_verifier(&old)?;
            accepted = constant_time_eq(&rotation.candidate, &verifier);
            new_body.observed_at = now;
            if accepted {
                apply_session(&mut new_body, rotation.session, now);
                new_body.failed_attempts = 0;
                new_body.next_attempt_at = 0;
                new_body.kdf = record_kdf(rotation.kdf);
                new_body.verifier = rotation.verifier;
                new_body.digest = rotation.digest;
                new_body.password_generation = increment_generation(old.password_generation)?;
                new_body.snapshot_generation = increment_generation(old.snapshot_generation)?;
            } else {
                apply_failed_attempt(&mut new_body, &old, now)?;
            }
        }
        Change::ResetPassword(reset) => {
            // Forgotten-password reset is the deliberate escape from the
            // attempt counter, but only with fresh same-account proof in the
            // same transaction. It preserves active/revoked state: reset of
            // the password never itself re-enables offline viewing.
            if now < old.observed_at {
                return Err(LockError::Invalid);
            }
            validate_session(&reset.session, now)?;
            if reset.session.account != old.account || reset.session.iat < old.highest_iat {
                return Err(LockError::Invalid);
            }
            validate_password_material(&reset.kdf, &reset.verifier, &reset.digest)?;
            apply_session(&mut new_body, reset.session, now);
            new_body.failed_attempts = 0;
            new_body.next_attempt_at = 0;
            new_body.kdf = record_kdf(reset.kdf);
            new_body.verifier = reset.verifier;
            new_body.digest = reset.digest;
            // A successful reset commits rows rebuilt from current online
            // evidence, so prior mutation blocks no longer apply to them.
            new_body.blocked = None;
            new_body.password_generation = increment_generation(old.password_generation)?;
            new_body.snapshot_generation = increment_generation(old.snapshot_generation)?;
        }
        Change::RefreshSnapshot(refresh) => {
            // Refresh is itself a password attempt with rotation's rollback,
            // throttle and monotonicity rules, but it is valid only while the
            // offline grant is active. A correct candidate installs rebuilt
            // snapshot evidence without touching password material.
            if old.state != "active" || now < old.observed_at || now < old.next_attempt_at {
                return Err(LockError::Invalid);
            }
            validate_session(&refresh.session, now)?;
            if refresh.session.account != old.account || refresh.session.iat < old.highest_iat {
                return Err(LockError::Invalid);
            }
            if !library_record::binary(&refresh.digest, 32) {
                return Err(LockError::Invalid);
            }
            let verifier = stored_verifier(&old)?;
            accepted = constant_time_eq(&refresh.candidate, &verifier);
            new_body.observed_at = now;
            if accepted {
                apply_session(&mut new_body, refresh.session, now);
                new_body.failed_attempts = 0;
                new_body.next_attempt_at = 0;
                new_body.digest = refresh.digest;
                new_body.blocked = None;
                new_body.snapshot_generation = increment_generation(old.snapshot_generation)?;
            } else {
                apply_failed_attempt(&mut new_body, &old, now)?;
            }
        }
        Change::Revoke => {
            // No state, expiry or clock gate: revocation must always land.
            // Verifier and counters are preserved byte for byte.
            new_body.state = "revoked".into();
            new_body.observed_at = now.max(old.observed_at);
        }
        Change::BlockGallery(id_hash) => {
            // Protection must land whenever the credential store is writable,
            // including after expiry or rollback. It only adds evidence-denial
            // state; nothing else about the grant changes.
            if !valid_blocked_id_hash(&id_hash) {
                return Err(LockError::Invalid);
            }
            if add_blocked(&mut new_body.blocked, &id_hash) {
                new_body.observed_at = now.max(old.observed_at);
            }
        }
    }

    let account = new_body.account.clone();
    let tag = library_record::tag_for(&new_body, &key).ok_or(LockError::Unavailable)?;
    let new_raw = library_record::encode(&new_body, &tag).ok_or(LockError::Unavailable)?;
    // The generated bytes must pass the same authenticated() gate every
    // stored record passes — a self-check, not a trust assumption.
    if library_record::authenticated(&new_raw, &key).is_none() {
        return Err(LockError::Corrupt);
    }
    // A byte-identical result needs no transaction at all.
    if new_raw == raw {
        return Ok(Outcome {
            slot: pointer,
            accepted,
        });
    }
    let new_slot = library_record::slot_name(&account, &new_raw);

    stage(store, &new_slot, &new_raw)?;
    let intent = encode_pending(PendingKind::Update, &pointer, &new_slot, &key)?;
    store.write_slot(PENDING, &intent)?;
    verify_slot(store, PENDING, &intent)?;
    store.write_slot(ACTIVE, new_slot.as_bytes())?;
    verify_slot(store, ACTIVE, new_slot.as_bytes())?;
    finish_publish(store, &pointer, &new_slot)?;
    Ok(Outcome {
        slot: new_slot,
        accepted,
    })
}

/// Finish or refuse an interrupted transaction. Rolls forward only a fully
/// authenticated pending intent whose kind and slots are coherent with the
/// current pointer; anything else is left for the repair path.
pub fn recover_pending(store: &impl LockStore) -> Result<(), LockError> {
    let _guard = serial();
    let raw = match store.read_slot(PENDING)? {
        None => return Ok(()),
        Some(raw) => raw,
    };
    let key = store.mac_key()?;
    let device = store.device_id()?;
    let backend = store.backend();
    let pending = decode_pending(&raw, &key)?;
    match pending.kind {
        PendingKind::Update => recover_update(store, &key, backend, &device, &pending),
        PendingKind::Enroll => recover_enrollment(store, &key, backend, &device, &pending),
    }
}

fn same_kdf(left: &library_record::Kdf, right: &library_record::Kdf) -> bool {
    left.alg == right.alg
        && left.dk_len == right.dk_len
        && left.hash == right.hash
        && left.iterations == right.iterations
        && left.normalization == right.normalization
        && left.salt == right.salt
        && left.version == right.version
}

/// The only revoked -> active shape recovery may roll forward: exactly the
/// reactivation transition's effects. Password material, generations and
/// counters are unchanged; the fresh session binding is monotonic; and the
/// trusted/observed native times move together and never backwards. This
/// does not trust a state direction alone — an arbitrary authenticated
/// record pair is still left for repair.
fn valid_reactivation(old: &library_record::Body, new: &library_record::Body) -> bool {
    old.state == "revoked"
        && new.state == "active"
        && new.trusted_at == new.observed_at
        && new.observed_at >= old.observed_at
        && new.iat >= old.highest_iat
        && new.account == old.account
        && new.backend == old.backend
        && new.blocked == old.blocked
        && new.device == old.device
        && new.origin == old.origin
        && new.digest == old.digest
        && new.verifier == old.verifier
        && same_kdf(&new.kdf, &old.kdf)
        && new.failed_attempts == old.failed_attempts
        && new.next_attempt_at == old.next_attempt_at
        && new.password_generation == old.password_generation
        && new.snapshot_generation == old.snapshot_generation
        && new.version == old.version
}

/// The update recovery path, unchanged by enrollment: the intent's old or
/// new slot must be the current pointer before anything moves.
fn recover_update(
    store: &impl LockStore,
    key: &[u8],
    backend: &str,
    device: &str,
    pending: &PendingBody,
) -> Result<(), LockError> {
    let active = store.read_slot(ACTIVE)?;
    let pointer = match active {
        Some(bytes) => pointer_slot(&bytes).map_err(|_| LockError::Repair)?,
        None => return Err(LockError::Repair),
    };
    if pointer != pending.old_slot && pointer != pending.new_slot {
        return Err(LockError::Repair);
    }

    // The staged target must still authenticate under this device, this
    // backend and its own content address before it can be published.
    let target = store
        .read_slot(&pending.new_slot)?
        .ok_or(LockError::Repair)?;
    let new_body =
        library_record::authenticated_active(&target, key, backend, device, &pending.new_slot)
            .ok_or(LockError::Corrupt)?;

    if pointer == pending.old_slot {
        let old_raw = store
            .read_slot(&pending.old_slot)?
            .ok_or(LockError::Repair)?;
        let old_body =
            library_record::authenticated_active(&old_raw, key, backend, device, &pending.old_slot)
                .ok_or(LockError::Corrupt)?;
        // Reactivation is the single legitimate revoked -> active intent,
        // and only in exactly the transition shape `valid_reactivation`
        // pins down. Any other state reversal stays for repair.
        if old_body.state == "revoked"
            && new_body.state != "revoked"
            && !valid_reactivation(&old_body, &new_body)
        {
            return Err(LockError::Repair);
        }
        store.write_slot(ACTIVE, pending.new_slot.as_bytes())?;
        verify_slot(store, ACTIVE, pending.new_slot.as_bytes())?;
    }
    // pointer == pending.new_slot: the publish already landed; only the
    // retirement and intent cleanup were interrupted. Either way the same
    // finish runs: the old slot is retired exactly once and an absent one
    // is the retried case, never an error.

    finish_publish(store, &pending.old_slot, &pending.new_slot)
}

/// Verify that the enrollment intent's content-addressed target is present
/// and is exactly the kind of record enrollment may publish: authenticated,
/// bound to this device/backend, and still in its initial active state.
fn authentic_enrollment_target(
    store: &impl LockStore,
    key: &[u8],
    backend: &str,
    device: &str,
    slot: &str,
) -> Result<bool, LockError> {
    let Some(raw) = store.read_slot(slot)? else {
        return Ok(false);
    };
    let body = library_record::authenticated_active(&raw, key, backend, device, slot)
        .ok_or(LockError::Corrupt)?;
    if body.state != "active" {
        return Err(LockError::Repair);
    }
    Ok(true)
}

/// Recover an interrupted enrollment. The active pointer is the evidence
/// that access could have been granted, so the only intent this path may
/// clear without publishing is one with neither a pointer nor a staged
/// record. Anything ambiguous stays exactly where it is for repair.
fn recover_enrollment(
    store: &impl LockStore,
    key: &[u8],
    backend: &str,
    device: &str,
    pending: &PendingBody,
) -> Result<(), LockError> {
    let target_present =
        authentic_enrollment_target(store, key, backend, device, &pending.new_slot)?;
    match store.read_slot(ACTIVE)? {
        None => {
            if target_present {
                // The record staged and authenticated but the publish never
                // landed. Roll forward, then finish the same cleanup.
                store.write_slot(ACTIVE, pending.new_slot.as_bytes())?;
                verify_slot(store, ACTIVE, pending.new_slot.as_bytes())?;
            } else {
                // The intent was written before staging, so no active pointer
                // plus no staged record proves access could never have been
                // granted. Remove only the enrollment intent — no slots.
                store.delete_slot(PENDING)?;
                return match store.read_slot(PENDING)? {
                    None => Ok(()),
                    Some(_) => Err(LockError::Unavailable),
                };
            }
        }
        Some(bytes) => {
            let pointer = pointer_slot(&bytes).map_err(|_| LockError::Repair)?;
            if pointer != pending.new_slot || !target_present {
                // A different active record may belong to another account,
                // and a dangling published pointer is not proof of a healthy
                // enrollment. Neither state is safe to rewrite or clean away.
                return Err(LockError::Repair);
            }
            // pointer == new: publish already happened, so only the intent
            // cleanup was interrupted.
        }
    }
    finish_enrollment_publish(store, &pending.new_slot)
}

/// The production adapter: the OS credential store under the
/// `manorama.library-lock.v1` service, with the device identity read from
/// the vault service exactly as `library_lock_inventory` does. It exists so
/// the transaction core is real, not a sketch — no command reaches it yet.
#[cfg(any(target_os = "linux", target_os = "windows"))]
pub struct OsStore;

#[cfg(any(target_os = "linux", target_os = "windows"))]
impl LockStore for OsStore {
    fn mac_key(&self) -> Result<[u8; 32], LockError> {
        crate::library_probe::backend_ready().map_err(|_| LockError::Unavailable)?;
        let entry =
            keyring::Entry::new(SERVICE, "device-mac").map_err(|_| LockError::Unavailable)?;
        match entry.get_secret() {
            Ok(bytes) => bytes.try_into().map_err(|_| LockError::Corrupt),
            Err(keyring::Error::NoEntry) => Err(LockError::Absent),
            Err(_) => Err(LockError::Unavailable),
        }
    }

    fn write_mac_key(&self, key: &[u8; 32]) -> Result<(), LockError> {
        crate::library_probe::backend_ready().map_err(|_| LockError::Unavailable)?;
        keyring::Entry::new(SERVICE, "device-mac")
            .map_err(|_| LockError::Unavailable)?
            .set_secret(key)
            .map_err(|_| LockError::Unavailable)
    }

    fn device_id(&self) -> Result<String, LockError> {
        let entry = crate::vault_key_entry("device-id").map_err(|_| LockError::Unavailable)?;
        match entry.get_password() {
            Ok(value) if !value.is_empty() => Ok(value),
            Ok(_) => Err(LockError::Corrupt),
            Err(keyring::Error::NoEntry) => Err(LockError::Absent),
            Err(_) => Err(LockError::Unavailable),
        }
    }

    fn backend(&self) -> &str {
        crate::library_probe::BACKEND
    }

    fn read_slot(&self, slot: &str) -> Result<Option<Vec<u8>>, LockError> {
        let entry = keyring::Entry::new(SERVICE, slot).map_err(|_| LockError::Unavailable)?;
        match entry.get_secret() {
            Ok(bytes) => Ok(Some(bytes)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(LockError::Unavailable),
        }
    }

    fn write_slot(&self, slot: &str, bytes: &[u8]) -> Result<(), LockError> {
        keyring::Entry::new(SERVICE, slot)
            .map_err(|_| LockError::Unavailable)?
            .set_secret(bytes)
            .map_err(|_| LockError::Unavailable)
    }

    fn delete_slot(&self, slot: &str) -> Result<(), LockError> {
        match keyring::Entry::new(SERVICE, slot)
            .map_err(|_| LockError::Unavailable)?
            .delete_credential()
        {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(LockError::Unavailable),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library_record::{Body, Record};
    use std::cell::{Cell, RefCell};
    use std::collections::BTreeMap;

    const KEY: [u8; 32] = [7; 32];

    /// In-memory `LockStore` with write/delete fault injection. Never
    /// touches a real credential store.
    struct MemoryStore {
        slots: RefCell<BTreeMap<String, Vec<u8>>>,
        backend: String,
        device: String,
        key: RefCell<Option<[u8; 32]>>,
        writes: Cell<usize>,
        deletes: Cell<usize>,
        key_writes: Cell<usize>,
        corrupt_key_write: Cell<bool>,
        fail_write_at: Cell<usize>,
        fail_delete_at: Cell<usize>,
    }

    impl MemoryStore {
        fn new() -> Self {
            Self {
                slots: RefCell::new(BTreeMap::new()),
                // The shared vector is a macOS-keychain record.
                backend: "macos-keychain".into(),
                device: "device".into(),
                key: RefCell::new(Some(KEY)),
                writes: Cell::new(0),
                deletes: Cell::new(0),
                key_writes: Cell::new(0),
                corrupt_key_write: Cell::new(false),
                fail_write_at: Cell::new(0),
                fail_delete_at: Cell::new(0),
            }
        }

        fn seed(&self, slot: &str, bytes: &[u8]) {
            self.slots
                .borrow_mut()
                .insert(slot.to_string(), bytes.to_vec());
        }

        fn slot_bytes(&self, slot: &str) -> Option<Vec<u8>> {
            self.slots.borrow().get(slot).cloned()
        }

        fn pointer(&self) -> Option<String> {
            self.slot_bytes(ACTIVE)
                .and_then(|b| String::from_utf8(b).ok())
        }

        fn remove_key(&self) {
            self.key.replace(None);
        }
    }

    impl LockStore for MemoryStore {
        fn mac_key(&self) -> Result<[u8; 32], LockError> {
            self.key.borrow().as_ref().copied().ok_or(LockError::Absent)
        }

        fn write_mac_key(&self, key: &[u8; 32]) -> Result<(), LockError> {
            self.key_writes.set(self.key_writes.get() + 1);
            let stored = if self.corrupt_key_write.get() {
                [0; 32]
            } else {
                *key
            };
            self.key.replace(Some(stored));
            Ok(())
        }

        fn device_id(&self) -> Result<String, LockError> {
            Ok(self.device.clone())
        }
        fn backend(&self) -> &str {
            &self.backend
        }
        fn read_slot(&self, slot: &str) -> Result<Option<Vec<u8>>, LockError> {
            Ok(self.slot_bytes(slot))
        }
        fn write_slot(&self, slot: &str, bytes: &[u8]) -> Result<(), LockError> {
            self.writes.set(self.writes.get() + 1);
            if self.writes.get() == self.fail_write_at.get() {
                return Err(LockError::Unavailable);
            }
            self.seed(slot, bytes);
            Ok(())
        }
        fn delete_slot(&self, slot: &str) -> Result<(), LockError> {
            self.deletes.set(self.deletes.get() + 1);
            if self.deletes.get() == self.fail_delete_at.get() {
                return Err(LockError::Unavailable);
            }
            self.slots.borrow_mut().remove(slot);
            Ok(())
        }
    }

    /// The shared cross-language vector, re-sealed exactly as stored.
    fn fixture() -> (String, Vec<u8>, Body) {
        let record: Record =
            serde_json::from_str(include_str!("../tests/library-record-v1.json")).unwrap();
        let raw = serde_json::to_vec(&record).unwrap();
        let slot = library_record::slot_name(&record.body.account, &raw);
        (slot, raw, record.body)
    }

    /// A store holding exactly the vector record behind the active pointer.
    fn fresh_store() -> (MemoryStore, String) {
        let (slot, raw, _) = fixture();
        let store = MemoryStore::new();
        store.seed(&slot, &raw);
        store.seed(ACTIVE, slot.as_bytes());
        (store, slot)
    }

    fn candidate_for(body: &Body) -> [u8; 32] {
        STANDARD.decode(&body.verifier).unwrap().try_into().unwrap()
    }

    fn active_body(store: &MemoryStore) -> Body {
        let pointer = store.pointer().unwrap();
        let raw = store.slot_bytes(&pointer).unwrap();
        library_record::authenticated_active(&raw, &KEY, "macos-keychain", "device", &pointer)
            .unwrap()
    }

    // Enrollment parity constants shared with the Swift boundary suite.
    // They pin the exact canonical record, content-addressed slot and
    // authenticated enrollment intent for the proof below at now=1500.
    const ENROLLMENT_SLOT: &str = "account-56c546f3fd1e053970806fcbc8baa9ae6f2238e1472430c40aaa748b2b5c5af1-2a48818d6d0bb452f951b44ef1ea3d295e169854b861938678d673aaa124b14d";
    const ENROLLMENT_RECORD_B64: &str = "eyJib2R5Ijp7ImFjY291bnQiOiJlbnJvbGxtZW50LWFjY291bnQiLCJiYWNrZW5kIjoibWFjb3Mta2V5Y2hhaW4iLCJkZXZpY2UiOiJkZXZpY2UiLCJkaWdlc3QiOiJRRUZDUTBSRlJrZElTVXBMVEUxT1QxQlJVbE5VVlZaWFdGbGFXMXhkWGw4PSIsImV4cCI6MjU5MzUwMCwiZmFpbGVkQXR0ZW1wdHMiOjAsImZpbmdlcnByaW50IjoiSUNFaUl5UWxKaWNvS1NvckxDMHVMekF4TWpNME5UWTNPRGs2T3p3OVBqOD0iLCJoaWdoZXN0SWF0IjoxMDAwLCJpYXQiOjEwMDAsImtkZiI6eyJhbGciOiJQQktERjIiLCJka0xlbiI6MzIsImhhc2giOiJTSEEtMjU2IiwiaXRlcmF0aW9ucyI6NjAwMDAwLCJub3JtYWxpemF0aW9uIjoiTkZLQyIsInNhbHQiOiJBQUVDQXdRRkJnY0lDUW9MREEwT0R3PT0iLCJ2ZXJzaW9uIjoxfSwibmV4dEF0dGVtcHRBdCI6MCwib2JzZXJ2ZWRBdCI6MTUwMCwib3JpZ2luIjoiaHR0cHM6Ly9tYW5vcmFtYS54eXoiLCJwYXNzd29yZEdlbmVyYXRpb24iOjEsInNuYXBzaG90R2VuZXJhdGlvbiI6MSwic3RhdGUiOiJhY3RpdmUiLCJ0cnVzdGVkQXQiOjE1MDAsInZlcmlmaWVyIjoiQUFFQ0F3UUZCZ2NJQ1FvTERBME9EeEFSRWhNVUZSWVhHQmthR3h3ZEhoOD0iLCJ2ZXJzaW9uIjoxfSwidGFnIjoiQ0hTaGcvSzJvTFRlbEc1QW92R05ENURrYi9xOGtDQ1p5NXlaYzVENmhCOD0ifQ==";
    const ENROLLMENT_PENDING_B64: &str = "eyJib2R5Ijp7ImtpbmQiOiJlbnJvbGwiLCJuZXdTbG90IjoiYWNjb3VudC01NmM1NDZmM2ZkMWUwNTM5NzA4MDZmY2JjOGJhYTlhZTZmMjIzOGUxNDcyNDMwYzQwYWFhNzQ4YjJiNWM1YWYxLTJhNDg4MThkNmQwYmI0NTJmOTUxYjQ0ZWYxZWEzZDI5NWUxNjk4NTRiODYxOTM4Njc4ZDY3M2FhYTEyNGIxNGQiLCJvbGRTbG90IjoiIiwidmVyc2lvbiI6Mn0sInRhZyI6Ikx5Wm5UV0xXNGh0bERrbjV3WUJvQkRrTUtkRGtHbnMwRUVZV3NleDdNTzQ9In0=";

    fn enrollment_proof() -> EnrollmentProof {
        EnrollmentProof {
            account: "enrollment-account".into(),
            origin: "https://manorama.xyz".into(),
            fingerprint: "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=".into(),
            iat: 1000,
            exp: 2000,
            kdf: EnrollmentKdf {
                alg: "PBKDF2".into(),
                dk_len: 32,
                hash: "SHA-256".into(),
                iterations: 600000,
                normalization: "NFKC".into(),
                salt: "AAECAwQFBgcICQoLDA0ODw==".into(),
                version: 1,
            },
            verifier: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=".into(),
            digest: "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8=".into(),
        }
    }

    #[test]
    fn enrollment_commits_exact_bytes_and_slot() {
        let store = MemoryStore::new();
        let out = enroll_with_random(&store, enrollment_proof(), 1500, || {
            panic!("an existing device key must be reused")
        })
        .unwrap();
        assert_eq!(out.slot, ENROLLMENT_SLOT);
        assert_eq!(store.pointer().as_deref(), Some(ENROLLMENT_SLOT));
        let raw = store.slot_bytes(ENROLLMENT_SLOT).unwrap();
        assert_eq!(STANDARD.encode(&raw), ENROLLMENT_RECORD_B64);
        assert!(store.slot_bytes(PENDING).is_none());
        assert_eq!(store.key_writes.get(), 0);
        let body = library_record::authenticated(&raw, &KEY).unwrap();
        assert_eq!(body.account, "enrollment-account");
        assert_eq!(body.backend, "macos-keychain");
        assert_eq!(body.device, "device");
        assert_eq!(body.state, "active");
        assert_eq!(body.failed_attempts, 0);
        assert_eq!(body.next_attempt_at, 0);
        assert_eq!(body.password_generation, 1);
        assert_eq!(body.snapshot_generation, 1);
        assert_eq!(body.highest_iat, 1000);
        assert_eq!(body.trusted_at, 1500);
        assert_eq!(body.observed_at, 1500);
    }

    #[test]
    fn enrollment_accepts_safe_integer_edge_window() {
        let store = MemoryStore::new();
        let mut proof = enrollment_proof();
        proof.iat = library_record::MAX_SAFE - 1;
        proof.exp = library_record::MAX_SAFE;
        let now = proof.iat;
        let out = enroll_with_random(&store, proof, now, || {
            panic!("an existing device key must be reused")
        })
        .unwrap();
        let raw = store.slot_bytes(&out.slot).unwrap();
        let body = library_record::authenticated(&raw, &KEY).unwrap();
        assert_eq!(body.iat, library_record::MAX_SAFE - 1);
        assert_eq!(body.exp, library_record::MAX_SAFE);
        assert_eq!(body.trusted_at, now);
        assert_eq!(body.observed_at, now);
    }

    #[test]
    fn enrollment_mints_full_random_key_only_when_absent() {
        let store = MemoryStore::new();
        store.remove_key();
        let injected: [u8; 32] = std::array::from_fn(|i| i as u8);
        // The injectable vector uses thirty-two distinct byte values, so the
        // test proves the full width is carried rather than truncating a UUID
        // or repeating one byte. Production randomness itself is not biased
        // by requiring distinct values.
        assert_eq!(
            injected
                .iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len(),
            32
        );
        let out = enroll_with_random(&store, enrollment_proof(), 1500, || Ok(injected)).unwrap();
        assert_eq!(store.key_writes.get(), 1);
        assert_eq!(store.mac_key().unwrap(), injected);
        assert_eq!(store.pointer().as_deref(), Some(out.slot.as_str()));
        assert_ne!(out.slot, ENROLLMENT_SLOT);

        // A second call refuses at the active pointer before any key write:
        // minting is only possible while active and pending are both absent.
        let writes = store.key_writes.get();
        assert_eq!(
            enroll_with_random(&store, enrollment_proof(), 1500, || Ok([9; 32])),
            Err(LockError::Invalid)
        );
        assert_eq!(store.key_writes.get(), writes);
    }

    #[test]
    fn enrollment_refuses_mismatched_key_readback_before_record_writes() {
        let store = MemoryStore::new();
        store.remove_key();
        store.corrupt_key_write.set(true);
        let injected: [u8; 32] = std::array::from_fn(|i| i as u8);
        assert_eq!(
            enroll_with_random(&store, enrollment_proof(), 1500, || Ok(injected)),
            Err(LockError::Unavailable)
        );
        assert_eq!(store.key_writes.get(), 1);
        assert_ne!(store.mac_key().unwrap(), injected);
        // The failed key verification happens before the transaction's first
        // slot write; there is no memory fallback for the mismatched key.
        assert_eq!(store.writes.get(), 0);
        assert!(store.slots.borrow().is_empty());
    }

    #[test]
    fn enrollment_refuses_existing_active_pending_or_record() {
        let (active_store, _) = fresh_store();
        let before = active_store.slots.borrow().clone();
        assert_eq!(
            enroll(&active_store, enrollment_proof(), 1500),
            Err(LockError::Invalid)
        );
        assert_eq!(active_store.writes.get(), 0);
        assert_eq!(active_store.key_writes.get(), 0);
        assert_eq!(*active_store.slots.borrow(), before);

        let pending_store = MemoryStore::new();
        pending_store.seed(PENDING, b"interrupt");
        assert_eq!(
            enroll(&pending_store, enrollment_proof(), 1500),
            Err(LockError::Pending)
        );
        assert_eq!(pending_store.writes.get(), 0);
        assert_eq!(
            pending_store.slot_bytes(PENDING).as_deref(),
            Some(&b"interrupt"[..])
        );

        // The content-addressed initial record cannot legitimately exist in
        // an empty store: enrollment writes its intent first and removes it
        // only after publishing the active pointer. Treat the lone record as
        // tampering or an externally removed pointer, never as a retry seed.
        let staged = STANDARD.decode(ENROLLMENT_RECORD_B64).unwrap();
        let lone_record = MemoryStore::new();
        lone_record.seed(ENROLLMENT_SLOT, &staged);
        assert_eq!(
            enroll(&lone_record, enrollment_proof(), 1500),
            Err(LockError::Invalid)
        );
        assert_eq!(lone_record.writes.get(), 0);
        assert!(lone_record.slot_bytes(ACTIVE).is_none());
    }

    #[test]
    fn enrollment_rejects_invalid_material_before_any_write() {
        fn rejected(
            mutate: impl FnOnce(&mut EnrollmentProof),
            now: u64,
            expected: LockError,
            label: &str,
        ) {
            let store = MemoryStore::new();
            // Keep the device key absent: rejection must happen before even
            // the key mint, not merely before the record transaction writes.
            store.remove_key();
            let mut proof = enrollment_proof();
            mutate(&mut proof);
            assert_eq!(
                enroll_with_random(&store, proof, now, || Ok([8; 32])),
                Err(expected),
                "{label}"
            );
            assert_eq!(store.writes.get(), 0, "{label}");
            assert_eq!(store.key_writes.get(), 0, "{label}");
            assert!(store.slots.borrow().is_empty(), "{label}");
        }

        rejected(
            |p| p.account = " \t".into(),
            1500,
            LockError::Invalid,
            "blank account",
        );
        rejected(
            |p| p.account = "x".repeat(2000),
            1500,
            LockError::Invalid,
            "account too large for a canonical v1 record",
        );
        rejected(
            |p| p.origin = "http://manorama.xyz".into(),
            1500,
            LockError::Invalid,
            "non-production origin",
        );
        rejected(
            |p| p.kdf.alg = "argon2id".into(),
            1500,
            LockError::Invalid,
            "wrong KDF algorithm",
        );
        rejected(
            |p| p.kdf.hash = "SHA-512".into(),
            1500,
            LockError::Invalid,
            "wrong KDF hash",
        );
        rejected(
            |p| p.kdf.normalization = "NFC".into(),
            1500,
            LockError::Invalid,
            "wrong KDF normalization",
        );
        rejected(
            |p| p.kdf.iterations = 1,
            1500,
            LockError::Invalid,
            "wrong KDF iterations",
        );
        rejected(
            |p| p.kdf.dk_len = 16,
            1500,
            LockError::Invalid,
            "wrong KDF length",
        );
        rejected(
            |p| p.kdf.version = 2,
            1500,
            LockError::Invalid,
            "wrong KDF version",
        );
        rejected(
            |p| p.kdf.salt = "AAECAwQFBgcICQoLDA0ODw=".into(),
            1500,
            LockError::Invalid,
            "short salt",
        );
        rejected(
            |p| {
                // Decodes to the same 32 bytes as the valid verifier but has
                // non-zero padding bits, so canonical re-encoding differs.
                p.verifier = p.verifier.replace("Hh8=", "Hh9=");
            },
            1500,
            LockError::Invalid,
            "non-canonical verifier",
        );
        rejected(
            |p| p.fingerprint = "AQ==".into(),
            1500,
            LockError::Invalid,
            "short fingerprint",
        );
        rejected(
            |p| p.digest = "AQ==".into(),
            1500,
            LockError::Invalid,
            "short digest",
        );
        rejected(
            |p| p.exp = p.iat,
            1500,
            LockError::Invalid,
            "empty validity window",
        );
        rejected(
            |p| p.exp = p.iat + 604801,
            1500,
            LockError::Invalid,
            "overlong validity window",
        );
        rejected(|_| {}, 2000, LockError::Invalid, "now at expiry");
        rejected(|_| {}, 999, LockError::Invalid, "now before issuance");
        rejected(
            |p| p.iat = library_record::MAX_SAFE + 1,
            1500,
            LockError::Overflow,
            "iat outside safe integer range",
        );
        rejected(
            |p| p.exp = library_record::MAX_SAFE + 1,
            1500,
            LockError::Overflow,
            "exp outside safe integer range",
        );
        rejected(
            |_| {},
            library_record::MAX_SAFE + 1,
            LockError::Overflow,
            "now outside safe integer range",
        );
    }

    #[test]
    fn enrollment_crash_before_intent_retries_cleanly() {
        let store = MemoryStore::new();
        store.fail_write_at.set(1);
        assert!(enroll_with_random(&store, enrollment_proof(), 1500, || unreachable!()).is_err());
        assert!(store.slot_bytes(PENDING).is_none());
        assert!(store.slot_bytes(ACTIVE).is_none());
        recover_pending(&store).unwrap();
        store.fail_write_at.set(0);
        let out = enroll_with_random(&store, enrollment_proof(), 1500, || unreachable!()).unwrap();
        assert_eq!(out.slot, ENROLLMENT_SLOT);
    }

    #[test]
    fn enrollment_crash_after_intent_before_stage_clears_and_retries() {
        let store = MemoryStore::new();
        // With an existing device key the writes are: intent, record, pointer.
        // Failing the second leaves exactly the authenticated enrollment
        // intent, before any staged record or publish can exist.
        store.fail_write_at.set(2);
        assert!(enroll_with_random(&store, enrollment_proof(), 1500, || unreachable!()).is_err());
        let intent = store.slot_bytes(PENDING).unwrap();
        assert_eq!(STANDARD.encode(&intent), ENROLLMENT_PENDING_B64);
        assert!(store.slot_bytes(ENROLLMENT_SLOT).is_none());
        assert!(store.slot_bytes(ACTIVE).is_none());

        recover_pending(&store).unwrap();
        assert!(store.slot_bytes(PENDING).is_none());
        assert!(store.slot_bytes(ACTIVE).is_none());
        recover_pending(&store).unwrap();

        store.fail_write_at.set(0);
        let out = enroll_with_random(&store, enrollment_proof(), 1500, || unreachable!()).unwrap();
        assert_eq!(out.slot, ENROLLMENT_SLOT);
    }

    #[test]
    fn enrollment_crash_after_stage_before_publish_rolls_forward() {
        let store = MemoryStore::new();
        store.fail_write_at.set(3);
        assert!(enroll_with_random(&store, enrollment_proof(), 1500, || unreachable!()).is_err());
        assert!(store.slot_bytes(PENDING).is_some());
        assert!(store.slot_bytes(ENROLLMENT_SLOT).is_some());
        assert!(store.slot_bytes(ACTIVE).is_none());

        recover_pending(&store).unwrap();
        assert_eq!(store.pointer().as_deref(), Some(ENROLLMENT_SLOT));
        assert!(store.slot_bytes(PENDING).is_none());
        assert!(store.slot_bytes(ENROLLMENT_SLOT).is_some());
        recover_pending(&store).unwrap();
    }

    #[test]
    fn enrollment_crash_after_publish_before_cleanup_finishes_cleanup() {
        let store = MemoryStore::new();
        store.fail_delete_at.set(1);
        assert!(enroll_with_random(&store, enrollment_proof(), 1500, || unreachable!()).is_err());
        assert_eq!(store.pointer().as_deref(), Some(ENROLLMENT_SLOT));
        assert!(store.slot_bytes(PENDING).is_some());

        recover_pending(&store).unwrap();
        assert_eq!(store.pointer().as_deref(), Some(ENROLLMENT_SLOT));
        assert!(store.slot_bytes(PENDING).is_none());
        assert!(store.slot_bytes(ENROLLMENT_SLOT).is_some());
        recover_pending(&store).unwrap();
    }

    #[test]
    fn malformed_and_cross_account_enrollment_intents_are_left_in_place() {
        // An enrollment intent must authenticate kind=enroll *and* carry the
        // canonical empty old slot. Even a correctly tagged nonzero old slot
        // is malformed and is never interpreted as an update or cleared.
        let malformed_store = MemoryStore::new();
        let malformed =
            encode_pending(PendingKind::Enroll, ENROLLMENT_SLOT, ENROLLMENT_SLOT, &KEY).unwrap();
        malformed_store.seed(PENDING, &malformed);
        assert_eq!(recover_pending(&malformed_store), Err(LockError::Corrupt));
        assert_eq!(
            malformed_store.slot_bytes(PENDING).as_deref(),
            Some(&malformed[..])
        );

        // A valid enrollment intent for one account must never publish over
        // another account's active pointer, even when its own staged record
        // is present and authentic.
        let (cross_store, fixture_slot) = fresh_store();
        let staged = STANDARD.decode(ENROLLMENT_RECORD_B64).unwrap();
        cross_store.seed(ENROLLMENT_SLOT, &staged);
        let cross = encode_pending(PendingKind::Enroll, "", ENROLLMENT_SLOT, &KEY).unwrap();
        cross_store.seed(PENDING, &cross);
        assert_ne!(&fixture_slot[..73], &ENROLLMENT_SLOT[..73]);
        assert_eq!(recover_pending(&cross_store), Err(LockError::Repair));
        assert_eq!(
            cross_store.pointer().as_deref(),
            Some(fixture_slot.as_str())
        );
        assert_eq!(cross_store.slot_bytes(PENDING).as_deref(), Some(&cross[..]));
    }

    #[test]
    fn enrollment_unauthenticated_staged_bytes_are_never_cleared() {
        let store = MemoryStore::new();
        store.fail_write_at.set(2);
        assert!(enroll_with_random(&store, enrollment_proof(), 1500, || unreachable!()).is_err());
        store.fail_write_at.set(0);
        // Once bytes exist at the authenticated intent's content address but
        // fail authentication, clearing the intent would destroy evidence of
        // the collision/tamper. Recovery leaves both exactly in place.
        store.seed(ENROLLMENT_SLOT, b"not-the-record");
        assert_eq!(recover_pending(&store), Err(LockError::Corrupt));
        assert!(store.slot_bytes(PENDING).is_some());
        assert_eq!(
            store.slot_bytes(ENROLLMENT_SLOT).as_deref(),
            Some(&b"not-the-record"[..])
        );
        assert!(store.slot_bytes(ACTIVE).is_none());
    }

    #[test]
    fn attempt_success_commits_deterministic_slot() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let out = transition(
            &store,
            &old_slot,
            Change::Attempt {
                candidate: candidate_for(&body),
                purpose: AttemptPurpose::Library,
            },
            100,
        )
        .unwrap();
        assert!(out.accepted);
        // Parity constant: Rust and Swift must derive the identical slot.
        assert_eq!(
            out.slot,
            "account-f16d05ec6b29248d2c61adb1e9263f78e4f7bace1b955014a2d17872cfe4064d-cf24497d035afa155c11c9757b2136bd6bc7e0d697f2dfe7f7ae087d2404cce3"
        );
        assert_eq!(store.pointer().as_deref(), Some(out.slot.as_str()));
        assert!(store.slot_bytes(PENDING).is_none());
        let raw = store.slot_bytes(&out.slot).unwrap();
        let new_body = library_record::authenticated(&raw, &KEY).unwrap();
        assert_eq!(new_body.state, "active");
        assert_eq!(new_body.failed_attempts, 0);
        assert_eq!(new_body.next_attempt_at, 0);
        assert_eq!(new_body.observed_at, 100);
        assert_eq!(new_body.verifier, body.verifier);
        assert_eq!(new_body.exp, body.exp);
        assert_eq!(new_body.iat, body.iat);
    }

    #[test]
    fn stale_revision_is_rejected_without_writes() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let out = transition(
            &store,
            &old_slot,
            Change::Attempt {
                candidate: candidate_for(&body),
                purpose: AttemptPurpose::Library,
            },
            100,
        )
        .unwrap();
        // The revision moved: replaying the old expectation must fail and
        // must not write anything.
        let before = store.slots.borrow().clone();
        let err = transition(&store, &old_slot, Change::Revoke, 101).unwrap_err();
        assert_eq!(err, LockError::Stale);
        assert_eq!(*store.slots.borrow(), before);
        // And the fresh revision still works.
        let again = transition(&store, &out.slot, Change::Revoke, 102).unwrap();
        assert_eq!(again.slot, store.pointer().unwrap());
    }

    #[test]
    fn wrong_then_delayed_right_then_success() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let right = candidate_for(&body);
        let wrong = [9u8; 32];

        // now == nextAttemptAt (23) is the earliest permitted attempt.
        let failed = transition(
            &store,
            &old_slot,
            Change::Attempt {
                candidate: wrong,
                purpose: AttemptPurpose::Library,
            },
            23,
        )
        .unwrap();
        assert!(!failed.accepted);
        let after_fail = active_body(&store);
        assert_eq!(after_fail.failed_attempts, 2);
        // min(2^2, 60) = 4 seconds after the failed observation.
        assert_eq!(after_fail.next_attempt_at, 27);
        assert_eq!(after_fail.observed_at, 23);

        // The right candidate before the deadline is refused outright.
        assert_eq!(
            transition(
                &store,
                &failed.slot,
                Change::Attempt {
                    candidate: right,
                    purpose: AttemptPurpose::Library,
                },
                26,
            ),
            Err(LockError::Invalid)
        );

        let ok = transition(
            &store,
            &failed.slot,
            Change::Attempt {
                candidate: right,
                purpose: AttemptPurpose::Library,
            },
            27,
        )
        .unwrap();
        assert!(ok.accepted);
        let after_ok = active_body(&store);
        assert_eq!(after_ok.failed_attempts, 0);
        assert_eq!(after_ok.next_attempt_at, 0);
        assert_eq!(after_ok.observed_at, 27);
    }

    #[test]
    fn expiry_blocks_attempt_but_revoke_still_commits() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let right = candidate_for(&body);
        // exp == 1010 in the vector.
        assert_eq!(
            transition(
                &store,
                &old_slot,
                Change::Attempt {
                    candidate: right,
                    purpose: AttemptPurpose::Library,
                },
                1010,
            ),
            Err(LockError::Invalid)
        );
        let revoked = transition(&store, &old_slot, Change::Revoke, 2000).unwrap();
        let revoked_body = active_body(&store);
        assert_eq!(revoked_body.state, "revoked");
        assert_eq!(revoked_body.observed_at, 2000);
        // Verifier and counters are preserved exactly.
        assert_eq!(revoked_body.verifier, body.verifier);
        assert_eq!(revoked_body.failed_attempts, body.failed_attempts);
        assert_eq!(revoked_body.next_attempt_at, body.next_attempt_at);
        assert_eq!(revoked_body.exp, body.exp);
        assert_eq!(revoked_body.iat, body.iat);

        // Rollback: now below observedAt still revokes — observedAt never
        // moves backwards, so this is a byte-identical no-op.
        let noop = transition(&store, &revoked.slot, Change::Revoke, 1500).unwrap();
        assert_eq!(noop.slot, revoked.slot);
        assert!(store.slot_bytes(PENDING).is_none());

        // A Library attempt on the revoked record is refused even with the
        // right candidate inside the time window.
        assert_eq!(
            transition(
                &store,
                &revoked.slot,
                Change::Attempt {
                    candidate: right,
                    purpose: AttemptPurpose::Library,
                },
                2001,
            ),
            Err(LockError::Invalid)
        );

        // Hidden reauthentication is deliberately different: revocation and
        // the offline grant's expiry do not erase the device's password gate.
        // The accepted attempt updates only the counters/observation fields;
        // it can never reactivate the revoked state.
        let hidden = transition(
            &store,
            &revoked.slot,
            Change::Attempt {
                candidate: right,
                purpose: AttemptPurpose::Hidden,
            },
            2001,
        )
        .unwrap();
        assert!(hidden.accepted);
        let hidden_body = active_body(&store);
        assert_eq!(hidden_body.state, "revoked");
        assert_eq!(hidden_body.observed_at, 2001);
        assert_eq!(hidden_body.verifier, body.verifier);
    }

    #[test]
    fn hidden_attempt_outlives_expiry_without_extending_the_grant() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let right = candidate_for(&body);
        let out = transition(
            &store,
            &old_slot,
            Change::Attempt {
                candidate: right,
                purpose: AttemptPurpose::Hidden,
            },
            1010,
        )
        .unwrap();
        assert!(out.accepted);
        let after = active_body(&store);
        assert_eq!(after.state, "active");
        assert_eq!(after.exp, body.exp);
        assert_eq!(after.observed_at, 1010);
        // The same moment is still refusal for offline Library access.
        assert_eq!(
            transition(
                &store,
                &out.slot,
                Change::Attempt {
                    candidate: right,
                    purpose: AttemptPurpose::Library,
                },
                1010,
            ),
            Err(LockError::Invalid)
        );
    }

    #[test]
    fn block_adds_only_the_hash_and_repeats_byte_identically() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let hash = "0123456789abcdef0123456789abcdef";
        let out = transition(&store, &old_slot, Change::BlockGallery(hash.into()), 1).unwrap();
        assert!(out.accepted);
        let after = active_body(&store);
        assert_eq!(after.blocked, Some(vec![hash.to_string()]));
        assert_eq!(after.observed_at, body.observed_at);
        assert_eq!(after.state, body.state);
        assert_eq!(after.failed_attempts, body.failed_attempts);
        assert_eq!(after.next_attempt_at, body.next_attempt_at);
        assert_eq!(after.verifier, body.verifier);
        assert_eq!(after.digest, body.digest);

        let again = transition(&store, &out.slot, Change::BlockGallery(hash.into()), 5000).unwrap();
        assert_eq!(again.slot, out.slot);
        assert_eq!(active_body(&store).blocked, Some(vec![hash.to_string()]));

        assert_eq!(
            transition(
                &store,
                &out.slot,
                Change::BlockGallery("not-hex".into()),
                5001
            ),
            Err(LockError::Invalid)
        );
    }

    #[test]
    fn block_overflow_collapses_to_the_deny_all_singleton() {
        let (store, mut slot) = fresh_store();
        for index in 0..24u8 {
            let hash = format!("{index:02x}").repeat(16);
            let out = transition(
                &store,
                &slot,
                Change::BlockGallery(hash),
                100 + u64::from(index),
            )
            .unwrap();
            slot = out.slot;
        }
        let after24 = active_body(&store);
        assert_eq!(after24.blocked.as_ref().unwrap().len(), 24);
        let overflow =
            transition(&store, &slot, Change::BlockGallery("ff".repeat(16)), 200).unwrap();
        let after = active_body(&store);
        assert_eq!(after.blocked, Some(vec!["*".into()]));
        let repeat = transition(
            &store,
            &overflow.slot,
            Change::BlockGallery("ee".repeat(16)),
            201,
        )
        .unwrap();
        assert_eq!(repeat.slot, overflow.slot);
    }

    #[test]
    fn block_survives_rebind_rotation_and_reactivation_but_reset_clears_it() {
        let (store, old_slot) = fresh_store();
        let hash = "0123456789abcdef0123456789abcdef";
        let blocked =
            transition(&store, &old_slot, Change::BlockGallery(hash.into()), 100).unwrap();
        let rebound = transition(
            &store,
            &blocked.slot,
            Change::RebindSession(session(20, 1000, 2)),
            101,
        )
        .unwrap();
        assert_eq!(active_body(&store).blocked, Some(vec![hash.to_string()]));

        let (kdf, verifier, digest) = rotation_material(2);
        let current = active_body(&store);
        let rotated = transition(
            &store,
            &rebound.slot,
            Change::RotatePassword(PasswordRotation {
                session: session(30, 1000, 3),
                candidate: candidate_for(&current),
                kdf: kdf.clone(),
                verifier,
                digest,
            }),
            102,
        )
        .unwrap();
        assert!(rotated.accepted);
        assert_eq!(active_body(&store).blocked, Some(vec![hash.to_string()]));

        let revoked = transition(&store, &rotated.slot, Change::Revoke, 103).unwrap();
        let reactivated = transition(
            &store,
            &revoked.slot,
            Change::Reactivate(session(40, 1000, 4)),
            104,
        )
        .unwrap();
        assert_eq!(active_body(&store).blocked, Some(vec![hash.to_string()]));

        let (_, verifier, digest) = rotation_material(5);
        let reset = transition(
            &store,
            &reactivated.slot,
            Change::ResetPassword(PasswordReset {
                session: session(50, 1000, 5),
                kdf,
                verifier,
                digest,
            }),
            105,
        )
        .unwrap();
        assert_eq!(active_body(&store).blocked, None);
        assert!(reset.accepted);
    }

    fn session(iat: u64, exp: u64, byte: u8) -> SessionRebinding {
        SessionRebinding {
            account: "fixture".into(),
            fingerprint: STANDARD.encode([byte; 32]),
            iat,
            exp,
        }
    }

    fn rotation_material(byte: u8) -> (EnrollmentKdf, String, String) {
        (
            EnrollmentKdf {
                alg: "PBKDF2".into(),
                dk_len: 32,
                hash: "SHA-256".into(),
                iterations: 600000,
                normalization: "NFKC".into(),
                salt: STANDARD.encode([byte; 16]),
                version: 1,
            },
            STANDARD.encode([byte + 1; 32]),
            STANDARD.encode([byte + 2; 32]),
        )
    }

    #[test]
    fn rebind_replaces_only_the_fresh_session_binding() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let out = transition(
            &store,
            &old_slot,
            Change::RebindSession(session(20, 1000, 2)),
            100,
        )
        .unwrap();
        assert!(out.accepted);
        let after = active_body(&store);
        assert_eq!(after.state, "active");
        assert_eq!(after.fingerprint, STANDARD.encode([2; 32]));
        assert_eq!(after.iat, 20);
        assert_eq!(after.highest_iat, 20);
        assert_eq!(after.exp, 2_592_100);
        assert_eq!(after.trusted_at, 100);
        assert_eq!(after.observed_at, 100);
        // Rebinding is not a password attempt: backoff evidence survives.
        assert_eq!(after.failed_attempts, body.failed_attempts);
        assert_eq!(after.next_attempt_at, body.next_attempt_at);
        assert_eq!(after.digest, body.digest);
        assert_eq!(after.verifier, body.verifier);

        assert_eq!(
            transition(
                &store,
                &out.slot,
                Change::RebindSession(session(19, 1000, 3)),
                101,
            ),
            Err(LockError::Invalid)
        );
        let mut cross_account = session(20, 1000, 3);
        cross_account.account = "another-account".into();
        assert_eq!(
            transition(&store, &out.slot, Change::RebindSession(cross_account), 101),
            Err(LockError::Invalid)
        );
        assert_eq!(active_body(&store).account, body.account);
    }

    #[test]
    fn same_token_rebind_on_day_six_extends_only_from_native_trusted_time() {
        let (store, old_slot) = fresh_store();
        // Fixture issuance is at 10 and remains the high-water mark. Six
        // days later the same seven-day proof is still inside its online
        // window, while the separate offline expiry must restart at the
        // native verification instant rather than at issuance.
        let now = 10 + 6 * 86_400;
        let out = transition(
            &store,
            &old_slot,
            Change::RebindSession(session(10, 604_810, 2)),
            now,
        )
        .unwrap();
        assert!(out.accepted);
        let after = active_body(&store);
        assert_eq!(after.iat, 10);
        assert_eq!(after.highest_iat, 10);
        assert_eq!(after.trusted_at, now);
        assert_eq!(after.observed_at, now);
        assert_eq!(after.exp, now + 2_592_000);
    }

    #[test]
    fn reactivation_requires_revoked_state_and_preserves_password_evidence() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        assert_eq!(
            transition(
                &store,
                &old_slot,
                Change::Reactivate(session(20, 1000, 2)),
                100,
            ),
            Err(LockError::Invalid)
        );
        let revoked = transition(&store, &old_slot, Change::Revoke, 500).unwrap();
        let out = transition(
            &store,
            &revoked.slot,
            Change::Reactivate(session(20, 1000, 2)),
            600,
        )
        .unwrap();
        let after = active_body(&store);
        assert_eq!(after.state, "active");
        assert_eq!(after.trusted_at, 600);
        assert_eq!(after.observed_at, 600);
        assert_eq!(after.iat, 20);
        assert_eq!(after.highest_iat, 20);
        assert_eq!(after.failed_attempts, body.failed_attempts);
        assert_eq!(after.next_attempt_at, body.next_attempt_at);
        assert_eq!(after.verifier, body.verifier);
        assert_eq!(after.digest, body.digest);
        assert!(out.slot != revoked.slot);
    }

    #[test]
    fn interrupted_reactivation_recovers_forward() {
        let (store, old_slot) = fresh_store();
        let revoked = transition(&store, &old_slot, Change::Revoke, 500).unwrap();
        store.writes.set(0);
        store.fail_write_at.set(3);
        assert!(transition(
            &store,
            &revoked.slot,
            Change::Reactivate(session(20, 1000, 2)),
            600,
        )
        .is_err());
        assert_eq!(store.pointer().unwrap(), revoked.slot);
        recover_pending(&store).unwrap();
        let after = active_body(&store);
        assert_eq!(after.state, "active");
        assert_eq!(after.trusted_at, 600);
        assert!(store.slot_bytes(PENDING).is_none());
    }

    #[test]
    fn correct_rotation_updates_password_snapshot_and_session_atomically() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let (kdf, verifier, digest) = rotation_material(2);
        let out = transition(
            &store,
            &old_slot,
            Change::RotatePassword(PasswordRotation {
                session: session(20, 1000, 2),
                candidate: candidate_for(&body),
                kdf,
                verifier: verifier.clone(),
                digest: digest.clone(),
            }),
            100,
        )
        .unwrap();
        assert!(out.accepted);
        let after = active_body(&store);
        assert_eq!(after.verifier, verifier);
        assert_eq!(after.digest, digest);
        assert_eq!(after.kdf.salt, STANDARD.encode([2; 16]));
        assert_eq!(after.password_generation, 2);
        assert_eq!(after.snapshot_generation, 2);
        assert_eq!(after.failed_attempts, 0);
        assert_eq!(after.next_attempt_at, 0);
        assert_eq!(after.iat, 20);
        assert_eq!(after.exp, 2_592_100);
        assert_eq!(after.trusted_at, 100);
        assert_eq!(after.observed_at, 100);
        assert_eq!(after.state, "active");
    }

    #[test]
    fn refresh_replaces_snapshot_evidence_only_after_the_correct_password() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let protected = "0123456789abcdef0123456789abcdef";
        let blocked = transition(&store, &old_slot, Change::BlockGallery(protected.into()), 99).unwrap();
        let (_, _, digest) = rotation_material(7);
        let out = transition(
            &store,
            &blocked.slot,
            Change::RefreshSnapshot(SnapshotRefresh {
                session: session(20, 1000, 2),
                candidate: candidate_for(&body),
                digest: digest.clone(),
            }),
            100,
        )
        .unwrap();
        assert!(out.accepted);
        let after = active_body(&store);
        assert_eq!(after.digest, digest);
        assert_eq!(after.verifier, body.verifier);
        assert!(same_kdf(&after.kdf, &body.kdf));
        assert_eq!(after.password_generation, body.password_generation);
        assert_eq!(after.snapshot_generation, body.snapshot_generation + 1);
        assert_eq!(after.blocked, None);
        assert_eq!(after.failed_attempts, 0);
        assert_eq!(after.next_attempt_at, 0);
        assert_eq!(after.iat, 20);
        assert_eq!(after.highest_iat, 20);
        assert_eq!(after.exp, 2_592_100);
        assert_eq!(after.trusted_at, 100);
        assert_eq!(after.observed_at, 100);

        let (_, _, wrong_digest) = rotation_material(8);
        let wrong = transition(
            &store,
            &out.slot,
            Change::RefreshSnapshot(SnapshotRefresh {
                session: session(30, 1000, 3),
                candidate: [9; 32],
                digest: wrong_digest.clone(),
            }),
            101,
        )
        .unwrap();
        assert!(!wrong.accepted);
        let unchanged = active_body(&store);
        assert_eq!(unchanged.digest, digest);
        assert_eq!(unchanged.iat, 20);
        assert_eq!(unchanged.snapshot_generation, after.snapshot_generation);
        assert_eq!(unchanged.failed_attempts, after.failed_attempts + 1);

        let revoked = transition(&store, &wrong.slot, Change::Revoke, 102).unwrap();
        assert_eq!(
            transition(
                &store,
                &revoked.slot,
                Change::RefreshSnapshot(SnapshotRefresh {
                    session: session(40, 1000, 4),
                    candidate: candidate_for(&unchanged),
                    digest: wrong_digest,
                }),
                103,
            ),
            Err(LockError::Invalid)
        );
    }

    #[test]
    fn wrong_rotation_is_only_a_persistent_password_failure() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let (kdf, verifier, digest) = rotation_material(2);
        let out = transition(
            &store,
            &old_slot,
            Change::RotatePassword(PasswordRotation {
                session: session(20, 1000, 2),
                candidate: [9; 32],
                kdf,
                verifier,
                digest,
            }),
            100,
        )
        .unwrap();
        assert!(!out.accepted);
        let after = active_body(&store);
        assert_eq!(after.verifier, body.verifier);
        assert_eq!(after.digest, body.digest);
        assert_eq!(after.password_generation, 1);
        assert_eq!(after.snapshot_generation, 1);
        assert_eq!(after.iat, body.iat);
        assert_eq!(after.exp, body.exp);
        assert_eq!(after.trusted_at, body.trusted_at);
        assert_eq!(after.observed_at, 100);
        assert_eq!(after.failed_attempts, 2);
        assert_eq!(after.next_attempt_at, 104);
    }

    #[test]
    fn reset_preserves_revocation_while_replacing_password_and_binding() {
        let (store, old_slot) = fresh_store();
        let revoked = transition(&store, &old_slot, Change::Revoke, 500).unwrap();
        let (kdf, verifier, digest) = rotation_material(4);
        let out = transition(
            &store,
            &revoked.slot,
            Change::ResetPassword(PasswordReset {
                session: session(20, 1000, 2),
                kdf,
                verifier: verifier.clone(),
                digest: digest.clone(),
            }),
            600,
        )
        .unwrap();
        assert!(out.accepted);
        let after = active_body(&store);
        assert_eq!(after.state, "revoked");
        assert_eq!(after.verifier, verifier);
        assert_eq!(after.digest, digest);
        assert_eq!(after.password_generation, 2);
        assert_eq!(after.snapshot_generation, 2);
        assert_eq!(after.failed_attempts, 0);
        assert_eq!(after.next_attempt_at, 0);
        assert_eq!(after.iat, 20);
        assert_eq!(after.trusted_at, 600);
        assert_eq!(after.observed_at, 600);

        // Resetting Hidden's password did not silently re-enable Library
        // offline access; explicit reactivation is still required.
        assert_eq!(
            transition(
                &store,
                &out.slot,
                Change::Attempt {
                    candidate: STANDARD
                        .decode(&after.verifier)
                        .unwrap()
                        .try_into()
                        .unwrap(),
                    purpose: AttemptPurpose::Library,
                },
                601,
            ),
            Err(LockError::Invalid)
        );
    }

    #[test]
    fn interrupted_attempt_recovers_forward() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        // Write order: staged slot, pending intent, active pointer. Failing
        // the third write leaves a verified intent and the old pointer.
        store.fail_write_at.set(3);
        assert!(transition(
            &store,
            &old_slot,
            Change::Attempt {
                candidate: candidate_for(&body),
                purpose: AttemptPurpose::Library,
            },
            100,
        )
        .is_err());
        assert_eq!(store.pointer().as_deref(), Some(old_slot.as_str()));
        let intent = store.slot_bytes(PENDING).unwrap();
        // Parity constant for the pending codec: the authenticated intent
        // binding the fixture slot to the committed attempt slot.
        assert_eq!(
            STANDARD.encode(&intent),
            "eyJib2R5Ijp7ImtpbmQiOiJ1cGRhdGUiLCJuZXdTbG90IjoiYWNjb3VudC1mMTZkMDVlYzZiMjkyNDhkMmM2MWFkYjFlOTI2M2Y3OGU0ZjdiYWNlMWI5NTUwMTRhMmQxNzg3MmNmZTQwNjRkLWNmMjQ0OTdkMDM1YWZhMTU1YzExYzk3NTdiMjEzNmJkNmJjN2UwZDY5N2YyZGZlN2Y3YWUwODdkMjQwNGNjZTMiLCJvbGRTbG90IjoiYWNjb3VudC1mMTZkMDVlYzZiMjkyNDhkMmM2MWFkYjFlOTI2M2Y3OGU0ZjdiYWNlMWI5NTUwMTRhMmQxNzg3MmNmZTQwNjRkLWI4M2FhZjc1OTQyNWFmYjEyZWRhNWYyNDNlYWVmYjA1YmYzYjc4ZDUyNGYyOTU5NWQ3MmNmOGE3YzcyMTU4NTkiLCJ2ZXJzaW9uIjoyfSwidGFnIjoiR3lvMkhSTjZEWmhiazV4ZmtJbFhGcXAwcW9lNithd2tPNE5BT1AwanhnVT0ifQ=="
        );

        recover_pending(&store).unwrap();
        assert!(store.slot_bytes(PENDING).is_none());
        let pointer = store.pointer().unwrap();
        assert_ne!(pointer, old_slot);
        let recovered = active_body(&store);
        assert_eq!(recovered.observed_at, 100);
        assert_eq!(recovered.failed_attempts, 0);

        // Recovery is idempotent once the intent is gone.
        recover_pending(&store).unwrap();
    }

    #[test]
    fn repeated_attempts_leave_exactly_one_record() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let candidate = candidate_for(&body);
        let first = transition(
            &store,
            &old_slot,
            Change::Attempt {
                candidate,
                purpose: AttemptPurpose::Library,
            },
            100,
        )
        .unwrap();
        // The fixture revision is retired the moment the publish verifies.
        assert!(store.slot_bytes(&old_slot).is_none());
        let second = transition(
            &store,
            &first.slot,
            Change::Attempt {
                candidate,
                purpose: AttemptPurpose::Library,
            },
            101,
        )
        .unwrap();
        assert!(store.slot_bytes(&first.slot).is_none());
        // Exactly one content-addressed record survives however many
        // attempts commit: the one the pointer names.
        let records = store
            .slots
            .borrow()
            .keys()
            .filter(|k| k.as_str() != ACTIVE && k.as_str() != PENDING)
            .count();
        assert_eq!(records, 1);
        assert!(store.slot_bytes(&second.slot).is_some());
        assert!(store.slot_bytes(PENDING).is_none());
    }

    #[test]
    fn interrupted_retirement_recovers_by_pointer_match() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        // Delete order inside finish_publish: the old slot's retirement,
        // then the intent. Failing the first leaves the publish landed,
        // the intent present and the old record still on disk.
        store.fail_delete_at.set(1);
        assert!(transition(
            &store,
            &old_slot,
            Change::Attempt {
                candidate: candidate_for(&body),
                purpose: AttemptPurpose::Library,
            },
            100,
        )
        .is_err());
        let pointer = store.pointer().unwrap();
        assert_ne!(pointer, old_slot);
        assert!(store.slot_bytes(PENDING).is_some());
        assert!(store.slot_bytes(&old_slot).is_some());
        // Recovery re-runs the finish: the old slot is retired now and the
        // intent cleared, with the pointer untouched throughout.
        recover_pending(&store).unwrap();
        assert!(store.slot_bytes(PENDING).is_none());
        assert!(store.slot_bytes(&old_slot).is_none());
        assert_eq!(store.pointer().unwrap(), pointer);
        let records = store
            .slots
            .borrow()
            .keys()
            .filter(|k| k.as_str() != ACTIVE && k.as_str() != PENDING)
            .count();
        assert_eq!(records, 1);
    }

    #[test]
    fn interrupted_pending_delete_retries_with_old_absent() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        // The retirement succeeds but the intent delete fails: pointer ==
        // new, the intent present and the old slot already gone. Recovery
        // is the retry-with-old-absent case: the absent slot is not an
        // error, only the intent cleanup remains.
        store.fail_delete_at.set(2);
        assert!(transition(
            &store,
            &old_slot,
            Change::Attempt {
                candidate: candidate_for(&body),
                purpose: AttemptPurpose::Library,
            },
            100,
        )
        .is_err());
        let pointer = store.pointer().unwrap();
        assert_ne!(pointer, old_slot);
        assert!(store.slot_bytes(PENDING).is_some());
        assert!(store.slot_bytes(&old_slot).is_none());
        recover_pending(&store).unwrap();
        assert!(store.slot_bytes(PENDING).is_none());
        assert_eq!(store.pointer().unwrap(), pointer);
    }

    #[test]
    fn corrupt_pending_is_left_for_repair() {
        let (store, old_slot) = fresh_store();
        store.seed(PENDING, b"not-an-intent");
        assert_eq!(recover_pending(&store), Err(LockError::Corrupt));
        assert_eq!(
            store.slot_bytes(PENDING).as_deref(),
            Some(&b"not-an-intent"[..])
        );

        // A well-formed intent with a forged tag is equally corrupt: the
        // pending domain's HMAC must verify before anything rolls forward.
        let (_, _, body) = fixture();
        let mut changed = body.clone();
        changed.observed_at = 100;
        let tag = library_record::tag_for(&changed, &KEY).unwrap();
        let new_raw = library_record::encode(&changed, &tag).unwrap();
        let new_slot = library_record::slot_name(&changed.account, &new_raw);
        store.seed(&new_slot, &new_raw);
        let mut forged = encode_pending(PendingKind::Update, &old_slot, &new_slot, &KEY).unwrap();
        let n = forged.len();
        forged[n - 3] ^= 1;
        store.seed(PENDING, &forged);
        assert_eq!(recover_pending(&store), Err(LockError::Corrupt));
        assert!(store.slot_bytes(PENDING).is_some());
        assert_eq!(store.pointer().as_deref(), Some(old_slot.as_str()));

        // A cross-account intent — perfectly authenticated, never valid:
        // the slots' account prefixes differ, so decode fails before any
        // publication or retirement acts on it.
        let alien = library_record::slot_name("other-account", b"alien");
        let cross = encode_pending(PendingKind::Update, &old_slot, &alien, &KEY).unwrap();
        store.seed(PENDING, &cross);
        assert_eq!(recover_pending(&store), Err(LockError::Corrupt));
        assert_eq!(store.slot_bytes(PENDING).as_deref(), Some(&cross[..]));
        assert_eq!(store.pointer().as_deref(), Some(old_slot.as_str()));

        // The pre-release update-only v1 shape has no compatibility path,
        // even when it carries a valid HMAC under the same pending domain:
        // only the deliberately versioned kind-bearing schema is read.
        let legacy_body = serde_json::json!({
            "newSlot": new_slot,
            "oldSlot": old_slot,
            "version": 1,
        });
        let legacy_body_bytes = serde_json::to_vec(&legacy_body).unwrap();
        let mut mac = Hmac::<Sha256>::new_from_slice(&KEY).unwrap();
        mac.update(PENDING_DOMAIN);
        mac.update(&legacy_body_bytes);
        let legacy = serde_json::to_vec(&serde_json::json!({
            "body": legacy_body,
            "tag": STANDARD.encode(mac.finalize().into_bytes()),
        }))
        .unwrap();
        store.seed(PENDING, &legacy);
        assert_eq!(recover_pending(&store), Err(LockError::Corrupt));
        assert_eq!(store.slot_bytes(PENDING).as_deref(), Some(&legacy[..]));
        assert_eq!(store.pointer().as_deref(), Some(old_slot.as_str()));

        // Even the kind-bearing shape is exact about its schema version:
        // a correctly tagged version-1 body is not a second accepted dialect.
        let mut versioned: Pending = serde_json::from_slice(
            &encode_pending(PendingKind::Update, &old_slot, &new_slot, &KEY).unwrap(),
        )
        .unwrap();
        versioned.body.version = 1;
        versioned.tag = STANDARD.encode(
            pending_mac(&versioned.body, &KEY)
                .unwrap()
                .finalize()
                .into_bytes(),
        );
        let versioned = serde_json::to_vec(&versioned).unwrap();
        store.seed(PENDING, &versioned);
        assert_eq!(recover_pending(&store), Err(LockError::Corrupt));
        assert_eq!(store.slot_bytes(PENDING).as_deref(), Some(&versioned[..]));
        assert_eq!(store.pointer().as_deref(), Some(old_slot.as_str()));
    }

    #[test]
    fn recovery_never_restores_revoked_state() {
        let (store, old_slot) = fresh_store();
        let (_, fixture_raw, _) = fixture();
        let revoked = transition(&store, &old_slot, Change::Revoke, 500).unwrap();
        // The committed revoke retired the fixture revision. Re-seed it —
        // the interrupted-retirement case — so the forged intent's target
        // authenticates and the revoked-state guard is what fires.
        store.seed(&old_slot, &fixture_raw);
        // Forge — with the device key, as only our own code could — an
        // intent binding the revoked slot back to the original active
        // record. Recovery must refuse rather than un-revoke.
        let intent = encode_pending(PendingKind::Update, &revoked.slot, &old_slot, &KEY).unwrap();
        store.seed(PENDING, &intent);
        assert_eq!(recover_pending(&store), Err(LockError::Repair));
        assert_eq!(store.pointer().unwrap(), revoked.slot);
        assert!(store.slot_bytes(PENDING).is_some());

        // An intent naming slots the pointer matches neither way is also
        // left for repair — roll-forward requires pointer == old or new.
        let stranger_a = library_record::slot_name("fixture", b"stranger-a");
        let stranger_b = library_record::slot_name("fixture", b"stranger-b");
        let intent = encode_pending(PendingKind::Update, &stranger_a, &stranger_b, &KEY).unwrap();
        store.seed(PENDING, &intent);
        assert_eq!(recover_pending(&store), Err(LockError::Repair));
        assert_eq!(store.pointer().unwrap(), revoked.slot);
        assert!(store.slot_bytes(PENDING).is_some());
    }

    #[test]
    fn pending_blocks_new_transitions() {
        let (store, old_slot) = fresh_store();
        store.seed(PENDING, b"interrupt");
        assert_eq!(
            transition(&store, &old_slot, Change::Revoke, 50),
            Err(LockError::Pending)
        );
        // Garbage pending is not cleared by a transition — recovery owns it.
        assert_eq!(
            store.slot_bytes(PENDING).as_deref(),
            Some(&b"interrupt"[..])
        );
    }
}
