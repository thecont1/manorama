//! Authenticated record transitions over the protected library-lock store.
//!
//! `transition` serializes every mutation behind one process-wide boundary
//! and publishes through a durable pending intent: the new content-addressed
//! slot is staged and re-read, an authenticated pending record binds the old
//! and new slots under a separate HMAC domain, the active pointer is
//! published only after the intent verifies, and the intent is removed only
//! after the publish verifies. `recover_pending` finishes or refuses an
//! interrupted intent; it never rolls a revoked record back to active.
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

/// The mutation a caller asks the record to undergo.
pub enum Change {
    /// A password-verification attempt. `candidate` is the derived 32-byte
    /// verifier candidate; it is compared against the stored verifier in
    /// constant time and never persisted.
    Attempt { candidate: [u8; 32] },
    /// Revoke the offline grant. Commits even after expiry or clock
    /// rollback; preserves the verifier and the failure counters.
    Revoke,
}

/// What a committed transition leaves behind. `slot` is the
/// content-addressed revision the active pointer now names — the slot name
/// embeds the record hash, so it is the revision. `accepted` reports the
/// verifier result for an attempt and is always true for a committed
/// revocation. No secrets cross this boundary.
#[derive(Debug, PartialEq)]
pub struct Outcome {
    pub slot: String,
    pub accepted: bool,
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
/// not mint, migrate or delete credentials outside the slots they name.
pub trait LockStore {
    /// The 32-byte device MAC key, read fresh from the native store.
    fn mac_key(&self) -> Result<[u8; 32], LockError>;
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

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PendingBody {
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
fn slot_name_ok(slot: &str) -> bool {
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

fn pointer_slot(raw: &[u8]) -> Result<String, LockError> {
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
    // Distinct valid slots bound to the same account — the first 73 bytes
    // are `account-<64 lowercase hex>-`. A cross-account intent is corrupt
    // before anything publishes or retires on its word.
    if body.version != 1
        || !slot_name_ok(&body.old_slot)
        || !slot_name_ok(&body.new_slot)
        || body.old_slot == body.new_slot
        || body.old_slot.get(..73) != body.new_slot.get(..73)
    {
        return Err(LockError::Corrupt);
    }
    Ok(body.clone())
}

fn encode_pending(old_slot: &str, new_slot: &str, key: &[u8]) -> Result<Vec<u8>, LockError> {
    let body = PendingBody {
        new_slot: new_slot.into(),
        old_slot: old_slot.into(),
        version: 1,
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
        Change::Attempt { candidate } => {
            // Active only, no clock rollback, rate-limit deadline honoured,
            // and never past expiry.
            if old.state != "active"
                || now < old.observed_at
                || now < old.next_attempt_at
                || now >= old.exp
            {
                return Err(LockError::Invalid);
            }
            let verifier: [u8; 32] = STANDARD
                .decode(&old.verifier)
                .ok()
                .and_then(|v| v.try_into().ok())
                .ok_or(LockError::Corrupt)?;
            accepted = constant_time_eq(&candidate, &verifier);
            new_body.observed_at = now;
            if accepted {
                new_body.failed_attempts = 0;
                new_body.next_attempt_at = 0;
            } else {
                let count = old
                    .failed_attempts
                    .checked_add(1)
                    .filter(|n| *n <= library_record::MAX_SAFE)
                    .ok_or(LockError::Overflow)?;
                // min(2^count, 60) seconds, all in checked arithmetic.
                let delay = if count >= 6 { 60 } else { 1u64 << count };
                new_body.failed_attempts = count;
                new_body.next_attempt_at = now
                    .checked_add(delay)
                    .filter(|n| *n <= library_record::MAX_SAFE)
                    .ok_or(LockError::Overflow)?;
            }
        }
        Change::Revoke => {
            // No state, expiry or clock gate: revocation must always land.
            // Verifier and counters are preserved byte for byte.
            new_body.state = "revoked".into();
            new_body.observed_at = now.max(old.observed_at);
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
    let intent = encode_pending(&pointer, &new_slot, &key)?;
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
/// authenticated pending intent whose old or new slot is exactly the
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
        library_record::authenticated_active(&target, &key, backend, &device, &pending.new_slot)
            .ok_or(LockError::Corrupt)?;

    if pointer == pending.old_slot {
        let old_raw = store
            .read_slot(&pending.old_slot)?
            .ok_or(LockError::Repair)?;
        let old_body = library_record::authenticated_active(
            &old_raw,
            &key,
            backend,
            &device,
            &pending.old_slot,
        )
        .ok_or(LockError::Corrupt)?;
        // Roll-forward must never resurrect an active record over a revoked
        // one: no legitimate intent binds revoked -> active, so refuse and
        // leave the intent for repair.
        if old_body.state == "revoked" && new_body.state != "revoked" {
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
        key: [u8; 32],
        writes: Cell<usize>,
        deletes: Cell<usize>,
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
                key: KEY,
                writes: Cell::new(0),
                deletes: Cell::new(0),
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
    }

    impl LockStore for MemoryStore {
        fn mac_key(&self) -> Result<[u8; 32], LockError> {
            Ok(self.key)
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

    #[test]
    fn attempt_success_commits_deterministic_slot() {
        let (store, old_slot) = fresh_store();
        let (_, _, body) = fixture();
        let out = transition(
            &store,
            &old_slot,
            Change::Attempt {
                candidate: candidate_for(&body),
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
        let failed =
            transition(&store, &old_slot, Change::Attempt { candidate: wrong }, 23).unwrap();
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
                Change::Attempt { candidate: right },
                26,
            ),
            Err(LockError::Invalid)
        );

        let ok = transition(
            &store,
            &failed.slot,
            Change::Attempt { candidate: right },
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
                Change::Attempt { candidate: right },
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

        // An attempt on the revoked record is refused even with the right
        // candidate inside the time window.
        assert_eq!(
            transition(
                &store,
                &revoked.slot,
                Change::Attempt { candidate: right },
                2001,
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
            "eyJib2R5Ijp7Im5ld1Nsb3QiOiJhY2NvdW50LWYxNmQwNWVjNmIyOTI0OGQyYzYxYWRiMWU5MjYzZjc4ZTRmN2JhY2UxYjk1NTAxNGEyZDE3ODcyY2ZlNDA2NGQtY2YyNDQ5N2QwMzVhZmExNTVjMTFjOTc1N2IyMTM2YmQ2YmM3ZTBkNjk3ZjJkZmU3ZjdhZTA4N2QyNDA0Y2NlMyIsIm9sZFNsb3QiOiJhY2NvdW50LWYxNmQwNWVjNmIyOTI0OGQyYzYxYWRiMWU5MjYzZjc4ZTRmN2JhY2UxYjk1NTAxNGEyZDE3ODcyY2ZlNDA2NGQtYjgzYWFmNzU5NDI1YWZiMTJlZGE1ZjI0M2VhZWZiMDViZjNiNzhkNTI0ZjI5NTk1ZDcyY2Y4YTdjNzIxNTg1OSIsInZlcnNpb24iOjF9LCJ0YWciOiJoODh5NkRUcTQzaFA0cE80QkVwN2VpOXNyMVZRYTE1bVpBeXhZMG41S0tZPSJ9"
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
        let first = transition(&store, &old_slot, Change::Attempt { candidate }, 100).unwrap();
        // The fixture revision is retired the moment the publish verifies.
        assert!(store.slot_bytes(&old_slot).is_none());
        let second = transition(&store, &first.slot, Change::Attempt { candidate }, 101).unwrap();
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
        let mut forged = encode_pending(&old_slot, &new_slot, &KEY).unwrap();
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
        let cross = encode_pending(&old_slot, &alien, &KEY).unwrap();
        store.seed(PENDING, &cross);
        assert_eq!(recover_pending(&store), Err(LockError::Corrupt));
        assert_eq!(store.slot_bytes(PENDING).as_deref(), Some(&cross[..]));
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
        let intent = encode_pending(&revoked.slot, &old_slot, &KEY).unwrap();
        store.seed(PENDING, &intent);
        assert_eq!(recover_pending(&store), Err(LockError::Repair));
        assert_eq!(store.pointer().unwrap(), revoked.slot);
        assert!(store.slot_bytes(PENDING).is_some());

        // An intent naming slots the pointer matches neither way is also
        // left for repair — roll-forward requires pointer == old or new.
        let stranger_a = library_record::slot_name("fixture", b"stranger-a");
        let stranger_b = library_record::slot_name("fixture", b"stranger-b");
        let intent = encode_pending(&stranger_a, &stranger_b, &KEY).unwrap();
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
