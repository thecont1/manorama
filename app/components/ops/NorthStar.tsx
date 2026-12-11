import type { OpsMetrics } from '../../lib/admin-metrics'
import { OPS_METRIC_DEFS } from '../../lib/ops-metric-defs'
import { bandForActivation, bandForPaidShare, bandForStickiness, bandForW4Retention, bandForWaoGrowth, MIN_JUDGEMENT_N } from '../../lib/ops-targets'
import { OpsMetric } from './Metric'
import { OpsPanelHead } from './InfoNote'
import { NorthStarInfo } from './info-copy'

/**
 * The north-star strip: WAO, activation (7d), week-4 retention, paid
 * owners — plus the two pulse rates (stickiness, paid share) beneath.
 * Every tile drills into the directory filtered to exactly its accounts.
 */

/** Mean of the last four week-over-week growth rates of the WAO sparkline,
 *  in %/week. Comparing two four-week means instead would read compounding
 *  as a one-week rate — a steady 10%/wk series shows as ~46%. */
export const waoGrowthPct = (spark: number[]): number | null => {
  if (spark.length < 5) return null
  const tail = spark.slice(-5)
  const rates: number[] = []
  for (let i = 1; i < tail.length; i += 1) {
    const prev = tail[i - 1]
    if (prev <= 0) return null // a zero week makes the rate meaningless
    rates.push((tail[i] - prev) / prev)
  }
  return (rates.reduce((a, b) => a + b, 0) / rates.length) * 100
}

export const OpsNorthStar = ({ metrics, onDrill }: {
  metrics: OpsMetrics
  onDrill: (metric: string) => void
}) => {
  const ns = metrics.northStar
  const growth = waoGrowthPct(ns.weeklyActiveOwners.sparkline)
  const growthN = ns.weeklyActiveOwners.n
  const paidShareValue = metrics.pulse.paidShare.value
  const paidShareN = metrics.pulse.paidShare.n
  const active28 = metrics.totals.active28d

  return (
    <section class="ops-panel" aria-label="north star">
      <OpsPanelHead
        title="Are owners coming back, and does anyone pay?"
        infoId="ops-info-northstar"
        info={<NorthStarInfo />}
        aside={<span class="ops-panel-note">range {metrics.range.days}d{metrics.includeOperators ? ' · operators included' : ''}</span>}
      />
      <div class="ops-metric-grid">
        <OpsMetric
          def={OPS_METRIC_DEFS.wao}
          metric={ns.weeklyActiveOwners}
          bandLabel={growth === null ? 'no prior weeks' : bandForWaoGrowth(growthN, growth).label}
          bandTone={growth === null ? 'unknown' : bandForWaoGrowth(growthN, growth).band}
          onOpen={() => onDrill('active7d')}
          sparkNote={growth !== null ? `${growth > 0 ? '+' : ''}${Math.round(growth * 10) / 10}%/wk` : undefined}
        />
        <OpsMetric
          def={OPS_METRIC_DEFS.activation}
          metric={ns.activationRate7d}
          bandLabel={bandForActivation(ns.activationRate7d.n, ns.activationRate7d.value).label}
          bandTone={bandForActivation(ns.activationRate7d.n, ns.activationRate7d.value).band}
          onOpen={() => onDrill('activated')}
        />
        <OpsMetric
          def={OPS_METRIC_DEFS.w4retention}
          metric={ns.week4Retention}
          bandLabel={bandForW4Retention(ns.week4Retention.n, ns.week4Retention.value).label}
          bandTone={bandForW4Retention(ns.week4Retention.n, ns.week4Retention.value).band}
          onOpen={() => onDrill('retainedW4')}
        />
        <OpsMetric
          def={OPS_METRIC_DEFS.paid}
          metric={ns.paidOwners}
          sparkNote="new paid / week"
          onOpen={() => onDrill('paid')}
        />
      </div>
      <div class="ops-pulse">
        <span class="ops-mini-label">pulse</span>
        <OpsMetric
          def={OPS_METRIC_DEFS.stickiness}
          metric={metrics.pulse.stickiness}
          bandLabel={bandForStickiness(metrics.pulse.stickiness.n, metrics.pulse.stickiness.value).label}
          bandTone={bandForStickiness(metrics.pulse.stickiness.n, metrics.pulse.stickiness.value).band}
        />
        <OpsMetric
          def={OPS_METRIC_DEFS.paidShare}
          metric={metrics.pulse.paidShare}
          bandLabel={bandForPaidShare(paidShareN, paidShareValue).label}
          bandTone={bandForPaidShare(paidShareN, paidShareValue).band}
        />
        <span class="ops-pulse-note">paid share = pro ÷ {active28} owners active in 28d{paidShareN < MIN_JUDGEMENT_N ? ' · too few to judge' : ''}</span>
      </div>
    </section>
  )
}
