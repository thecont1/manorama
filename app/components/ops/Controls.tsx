import { useEffect, useState } from 'hono/jsx'
import { OpsConfirmSheet } from './ConfirmSheet'
import { OpsInfoButton, OpsInfoNote } from './InfoNote'
import { ControlsInfo } from './info-copy'

/**
 * Controls — ad-suppression switches by day and region (the data the
 * overview already returns) and master grants/revocations through the
 * existing PUT /api/admin/users/:id/master seam. Collapsed by default;
 * every change gets a confirm step.
 */

type Suppression = { kind: 'day' | 'region'; value: string; created_at?: string }
type OverviewUser = { accountId: string; displayName?: string; ownerSlug: string; isMaster?: boolean }

export const OpsControls = ({ selfAccountId, onChanged }: {
  selfAccountId: string
  onChanged: () => void
}) => {
  const [open, setOpen] = useState(false)
  const [infoOpen, setInfoOpen] = useState(false)
  const [suppressions, setSuppressions] = useState<Suppression[]>([])
  const [masters, setMasters] = useState<OverviewUser[]>([])
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [day, setDay] = useState('')
  const [region, setRegion] = useState('')
  const [confirmMaster, setConfirmMaster] = useState<{ accountId: string; grant: boolean; name: string } | null>(null)

  const load = async () => {
    try {
      const res = await fetch('/api/admin/overview', { cache: 'no-store' })
      const payload = await res.json() as {
        suppressions?: Suppression[]
        users?: { users?: OverviewUser[] }
        error?: string
      }
      if (!res.ok) throw new Error(payload.error || 'Controls could not be loaded')
      setSuppressions(payload.suppressions ?? [])
      setMasters((payload.users?.users ?? []).filter((u) => u.isMaster))
      return true
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'Controls could not be loaded')
      return false
    }
  }
  useEffect(() => { if (open) void load() }, [open])

  const suppressionKey = (s: Suppression) => `${s.kind}:${s.value}`
  const hasSuppression = (kind: 'day' | 'region', value: string) =>
    suppressions.some((s) => s.kind === kind && s.value === value)

  const toggleSuppression = async (kind: 'day' | 'region', value: string, suppressed: boolean) => {
    setBusy(true)
    try {
      const res = await fetch('/api/ads/suppressions', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, value, suppressed }),
      })
      const payload = await res.json().catch(() => ({})) as { error?: string }
      if (!res.ok) throw new Error(payload.error || 'The suppression could not be changed')
      const refreshed = await load()
      onChanged()
      if (!refreshed) throw new Error('The suppression was saved, but the refreshed controls could not be loaded')
      setStatus(suppressed ? `Ads suppressed for ${kind} ${value}` : `Ads restored for ${kind} ${value}`)
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'The suppression could not be changed')
    } finally {
      setBusy(false)
    }
  }

  const applyMaster = async (accountId: string, grant: boolean) => {
    setBusy(true)
    try {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(accountId)}/master`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ granted: grant }),
      })
      const payload = await res.json().catch(() => ({})) as { error?: string }
      if (!res.ok) throw new Error(payload.error || 'The master grant could not be changed')
      const refreshed = await load()
      onChanged()
      if (!refreshed) throw new Error('The master grant was saved, but the refreshed controls could not be loaded')
      setStatus(grant ? 'Master access granted' : 'Master access revoked')
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'The master grant could not be changed')
    } finally {
      setBusy(false)
      setConfirmMaster(null)
    }
  }

  return (
    <section class="ops-panel ops-controls" aria-label="controls">
      <div class="ops-controls-bar-row">
        <button type="button" class="ops-collapse-bar ops-controls-bar" aria-expanded={open}
          onClick={() => setOpen((o) => !o)}>
          <span>Controls</span>
          <span class="ops-summary-note">{open ? 'ad suppression · master access' : 'collapsed — ads and operators'}</span>
        </button>
        <OpsInfoButton open={infoOpen} controls="ops-info-controls" onToggle={() => setInfoOpen((o) => !o)} />
      </div>
      {infoOpen ? <OpsInfoNote id="ops-info-controls"><ControlsInfo /></OpsInfoNote> : null}
      {open ? (
        <div class="ops-controls-body">
          {status ? <p class="ops-status" role="status">{status}</p> : null}
          <div class="ops-controls-grid">
            <div class="ops-control-block">
              <span class="ops-mini-label">ad suppression — by day</span>
              <div class="ops-suppression-row">
                <input type="date" value={day} onInput={(e) => setDay((e.target as HTMLInputElement).value)} aria-label="Suppression day" />
                <button type="button" class="ops-action" disabled={busy || !day || hasSuppression('day', day)}
                  onClick={() => void toggleSuppression('day', day, true)}>Suppress</button>
                {day && hasSuppression('day', day) ? (
                  <button type="button" class="ops-action ops-action-enable" disabled={busy}
                    onClick={() => void toggleSuppression('day', day, false)}>Restore</button>
                ) : null}
              </div>
              <div class="ops-suppression-list">
                {suppressions.filter((s) => s.kind === 'day').map((s) => (
                  <span key={suppressionKey(s)} class="ops-split-chip">
                    {s.value}
                    <button type="button" class="ops-chip-x" aria-label={`Restore ads for ${s.value}`}
                      disabled={busy} onClick={() => void toggleSuppression('day', s.value, false)}>×</button>
                  </span>
                ))}
              </div>
            </div>
            <div class="ops-control-block">
              <span class="ops-mini-label">ad suppression — by region</span>
              <div class="ops-suppression-row">
                <input type="text" maxLength={2} placeholder="ISO code e.g. DE" value={region}
                  onInput={(e) => setRegion((e.target as HTMLInputElement).value.toUpperCase())} aria-label="Suppression region" />
                <button type="button" class="ops-action" disabled={busy || !/^[A-Z]{2}$/.test(region) || hasSuppression('region', region)}
                  onClick={() => void toggleSuppression('region', region, true)}>Suppress</button>
                {region && hasSuppression('region', region) ? (
                  <button type="button" class="ops-action ops-action-enable" disabled={busy}
                    onClick={() => void toggleSuppression('region', region, false)}>Restore</button>
                ) : null}
              </div>
              <div class="ops-suppression-list">
                {suppressions.filter((s) => s.kind === 'region').map((s) => (
                  <span key={suppressionKey(s)} class="ops-split-chip">
                    {s.value}
                    <button type="button" class="ops-chip-x" aria-label={`Restore ads for ${s.value}`}
                      disabled={busy} onClick={() => void toggleSuppression('region', s.value, false)}>×</button>
                  </span>
                ))}
              </div>
            </div>
            <div class="ops-control-block">
              <span class="ops-mini-label">master accounts</span>
              <ul class="ops-master-list">
                {masters.map((m) => (
                  <li key={m.accountId}>
                    <span>{m.displayName || m.ownerSlug}{m.accountId === selfAccountId ? ' (you)' : ''}</span>
                    {m.accountId === selfAccountId ? null : (
                      <button type="button" class="ops-action ops-action-danger" disabled={busy}
                        onClick={() => setConfirmMaster({ accountId: m.accountId, grant: false, name: m.displayName || m.ownerSlug })}>
                        Revoke
                      </button>
                    )}
                  </li>
                ))}
                {!masters.length ? <li class="ops-cell-dim">none listed</li> : null}
              </ul>
              <MasterGrant onGrant={(accountId, name) => setConfirmMaster({ accountId, grant: true, name })} busy={busy} />
            </div>
          </div>
        </div>
      ) : null}
      {confirmMaster ? (
        <OpsConfirmSheet
          accountId={confirmMaster.accountId}
          displayName={confirmMaster.name}
          action="master"
          busy={busy}
          onCancel={() => setConfirmMaster(null)}
          onConfirm={() => void applyMaster(confirmMaster.accountId, confirmMaster.grant)}
        />
      ) : null}
    </section>
  )
}

/** Grant form — account ID in, confirm sheet out. Kept inside Controls so
 *  the console gains no second master-management surface. */
const MasterGrant = ({ onGrant, busy }: { onGrant: (accountId: string, name: string) => void; busy: boolean }) => {
  const [id, setId] = useState('')
  return (
    <div class="ops-suppression-row">
      <input type="text" placeholder="account ID to grant" value={id}
        onInput={(e) => setId((e.target as HTMLInputElement).value.trim())} aria-label="Account ID for master grant" />
      <button type="button" class="ops-action" disabled={busy || !id}
        onClick={() => { onGrant(id, id); setId('') }}>Grant</button>
    </div>
  )
}
