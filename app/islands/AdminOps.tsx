import { useCallback, useEffect, useRef, useState } from 'hono/jsx'
import type { OpsMetrics } from '../lib/admin-metrics'
import { OpsNorthStar } from '../components/ops/NorthStar'
import { OpsActionQueues } from '../components/ops/ActionQueues'
import { OpsFunnel } from '../components/ops/Funnel'
import { OpsCohorts } from '../components/ops/Cohorts'
import { OpsPlans } from '../components/ops/Plans'
import { CostToServe } from '../components/ops/CostToServe'
import { OpsSourceHealth } from '../components/ops/SourceHealth'
import { OpsAcquisition } from '../components/ops/Acquisition'
import { OpsAccountDirectory, type DirectoryDrill } from '../components/ops/AccountDirectory'
import { OpsControls } from '../components/ops/Controls'

/**
 * The operations console shell. One fetch feeds every panel —
 * /api/admin/metrics returns pre-computed aggregates; the directory pages
 * itself through /api/admin/accounts. The table grip and width persistence
 * from the housekeeping table stay: on a wide screen the whole console
 * uses the room.
 */

const PAGE_W_KEY = 'manorama.opman.width'
const PAGE_W_MIN = 1150

type Props = { ownerName?: string; accountId: string }
type MetricsResponse = OpsMetrics & { error?: string }

const RANGES = [
  { days: 7, label: '7d' },
  { days: 28, label: '28d' },
  { days: 90, label: '90d' },
] as const

export default function AdminOps({ ownerName, accountId }: Props) {
  const [metrics, setMetrics] = useState<OpsMetrics | null>(null)
  const [status, setStatus] = useState('Loading operations data…')
  const [busy, setBusy] = useState(false)
  const [rangeDays, setRangeDays] = useState<number>(28)
  const [includeOperators, setIncludeOperators] = useState(false)
  const [drill, setDrill] = useState<DirectoryDrill | null>(null)
  const [focusAccount, setFocusAccount] = useState<{ accountId: string; nonce: number } | null>(null)
  const [directoryRevision, setDirectoryRevision] = useState(0)
  const metricsGeneration = useRef(0)
  // compVisionary awaits a PUT before refreshing; by then the range or the
  // operator toggle may have changed, so the post-PUT refresh must go through
  // the latest closure rather than the one captured when the mutation began.
  const refreshRef = useRef<() => Promise<void>>(async () => {})

  const refresh = useCallback(async () => {
    const generation = ++metricsGeneration.current
    setStatus('Loading operations data…')
    try {
      const range = rangeDays === 7 ? '7d' : rangeDays === 90 ? '90d' : '28d'
      const res = await fetch(`/api/admin/metrics?range=${range}&includeOperators=${includeOperators ? '1' : '0'}`, { cache: 'no-store' })
      const payload = await res.json() as MetricsResponse
      if (generation !== metricsGeneration.current) return
      if (!res.ok || payload.error) throw new Error(payload.error || 'The operations metrics could not be loaded')
      setMetrics(payload)
      setStatus('')
    } catch (error) {
      if (generation !== metricsGeneration.current) return
      setStatus(error instanceof Error ? error.message : 'The operations metrics could not be loaded')
    }
  }, [rangeDays, includeOperators])

  useEffect(() => { refreshRef.current = refresh }, [refresh])
  useEffect(() => { void refresh() }, [refresh])

  const onDrill = useCallback((metric: string) => {
    setDrill({ metric })
    // The directory sits at the bottom — bring it into view.
    setTimeout(() => document.getElementById('ops-directory')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60)
  }, [])

  const compVisionary = async (targetId: string, name: string) => {
    if (!window.confirm(`Comp Visionary to ${name}? This writes through setUserTier and reconciles their galleries.`)) return
    setBusy(true)
    try {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(targetId)}/tier`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tier: 'pro' }),
      })
      const payload = await res.json().catch(() => ({})) as { error?: string }
      if (!res.ok) throw new Error(payload.error || 'The plan could not be changed')
      setStatus(`Comped Visionary to ${name}`)
      setDirectoryRevision((n) => n + 1)
      await refreshRef.current()
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'The plan could not be changed')
    } finally {
      setBusy(false)
    }
  }

  const [pageW, setPageW] = useState(0)
  useEffect(() => {
    const saved = Number(localStorage.getItem(PAGE_W_KEY))
    if (saved >= PAGE_W_MIN) setPageW(saved)
  }, [])

  const stretchTo = (width: number) => {
    const next = Math.max(PAGE_W_MIN, Math.round(width))
    setPageW(next)
    localStorage.setItem(PAGE_W_KEY, String(next))
  }

  const onGripDown = (event: PointerEvent) => {
    const grip = event.currentTarget as HTMLElement
    const startX = event.clientX
    const startW = grip.closest('.ops-page')?.getBoundingClientRect().width ?? 1120
    grip.setPointerCapture(event.pointerId)
    const move = (e: PointerEvent) => setPageW(Math.max(PAGE_W_MIN, Math.round(startW + e.clientX - startX)))
    const up = (e: PointerEvent) => {
      grip.removeEventListener('pointermove', move)
      grip.removeEventListener('pointerup', up)
      stretchTo(startW + e.clientX - startX)
    }
    grip.addEventListener('pointermove', move)
    grip.addEventListener('pointerup', up)
  }

  return (
    <main class="ops-page" style={pageW ? `width:min(${pageW}px, calc(100% - 40px))` : undefined}>
      <div class="ops-top">
        <p class="ops-logo"><span class="brand-mark-wrap"><img class="ops-logo-mark" src="/manorama-merged-logo.png" alt="manorama" width="760" height="258" /></span></p>
        <a class="ops-back" href="/">Return home</a>
      </div>
      <header class="ops-header">
        <div>
          <h1>operations</h1>
          <p class="ops-intro">
            Signed in as <strong>{ownerName || accountId}</strong>. Metadata only — never photographs,
            source links, titles or captions.{' '}
            <a class="ops-inline-link" href="/api/admin/overview" target="_blank" rel="noreferrer">raw overview ↗</a>
          </p>
        </div>
        <div class="ops-header-controls">
          <div class="ops-range-tabs" role="group" aria-label="Metric range">
            {RANGES.map((r) => (
              <button key={r.days} type="button" class={`ops-split-tab${rangeDays === r.days ? ' ops-split-tab-on' : ''}`}
                aria-pressed={rangeDays === r.days} onClick={() => setRangeDays(r.days)}>{r.label}</button>
            ))}
          </div>
          <label class="ops-operator-toggle">
            <input type="checkbox" checked={includeOperators}
              onChange={(e) => setIncludeOperators((e.target as HTMLInputElement).checked)} />
            Include operators
          </label>
        </div>
      </header>
      <p class="ops-status" role="status" aria-live="polite">{status}{busy ? ' · working…' : ''}</p>
      {metrics ? (
        <div class="ops-console">
          <OpsNorthStar metrics={metrics} onDrill={onDrill} />
          <OpsActionQueues
            queues={metrics.queues}
            onOpenAccount={(id) => {
              setFocusAccount((f) => ({ accountId: id, nonce: (f?.nonce ?? 0) + 1 }))
              document.getElementById('ops-directory')?.scrollIntoView({ behavior: 'smooth' })
            }}
            onComp={(id, name) => void compVisionary(id, name)}
          />
          <OpsFunnel funnel={metrics.funnel} />
          <OpsCohorts cohorts={metrics.cohorts} />
          <OpsPlans plans={metrics.plans} rangeDays={metrics.range.days} />
          {metrics.service ? <CostToServe usage={metrics.service} days={metrics.range.days} /> : null}
          <OpsSourceHealth rows={metrics.sourceHealth} />
          <OpsAcquisition acquisition={metrics.acquisition} rangeDays={metrics.range.days} />
          <div id="ops-directory" class="ops-directory-anchor">
            <OpsAccountDirectory
              drill={drill}
              includeOperators={includeOperators}
              selfAccountId={accountId}
              focusAccount={focusAccount}
              refreshKey={directoryRevision}
              rangeDays={rangeDays}
              onChanged={() => void refresh()}
            />
          </div>
          <OpsControls selfAccountId={accountId} onChanged={() => void refresh()} />
        </div>
      ) : null}
      <div
        class="ops-table-grip"
        role="separator"
        aria-orientation="vertical"
        aria-label="Drag to widen the console"
        aria-valuemin={PAGE_W_MIN}
        aria-valuemax={2400}
        aria-valuenow={pageW || 1240}
        aria-valuetext={`Console width ${pageW || 1240} pixels`}
        title="Drag to widen — remembered on this device"
        tabIndex={0}
        onPointerDown={onGripDown}
        onKeyDown={(e: KeyboardEvent) => {
          const current = pageW || document.querySelector('.ops-page')?.getBoundingClientRect().width || 1150
          if (e.key === 'ArrowRight') stretchTo(current + 40)
          if (e.key === 'ArrowLeft') stretchTo(current - 40)
        }}
      />
    </main>
  )
}
