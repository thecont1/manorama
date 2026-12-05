/**
 * The Free vs Visionary comparison, as data.
 *
 * The table holds only the rows where the plans differ — the strongest
 * upgrade reasons first. What both plans share is stated once below the
 * table, in SHARED_FEATURES, instead of five identical "Included" cells.
 *
 * Every row was traced to the code that enforces it during implementation;
 * the `codeRef` on each row says where. Where the plan asked for a
 * "Verify" before the copy could ship, the answer is recorded here and in
 * the handover.
 */

import { LIMITS } from './home-manifest'

export type EntitlementRow = {
  label: string
  free: string
  visionary: string
  /** A short qualifier shown under the row. */
  note?: string
  /** True when the cells are the offer's headline numbers. */
  bigCells?: boolean
  /** Where the behaviour is enforced. */
  codeRef: string
}

export const ENTITLEMENTS: EntitlementRow[] = [
  {
    label: 'Cloud and Local galleries',
    free: String(LIMITS.free),
    visionary: String(LIMITS.visionary),
    note: 'One shared account-wide count. Each device mirror counts once; hidden galleries count too.',
    bigCells: true,
    codeRef: 'packages/core/account.ts (FREE_GALLERY_LIMIT, PAID_GALLERY_LIMIT)',
  },
  {
    label: 'Camera Roll in the apps',
    free: 'One-month trial from sign-up',
    visionary: 'Included',
    codeRef: 'packages/core/account.ts (Camera Roll tier and trial policy)',
  },
  {
    label: 'Offline copies on iPhone and iPad',
    free: 'Up to 256 MB',
    visionary: 'Choose a larger allowance',
    codeRef: 'native/lib/vault.ts:9; native/lib/vault-settings.ts:14-18,78-88',
  },
  {
    label: "Browse everything you've saved on iPhone and iPad",
    free: 'This gallery',
    visionary: 'All saved galleries',
    codeRef: 'native/islands/GlobalView.tsx:179-186',
  },
]

/**
 * What both plans include, stated once rather than repeated in matched
 * cells. The sources entry links to the register in the Unify band.
 */
export const SHARED_FEATURES: { label: string; href?: string; codeRef: string }[] = [
  // Verified during implementation: a grep of app/islands/Viewer.tsx and
  // app/components/viewer/* for tier branches returns nothing.
  { label: 'The same viewing', codeRef: 'app/islands/Viewer.tsx (no tier branch)' },
  { label: 'All supported cloud sources', href: '#unify', codeRef: 'app/lib/sources.ts:22,53; app/lib/proton-client.ts:263-265; app/lib/encrypted-client.ts:26-27' },
  { label: 'Your Library noticing new photographs in editable galleries by itself', codeRef: 'app/lib/source-freshness.ts; app/islands/Admin.tsx:209-264 (Library-load probe)' },
  { label: 'Saving shared galleries', codeRef: 'app/api.ts:726+ (POST /api/galleries/adopt, createGalleryWithinLimit)' },
  { label: 'Public sharing, even for read-only galleries', codeRef: 'app/routes/[owner]/[slug].tsx' },
  { label: 'Editing galleries within your allowance', codeRef: 'app/lib/gallery-policy.ts (assertGalleryEditable)' },
  { label: 'Galleries never expire', codeRef: 'packages/core/account.ts' },
]
