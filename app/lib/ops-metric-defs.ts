/**
 * Metric definitions for the ops console — the contract from the revamp
 * plan §5. The UI tooltips and the unit tests both read this module, so a
 * definition can never drift between what the console claims and what the
 * fold actually computes.
 *
 * `source` names the table (or fold) the number comes from — it is shown
 * in the tooltip verbatim, per the plan's "definitions on demand" rule.
 */

export type OpsMetricDef = {
  key: string
  label: string
  /** Exact definition, in the plan's words where possible. */
  definition: string
  /** Table or fold the number is computed from. */
  source: string
  unit: 'count' | 'ratio' | 'percent'
}

export const OPS_METRIC_DEFS: Record<string, OpsMetricDef> = {
  newOwners: {
    key: 'newOwners', label: 'New owners',
    definition: 'Accounts created in the selected period.',
    source: 'users.created_at', unit: 'count',
  },
  wao: {
    key: 'wao', label: 'Weekly active owners',
    definition: 'Distinct owners with an activity day in the last 7 days.',
    source: 'account_activity_days', unit: 'count',
  },
  waoGrowth: {
    key: 'waoGrowth', label: 'WAO growth',
    definition: '4-week average week-over-week growth of weekly active owners.',
    source: 'account_activity_days', unit: 'percent',
  },
  stickiness: {
    key: 'stickiness', label: 'Stickiness',
    definition: 'Average daily actives over 28 days ÷ owners active in those 28 days.',
    source: 'account_activity_days', unit: 'ratio',
  },
  active7d: {
    key: 'active7d', label: 'Active (7d)',
    definition: 'Owners with an activity day in the last 7 days.',
    source: 'account_activity_days', unit: 'count',
  },
  active28d: {
    key: 'active28d', label: 'Active (28d)',
    definition: 'Owners with an activity day in the last 28 days.',
    source: 'account_activity_days', unit: 'count',
  },
  activation: {
    key: 'activation', label: 'Activation (7d)',
    definition: 'Share of owners created ≥7 days ago who made their first gallery within 7 days of signup.',
    source: 'galleries.created_at vs users.created_at', unit: 'ratio',
  },
  shared7d: {
    key: 'shared7d', label: 'Shared (7d)',
    definition: 'Copied or shared a gallery link from the dashboard or app within 7 days of signup.',
    source: 'owner_events kind=link_shared', unit: 'ratio',
  },
  returnedW2: {
    key: 'returnedW2', label: 'Returned W2',
    definition: 'Share of a signup cohort with an activity day in days 8–14 after signup.',
    source: 'account_activity_days', unit: 'ratio',
  },
  w4retention: {
    key: 'w4retention', label: 'Week-4 retention',
    definition: 'Share of owners created ≥28 days ago with an activity day in days 21–27 after signup.',
    source: 'account_activity_days', unit: 'ratio',
  },
  onNative: {
    key: 'onNative', label: 'On native',
    definition: 'Owners with at least one live device (existing isDeviceExpired rule).',
    source: 'devices', unit: 'count',
  },
  galleries: {
    key: 'galleries', label: 'Galleries',
    definition: 'Cloud galleries plus local mirrors, account-wide (invariant 12).',
    source: 'galleries + device_galleries', unit: 'count',
  },
  media: {
    key: 'media', label: 'Media items',
    definition: 'Total images and videos across all cloud gallery manifests.',
    source: 'galleries.images_json', unit: 'count',
  },
  paid: {
    key: 'paid', label: 'Paid owners',
    definition: 'Accounts on the pro tier.',
    source: 'users.tier', unit: 'count',
  },
  paidShare: {
    key: 'paidShare', label: 'Paid share of free actives',
    definition: 'Paid owners as a share of owners active in the last 28 days.',
    source: 'users.tier + account_activity_days', unit: 'ratio',
  },
  nearCap: {
    key: 'nearCap', label: 'Near cap',
    definition: 'Free owners with 7–9 galleries account-wide.',
    source: 'galleries + device_galleries', unit: 'count',
  },
  atCap: {
    key: 'atCap', label: 'At cap',
    definition: 'Free owners at the 9-gallery account-wide cap.',
    source: 'galleries + device_galleries', unit: 'count',
  },
  readOnly: {
    key: 'readOnly', label: 'Read-only galleries',
    definition: 'Galleries with read_only = 1, and the owners they belong to.',
    source: 'galleries.read_only + device_galleries.read_only', unit: 'count',
  },
  conversions: {
    key: 'conversions', label: 'Conversions',
    definition: 'Free→pro transitions in the period ÷ free owners at period start.',
    source: 'owner_events kind=tier_changed', unit: 'ratio',
  },
  churn: {
    key: 'churn', label: 'Churn',
    definition: 'Pro→free transitions in the period, split by source (webhook / admin / expiry).',
    source: 'owner_events kind=tier_changed', unit: 'count',
  },
  sourceFailures: {
    key: 'sourceFailures', label: 'Scan failures',
    definition: 'source_scan_failed owner events per provider, by stable error class.',
    source: 'owner_events kind=source_scan_failed', unit: 'count',
  },
  viewerReferred: {
    key: 'viewerReferred', label: 'Viewer-referred signups',
    definition: 'Signups whose attribution is via=gallery — they clicked "Make your own" on someone\'s gallery and completed sign-in.',
    source: 'signup_attribution', unit: 'count',
  },
  referralK: {
    key: 'referralK', label: 'Owner-referral k',
    definition: 'Viewer-referred signups in the period ÷ owners active in the last 7 days who shared a link in the period.',
    source: 'signup_attribution + owner_events', unit: 'ratio',
  },
}

export const opsMetricDef = (key: string): OpsMetricDef | null => OPS_METRIC_DEFS[key] ?? null
