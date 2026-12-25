import { useEffect, useState } from 'hono/jsx'
import { OpsConfirmSheet } from './ConfirmSheet'
import { OpsInfoButton, OpsInfoNote } from './InfoNote'
import { ControlsInfo } from './info-copy'

type OverviewUser = { accountId: string; displayName?: string; ownerSlug: string; isMaster?: boolean }

export const OpsControls = ({ selfAccountId, onChanged }: {
  selfAccountId: string
  onChanged: () => void
}) => {
  const [open, setOpen] = useState(false)
  const [infoOpen, setInfoOpen] = useState(false)
  const [masters, setMasters] = useState<OverviewUser[]>([])
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmMaster, setConfirmMaster] = useState<{ accountId: string; grant: boolean; name: string } | null>(null)

  const load = async () => {
    try {
      const res = await fetch('/api/admin/overview', { cache: 'no-store' })
      const payload = await res.json() as {
        users?: { users?: OverviewUser[] }
        error?: string
      }
      if (!res.ok) throw new Error(payload.error || 'Controls could not be loaded')
      setMasters((payload.users?.users ?? []).filter((u) => u.isMaster))
      return true
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'Controls could not be loaded')
      return false
    }
  }
  useEffect(() => { if (open) void load() }, [open])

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
          <span class="ops-summary-note">Master access</span>
        </button>
        <OpsInfoButton open={infoOpen} controls="ops-info-controls" onToggle={() => setInfoOpen((o) => !o)} />
      </div>
      {infoOpen ? <OpsInfoNote id="ops-info-controls"><ControlsInfo /></OpsInfoNote> : null}
      {open ? (
        <div class="ops-controls-body">
          {status ? <p class="ops-status" role="status">{status}</p> : null}
          <div class="ops-controls-grid">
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
    <div class="ops-grant-row">
      <input type="text" placeholder="account ID to grant" value={id}
        onInput={(e) => setId((e.target as HTMLInputElement).value.trim())} aria-label="Account ID for master grant" />
      <button type="button" class="ops-action" disabled={busy || !id}
        onClick={() => { onGrant(id, id); setId('') }}>Grant</button>
    </div>
  )
}
