import type { OpsMetrics } from '../../lib/admin-metrics'
import { OpsPanelHead } from './InfoNote'
import { PlansInfo } from './info-copy'

/**
 * Plans and revenue — tier split, conversions and downgrades in the period
 * by source, read-only galleries and camera-roll
 * revocations. Revenue amounts stay in RevenueCat and Stripe; the console
 * shows counts and links out, never invoices.
 */


export const OpsPlans = ({ plans, rangeDays }: { plans: OpsMetrics['plans']; rangeDays: number }) => {
  const { tierSplit, conversions, readOnly, cameraRollRevocations } = plans
  const total = tierSplit.free + tierSplit.pro
  const freePct = total ? (tierSplit.free / total) * 100 : 0

  return (
    <section class="ops-panel" aria-label="plans and revenue">
      <OpsPanelHead
        title="Who pays, and who is about to?"
        infoId="ops-info-plans"
        info={<PlansInfo />}
        aside={<span class="ops-panel-note">last {rangeDays} days · price: $12 first year, then $20 a year</span>}
      />
      <div class="ops-plans-grid">
        <div class="ops-plan-block">
          <span class="ops-mini-label">tier split</span>
          <div class="ops-tier-bar" role="img" aria-label={`${tierSplit.pro} pro, ${tierSplit.free} free`}>
            <div class="ops-tier-pro" style={`width:${total ? (tierSplit.pro / total) * 100 : 0}%`} />
          </div>
          <p class="ops-plan-line"><strong>{tierSplit.pro}</strong> Visionary · <strong>{tierSplit.free}</strong> Free ({Math.round(freePct)}% free)</p>
        </div>
        <div class="ops-plan-block">
          <span class="ops-mini-label">conversions</span>
          <p class="ops-plan-line">
            <strong>{conversions.promotions}</strong> upgrades · <strong>{conversions.demotions}</strong> downgrades
            {conversions.rate !== null ? ` · ${Math.round(conversions.rate * 1000) / 10}% of free at period start` : ''}
          </p>
          <p class="ops-plan-sub">
            downgrades: webhook {conversions.downgradeBySource.webhook} · admin {conversions.downgradeBySource.admin} · other {conversions.downgradeBySource.other}
          </p>
        </div>
        <div class="ops-plan-block">
          <span class="ops-mini-label">Access</span>
          <p class="ops-plan-line"><strong>{readOnly.galleries}</strong> legacy read-only galleries ({readOnly.owners} owners) · <strong>{cameraRollRevocations}</strong> Camera Roll trial revocations</p>
        </div>
      </div>
    </section>
  )
}
