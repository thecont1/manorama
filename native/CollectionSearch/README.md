# C2: local search session

This headless Swift package shares its ranker with the C1 blind review. It
is not linked into release apps. No winning model or similarity cutoff is
assumed. A page contains nearest candidates, not claims of relevance.

## Host contract

Use one Search actor and one private PrintStore per account and authorised
source. The shell owns permissions, entitlement, key custody, lock state and
the source revision. Never take a file path, version or model from the renderer.
Only pass current eligible event members, with a stable nonempty version that
changes on edit. The signature must include the exact model export, revision,
input dimensions, orientation, preprocessing and float32 width. The host must
check source revision again before presenting results to an asynchronous caller.

- Begin on explicit request. A new token invalidates old jobs. Prepare the
  examples, their events and then recent frames. A blocked example is not
  a negative result. Unavailable inputs are retried only on explicit resume.
- Keep means membership in the current selection. Related means omit without
  negative training. Reject supplies negative feedback; useAsExample explicitly
  broadens the query. Never infer taste from scrolling. Only unseen pages rerank.
  Saved membership, long-lived rejections and notes are not stored in this cache.
- Bind PhotoKit to the current authorised snapshot; local-only requests reject
  degraded responses. The Mac caller must obtain a verified regular-file lease
  and check locality before opening it. The adapter reads the descriptor, not
  a newly resolved pathname. The OS may revoke access; check again on return.
- Keep SQLite under a dedicated private Application Support directory. The
  database contains binary prints and identifiers, not image data. It is not
  an encrypted Vault. Do not reuse a directory across actors or accounts.
  Pause before lock. Cancel invalidates tokens; explicit clear also removes
  stored prints. Reconcile removals on permission changes before serving results.
- The scheduler is a policy loop, not an OS task registration. The host must
  supply current conditions, pause on expiration/lock, clear on revocation and
  discard late callbacks. No background grant means no background work.

## Verification from repository root

```sh
D=$(mktemp -d)
S=native/CollectionSearch/Sources/CollectionSearch
swift test --package-path native/CollectionSearch --scratch-path "$D/search"
swiftc -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" -target arm64-apple-ios17.0-simulator -typecheck "$S"/*.swift
swiftc -O "$S"/*.swift scripts/collections/IndexBench.swift -o "$D/bench"
/usr/bin/time -l "$D/bench"
```

M1 Max, macOS 27.2.1, 20,000 deterministic synthetic float32 rows, one
example. The benchmark checks identical top-20 IDs after reloading, without
decoding photographs or running a vision model. Times are single runs.

| Width | SQLite bytes | First query | Reopen | Repeat query |
|---|---:|---:|---:|---:|
| 384 | 33,193,984 | 63 ms | 133 ms | 62 ms |
| 768 | 65,978,368 | 107 ms | 200 ms | 97 ms |

Peak process RSS across the run: 128,221,184 bytes. A 4 KiB WITHOUT ROWID
layout needed about 95 MB at either width. A 16 KiB rowid table avoided
overflow pages; reading vectors lazily avoided a second full matrix.

Still gated: private archive quality review, model and threshold choice,
app-facing commands and lifecycle wiring, real device energy, memory and
timing, and OS task expiry tests. No UI, installation or rollout.
