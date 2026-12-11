import { useState } from 'hono/jsx'
import type { OpsMetrics } from '../../lib/admin-metrics'
import { OpsPanelHead } from './InfoNote'
import { FunnelInfo } from './info-copy'

/**
 * Activation funnel — weekly signup cohorts, last 8 weeks. Rows are the
 * plan's steps; the biggest relative drop between adjacent steps is
 * marked "biggest drop". Split chips switch the cohort totals between
 * first sign-in provider and signup attribution.
 */

const STEPS = [
  { key: 'signedUp', label: 'Signed up' },
  { key: 'firstGallery7d', label: 'First gallery ≤7d' },
  { key: 'shared7d', label: 'Shared ≤7d' },
  { key: 'returnedW2', label: 'Returned W2' },
  { key: 'onNative', label: 'On native' },
] as const

type StepKey = typeof STEPS[number]['key']

const weekLabel = (week: string) => {
  const d = new Date(`${week}T00:00:00Z`)
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}

export const OpsFunnel = ({ funnel }: { funnel: OpsMetrics['funnel'] }) => {
  const [split, setSplit] = useState<'none' | 'provider' | 'via'>('none')
  // Aggregate across cohorts for the conversion row and biggest-drop mark.
  const totals = STEPS.map((s) => funnel.reduce((n, c) => n + (c[s.key as StepKey] as number), 0))
  const signups = totals[0]
  const outcomes = STEPS.slice(1).map((s, i) => {
    const share = signups ? totals[i + 1] / signups : null
    const priorShare = signups ? totals[i] / signups : null
    return { step: s.key, share, drop: share !== null && priorShare !== null ? priorShare - share : null }
  })
  const biggest = outcomes.reduce((best, c, i) => (c.drop !== null && c.drop > 0 && (best === -1 || c.drop! > outcomes[best].drop!) ? i : best), -1)

  const splitTotals = (() => {
    const map = new Map<string, number>()
    for (const c of funnel) {
      const src = split === 'provider' ? c.byProvider : split === 'via' ? c.byVia : null
      if (!src) continue
      for (const [k, v] of Object.entries(src)) map.set(k, (map.get(k) ?? 0) + v)
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1])
  })()

  const maxCount = Math.max(...funnel.flatMap((c) => STEPS.map((s) => c[s.key as StepKey] as number)), 1)

  return (
    <section class="ops-panel" aria-label="activation funnel">
      <OpsPanelHead
        title="Where do new owners stall?"
        infoId="ops-info-funnel"
        info={<FunnelInfo />}
        aside={(
          <div class="ops-split-tabs" role="group" aria-label="Cohort split">
            {(['none', 'provider', 'via'] as const).map((s) => (
              <button key={s} type="button" class={`ops-split-tab${split === s ? ' ops-split-tab-on' : ''}`}
                aria-pressed={split === s} onClick={() => setSplit(s)}>
                {s === 'none' ? 'All signups' : s === 'provider' ? 'By sign-in provider' : 'By source'}
              </button>
            ))}
          </div>
        )}
      />
      {split !== 'none' ? (
        <div class="ops-split-row">
          {splitTotals.length ? splitTotals.map(([k, v]) => (
            <span key={k} class="ops-split-chip">{k} <span class="ops-chip-count">{v}</span></span>
          )) : <span class="ops-cell-dim">no attribution recorded yet</span>}
        </div>
      ) : null}
      <div class="ops-funnel-grid">
        {funnel.map((c) => (
          <div key={c.week} class="ops-funnel-col">
            <div class="ops-funnel-week">{weekLabel(c.week)}</div>
            {STEPS.map((s) => {
              const count = c[s.key as StepKey] as number
              return (
                <div key={s.key} class="ops-funnel-cell" title={`${s.label}: ${count} of ${c.signedUp} signed up`}>
                  <div class="ops-funnel-bar" style={`height:${Math.max(6, (count / maxCount) * 100)}%`} />
                  <span class="ops-funnel-n">{count}</span>
                </div>
              )
            })}
            <div class="ops-funnel-conv">
              {c.signedUp ? `${Math.round((c.onNative / c.signedUp) * 100)}%` : '—'} to native
            </div>
          </div>
        ))}
      </div>
      <div class="ops-funnel-legend">
        {STEPS.map((s) => <span key={s.key} class="ops-funnel-key">{s.label}</span>)}
      </div>
      <p class="ops-funnel-note">
        Outcomes as shares of all {signups} signups:{' '}
        {outcomes.map((cv, i) => (
          <span key={cv.step}>
            {i > 0 ? ' → ' : ''}{cv.share === null ? '—' : `${Math.round(cv.share * 100)}%`}
          </span>
        ))}
        {biggest >= 0 ? <strong class="ops-drop-mark"> biggest drop: {STEPS[biggest + 1].label}</strong> : null}
      </p>
    </section>
  )
}
