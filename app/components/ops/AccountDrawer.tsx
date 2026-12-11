import { useEffect, useRef, useState } from 'hono/jsx'
import { pushOverlay } from '../../lib/overlay-stack'
import type { OpsAccount } from '../../lib/admin-metrics'
import type { OwnerEventRow } from '../../lib/owner-events'
import type { ActivityDayRow } from '../../lib/account-activity'
import { relTime, PROVIDER_LABEL, DEVICE_KIND_LABEL, galleryCap } from './format'
import { OpsConfirmSheet } from './ConfirmSheet'

/**
 * The account drawer — one account's identities summary, devices, gallery
 * pressure, owner-event timeline and activity days, plus the existing
 * Upgrade / Disable / Delete actions. Delete goes through the typed
 * confirm sheet; the server re-checks the same account ID.
 */

type Detail = {
  account: OpsAccount | null
  events: OwnerEventRow[]
  activityDays: ActivityDayRow[]
}

const EVENT_LABEL: Record<string, string> = {
  gallery_created: 'gallery created', gallery_deleted: 'gallery deleted',
  link_shared: 'link shared', source_scan_failed: 'source scan failed',
  tier_changed: 'plan changed', cap_reached: 'hit gallery cap',
  device_registered: 'device registered',
}

export const OpsAccountDrawer = ({ accountId, selfAccountId, onClose, onChanged }: {
  accountId: string
  selfAccountId: string
  onClose: () => void
  onChanged: () => void
}) => {
  const [detail, setDetail] = useState<Detail | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<'delete' | 'disable' | null>(null)

  const generation = useRef(0)
  const load = async () => {
    const gen = ++generation.current
    try {
      const res = await fetch(`/api/admin/accounts/${encodeURIComponent(accountId)}`, { cache: 'no-store' })
      const payload = await res.json() as Detail & { error?: string }
      if (gen !== generation.current) return
      if (!res.ok) throw new Error(payload.error || 'The account could not be loaded')
      setDetail(payload)
      setError('')
    } catch (e) {
      if (gen !== generation.current) return
      setError(e instanceof Error ? e.message : 'The account could not be loaded')
    }
  }
  useEffect(() => { void load() }, [accountId])

  // Register with the shared overlay stack: background inert, Escape closes,
  // focus moves into the drawer. Focus lands once per open — a re-invoked
  // effect must never steal it back mid-typing.
  const hostRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const activation = useRef<(() => void) | null>(null)
  const focusedOnce = useRef(false)
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    if (!activation.current) {
      activation.current = pushOverlay({ host, onEscape: () => closeRef.current() })
      if (!focusedOnce.current) {
        focusedOnce.current = true
        host.querySelector<HTMLElement>('button')?.focus()
      }
    }
    return () => {
      activation.current?.()
      activation.current = null
    }
  }, [])

  const act = async (path: string, method: string, body: unknown, okMessage: string): Promise<boolean> => {
    setBusy(true)
    try {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(accountId)}${path}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
      const payload = await res.json().catch(() => ({})) as { error?: string }
      if (!res.ok) throw new Error(payload.error || 'The action failed')
      setError(okMessage)
      await load()
      onChanged()
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The action failed')
      return false
    } finally {
      setBusy(false)
      setConfirm(null)
    }
  }

  const loaded = detail?.account ?? null
  const account = loaded && loaded.accountId === accountId ? loaded : null
  const total = account ? account.galleryCount + account.localGalleryCount : 0
  const activeDays = new Set(detail?.activityDays.map((d) => d.day) ?? [])
  const today = new Date().toISOString().slice(0, 10)

  return (
    <div class="ops-drawer-backdrop" role="presentation" onClick={onClose} ref={hostRef}>
      <aside class="ops-drawer" role="dialog" aria-modal="true" aria-label="Account detail"
        onClick={(e) => e.stopPropagation()}>
        <div class="ops-drawer-head">
          <div>
            <h3 class="ops-drawer-name">{account?.displayName || 'Unnamed account'}</h3>
            <p class="ops-drawer-slug">/{account?.ownerSlug ?? '…'}{account?.isMaster ? ' · operator' : ''}{account?.disabledAt ? ' · disabled' : ''}</p>
          </div>
          <button type="button" class="ops-action ops-action-icon" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {error ? <p class="ops-status" role="status">{error}</p> : null}
        {!detail && !error ? <p class="ops-cell-dim">Loading…</p> : null}
        {account ? (
          <div class="ops-drawer-body">
            <dl class="ops-drawer-facts">
              <div><dt>account id</dt><dd><code>{account.accountId}</code></dd></div>
              <div><dt>plan</dt><dd>{account.tier === 'pro' ? 'Visionary' : 'Free'} · {total}/{galleryCap(account.tier)} galleries{account.localGalleryCount ? ` (${account.localGalleryCount} local)` : ''}</dd></div>
              <div><dt>media</dt><dd>{account.mediaCount}</dd></div>
              <div><dt>sign-ins</dt><dd>{account.identityCount}{account.primaryProvider ? ` · first via ${account.primaryProvider}` : ''}</dd></div>
              <div><dt>signed up</dt><dd><span title={account.createdAt}>{relTime(account.createdAt).text}</span></dd></div>
              <div><dt>last active</dt><dd><span title={account.lastSeenAt}>{relTime(account.lastSeenAt).text}</span>{account.lastSeenCountry ? ` · ${account.lastSeenCountry}` : ''}</dd></div>
              <div><dt>attribution</dt><dd>{account.attribution ? `${account.attribution.via}${account.attribution.campaign ? ` · ${account.attribution.campaign}` : ''}${account.attribution.referrerSlug ? ` · via /${account.attribution.referrerSlug}` : ''}` : '—'}</dd></div>
              <div><dt>sources</dt><dd>{account.sources.length ? account.sources.map((s) => `${PROVIDER_LABEL[s.provider] ?? s.provider} ×${s.count}`).join(' · ') : '—'}</dd></div>
              <div><dt>devices</dt><dd>{account.devices.length ? account.devices.map((d) => `${DEVICE_KIND_LABEL[d.kind] ?? d.kind}${d.count > 1 ? ` ×${d.count}` : ''}`).join(' · ') : 'web only'}</dd></div>
            </dl>

            <div class="ops-drawer-block">
              <span class="ops-mini-label">activity — last 12 weeks</span>
              <div class="ops-activity-grid" aria-label="Activity days">
                {Array.from({ length: 84 }, (_, i) => {
                  const d = new Date(Date.parse(`${today}T00:00:00Z`) - (83 - i) * 86400_000).toISOString().slice(0, 10)
                  const on = activeDays.has(d)
                  return <span key={d} class={`ops-activity-dot${on ? ' ops-activity-dot-on' : ''}`} title={`${d}${on ? ' — active' : ''}`} />
                })}
              </div>
            </div>

            <div class="ops-drawer-block">
              <span class="ops-mini-label">owner events</span>
              {detail && detail.events.length ? (
                <ul class="ops-event-list">
                  {detail.events.slice(0, 30).map((e) => (
                    <li key={e.id}>
                      <span class="ops-event-kind">{EVENT_LABEL[e.kind] ?? e.kind}</span>
                      {e.provider ? <span class="ops-event-meta">{PROVIDER_LABEL[e.provider] ?? e.provider}</span> : null}
                      {e.detail ? <span class="ops-event-meta">{e.detail}</span> : null}
                      <span class="ops-event-at" title={e.at}>{relTime(e.at).text}</span>
                    </li>
                  ))}
                </ul>
              ) : <p class="ops-cell-dim">no events recorded yet</p>}
            </div>

            <div class="ops-drawer-actions">
              {account.tier === 'pro' ? (
                <button type="button" class="ops-action" disabled={busy || account.accountId === selfAccountId}
                  onClick={() => void act('/tier', 'PUT', { tier: 'free' }, 'Downgraded to Free')}>Downgrade to Free</button>
              ) : (
                <button type="button" class="ops-action ops-action-visionary" disabled={busy}
                  onClick={() => void act('/tier', 'PUT', { tier: 'pro' }, 'Upgraded to Visionary')}>Upgrade to Visionary</button>
              )}
              {account.isMaster ? null : account.disabledAt ? (
                <button type="button" class="ops-action ops-action-enable" disabled={busy}
                  onClick={() => void act('/disabled', 'PUT', { disabled: false }, 'Sign-in re-enabled')}>Enable</button>
              ) : (
                <button type="button" class="ops-action" disabled={busy}
                  onClick={() => setConfirm('disable')}>Disable</button>
              )}
              {account.accountId !== selfAccountId && !account.isMaster ? (
                <button type="button" class="ops-action ops-action-danger" disabled={busy}
                  onClick={() => setConfirm('delete')}>Delete</button>
              ) : null}
            </div>
          </div>
        ) : null}
        {confirm ? (
          <OpsConfirmSheet
            accountId={accountId}
            displayName={account?.displayName || account?.ownerSlug || accountId}
            action={confirm}
            busy={busy}
            onCancel={() => setConfirm(null)}
            onConfirm={(typed) => {
              if (confirm === 'delete') {
                void act('', 'DELETE', { confirmAccountId: typed }, 'Account deleted').then((ok) => { if (ok) onClose() })
              } else {
                void act('/disabled', 'PUT', { disabled: true }, 'Sign-in disabled')
              }
            }}
          />
        ) : null}
      </aside>
    </div>
  )
}
