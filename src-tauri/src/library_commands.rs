//! Narrow renderer commands for the authenticated Library-lock record.
//!
//! These are not a signing or arbitrary-write surface: the renderer may
//! submit only validated enrollment proof material or a fixed-length
//! verifier candidate. Native code owns the clock, backend, device binding,
//! compare-and-swap revision checks, recovery and every durable write. The
//! password and snapshot key never cross IPC; the candidate is a
//! purpose-separated HKDF output and the material answer omits the stored
//! verifier.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::library_record;
use crate::library_transition::{
    enroll, pointer_slot, recover_pending, transition, AttemptPurpose, Change, EnrollmentKdf,
    EnrollmentOutcome, EnrollmentProof, LockError, LockStore, OsStore, Outcome, PasswordReset,
    PasswordRotation, SessionRebinding, SnapshotRefresh,
};

fn error_kind(error: LockError) -> &'static str {
    match error {
        LockError::Unavailable => "unavailable",
        LockError::Absent => "absent",
        LockError::Corrupt => "corrupt",
        LockError::Stale => "stale",
        LockError::Pending => "pending",
        LockError::Invalid => "invalid",
        LockError::Repair => "repair",
        LockError::Overflow => "overflow",
    }
}

fn lock_error(error: LockError) -> String {
    format!("library-lock-{}", error_kind(error))
}

fn join_error() -> String {
    "library-lock-unavailable".into()
}

fn now_seconds() -> Result<u64, LockError> {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| LockError::Invalid)?
        .as_secs();
    if seconds > library_record::MAX_SAFE {
        return Err(LockError::Overflow);
    }
    Ok(seconds)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct EnrollmentKdfInput {
    alg: String,
    dk_len: u64,
    hash: String,
    iterations: u64,
    normalization: String,
    salt: String,
    version: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct EnrollmentProofInput {
    account: String,
    origin: String,
    fingerprint: String,
    iat: u64,
    exp: u64,
    kdf: EnrollmentKdfInput,
    verifier: String,
    digest: String,
}

impl From<EnrollmentKdfInput> for EnrollmentKdf {
    fn from(input: EnrollmentKdfInput) -> Self {
        Self {
            alg: input.alg,
            dk_len: input.dk_len,
            hash: input.hash,
            iterations: input.iterations,
            normalization: input.normalization,
            salt: input.salt,
            version: input.version,
        }
    }
}

impl From<EnrollmentProofInput> for EnrollmentProof {
    fn from(input: EnrollmentProofInput) -> Self {
        Self {
            account: input.account,
            origin: input.origin,
            fingerprint: input.fingerprint,
            iat: input.iat,
            exp: input.exp,
            kdf: input.kdf.into(),
            verifier: input.verifier,
            digest: input.digest,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SessionRebindingInput {
    account: String,
    fingerprint: String,
    iat: u64,
    exp: u64,
}

impl From<SessionRebindingInput> for SessionRebinding {
    fn from(input: SessionRebindingInput) -> Self {
        Self {
            account: input.account,
            fingerprint: input.fingerprint,
            iat: input.iat,
            exp: input.exp,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PasswordRotationInput {
    session: SessionRebindingInput,
    candidate: String,
    kdf: EnrollmentKdfInput,
    verifier: String,
    digest: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SnapshotRefreshInput {
    session: SessionRebindingInput,
    candidate: String,
    digest: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PasswordResetInput {
    session: SessionRebindingInput,
    kdf: EnrollmentKdfInput,
    verifier: String,
    digest: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MaterialKdf {
    alg: String,
    dk_len: u64,
    hash: String,
    iterations: u64,
    normalization: String,
    salt: String,
    version: u64,
}

/// Everything the unlock flow needs, and nothing it does not. In
/// particular the stored verifier never leaves native storage; candidates
/// travel in, never out.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryLockMaterial {
    slot: String,
    account: String,
    backend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    blocked: Option<Vec<String>>,
    device: String,
    origin: String,
    state: String,
    digest: String,
    fingerprint: String,
    iat: u64,
    highest_iat: u64,
    exp: u64,
    trusted_at: u64,
    observed_at: u64,
    failed_attempts: u64,
    next_attempt_at: u64,
    password_generation: u64,
    snapshot_generation: u64,
    kdf: MaterialKdf,
}

fn read_material(store: &impl LockStore) -> Result<Option<LibraryLockMaterial>, LockError> {
    if store.read_slot("pending")?.is_some() {
        return Err(LockError::Pending);
    }
    let Some(pointer) = store.read_slot("active")? else {
        return Ok(None);
    };
    let slot = pointer_slot(&pointer)?;
    let raw = store.read_slot(&slot)?.ok_or(LockError::Corrupt)?;
    let key = store.mac_key()?;
    let device = store.device_id()?;
    let backend = store.backend();
    let body = library_record::authenticated_active(&raw, &key, backend, &device, &slot)
        .ok_or(LockError::Corrupt)?;
    Ok(Some(LibraryLockMaterial {
        slot,
        account: body.account,
        backend: body.backend,
        blocked: body.blocked,
        device: body.device,
        origin: body.origin,
        state: body.state,
        digest: body.digest,
        fingerprint: body.fingerprint,
        iat: body.iat,
        highest_iat: body.highest_iat,
        exp: body.exp,
        trusted_at: body.trusted_at,
        observed_at: body.observed_at,
        failed_attempts: body.failed_attempts,
        next_attempt_at: body.next_attempt_at,
        password_generation: body.password_generation,
        snapshot_generation: body.snapshot_generation,
        kdf: MaterialKdf {
            alg: body.kdf.alg,
            dk_len: body.kdf.dk_len,
            hash: body.kdf.hash,
            iterations: body.kdf.iterations,
            normalization: body.kdf.normalization,
            salt: body.kdf.salt,
            version: body.kdf.version,
        },
    }))
}

/// The authenticated non-secret record material needed to derive an attempt
/// and open the password-encrypted snapshot. Confirmed absence is `null`;
/// a pending transaction, corrupt record or storage refusal is an error.
#[tauri::command]
pub async fn library_lock_material() -> Result<Option<LibraryLockMaterial>, String> {
    tauri::async_runtime::spawn_blocking(|| read_material(&OsStore).map_err(lock_error))
        .await
        .map_err(|_| join_error())?
}

/// Commit initial enrollment. The proof fields are validated again inside
/// the native transaction before any write — including before a device MAC
/// key can be minted.
#[tauri::command]
pub async fn library_lock_enroll(proof: EnrollmentProofInput) -> Result<EnrollmentOutcome, String> {
    let now = now_seconds().map_err(lock_error)?;
    tauri::async_runtime::spawn_blocking(move || {
        enroll(&OsStore, proof.into(), now).map_err(lock_error)
    })
    .await
    .map_err(|_| join_error())?
}

fn decode_candidate(candidate: &str) -> Result<[u8; 32], LockError> {
    let decoded = STANDARD.decode(candidate).map_err(|_| LockError::Invalid)?;
    if decoded.len() != 32 || STANDARD.encode(&decoded) != candidate {
        return Err(LockError::Invalid);
    }
    decoded.try_into().map_err(|_| LockError::Invalid)
}

/// One persistent-rate-limited password attempt. `expected_slot` is the
/// compare-and-swap revision the material command returned.
#[tauri::command]
pub async fn library_lock_attempt(
    expected_slot: String,
    candidate: String,
) -> Result<Outcome, String> {
    let candidate = decode_candidate(&candidate).map_err(lock_error)?;
    let now = now_seconds().map_err(lock_error)?;
    tauri::async_runtime::spawn_blocking(move || {
        transition(
            &OsStore,
            &expected_slot,
            Change::Attempt {
                candidate,
                purpose: AttemptPurpose::Library,
            },
            now,
        )
        .map_err(lock_error)
    })
    .await
    .map_err(|_| join_error())?
}

/// One persistent-rate-limited verification for the Hidden-gallery prompt.
/// This uses the same verifier and counters but deliberately does not check
/// the offline grant's expiry or active state. It can never itself reactivate
/// offline viewing: the record state and the Library-purpose gate remain
/// authoritative for that transition.
#[tauri::command]
pub async fn library_lock_verify_password(
    expected_slot: String,
    candidate: String,
) -> Result<Outcome, String> {
    let candidate = decode_candidate(&candidate).map_err(lock_error)?;
    let now = now_seconds().map_err(lock_error)?;
    tauri::async_runtime::spawn_blocking(move || {
        transition(
            &OsStore,
            &expected_slot,
            Change::Attempt {
                candidate,
                purpose: AttemptPurpose::Hidden,
            },
            now,
        )
        .map_err(lock_error)
    })
    .await
    .map_err(|_| join_error())?
}

/// Replace the active grant's session binding after fresh online proof. The
/// authenticated record remains the account boundary: the native core compares
/// the supplied account and refuses cross-account proof.
#[tauri::command]
pub async fn library_lock_rebind(
    expected_slot: String,
    session: SessionRebindingInput,
) -> Result<Outcome, String> {
    let now = now_seconds().map_err(lock_error)?;
    tauri::async_runtime::spawn_blocking(move || {
        transition(
            &OsStore,
            &expected_slot,
            Change::RebindSession(session.into()),
            now,
        )
        .map_err(lock_error)
    })
    .await
    .map_err(|_| join_error())?
}

/// Explicitly re-enable offline viewing after revocation using fresh online
/// proof for the same account. Hidden verification has no path to this
/// transition.
#[tauri::command]
pub async fn library_lock_reactivate(
    expected_slot: String,
    session: SessionRebindingInput,
) -> Result<Outcome, String> {
    let now = now_seconds().map_err(lock_error)?;
    tauri::async_runtime::spawn_blocking(move || {
        transition(
            &OsStore,
            &expected_slot,
            Change::Reactivate(session.into()),
            now,
        )
        .map_err(lock_error)
    })
    .await
    .map_err(|_| join_error())?
}

/// Rotate the password verifier and authenticated snapshot digest in one
/// transition. The old-verifier candidate is part of the transaction: a wrong
/// answer is only the ordinary persistent failure and rotates nothing.
#[tauri::command]
pub async fn library_lock_rotate_password(
    expected_slot: String,
    rotation: PasswordRotationInput,
) -> Result<Outcome, String> {
    let candidate = decode_candidate(&rotation.candidate).map_err(lock_error)?;
    let rotation = PasswordRotation {
        session: rotation.session.into(),
        candidate,
        kdf: rotation.kdf.into(),
        verifier: rotation.verifier,
        digest: rotation.digest,
    };
    let now = now_seconds().map_err(lock_error)?;
    tauri::async_runtime::spawn_blocking(move || {
        transition(
            &OsStore,
            &expected_slot,
            Change::RotatePassword(rotation),
            now,
        )
        .map_err(lock_error)
    })
    .await
    .map_err(|_| join_error())?
}

/// Refresh rebuilt snapshot evidence after password confirmation. Password
/// material is preserved exactly; only the snapshot digest/generation, fresh
/// session binding and mutation-protection state move.
#[tauri::command]
pub async fn library_lock_refresh(
    expected_slot: String,
    refresh: SnapshotRefreshInput,
) -> Result<Outcome, String> {
    let candidate = decode_candidate(&refresh.candidate).map_err(lock_error)?;
    let refresh = SnapshotRefresh {
        session: refresh.session.into(),
        candidate,
        digest: refresh.digest,
    };
    let now = now_seconds().map_err(lock_error)?;
    tauri::async_runtime::spawn_blocking(move || {
        transition(&OsStore, &expected_slot, Change::RefreshSnapshot(refresh), now).map_err(lock_error)
    })
    .await
    .map_err(|_| join_error())?
}

/// Reset a forgotten password after fresh online proof. The native transition
/// preserves active/revoked state, so this cannot itself re-enable offline
/// viewing.
#[tauri::command]
pub async fn library_lock_reset_password(
    expected_slot: String,
    reset: PasswordResetInput,
) -> Result<Outcome, String> {
    let reset = PasswordReset {
        session: reset.session.into(),
        kdf: reset.kdf.into(),
        verifier: reset.verifier,
        digest: reset.digest,
    };
    let now = now_seconds().map_err(lock_error)?;
    tauri::async_runtime::spawn_blocking(move || {
        transition(&OsStore, &expected_slot, Change::ResetPassword(reset), now).map_err(lock_error)
    })
    .await
    .map_err(|_| join_error())?
}

/// Add one gallery identity hash to the authenticated mutation-protection
/// list. Like revocation, this must land whenever the credential store is
/// writable: expiry or clock rollback must not leave a destructive cloud
/// mutation unprotected.
#[tauri::command]
pub async fn library_lock_block(expected_slot: String, id_hash: String) -> Result<Outcome, String> {
    let now = now_seconds().map_err(lock_error)?;
    tauri::async_runtime::spawn_blocking(move || {
        transition(&OsStore, &expected_slot, Change::BlockGallery(id_hash), now).map_err(lock_error)
    })
    .await
    .map_err(|_| join_error())?
}

/// Revoke the offline grant. This deliberately has no expiry or clock gate;
/// a known sign-out or server rejection must be able to land whenever the
/// credential store is writable.
#[tauri::command]
pub async fn library_lock_revoke(expected_slot: String) -> Result<Outcome, String> {
    let now = now_seconds().map_err(lock_error)?;
    tauri::async_runtime::spawn_blocking(move || {
        transition(&OsStore, &expected_slot, Change::Revoke, now).map_err(lock_error)
    })
    .await
    .map_err(|_| join_error())?
}

/// Resolve an interrupted authenticated transaction. Recovery is explicit:
/// launch remains read-only and fail-closed until the user chooses repair.
#[tauri::command]
pub async fn library_lock_recover() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| recover_pending(&OsStore).map_err(lock_error))
        .await
        .map_err(|_| join_error())?
}
