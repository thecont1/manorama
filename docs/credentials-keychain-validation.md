# Credential keychain: real-Keychain validation evidence

1 January 2026, `feat/credentials-w2` worktree. The custody key design in
`macos/ManoramaMac/CredentialCustody.swift` was exercised against the real
macOS Keychain — not the injected in-memory fakes the automated lane uses —
in a progression of signing contexts. Two implementation defects were found
and fixed as a direct result; the corrected implementation then passed the
full behavioural sequence end to end. Probe source:
`scripts/credentials/keychain-probe.swift`.

## Method

A small probe binary linking the production `CredentialKeychain.system` path
was compiled and run in five signing configurations. Insert probes used a
fresh random account per run; everything written was deleted afterwards and
the deletion verified. No vault keys, account keys or user data were touched.

## Results by signing configuration

| Configuration | Insert result |
|---|---|
| Unsigned (ad-hoc) binary | `-34018 errSecMissingEntitlement` |
| Apple Development signed, no entitlements | `-34018 errSecMissingEntitlement` |
| Apple Development signed, `keychain-access-groups` declared, no embedded profile | process refused at exec — prints nothing, exits immediately |
| Developer ID signed, entitlements + embedded `manorama-mac-developer-id` profile | entitlement accepted; insert reaches securityd |
| Same, final implementation | **full pass** |

The data-protection keychain does not accept writes from any build without
the keychain-access-group entitlement, and a build that declares the group
without the embedded provisioning profile to authorise it does not run at
all. Direct debug builds therefore cannot use credential custody — the same
constraint the vault already documents for shared storage, not a new burden.

## Accessibility-class matrix

Measured inside the fully entitled, profiled build — same binary, same
signing, one variable at a time:

| Accessibility class | Insert result |
|---|---|
| `kSecAttrAccessibleAfterFirstUnlock` | 0 (success) |
| `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` | **0 (success)** |
| `kSecAttrAccessibleWhenUnlocked` | `-25308 errSecInteractionNotAllowed` |
| `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` | `-25308 errSecInteractionNotAllowed` |
| no access group in query, `AfterFirstUnlock` | 0 (success) |

The `WhenUnlocked` family is refused outright on macOS, interactively or
otherwise — securityd never even reaches the write. This is not a session
artefact: the `AfterFirstUnlock` writes succeed in the identical process
and session. The vault's existing use of `AfterFirstUnlock` for gallery
keys is the same constraint, discovered earlier.

## Implementation changes validated

1. **Accessibility class corrected** from `WhenUnlockedThisDeviceOnly` to
   `AfterFirstUnlockThisDeviceOnly`. Without the correction the design could
   never have written a key on macOS, in any build. The exposure difference
   on this platform is small and consistent with the vault's existing
   posture: the item is device-only, FileVault covers it at rest, and the
   practical boundary is login and reboot — macOS does not re-lock the
   data-protection keychain at screen lock the way iOS locks a device.
   **The W2 plan's phrase "readable only while unlocked" is iOS semantics
   and cannot be implemented literally on macOS; the strongest class the
   platform accepts is what is now used. This needs a plan-document
   clarification, not silent acceptance.**
2. **Explicit access group** `373K7W3LKU.manorama.shared` added to every
   query. Without it the system infers the first entitled group; explicit
   binding fails closed if entitlement ordering ever changes, and matches
   the vault's own query shape exactly.

## Final behavioural sequence, all passing

In the Developer-ID-signed, entitled, profiled probe bundle:

- loading a never-written account refuses with `.unavailable`
- key creation succeeds and yields exactly 32 bytes
- same-process readback matches the created key byte-for-byte
- a second create returns the same key rather than diverging
- **cross-process readback matches** — persistence across restarts confirmed
- cleanup deletes the item; a later read confirms absence

## Remaining unvalidated surfaces

- Locked-keychain runtime behaviour (item inaccessible while the keychain is
  locked) — untestable without locking this machine's keychain, which is a
  user-interactive experiment.
- The App Store provisioning profile shape — the probe used the Developer ID
  profile; the App Store profile carries the same wildcard group, but the
  pairing is unverified here.
- Behaviour inside the real manorama app process — the probe ran in a
  purpose-built bundle with the same identifiers and entitlements, not the
  shipping executable.
- iCloud-sync edge cases are excluded by construction
  (`kSecAttrSynchronizable: false` is in every query and asserted in the
  automated lane).
