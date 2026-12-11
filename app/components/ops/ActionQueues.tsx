import { useState } from 'hono/jsx'
import type { OpsMetrics } from '../../lib/admin-metrics'
import { opsDraft, opsDraftText, opsMailto, type OpsDraftKind } from '../../lib/ops-drafts'
import { OpsPanelHead } from './InfoNote'
import { QueuesInfo } from './info-copy'

/**
 * Action queues — a daily to-do list, not a workflow tool. Queues prepare
 * and never send: "Copy draft" puts subject+body on the clipboard, "Open
 * in mail" is a prefilled mailto. "Done" is session-local state.
 * The only server-side action offered is comping Visionary through the
 * existing setUserTier seam, behind the same confirm the directory uses.
 */

const QUEUE_DEFS: { key: keyof OpsMetrics['queues']; label: string; draft: (row: OpsMetrics['queues']['stalled'][number]) => OpsDraftKind }[] = [
  { key: 'stalled', label: 'Stalled after signup', draft: () => 'stalled' },
  { key: 'neverShared', label: 'Created, never shared', draft: () => 'neverShared' },
  { key: 'nearCap', label: 'Near or at cap', draft: (r) => (r.reason.startsWith('At the') ? 'upgradeOffer' : 'nearCap') },
  { key: 'lapsing', label: 'Lapsing', draft: () => 'lapsing' },
  { key: 'sourceTrouble', label: 'Source trouble', draft: () => 'sourceTrouble' },
  { key: 'newPaid', label: 'New paid', draft: () => 'newPaid' },
]

const ageLabel = (hours: number): string => {
  if (hours < 1) return 'just now'
  if (hours < 48) return `${Math.round(hours)}h`
  return `${Math.round(hours / 24)}d`
}

export const OpsActionQueues = ({ queues, onOpenAccount, onComp }: {
  queues: OpsMetrics['queues']
  onOpenAccount: (accountId: string) => void
  onComp: (accountId: string, displayName: string) => void
}) => {
  const [tab, setTab] = useState<keyof OpsMetrics['queues']>('stalled')
  const [done, setDone] = useState<Set<string>>(new Set())
  const [copied, setCopied] = useState<string | null>(null)

  const rows = queues[tab].filter((r) => !done.has(`${tab}:${r.accountId}`))
  const def = QUEUE_DEFS.find((q) => q.key === tab)!

  const copyDraft = async (row: (typeof rows)[number]) => {
    const draft = opsDraft(def.draft(row), {
      displayName: row.displayName, ownerSlug: row.ownerSlug,
      galleryCount: row.galleryCount, errorClass: row.errorClass, provider: row.provider,
    })
    try {
      await navigator.clipboard.writeText(opsDraftText(draft))
      setCopied(row.accountId)
      setTimeout(() => setCopied((c) => (c === row.accountId ? null : c)), 1600)
    } catch {
      setCopied(null)
    }
  }

  return (
    <section class="ops-panel" aria-label="action queues">
      <OpsPanelHead
        title="Who needs attention?"
        infoId="ops-info-queues"
        info={<QueuesInfo />}
        aside={<span class="ops-panel-note">drafts only — nothing sends itself</span>}
      />
      <div class="ops-queue-tabs" role="tablist">
        {QUEUE_DEFS.map((q) => (
          <button key={q.key} type="button" role="tab" aria-selected={tab === q.key}
            class={`ops-queue-tab${tab === q.key ? ' ops-queue-tab-on' : ''}`}
            onClick={() => setTab(q.key)}>
            {q.label} <span class="ops-chip-count">{queues[q.key].length}</span>
          </button>
        ))}
      </div>
      {rows.length === 0 ? (
        <p class="ops-empty-line">{`Nothing in this queue${tab !== 'stalled' ? ' right now' : ''}.`}</p>
      ) : (
        <ul class="ops-queue-list">
          {rows.map((row) => (
            <li key={row.accountId} class="ops-queue-row">
              <button type="button" class="ops-queue-who" onClick={() => onOpenAccount(row.accountId)}>
                <span class="ops-queue-name">{row.displayName || row.ownerSlug}</span>
                <span class="ops-queue-slug">/{row.ownerSlug}</span>
              </button>
              <span class="ops-queue-reason">{row.reason}</span>
              <span class="ops-queue-age">{ageLabel(row.ageHours)}</span>
              <span class="ops-queue-actions">
                <button type="button" class="ops-action" title="Copy draft" onClick={() => void copyDraft(row)}>
                  {copied === row.accountId ? 'Copied' : 'Copy draft'}
                </button>
                {row.email ? (
                  <a class="ops-action" href={opsMailto(row.email, opsDraft(def.draft(row), {
                    displayName: row.displayName, ownerSlug: row.ownerSlug,
                    galleryCount: row.galleryCount, errorClass: row.errorClass, provider: row.provider,
                  }))}>Open in mail</a>
                ) : null}
                {tab === 'nearCap' ? (
                  <button type="button" class="ops-action ops-action-visionary" title="Comp Visionary via setUserTier"
                    onClick={() => onComp(row.accountId, row.displayName || row.ownerSlug)}>Comp</button>
                ) : null}
                <button type="button" class="ops-action" title="Mark done for this session"
                  onClick={() => setDone((s) => new Set(s).add(`${tab}:${row.accountId}`))}>Done</button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
