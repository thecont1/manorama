# Owner operations

Manorama has no public user directory or gallery index. The private master operations console lives at **`/opman`** and is available only to the immutable Dropbox identity configured as `MASTER_DROPBOX_SUBJECT`.

## Configure the master account

Open `/opman`. If there is no valid session, it sends the browser through the existing Dropbox OAuth flow and returns to `/opman` after sign-in. No separate operations password exists or is needed.

After the owner has signed in once, read the immutable Dropbox subject returned by Dropbox (`dbid:…`) from the account’s `auth_identities` row and set `MASTER_DROPBOX_SUBJECT` as a protected Worker secret. It is an identity selector, not a credential; do not use a display name, email address, editable owner slug, or password. The check resolves the configured Dropbox subject to its current Manorama account, so the account may retain its normal `acct_<UUID>` internal ID.

If the binding is absent, `/opman`, the account-monitoring API, and site-wide ad suppression management fail closed. A normal signed-in owner can still maintain their own galleries, but cannot access master controls.

## Monitor accounts

Open `/opman` while signed in as the master account. A summary strip above the table totals the real owners — operator accounts are excluded from the figures but still listed — with signups and active accounts over the last 7 and 30 days, gallery activation, gallery/media/read-only totals, the source-provider mix, and one chip per country that filters the table when clicked.

Each row shows:

- display name, owner slug, primary sign-in provider, tier, immutable account ID, creation date, and last-active time;
- gallery count with read-only/hidden/Local-mirror detail, total media items, the gallery source mix (Dropbox, Google Drive, iCloud, and so on — never the links themselves), and the latest gallery date;
- the account's live app devices by type (Mac, Windows, Linux, iPhone, iPad, Android — a device unseen for 180 days drops off the list), or "web only" for accounts that have only signed in on the web;
- a "linked sign-ins" note only when an account has more than one sign-in method;
- the last recorded country — Cloudflare's geo-IP report at the most recent accepted write; a VPN shows its exit country, a visit Cloudflare cannot place keeps the previous country rather than blanking it, and a genuine country change can take up to 15 minutes to appear; accounts with no recorded activity show "Not yet seen";
- a persistent **Master** role badge.

Every column sorts, and the country chips filter the table client-side. The master-grant API (`PUT /api/admin/users/:accountId/master`) remains available for additional operators even though the table does not expose it.

The console intentionally does not show image bytes, source URLs, OAuth provider subjects, or gallery contents. The list is unbounded — every account renders — until the base grows large enough to need paging again.

## Cost to serve

The private panel after Plans and Revenue uses the selected 7, 28 or 90 UTC days including today. The production Worker samples 5% of dynamic requests outside the console. Migration 0034 adds daily counters. Only production enables SERVICE_SAMPLES; staging shares D1 but does not write or read those counters. A missing table or disabled collector leaves the rest of opman available. No sample does not mean zero cost.

Authenticated traffic is classified by verified plan at request time. Account totals, active owners and Cloud manifest bytes reflect the current cohort. The operator switch excludes identified operator traffic by default. Anonymous media proxies and other unattributed requests stay in a shared pool; public traffic is never assigned to an owner on a guess. Neither an image request nor a prefetch counts as a page view. No visitor, gallery or account identifier, path or source URL is stored in the counters. A best-effort sweep removes days older than 90 days on subsequent writes.

The default scenario assumes 5 CPU ms, 10 D1 rows read and 0.05 rows written per Worker request. Replace these with representative averages from the provider dashboard. These are assumptions, not measured CPU or row usage. Costs for the selected period use marginal prices and today's Cloud manifest bytes prorated over 30 days. They omit database overhead, indexes, other tables and other services. The separate monthly scenario applies the Workers Paid base and included usage once across all owners. It is not a reconciliation of a Cloudflare invoice. Inputs reset on reload.

Rate cards: [Workers](https://developers.cloudflare.com/workers/platform/pricing/) and [D1](https://developers.cloudflare.com/d1/platform/pricing/). Review the constants in app/lib/service-cost.ts when prices change.

## Delete a user

Choose **Delete account** beside the account and type the exact immutable account ID into the confirmation prompt. The API then removes that account's Manorama rows, including galleries, device-gallery catalogues, sign-in identities, and auth flows. It does not delete files at Dropbox, Google, Apple, or another external source. The master account cannot delete itself from this console.

Account self-deletion remains available to each signed-in user through the existing account settings surface.

## Global settings

The **Global presentation** section manages site-wide ad-plate suppression by UTC day or ISO-3166 alpha-2 viewer country. `IN` means Cloudflare’s Geo-IP country code for the viewer’s current request, not that the account lives in India. The public `/api/ads/visibility` response reads `request.cf.country`, returns an empty region when Cloudflare cannot determine it, and fails open by showing the plate. These controls call the same protected suppression API used by the ad policy and are master-only.

Additional masters are stored in `master_accounts`. The configured Dropbox-subject master is the bootstrap operator and cannot be revoked from the console; the current operator also cannot revoke their own access. This prevents the last known owner from locking out all operators.
