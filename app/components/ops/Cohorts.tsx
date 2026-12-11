import type { OpsMetrics } from '../../lib/admin-metrics'
import { OpsPanelHead } from './InfoNote'
import { CohortsInfo } from './info-copy'

/**
 * Retention cohorts — signup weeks as rows, weeks 1–12 as columns, one-hue
 * sequential scale with each cell's rate printed. Cohorts under 10 owners
 * are hatched and show counts only, per the plan.
 */

const HATCH_MIN = 10

const weekLabel = (week: string) => {
  const d = new Date(`${week}T00:00:00Z`)
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}

export const OpsCohorts = ({ cohorts }: { cohorts: OpsMetrics['cohorts'] }) => {
  const maxRate = Math.max(...cohorts.flatMap((c) => c.cells.filter((v): v is number => v !== null)), 0.01)
  return (
    <section class="ops-panel" aria-label="retention cohorts">
      <OpsPanelHead
        title="Do owners come back?"
        headingId="ops-cohort-heading"
        infoId="ops-info-cohorts"
        info={<CohortsInfo />}
        aside={<span class="ops-panel-note">share of each signup week active in week N · hatched = under {HATCH_MIN} owners</span>}
      />
      <div class="ops-cohort-scroll" role="region" aria-labelledby="ops-cohort-heading" tabIndex={0}>
        <table class="ops-cohort-table">
          <thead>
            <tr>
              <th scope="col">cohort</th>
              <th scope="col">n</th>
              {Array.from({ length: 12 }, (_, i) => <th key={i} scope="col">W{i + 1}</th>)}
            </tr>
          </thead>
          <tbody>
            {cohorts.map((c) => (
              <tr key={c.week}>
                <th scope="row">{weekLabel(c.week)}</th>
                <td class="ops-cohort-n">{c.size}</td>
                {c.cells.map((cell, i) => {
                  if (cell === null) return <td key={i} class="ops-cohort-empty">—</td>
                  if (c.size < HATCH_MIN) return <td key={i} class="ops-cohort-hatch" title={`only ${c.size} owners — count suppressed`}>·</td>
                  const pct = cell / maxRate
                  return (
                    <td key={i} class="ops-cohort-cell"
                      style={`background:rgba(252,15,192,${(0.06 + pct * 0.5).toFixed(2)})`}
                      title={`week ${i + 1}: ${Math.round(cell * 100)}% of ${c.size}`}>
                      {Math.round(cell * 100)}%
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}
