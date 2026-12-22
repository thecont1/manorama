import type { CloudOwnershipExclusion } from './offline-ownership'
import type { LocalOwnershipExclusion } from './offline-local-ownership'

/** Per-reason exclusion counts shared by the enrollment and security
 *  sheets. Both rebuild rows from current custody and owe the owner the
 *  same accurate, human-readable accounting of what was left out. */
export type OfflineOwnershipSummary = {
  copyMissing: number
  unverified: number
  concealed: number
  stale: number
}

export const summarizeOfflineExclusions = (
  exclusions: readonly (CloudOwnershipExclusion | LocalOwnershipExclusion)[],
): OfflineOwnershipSummary => {
  const summary: OfflineOwnershipSummary = { copyMissing: 0, unverified: 0, concealed: 0, stale: 0 }
  for (const exclusion of exclusions) {
    if (exclusion.reason === 'copy-missing') summary.copyMissing += 1
    else if (exclusion.reason === 'all-concealed') summary.concealed += 1
    else if (exclusion.reason === 'stale-copy') summary.stale += 1
    else summary.unverified += 1
  }
  return summary
}

const part = (count: number, singular: string, plural: string): string =>
  count === 1 ? `One gallery ${singular}` : `${count} galleries ${plural}`

/** Human-readable nonzero reasons only — a zero count says nothing, and the
 *  raw reason names stay inside diagnostics. */
export const offlineExclusionSummaryText = (summary: OfflineOwnershipSummary): string => {
  const parts: string[] = []
  if (summary.copyMissing > 0) parts.push(part(summary.copyMissing, 'is not saved on this device', 'are not saved on this device'))
  if (summary.stale > 0) parts.push(part(summary.stale, 'needs updating', 'need updating'))
  if (summary.concealed > 0) parts.push(part(summary.concealed, 'has no visible photographs', 'have no visible photographs'))
  if (summary.unverified > 0) parts.push(part(summary.unverified, 'could not be verified', 'could not be verified'))
  return parts.join(' · ')
}
