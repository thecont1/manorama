import { useState } from 'hono/jsx'
import type { OpsMetrics } from '../../lib/admin-metrics'
import { defaultWorkload, monthlyScenario, serviceCost } from '../../lib/service-cost'
import { OpsPanelHead } from './InfoNote'

type Usage = OpsMetrics['service']
const number = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 2 })
const usd = (value: number | null) => value === null ? 'N/A'
  : value > 0 && value < 0.0001 ? '< $0.0001' : '$' + value.toFixed(value < 1 ? 4 : 2)
const initial = { ...defaultWorkload, owners: 1000, requests: 10000, mb: 1 }

export function CostToServe({ usage, days }: { usage: Usage; days: number }) {
  const [model, setModel] = useState(initial)
  const scenario = monthlyScenario(model.owners, model.requests, model.mb, model)
  const field = (key: keyof typeof initial, label: string, step = 1) =>
    <label>{label}<input type="number" min="0" max="1000000000" step={step} value={model[key]}
      onChange={e => {
        const input = e.currentTarget as HTMLInputElement
        if (!input.validity.valid || !Number.isFinite(input.valueAsNumber)) { input.value = String(model[key]); return }
        const next = input.valueAsNumber
        setModel(old => ({ ...old, [key]: next }))
      }} /></label>
  const traffic = (row: Usage['media']) => row
    ? <>{number(row.requests)} est. <small>{number(row.samples)} samples since {row.firstDay}</small></>
    : usage.available ? 'No samples' : 'Unavailable'
  const plan = (label: string, data: Usage['free']) => {
    const cost = data.traffic ? serviceCost(data.traffic.requests, data.manifestBytes, days, model) : null
    return <div class="ops-plan-block">
      <h3>{label}</h3>
      <strong class="ops-metric-value">{usd(cost && data.active ? cost.total / data.active : null)}</strong>
      <div class="ops-panel-note">estimated per active account · {days} days</div>
      <dl>
        <dt>Active / total</dt><dd>{number(data.active)} / {number(data.accounts)}</dd>
        <dt>Worker requests</dt><dd>{traffic(data.traffic)}</dd>
        <dt>CPU seconds, est.</dt><dd>{cost ? number(cost.cpuMs / 1000) : 'N/A'}</dd>
        <dt>D1 reads / writes, est.</dt><dd>{cost ? number(cost.rowsRead) + ' / ' + number(cost.rowsWritten) : 'N/A'}</dd>
        <dt>Cloud manifests</dt><dd>{number(data.manifestBytes)} B</dd>
        <dt>Direct cost, est.</dt><dd>{usd(cost?.total ?? null)}</dd>
      </dl>
    </div>
  }
  const shared = (usage.media?.requests ?? 0) + (usage.shared?.requests ?? 0)
  const sharedCost = shared ? serviceCost(shared, 0, days, model) : null
  return <section class="ops-panel ops-cost" aria-label="Cost to serve">
    <OpsPanelHead title="Cost to serve" infoId="ops-info-cost"
      aside={<span class="ops-panel-note">USD · {usage.start} to {usage.end} UTC</span>}
      info={<>
        <p>Direct costs use signed-in requests and current Cloud manifest bytes. Active means at least one recorded activity day in this period. Accounts use today’s plan; requests use the plan at the time. Excluding operators filters identifiable traffic only.</p>
        <p>Production samples about one in 20 Worker requests outside opman. Each sample represents 20 requests. Low counts and partial periods are noisy. Media includes thumbnail and file requests, not unique visitors or views. Direct provider deliveries and local activity are invisible here.</p>
        <p>CPU and D1 row counts are assumptions per request, not metered usage. Current manifest size is held constant over the period. It excludes indexes, other tables and device storage. Costs use marginal prices before allowances, not a bill. The scenario below applies the shared Workers Paid allowances once.</p>
        <p><a href="https://developers.cloudflare.com/workers/platform/pricing/" target="_blank" rel="noreferrer">Workers rates</a> · <a href="https://developers.cloudflare.com/d1/platform/pricing/" target="_blank" rel="noreferrer">D1 rates</a>. Excludes support, distribution, taxes, payment fees and other services.</p>
      </>} />
    <p class="ops-plan-line">Estimated at marginal rates, before included usage. Shared traffic is not charged to either plan.</p>
    {!usage.available ? <p class="ops-plan-line">Traffic sampling is unavailable. Account counts and the calculator still work.</p> : null}
    <div class="ops-plans-grid">
      {plan('Free', usage.free)}
      {plan('Visionary', usage.pro)}
      <div class="ops-plan-block">
        <h3>Shared traffic</h3>
        <strong class="ops-metric-value">{usd(sharedCost?.total ?? null)}</strong>
        <div class="ops-panel-note">estimated total · {days} days</div>
        <dl>
          <dt>Media proxy</dt><dd>{traffic(usage.media)}</dd>
          <dt>Other unassigned</dt><dd>{traffic(usage.shared)}</dd>
          <dt>CPU seconds, est.</dt><dd>{sharedCost ? number(sharedCost.cpuMs / 1000) : 'N/A'}</dd>
        </dl>
        <p class="ops-plan-line">Media requests include prefetches and retries. They are not gallery views.</p>
      </div>
    </div>
    <details>
      <summary>Monthly scenario and cost assumptions</summary>
      <p class="ops-plan-line">What if both plans have the same usage? Include visitors in requests per owner. These inputs are local to this page.</p>
      <div class="ops-cost-fields">{field('owners', 'Active owners')}{field('requests', 'Requests / owner / month')}{field('mb', 'D1 MB / owner', 0.01)}</div>
      <p class="ops-plan-line">The following assumptions also update the estimates above.</p>
      <div class="ops-cost-fields">{field('cpu', 'CPU ms / request', 0.01)}{field('reads', 'D1 rows read / request', 0.01)}{field('writes', 'D1 rows written / request', 0.001)}</div>
      <p class="ops-plan-line" aria-live="polite">Workers Paid + D1, including the $5 base: <strong>{usd(scenario.pooled)} / month</strong> · <strong>{usd(scenario.annualPerOwner)} / active owner per year</strong></p>
      <button type="button" class="ops-action" onClick={() => setModel(initial)}>Reset assumptions</button>
    </details>
  </section>
}
