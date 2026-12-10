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

/** Judge a percent-scale value against the band. Callers convert — the
 *  unit is explicit here because inferring it from magnitude inverts the
 *  verdict for any honest input below 1% or above 100%. */
const judge = (n: number, pctValue: number | null, below: number, healthy: number): OpsBandResult => {
  if (n < MIN_JUDGEMENT_N || pctValue === null || !Number.isFinite(pctValue)) {
    return { band: 'unknown', label: 'too few to judge' }
  }
  if (pctValue < below) return { band: 'below', label: bandLabel('below') }
  if (pctValue <= healthy) return { band: 'healthy', label: bandLabel('healthy') }
  return { band: 'strong', label: bandLabel('strong') }
}

/** ratio 0..1 → percent, preserving null. */
const toPct = (rate: number | null): number | null => (rate === null ? null : rate * 100)

/** Weekly active owners, 4-week average growth — percent per week. */
export const bandForWaoGrowth = (n: number, growthPctPerWeek: number | null): OpsBandResult =>
  judge(n, growthPctPerWeek, 3, 10)

/** Activation: first gallery within 7 days of signup — a ratio 0..1. */
export const bandForActivation = (n: number, rate: number | null): OpsBandResult =>
  judge(n, toPct(rate), 40, 60)

/** Week-4 retention — a ratio 0..1. */
export const bandForW4Retention = (n: number, rate: number | null): OpsBandResult =>
  judge(n, toPct(rate), 20, 35)

/** Paid owners as a share of active owners — a ratio 0..1. */
export const bandForPaidShare = (n: number, rate: number | null): OpsBandResult =>
  judge(n, toPct(rate), 2, 5)

/** Stickiness: DAU ÷ WAU over 28 days — a ratio 0..1 (displayed as %). */
export const bandForStickiness = (n: number, rate: number | null): OpsBandResult =>
  judge(n, toPct(rate), 10, 20)
