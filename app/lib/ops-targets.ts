/**
 * North-star target bands — the starting bands from the revamp plan §11,
 * to be revisited once 100 owners have signed up. Colour in the console is
 * only ever "below band", "in band" or "above band", always with a text
 * label — never colour alone.
 *
 * Below MIN_JUDGEMENT_N the tiles show counts and the band reads
 * "too few to judge" — the honesty rule that keeps the console credible
 * at 15 accounts.
 */

export const MIN_JUDGEMENT_N = 30

export type OpsBand = 'below' | 'healthy' | 'strong'

export type OpsBandResult = {
  band: OpsBand | 'unknown'
  /** Text label for the tile — always rendered next to any colour. */
  label: string
}

const bandLabel = (band: OpsBand): string =>
  band === 'below' ? 'below band' : band === 'healthy' ? 'in band' : 'above band'

const judge = (n: number, ratio: number | null, below: number, healthy: number): OpsBandResult => {
  if (n < MIN_JUDGEMENT_N || ratio === null || !Number.isFinite(ratio)) {
    return { band: 'unknown', label: 'too few to judge' }
  }
  const pct = ratio <= 1 ? ratio * 100 : ratio
  if (pct < below) return { band: 'below', label: bandLabel('below') }
  if (pct <= healthy) return { band: 'healthy', label: bandLabel('healthy') }
  return { band: 'strong', label: bandLabel('strong') }
}

/** Weekly active owners, 4-week average growth — percent per week. */
export const bandForWaoGrowth = (n: number, growthPctPerWeek: number | null): OpsBandResult =>
  judge(n, growthPctPerWeek, 3, 10)

/** Activation: first gallery within 7 days of signup — a ratio 0..1. */
export const bandForActivation = (n: number, rate: number | null): OpsBandResult =>
  judge(n, rate, 40, 60)

/** Week-4 retention — a ratio 0..1. */
export const bandForW4Retention = (n: number, rate: number | null): OpsBandResult =>
  judge(n, rate, 20, 35)

/** Paid owners as a share of active owners — a ratio 0..1. */
export const bandForPaidShare = (n: number, rate: number | null): OpsBandResult =>
  judge(n, rate, 2, 5)

/** Stickiness: DAU ÷ WAU over 28 days — a ratio 0..1 (displayed as %). */
export const bandForStickiness = (n: number, rate: number | null): OpsBandResult =>
  judge(n, rate, 10, 20)
