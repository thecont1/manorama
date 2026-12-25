import type { AdFrame } from '../../packages/core/adframe'
import { houseAdFrameFor, HOUSE_AD_FRAME } from '../../packages/core/adframe'
import { normalizeApiBase } from './api'

export type AdTier = 'free' | 'pro'

export type AdPolicyInput = {
  tier: AdTier
  /** Master switch from the Worker: false hides every plate for the day or
   *  region. Undefined (offline, unanswered) means show — suppression is a
   *  courtesy, not a gate. */
  visible?: boolean
  /** Surface scope ('gallery-slug', 'library') seeding which house creative
   *  the plate carries this UTC day. Unseeded keeps the base house frame. */
  seedKey?: string
}

export { HOUSE_AD_FRAME }

export type AdVisibility = {
  show: boolean
  day?: string
  region?: string
}

/** Asks the Worker whether plates show for this viewer's day and geo region.
 *  Fail-open by design: a missed answer — offline gallery, unreachable API —
 *  keeps the cadence; the master switch only ever *suppresses*. */
export const fetchAdVisibility = async (apiBase: string): Promise<AdVisibility> => {
  try {
    const response = await fetch(`${normalizeApiBase(apiBase)}/api/ads/visibility`)
    if (response.ok) {
      const body = (await response.json()) as Partial<AdVisibility>
      return { show: body.show !== false, day: body.day, region: body.region }
    }
  } catch {
    // Unreachable means unanswered, not suppressed.
  }
  return { show: true }
}

export const adFrameFor = async ({ visible, seedKey }: AdPolicyInput): Promise<AdFrame | null> => {
  if (visible === false) return null
  return seedKey ? houseAdFrameFor(seedKey) : HOUSE_AD_FRAME
}

export const isPlateActionable = (moving: boolean, centered: boolean): boolean =>
  !moving && centered
