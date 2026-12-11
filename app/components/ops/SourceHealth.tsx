import type { OpsMetrics } from '../../lib/admin-metrics'
import { OpsPanelHead } from './InfoNote'
import { SourceHealthInfo } from './info-copy'

/**
 * Source health — one row per provider: owners, galleries, scan failures
 * in 24h and 7d, the top error class and owners affected. A provider
 * failing above its 28-day baseline gets a "degraded" label; MEGA's
 * rate-limit class is expected noise and never triggers it (the fold
 * already encodes that rule).
 */

const PROVIDER_LABEL: Record<string, string> = {
  dropbox: 'Dropbox', gdrive: 'Google Drive', icloud: 'iCloud', gphotos: 'Google Photos',
  mega: 'MEGA', ente: 'Ente', proton: 'Proton Drive', local: 'Local', other: 'Other',
}

const CLASS_LABEL: Record<string, string> = {
  wrong_link_kind: 'wrong link kind', videos_only: 'videos only', unreadable: 'unreadable',
  device_scanned: 'device-scanned', rate_limited: 'rate limited', password_protected: 'password protected',
  expired: 'expired', empty: 'empty', over_limit: 'over limit', too_large: 'too large',
  not_configured: 'not configured', other: 'other',
}

export const OpsSourceHealth = ({ rows }: { rows: OpsMetrics['sourceHealth'] }) => (
  <section class="ops-panel" aria-label="source health">
    <OpsPanelHead
      title="Which sources are failing?"
      infoId="ops-info-sourcehealth"
      info={<SourceHealthInfo />}
      aside={<span class="ops-panel-note">scan failures by provider · degraded = above the 28-day baseline</span>}
    />
    {rows.length === 0 ? (
      <p class="ops-empty-line">No source galleries yet.</p>
    ) : (
      <table class="ops-health-table">
        <thead>
          <tr>
            <th scope="col">provider</th>
            <th scope="col">owners</th>
            <th scope="col">galleries</th>
            <th scope="col">fails 24h</th>
            <th scope="col">fails 7d</th>
            <th scope="col">top error</th>
            <th scope="col">owners hit</th>
            <th scope="col">state</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.provider}>
              <th scope="row">{PROVIDER_LABEL[r.provider] ?? r.provider}</th>
              <td>{r.owners}</td>
              <td>{r.galleries}</td>
              <td>{r.failures24h}</td>
              <td>{r.failures7d}</td>
              <td class="ops-cell-dim">{r.topErrorClass ? CLASS_LABEL[r.topErrorClass] ?? r.topErrorClass : '—'}</td>
              <td>{r.ownersAffected}</td>
              <td>{r.degraded ? <span class="ops-degraded">degraded</span> : <span class="ops-cell-dim">ok</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
  </section>
)
