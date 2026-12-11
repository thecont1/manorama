import { useEffect, useMemo, useRef, useState } from 'hono/jsx'
import type { OpsAccount } from '../../lib/admin-metrics'
import { relTime, PROVIDER_LABEL, DEVICE_KIND_LABEL, VIA_LABEL, galleryCap } from './format'
import { OpsAccountDrawer } from './AccountDrawer'
import { OpsPanelHead } from './InfoNote'
import { DirectoryInfo } from './info-copy'

/**
 * The account directory — server-paginated through /api/admin/accounts,
 * 50 rows a page, with search and a filter drawer. Country lives in the
 * drawer now; "Not yet seen" is the "No country" filter value. Every
 * metric tile drills in here through the `drill` prop.
 */

export type DirectoryDrill = { metric?: string; q?: string }

type Page = { accounts: OpsAccount[]; total: number; nextCursor: string | null }

type Filters = {
  q: string
  tier: string
  disabled: string
  country: string
  device: string
  source: string
  cap: string
  createdWithin: string
  lastSeenWithin: string
  lastSeenNever: boolean
  sort: string
  dir: string
}

const EMPTY_FILTERS: Filters = {
  q: '', tier: '', disabled: '', country: '', device: '', source: '', cap: '',
  createdWithin: '', lastSeenWithin: '', lastSeenNever: false,
  sort: 'created', dir: 'desc',
}

const SOURCE_OPTIONS = ['dropbox', 'gdrive', 'icloud', 'gphotos', 'mega', 'ente', 'proton', 'local']

export const buildOpsAccountQuery = (f: Filters, drill: DirectoryDrill, cursor: string | null, includeOperators: boolean, rangeDays: number, limit = 50): string => {
  const p = new URLSearchParams()
  if (f.q.trim()) p.set('q', f.q.trim())
  if (drill.q && !f.q.trim()) p.set('q', drill.q)
  if (f.tier) p.set('tier', f.tier)
  if (f.disabled) p.set('disabled', f.disabled)
  if (f.country) p.set('country', f.country === '__none__' ? '__none__' : f.country)
  if (f.device) p.set('device', f.device)
  if (f.source) p.set('source', f.source)
  if (f.cap) p.set('cap', f.cap)
  if (f.createdWithin) p.set('createdWithin', f.createdWithin)
  if (f.lastSeenWithin) p.set('lastSeenWithin', f.lastSeenWithin)
  if (f.lastSeenNever) p.set('lastSeenNever', '1')
  if (drill.metric) p.set('metric', drill.metric)
  p.set('range', String(rangeDays))
  if (f.sort) p.set('sort', f.sort)
  if (f.dir) p.set('dir', f.dir)
  if (cursor) p.set('cursor', cursor)
  p.set('limit', String(limit))
  if (includeOperators) p.set('includeOperators', '1')
  return p.toString()
}

export const OpsAccountDirectory = ({ drill, includeOperators, selfAccountId, focusAccount, refreshKey, rangeDays, onChanged }: {
  drill: DirectoryDrill | null
  includeOperators: boolean
  selfAccountId: string
  /** Bumped by the shell to open a specific account's drawer (queue rows). */
  focusAccount?: { accountId: string; nonce: number } | null
  /** Bumped by the shell after a mutation outside the drawer (queue actions). */
  refreshKey?: number
  /** The metrics range drill-through answers must match. */
  rangeDays: number
  onChanged: () => void
}) => {
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS)
  const [search, setSearch] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [page, setPage] = useState<Page | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [cursorStack, setCursorStack] = useState<(string | null)[]>([null])
  const [openAccount, setOpenAccount] = useState<string | null>(null)
  const [drillOff, setDrillOff] = useState(false)
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null)
  const generation = useRef(0)

  // Drill-through from a metric tile: metric filter + reset paging. The
  // operator can dismiss the drill with Clear without losing the page.
  useEffect(() => {
    if (!drill) return
    setDrillOff(false)
    setFilters((f) => ({ ...f, q: drill.q ?? '' }))
    setSearch(drill.q ?? '')
    setCursorStack([null])
  }, [drill])

  // Queue rows deep-link straight into the drawer.
  useEffect(() => {
    if (focusAccount) setOpenAccount(focusAccount.accountId)
  }, [focusAccount?.nonce])

  // A range change is a different question — page cursors from the old answer set are meaningless.
  useEffect(() => { setCursorStack([null]) }, [rangeDays])

  const cursor = cursorStack[cursorStack.length - 1] ?? null
  const effectiveDrill = drill && !drillOff ? drill : null
  const queryString = useMemo(
    () => buildOpsAccountQuery({ ...filters, q: search }, effectiveDrill ?? {}, cursor, includeOperators, rangeDays),
    [filters, search, effectiveDrill, cursor, includeOperators, rangeDays],
  )

  const load = async () => {
    const gen = ++generation.current
    setLoading(true)
    try {
      const res = await fetch(`/api/admin/accounts?${queryString}`, { cache: 'no-store' })
      const payload = await res.json() as Page & { error?: string }
      if (gen !== generation.current) return
      if (!res.ok) throw new Error(payload.error || 'The directory could not be loaded')
      setPage(payload)
      setError('')
    } catch (e) {
      if (gen !== generation.current) return
      setError(e instanceof Error ? e.message : 'The directory could not be loaded')
    } finally {
      if (gen === generation.current) setLoading(false)
    }
  }
  useEffect(() => { void load() }, [queryString, refreshKey])

  // The drawer outlives the render that handed it its callback: a mutation
  // finishing after the query or options changed must reload through the
  // latest closure, not the captured one. Generation checks inside load
  // still arbitrate ordinary overlapping requests.
  const loadRef = useRef(load)
  const onChangedRef = useRef(onChanged)
  useEffect(() => {
    loadRef.current = load
    onChangedRef.current = onChanged
  })

  const onSearch = (value: string) => {
    setSearch(value)
    if (debounce.current) clearTimeout(debounce.current)
    debounce.current = setTimeout(() => setCursorStack([null]), 350)
  }

  const setFilter = <K extends keyof Filters>(key: K, value: Filters[K]) => {
    setFilters((f) => ({ ...f, [key]: value }))
    setCursorStack([null])
  }

  const activeFilterCount = [
    filters.tier, filters.disabled, filters.country, filters.device, filters.source,
    filters.cap, filters.createdWithin, filters.lastSeenWithin,
    filters.lastSeenNever ? '1' : '', effectiveDrill?.metric ?? '',
  ].filter(Boolean).length + (search.trim() ? 1 : 0)

  const lastActive = (a: OpsAccount) => relTime(a.lastSeenAt)
  const signedUp = (a: OpsAccount) => relTime(a.createdAt)

  return (
    <section class="ops-panel" aria-label="account directory">
      <OpsPanelHead
        title="Every account"
        headingId="ops-directory-heading"
        infoId="ops-info-directory"
        info={<DirectoryInfo />}
        aside={(
          <span class="ops-panel-note">
            {page ? `${page.total.toLocaleString('en-US')} matching · 50 per page` : 'loading…'}
            {effectiveDrill?.metric ? ` · drilled: ${effectiveDrill.metric}` : ''}
          </span>
        )}
      />
      <div class="ops-dir-bar">
        <input
          class="ops-dir-search"
          type="search"
          placeholder="Search name, URL or account ID…"
          aria-label="Search accounts"
          value={search}
          onInput={(e) => onSearch((e.target as HTMLInputElement).value)}
        />
        <button type="button" class="ops-action ops-dir-filter-btn" aria-expanded={drawerOpen}
          onClick={() => setDrawerOpen((o) => !o)}>
          Filters{activeFilterCount ? ` (${activeFilterCount})` : ''}
        </button>
        {activeFilterCount ? (
          <button type="button" class="ops-dir-clear" onClick={() => {
            setFilters(EMPTY_FILTERS); setSearch(''); setCursorStack([null]); setDrillOff(true)
          }}>Clear</button>
        ) : null}
      </div>
      {drawerOpen ? (
        <div class="ops-filter-drawer">
          <label class="ops-filter-field">Plan
            <select value={filters.tier} onChange={(e) => setFilter('tier', (e.target as HTMLSelectElement).value)}>
              <option value="">any</option><option value="free">Free</option><option value="pro">Visionary</option><option value="master">operator</option>
            </select>
          </label>
          <label class="ops-filter-field">Sign-in
            <select value={filters.disabled} onChange={(e) => setFilter('disabled', (e.target as HTMLSelectElement).value)}>
              <option value="">any</option><option value="no">enabled</option><option value="yes">disabled</option>
            </select>
          </label>
          <label class="ops-filter-field">Country
            <input type="text" placeholder="e.g. DE or __none__" value={filters.country}
              onInput={(e) => {
              const raw = (e.target as HTMLInputElement).value
              setFilter('country', raw.trim().toLowerCase() === '__none__' ? '__none__' : raw.toUpperCase())
            }} />
          </label>
          <label class="ops-filter-field">Device
            <select value={filters.device} onChange={(e) => setFilter('device', (e.target as HTMLSelectElement).value)}>
              <option value="">any</option><option value="yes">has app</option><option value="no">web only</option>
            </select>
          </label>
          <label class="ops-filter-field">Source
            <select value={filters.source} onChange={(e) => setFilter('source', (e.target as HTMLSelectElement).value)}>
              <option value="">any</option>
              {SOURCE_OPTIONS.map((s) => <option key={s} value={s}>{PROVIDER_LABEL[s] ?? s}</option>)}
            </select>
          </label>
          <label class="ops-filter-field">Cap
            <select value={filters.cap} onChange={(e) => setFilter('cap', (e.target as HTMLSelectElement).value)}>
              <option value="">any</option><option value="near">near cap (7–8)</option><option value="at">at cap (9)</option>
            </select>
          </label>
          <label class="ops-filter-field">Signed up within (days)
            <input type="number" min="1" placeholder="—" value={filters.createdWithin}
              onInput={(e) => setFilter('createdWithin', (e.target as HTMLInputElement).value)} />
          </label>
          <label class="ops-filter-field">Active within (days)
            <input type="number" min="1" placeholder="—" value={filters.lastSeenWithin}
              onInput={(e) => setFilter('lastSeenWithin', (e.target as HTMLInputElement).value)} />
          </label>
          <label class="ops-filter-check">
            <input type="checkbox" checked={filters.lastSeenNever}
              onChange={(e) => setFilter('lastSeenNever', (e.target as HTMLInputElement).checked)} />
            Never seen signed in
          </label>
        </div>
      ) : null}
      {error ? <p class="ops-status" role="status">{error}</p> : null}
      <div class="ops-table-wrap" role="region" aria-labelledby="ops-directory-heading" tabIndex={0}>
        <table class="ops-users-table ops-dir-table">
          <thead>
            <tr>
              <th scope="col">Account</th>
              <th scope="col">Plan</th>
              <th scope="col">Galleries</th>
              <th scope="col">Sources</th>
              <th scope="col">Platforms</th>
              <th scope="col">Last active</th>
              <th scope="col">Signed up</th>
              <th scope="col">Attribution</th>
            </tr>
          </thead>
          <tbody>
            {loading && !page ? <tr><td colspan={8} class="ops-empty">Loading…</td></tr> : null}
            {page && page.accounts.length === 0 ? <tr><td colspan={8} class="ops-empty">No accounts match.</td></tr> : null}
            {page?.accounts.map((a) => {
              const total = a.galleryCount + a.localGalleryCount
              const subs: string[] = []
              if (a.hiddenGalleryCount > 0) subs.push(`${a.hiddenGalleryCount} hidden`)
              if (a.localGalleryCount > 0) subs.push(`${a.localGalleryCount} local`)
              const la = lastActive(a)
              const su = signedUp(a)
              return (
                <tr key={a.accountId} class={a.disabledAt ? 'ops-user-disabled' : undefined}
                  onClick={() => setOpenAccount(a.accountId)}>
                  <th scope="row">
                    <button type="button" class="ops-user-name ops-user-open"
                      onClick={(e) => { e.stopPropagation(); setOpenAccount(a.accountId) }}>{a.displayName || 'Unnamed account'}</button>
                    <span class="ops-user-slug">/{a.ownerSlug}{a.isMaster ? ' · operator' : ''}</span>
                    {a.disabledAt ? <span class="ops-user-flag">sign-in disabled</span> : null}
                  </th>
                  <td>{a.tier === 'pro' ? 'Visionary' : 'Free'}</td>
                  <td class="ops-cell-wrap">
                    {total}/{galleryCap(a.tier)}{subs.length ? <span class="ops-cell-sub">{subs.join(' · ')}</span> : null}
                  </td>
                  <td class="ops-cell-wrap">{a.sources.length ? a.sources.map((s) => PROVIDER_LABEL[s.provider] ?? s.provider).join(' · ') : '—'}</td>
                  <td class="ops-cell-wrap">{a.devices.length ? a.devices.map((d) => DEVICE_KIND_LABEL[d.kind] ?? d.kind).join(' · ') : <span class="ops-cell-dim">web</span>}</td>
                  <td title={a.lastSeenAt}><span class="ops-rel">{la.text}</span>{a.lastSeenCountry ? <span class="ops-cell-sub">{a.lastSeenCountry}</span> : null}</td>
                  <td title={a.createdAt}><span class="ops-rel">{su.text}</span></td>
                  <td class="ops-cell-wrap">{a.attribution ? VIA_LABEL[a.attribution.via] ?? a.attribution.via : '—'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div class="ops-dir-pager">
        <button type="button" class="ops-action" disabled={cursorStack.length <= 1 || loading}
          onClick={() => setCursorStack((s) => s.slice(0, -1))}>← Newer</button>
        <span class="ops-panel-note">page {cursorStack.length} of {page ? Math.max(1, Math.ceil(page.total / 50)) : '…'}</span>
        <button type="button" class="ops-action" disabled={!page?.nextCursor || loading}
          onClick={() => page?.nextCursor && setCursorStack((s) => [...s, page.nextCursor])}>Older →</button>
      </div>
      {openAccount ? (
        <OpsAccountDrawer
          key={openAccount}
          accountId={openAccount}
          selfAccountId={selfAccountId}
          onClose={() => setOpenAccount(null)}
          onChanged={() => { void loadRef.current(); onChangedRef.current() }}
        />
      ) : null}
    </section>
  )
}
