# W2 credential custody and publication lifecycle checks

Pilot base `8d38abd6`; isolated `feat/credentials-w2` worktree. This slice is
native-only and offline: it implements the durable local publication state
machine and encrypted metadata backup, but no W3-W5 adapter, network call,
signing operation, registration service, publishing action, UI or renderer
access.

## Focused verification

Run from the worktree root:

```sh
bash scripts/test-credential-lifecycle.sh
```

The script owns a temporary output directory, compiles the custody, store,
lifecycle, backup and boundary-check sources with `xcrun swiftc
-swift-version 6 -DCREDENTIAL_PILOT -DCREDENTIAL_STORE_CHECKS`, runs the
resulting binary and removes the temporary output. Latest result: **706 PASS
lines, 0 failures, `ALL PASS`, exit 0, no compiler warnings**. The suite is
also invoked at the end of `scripts/test-macos-boundary.sh` so the normal
macOS boundary lane cannot bypass it. The production compile is separately
typechecked with test hooks disabled:

```sh
xcrun swiftc -swift-version 6 -DCREDENTIAL_PILOT -typecheck \
  macos/ManoramaMac/Credential{Store,Custody,Lifecycle,Backup}.swift
```

Latest result: **exit 0, no diagnostics**.

The original custody and prepared-record checks remain included. Lifecycle
checks additionally cover the two-item happy path through approval, signing,
sealing, registration, upload, verified folder, link, publication and partial
withdrawal; fresh-store rereads after every accepted event; v1 revision-zero
upgrade to v2; uncertain restart state for sign/register/upload/link/publish/
withdraw begins; skipped stages; stale revisions; invalid indexes; wrong
tokens, store IDs, final digests, folder digests and receipts; empty and
oversized evidence; repeated store IDs; approval-mismatch abandonment;
conflicting and same-digest retry after authoritative non-application;
abandonment during registration, signing and linking with late truth;
withdrawal history preserving link and gallery identifiers; damaged and
unknown versions; locked account behaviour; edition discovery including
damaged identifiers; backup wrong passphrase/account, corruption, truncation,
empty passphrase, duplicate, older, newer and missing restores; no plaintext
account, codes or secrets in disk state or backup; no restore over damaged
state; empty-device restore key provisioning; nonblocking directory lock
refusal; and deterministic before-install ENOSPC and after-rename
interruption injection; seal attempts while another request is pending;
repeated abandonment; duplicate withdrawal requests; withdrawal begins
without confirmed registration or pending removal; verified-folder attempts
while abandoned or recovery-only; verified-folder snapshot mismatch
persisting abandonment and queuing withdrawals for confirmed registrations;
mismatched begins on already-published editions failing rather than silently
abandoning; incoherent decoded states rejected by cross-item schema
validation (prepared/approval agreement, stage-rank spread, link/gallery/
verified-folder consistency, withdrawal preconditions, pending-operation
begin rules, not-applied index/uniqueness/digest consistency, store-ID hash
agreement and lineage self-consistency); and alternate v1 secrets generated
for the same edition UUID in a second isolated profile failing closed
instead of being silently accepted over advanced local state. The
interruption checks prove that reopening finds either the old valid snapshot
or the new valid snapshot.

Crash recovery is additionally exercised in real child processes: the harness
re-executes itself per revision with a synthetic fixed test key in an
isolated temporary profile, drives a valid one-item route through publication
and withdrawal, and terminates with `_exit(73)` immediately after the durable
write at each revision 0 through 16, including pending steps. The parent
reopens the same fixture and verifies the exact stage, pending operation,
removal state and revision with no automatic advancement. All seventeen
child exits and reopens pass.

## Durable-state contract implemented

Version 1 prepared files remain create-only inputs. Opening one through the
publication API yields revision zero; the first accepted lifecycle event
rewrites the same file as version 2 with AES-GCM authenticated data
`["manorama.credential.publication","2",account,edition.uuidString]`. The
store never overwrites an unknown, unauthenticated, malformed or locked file.
Reads require a regular non-symlink file within the approximately 48 MiB
ciphertext bound; record opens use `O_NOFOLLOW|O_NONBLOCK` so a hostile FIFO
cannot block the reader, and output size is bounded before replacement.
Writes use one temporary owner-only file, full writes,
`F_FULLFSYNC`, atomic no-clobber creation or atomic replacement, and a
directory sync. Revision-checked read-modify-write operations hold a
nonblocking advisory `flock` on an `O_DIRECTORY|O_NOFOLLOW` directory
descriptor and fail closed when busy. Preparation holds the same directory
lock across key provisioning and file creation. A single validated key is
loaded before reading the record and threaded through the whole read or
read-modify-write transaction, so a Keychain key replaced mid-transaction
cannot re-encrypt records under a different identity. The version-2 durable
format is a draft and has not been released; no migration compatibility is
owed to it yet.

Every accepted event increments the revision once, appends one lineage digest
and is written through before returning. Invalid events do not transition or
write. The reducer keeps ordered prepared identities, requires 32-byte
digests, bounded non-empty evidence and identifiers, exact pending-token
matches, stage order and deterministic verified-folder digests. Registration
store IDs are SHA-256 hashes of the stored manifest bytes and repeats are
rejected. `editions()` is read-only discovery under the guarded account key;
it includes damaged identifiers so opening can report damage. There is no
implicit retry, resume, network traffic or inference of remote absence.

The approval snapshot is trusted native input: a 32-byte digest over the
ordered source selection, source content, requested visibility, audience,
destination and account. W2 does not define that upstream canonicalisation
or verify the evidence semantics; it only requires the digest and exact
snapshot equality for non-withdrawal begins. A mismatch persists visible
abandonment and queues withdrawal for confirmed registrations instead of
silently resuming. Each request digest is a domain-separated digest binding the
operation kind, item index and exact stable request bytes: one digest may never
name a different operation, so a digest proven not applied for one operation can
never be reused to issue another, and a pending intent whose operation/digest
pairing disagrees with a recorded failure is incoherent. Semantic signing validation, receipt proof, authoritative
remote verification, challenge consumption, remote reconciliation and the
decision that `confirmedNotApplied` is authoritative are obligations of the
trusted native caller and future W3-W5 adapters, not of this reducer.

## Backup contract implemented

Backup is explicit and per edition. The portable `MCB1` envelope carries the
edition and a random 16-byte salt in its header. The raw UTF-8 passphrase is
never trimmed and empty passphrases are rejected. CommonCrypto
PBKDF2-HMAC-SHA256 uses 600,000 iterations, matching `app/lib/key-vault.ts`,
and derives a 32-byte AES-GCM key. The versioned header and account are
authenticated; the encrypted payload is bound to both edition and account and
contains no device key. Lengths are bounded. Restore authenticates and schema
validates before obtaining the target key or touching local state.

Restore is conservative: exact duplicates are idempotent, older ancestor
snapshots leave newer local state intact, and conflicting or newer distinct
histories are rejected for manual resolution. Ancestry requires exact ordered
prepared-identity equality plus a lineage prefix match, and each nonzero
snapshot's final lineage digest must reproduce the sorted-key canonical hash
of the snapshot without that entry, so a v1 file minted for the same edition
UUID in another profile is a conflict rather than an ancestor. Backup and
restore reject empty accounts; backup input length is validated before
copying and output length before returning. Damaged local state is
preserved. A missing edition is written recovery-only, marked as possibly
having remote effects even without a recorded intent, blocked from further
publication and not automatically withdrawn. When the target profile is
empty, restore may use the store's guarded create-capable key path; existing
or damaged entries keep it read-only.

The KDF parameters and portable envelope need independent cryptographic
review before production. Because this slice is `@MainActor`-isolated and
performs file and PBKDF work synchronously, integration must move expensive
I/O and derivation off the UI-critical path without weakening custody or
atomicity before any UI uses it.

## Remaining limitations

No real Keychain, private files, provider data, network service, external
signing service, production UI or app sharing path was used. Keychain checks
use injected in-memory fakes, not signed-app entitlements or a real macOS
Keychain. Hostile concurrent processes, power loss and full-disk conditions were not
physically exercised; directory locking and atomicity are locally injected
checks, and crash recovery is verified only for immediate post-write process
termination in a loopback-free local harness, not mid-write power failure. The reducer does not validate C2PA semantics, signatures, timestamps,
receipts, upload bytes or remote folder contents. Backup compatibility is
limited to this draft envelope. No deployment, activation, registration or
release approval is implied.
