import type { OpsMetricDef } from '../../lib/ops-metric-defs'
import { MIN_JUDGEMENT_N } from '../../lib/ops-targets'
import type { MetricValue } from '../../lib/admin-metrics'

/**
 * One console metric: label (with the definition tooltip), the value, the
 * change against the previous equal period, a 12-week sparkline and the
 * target-band label. Below MIN_JUDGEMENT_N a ratio metric shows counts —
 * "7 of 12" — with the percentage dimmed, per the honesty rule.
 */

const fmtCount = (n: number) => n.toLocaleString('en-US')
const fmtRatio = (r: number) => `${Math.round(r * 1000) / 10}%`

const Sparkline = ({ values }: { values: number[] }) => {
  if (!values.length) return null
  const max = Math.max(...values, 1e-9)
  const w = 120
  const h = 30
  const points = values.map((v, i) => {
    const x = (i / Math.max(1, values.length - 1)) * w
    const y = h - (v / max) * (h - 4) - 2
    return `${x.toFixed(1)},${y.toFixed(1)}`
  }).join(' ')
  return (
    <svg class="ops-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <polyline points={points} fill="none" stroke="currentColor" stroke-width="1.4" vector-effect="non-scaling-stroke" />
    </svg>
  )
}

const Delta = ({ metric }: { metric: MetricValue }) => {
  if (metric.prior === null || metric.prior === undefined) return <span class="ops-delta ops-delta-flat">—</span>
  if (metric.unit === 'ratio') {
    const diff = (metric.value - metric.prior) * 100
    if (!Number.isFinite(diff) || Math.abs(diff) < 0.05) return <span class="ops-delta ops-delta-flat">±0</span>
    return <span class={`ops-delta ${diff > 0 ? 'ops-delta-up' : 'ops-delta-down'}`}>{diff > 0 ? '▲' : '▼'} {Math.abs(Math.round(diff * 10) / 10)}pp</span>
  }
  const diff = metric.value - metric.prior
  if (!diff) return <span class="ops-delta ops-delta-flat">±0</span>
  return <span class={`ops-delta ${diff > 0 ? 'ops-delta-up' : 'ops-delta-down'}`}>{diff > 0 ? '▲' : '▼'} {fmtCount(Math.abs(diff))}</span>
}

export type OpsMetricProps = {
  def: OpsMetricDef
  metric: MetricValue
  /** Band label for north-star tiles — 'below band' | 'in band' | 'above band' | 'too few to judge'. */
  bandLabel?: string
  bandTone?: 'below' | 'healthy' | 'strong' | 'unknown'
  onOpen?: () => void
  /** Sparkline shows a different measure than the value (e.g. promotions/week). */
  sparkNote?: string
}

export const OpsMetric = ({ def, metric, bandLabel, bandTone, onOpen, sparkNote }: OpsMetricProps) => {
  const lowN = metric.n < MIN_JUDGEMENT_N
  const body = (
    <>
      <div class="ops-metric-head">
        <span class="ops-metric-label" title={`${def.definition} — source: ${def.source}`}>{def.label}</span>
        {bandLabel ? <span class={`ops-band ops-band-${bandTone ?? 'unknown'}`}>{bandLabel}</span> : null}
      </div>
      <div class="ops-metric-value">
        {def.unit === 'ratio' && lowN && metric.key !== 'stickiness'
          ? <>{Math.round(metric.value * metric.n)} <span class="ops-metric-of">of {metric.n}</span> <span class="ops-metric-pct-dim">{fmtRatio(metric.value)}</span></>
          : def.unit === 'ratio' ? fmtRatio(metric.value)
          : fmtCount(metric.value)}
      </div>
      <div class="ops-metric-foot">
        <Delta metric={metric} />
        <Sparkline values={metric.sparkline} />
        {sparkNote ? <span class="ops-metric-note">{sparkNote}</span> : null}
      </div>
    </>
  )
  if (onOpen) {
    return (
      <button type="button" class="ops-metric ops-metric-btn" onClick={onOpen} title={`Open the directory filtered to these accounts — n=${metric.n}`}>
        {body}
      </button>
    )
  }
  return <div class="ops-metric">{body}</div>
}
