import type { OpsMetrics } from '../../lib/admin-metrics'
import { OpsPanelHead } from './InfoNote'
import { AcquisitionInfo } from './info-copy'

/**
 * Acquisition — signups by via and campaign, activation rate per channel
 * (quality over volume), viewer-referred signups with the top referring
 * owners, owner-referral k, and platform mix. The viewer page itself is
 * never instrumented: every row here exists only because someone chose
 * "Make your own" and finished sign-in.
 */

const VIA_LABEL: Record<string, string> = {
  gallery: 'gallery end-card', landing: 'landing page', utm: 'campaign link',
  app_store: 'app store', direct: 'direct / unknown',
}

const PLATFORM_LABEL: Record<string, string> = {
  mac: 'Mac', windows: 'Windows', linux: 'Linux', iphone: 'iPhone', ipad: 'iPad', android: 'Android',
}

export const OpsAcquisition = ({ acquisition, rangeDays }: { acquisition: OpsMetrics['acquisition']; rangeDays: number }) => {
  const maxPlatform = Math.max(...acquisition.platformMix.map((p) => p.owners), 1)
  return (
    <section class="ops-panel" aria-label="acquisition">
      <OpsPanelHead
        title="Where do new owners come from?"
        infoId="ops-info-acquisition"
        info={<AcquisitionInfo />}
        aside={<span class="ops-panel-note">last {rangeDays}d · viewer-referred = "Make your own" sign-ups</span>}
      />
      <div class="ops-acq-grid">
        <div class="ops-acq-block">
          <span class="ops-mini-label">signups by source</span>
          {acquisition.byVia.length === 0 ? <p class="ops-cell-dim">no signups in range</p> : (
            <table class="ops-acq-table">
              <thead><tr><th scope="col">via</th><th scope="col">signups</th><th scope="col">activated ≤7d</th></tr></thead>
              <tbody>
                {acquisition.byVia.map((v) => (
                  <tr key={v.via}>
                    <th scope="row">{VIA_LABEL[v.via] ?? v.via}</th>
                    <td>{v.signups}</td>
                    <td>{v.activationRate === null ? '—' : `${Math.round(v.activationRate * 100)}%`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {acquisition.byCampaign.length ? (
            <div class="ops-acq-campaigns">
              {acquisition.byCampaign.map((c) => (
                <span key={c.campaign} class="ops-split-chip">{c.campaign} <span class="ops-chip-count">{c.signups}</span></span>
              ))}
            </div>
          ) : null}
        </div>
        <div class="ops-acq-block">
          <span class="ops-mini-label">the loop</span>
          <p class="ops-plan-line"><strong>{acquisition.viewerReferred.signups}</strong> viewer-referred signups</p>
          {acquisition.topReferrers.length ? (
            <ul class="ops-referrer-list">
              {acquisition.topReferrers.map((r) => (
                <li key={r.ownerSlug}>/{r.ownerSlug} <span class="ops-chip-count">{r.signups}</span></li>
              ))}
            </ul>
          ) : <p class="ops-cell-dim">no referring owners yet</p>}
          <p class="ops-plan-sub">
            k = {acquisition.k === null ? '—' : acquisition.k.toFixed(2)} · {acquisition.sharersInRange} owners shared in range
          </p>
        </div>
        <div class="ops-acq-block">
          <span class="ops-mini-label">platform mix</span>
          {acquisition.platformMix.length === 0 ? <p class="ops-cell-dim">no native devices yet</p> : (
            <ul class="ops-platform-list">
              {acquisition.platformMix.map((p) => (
                <li key={p.kind}>
                  <span class="ops-platform-name">{PLATFORM_LABEL[p.kind] ?? p.kind}</span>
                  <span class="ops-platform-bar"><span style={`width:${(p.owners / maxPlatform) * 100}%`} /></span>
                  <span class="ops-platform-n">{p.owners}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  )
}
