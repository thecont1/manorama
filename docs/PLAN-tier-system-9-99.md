# Historical plan: 9/99 (superseded)

Retired by owner decision on 2026-12-25 for 0.7.0. Do not implement this plan.
See AGENTS.md invariants 5 and 12 and docs/manorama-redesign-decisions.md.

Status: implemented; production rollout pending. Owner decisions locked 2026-12-05.
Supersedes: the temporary/permanent retention model and every document section
that depends on it.

## The model

One number per tier. Every gallery — Cloud or Local, on any device — draws from
one account-wide budget: **9 for Free, 99 for Visionary**. Galleries never
expire; they persist until the owner deletes them. Camera Roll is a Visionary
feature with a one-month free trial anchored at sign-up, revoked on downgrade.

## Locked decisions

| # | Decision |
|---|---|
| Migration | Hard rewrite. No paying users exist; no grandfathering machinery |
| Over-cap reachability | Only via downgrade (creation is blocked at the cap) |
| Downgrade semantics | First 9 galleries **by chronological order** stay live; the rest become **read-only** |
| Read-only meaning | Publicly served at their URLs exactly as to any visitor — the audience never suffers for the owner's account state. The owner cannot curate, edit, republish, reorder, hide, or otherwise manage them |
| Revival | Read-only is reversible state, not deletion. Re-upgrading restores full control a month or a year later, untouched |
| Read-only signal | **Desaturated covers** in the Library — grayscale applies to covers only, and to strips where these galleries are pinned (or where future features expand galleries into strips). Titles stay live ink; no colour returns on hover — the grey is honest state, not a tease |
| Camera Roll trial | One calendar month from opt-in and first usable index (`users.camera_roll_trial_started_at`). Sample photographs remain available indefinitely. Enforcement is client-side — scanning and clustering are on-device by design, so the honest boundary sits at server-mediated creation (graduation/publishing). No countdown UI; email reminders belong to the maturity era |
| Camera Roll data | Nothing to preserve — clusters regenerate on every load; disabling is lossless |
| Counting | Cloud galleries count 1 each, account-wide. Local galleries count 1 per device-mirror — the same folder on two devices counts 2. Hidden galleries count. Pin strips do not (they are views, not galleries) |
| Races | Enforce-and-apologize — check-then-act is acceptable; over-cap stragglers degrade into read-only rather than rejecting sync batches |
| Trial anchor for existing accounts | Trivial population (owner + two friendly testers); anchor at `created_at`, reset by hand if needed |

## What collapses

The temporary/permanent machine — the largest complexity mass in the account
system — is deleted outright:

- `retained` / `pipeline` retention classes and the retention decision
- `expires_at` clocks and the expiry sweep
- The temporary↔permanent atomic swap (retention, expiry *and* pinned position
  in one move) and its UI
- Invariant 11 (pin↔permanence laundering guard) — pins become pure display
- The `setUserTier` promotion batch
- Expiry banners, countdown copy, retention sentences in settings and rails

## What is born

**`read_only` state** on cloud galleries and device-gallery mirrors — the real
new surface area of this plan:

- The flag itself (schema: `read_only` on `galleries` and `device_galleries`)
- Enforcement in every owner-facing mutation path — the honest refusals.
  Missing one path is the expected bug class of this project.
- Grayscale rendering of covers/strips in the Library
- Sync propagation so devices honour the state for local galleries

**Trial state**: `trialEndsAt` derived from `users.created_at` in the account
payload; apps gate the Camera Roll surface on tier-or-trial; graduation is
hard-gated server-side as a creation path.

## Implementation phases

**Phase 1 — Core accounting rewrite.** `packages/core/account.ts`: 9/99 flat
limits, one counting function, cap-check replacing the retention decision.
Schema migration adds `read_only` to both tables; `retention`/`expires_at`
deprecated in place (dropped later via the 0022/0023 two-step pattern).
`setUserTier` rewritten: downgrade → chronological first-N live, rest read-only;
upgrade → all flags cleared. AGENTS.md invariants 5, 11, 12 rewritten in the
same commit — they are load-bearing documentation.

**Phase 2 — Enforcement unification.** One gate function; the five creation
paths route through it: web quick-add, device sync, Camera Roll graduation,
folder extraction, copies. Enforce-and-apologize reconciliation for races.

**Phase 3 — Read-only surfaces.** Mutation paths refuse with honest copy;
Library strips/covers desaturate; sync propagates the flag; the owner sees
why and what to do.

**Phase 4 — Camera Roll gating.** Trial in the account payload; apps gate the
surface; graduation hard-gated server-side; downgrade clears access at next
sync.

**Phase 5 — Copy and chrome.** Pricing table rewrite (temporary row gone;
local row becomes the shared count; Camera Roll row with trial note). Rail
account line simplifies to "hosting N of 9/99 galleries". Pin-choice sheet
loses permanence language. Upgrade prompts at the cap.

**Phase 6 — Legacy deletion.** Dead code sweep: swap UI, expiry machinery,
pipeline banners, retention test suites rewritten, acceptance specs updated.

**Order of attack**: 1+2 as one logical change, then 3, then 4, then 5+6 as
cleanup. Each phase commits to main independently with the suite green.

## Honest flags

- The read-only enforcement surface is the real work, not the accounting.
  Every mutation path — reorder, hide, edit, publish settings, delete, sync
  writes — must learn the refusal.
- "Instant" Camera Roll revocation means "at next sync/app launch" — enforcement
  is client-side by architectural necessity, and that is acceptable.
- Verification duty: invariant 13 (never upscale/re-encode) is unaffected —
  grayscale is a rendering effect on thumbnails, never a byte transformation.
