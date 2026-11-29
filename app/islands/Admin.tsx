import { useEffect, useRef, useState } from 'hono/jsx'
import { applyTheme, readStoredTheme, storeTheme, type Theme } from '../lib/owner-theme'
import type { GallerySummary } from '../lib/gallery-repository'
import type { AccountTier } from '../../packages/core/account'
import type { DeviceGallery } from '../../packages/core/device-gallery'
import type { Device } from '../../packages/core/devices'
import { friendlySourceError } from '../lib/source-errors'
import { FREE_RETAINED_LIMIT, PAID_RETAINED_LIMIT, isGalleryExpired, expiryCountdownText } from '../lib/gallery-policy'
import type { AuthProvider } from '../lib/identity-repository'
import { encodeStripeAccountRef } from '../lib/stripe-account-ref'
import { readRuntimeFoldLayout, subscribeToRuntimeFoldLayout } from '../../native/lib/fold'
import { AddGallerySheet } from '../components/AddGallerySheet'
import { useMasonry } from '../components/library/useMasonry'
import { CompactCoverImg } from '../components/library/CompactCoverImg'
import { DeviceGalleriesGrid, DeviceGalleriesSection } from '../components/library/DeviceGalleriesSection'
import { DeviceLegend } from '../components/library/DeviceLegend'
import { SectionChevron } from '../components/library/SectionChevron'
import { GalleryShareSheet } from '../components/GalleryShareSheet'
import { HeicImg } from '../components/ui/HeicImg'
import { Sheet } from '../components/ui/Sheet'
import { WebSettings, type AccountIdentityWeb } from '../components/WebSettings'
import { QuietIcon, SettingsIcon } from '../components/admin-icons'
import { syncQuietFade } from '../components/library/quiet'
import GallerySettingsSheet from '../components/GallerySettingsSheet'
import { copyText } from '../lib/gallery-share'
import { cardCountSource, formatMediaCount, summaryMediaCount } from '../lib/imagesource'
import { houseAdFrameFor, type AdFrame } from '../lib/adframe'
import { libraryLayout } from '../../packages/core/library-layout'
import { encryptedProviderForUrl, galleryHashForSource, isEncryptedSourceUrl } from '../../packages/core/encrypted-source'
import { EncryptedCoverPlaceholder } from '../components/library/EncryptedCoverPlaceholder'
import { webGalleryKeyStore } from '../lib/key-store'
import { rewriteGalleryHistory } from '../lib/gallery-url'
import type { EncryptedClientSession } from '../lib/encrypted-resolver'
import { releaseAllEncryptedDisplays, releaseEncryptedGallery } from '../lib/encrypted-display'
import { deviceListingOutcome, sourceCheckDue } from '../lib/source-freshness'
import { refreshRequestInit } from '../lib/encrypted-refresh'

type Props = {
  galleries: readonly GallerySummary[]
  owner: string
  ownerName?: string
  publicHost: string
  tier?: 'free' | 'pro'
  accountId?: string
  upgradeUrl?: string
  /** `?details=<slug>` carried in by the URL — resolving it at first render
   *  lets SSR paint the Details surface instead of the Library flashing by
   *  before the mount effect swaps it in. */
  initialDetails?: string
}
type ReorderableGalleryImage = GallerySummary['images'][number]
type AccountIdentity = AccountIdentityWeb

const SIGN_IN_METHODS: readonly { provider: AuthProvider; name: string }[] = [
  { provider: 'dropbox', name: 'Dropbox' },
  { provider: 'google', name: 'Google' },
  { provider: 'apple', name: 'Apple' },
]
const signInMethodName = (provider: string) =>
  SIGN_IN_METHODS.find((method) => method.provider === provider)?.name ?? provider

/** Summary items gain `type: 'video'` only for videos — an absent `type`
 *  is an image, exactly as in the stored manifest. */
const isVideoPreview = (image: ReorderableGalleryImage): image is ReorderableGalleryImage & { type: 'video'; durationSeconds?: number } =>
  (image as { type?: string }).type === 'video'
const itemKind = (image: ReorderableGalleryImage) => isVideoPreview(image) ? 'video' : 'image'
const videoBadge = (image: ReorderableGalleryImage) => {
  const seconds = isVideoPreview(image) ? image.durationSeconds : undefined
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '▶'
  const total = Math.round(seconds)
  return `▶ ${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}
const sortRecent = (items: readonly GallerySummary[]) => [...items].sort((a, b) => {
  const aTime = a.createdAt ? Date.parse(a.createdAt) : 0
  const bTime = b.createdAt ? Date.parse(b.createdAt) : 0
  return bTime - aTime || a.title.localeCompare(b.title)
})

const isLocked = (gallery: GallerySummary) => gallery.retention === 'pipeline'

// The Library prints the build commit under the mark; the guard keeps
// unit tests and scripts, which never see vite's define, on 'dev'.
const buildCommit = typeof __MANORAMA_COMMIT__ === 'string' ? __MANORAMA_COMMIT__ : 'dev'
/** The pin is a display choice — it adds a strip view in "Pinned
 *  galleries" while the card stays in its own section. The strip order
 *  follows the stamped timestamp, not the retention flag. Permanence
 *  only moves through the swap or a tier change. */
const effectivePinned = (gallery: GallerySummary) => Boolean(gallery.pinnedAt)

/** After a new gallery card mounts, bring it fully into view: centered with
 *  breathing room when it fits, top-parked with a margin when it doesn't.
 *  Fires in the same frame the card renders — just as its strip images begin
 *  streaming in. `reveal` runs first so a card inside a collapsed section
 *  mounts before the query looks for it. */
const scrollToGalleryCard = (slug: string, reveal?: () => void) => {
  reveal?.()
  requestAnimationFrame(() => {
    const card = document.querySelector<HTMLElement>(`[data-gallery-card="${slug}"]`)
    if (!card) return
    const rect = card.getBoundingClientRect()
    const margin = Math.min(96, Math.max(24, Math.round(window.innerHeight * 0.08)))
    const fits = rect.height + margin * 2 <= window.innerHeight
    const top = window.scrollY + (fits ? rect.top - (window.innerHeight - rect.height) / 2 : rect.top - margin)
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    window.scrollTo({ top: Math.max(0, top), behavior: reduced ? 'auto' : 'smooth' })
  })
}

/** The Details "Source" line names the provider behind a gallery's link. */
const sourceLabelFor = (url?: string): string => {
  if (!url) return 'Manorama'
  try {
    const host = new URL(url).hostname.replace(/^www\./, '')
    if (host.includes('dropbox.com')) return 'Dropbox'
    if (host.includes('drive.google.com')) return 'Google Drive'
    if (host.includes('icloud.com')) return 'iCloud'
    if (host === 'photos.google.com' || host === 'photos.app.goo.gl') return 'Google Photos'
    if (host.includes('mega.nz')) return 'MEGA'
    if (host.includes('drive.proton.me')) return 'Proton Drive'
  } catch {
    // Fall through to the generic label.
  }
  return 'shared folder'
}

/** Renders the owner's dashboard for importing, editing, and managing galleries. */
export default function Admin({ galleries: initialGalleries, owner, ownerName, publicHost, tier = 'free', accountId, upgradeUrl, initialDetails }: Props) {
  const [galleries, setGalleries] = useState<GallerySummary[]>(sortRecent(initialGalleries))
  const [sourceUrl, setSourceUrl] = useState('')
  const [addName, setAddName] = useState('')
  const [addCaption, setAddCaption] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  // The link is verified before the optional fields appear — the scanned
  // title doubles as the flag and the Name placeholder.
  const [addVerifiedTitle, setAddVerifiedTitle] = useState<string | null>(null)
  const [addChecking, setAddChecking] = useState(false)
  const [status, setStatus] = useState('')
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // In-progress messages are sticky: they hold until the outcome
  // announcement replaces them, so the toast never outlives "Working…".
  const announce = (message: string, sticky = false) => {
    setStatus(message)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    if (!sticky && message) toastTimer.current = setTimeout(() => setStatus(''), 5000)
  }
  // Flash messages survive the redirect that follows an owner-slug change.
  const flashChecked = useRef(false)
  if (!flashChecked.current && typeof sessionStorage !== 'undefined') {
    flashChecked.current = true
    const flash = sessionStorage.getItem('manorama-toast')
    if (flash) { sessionStorage.removeItem('manorama-toast'); announce(flash) }
  }
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  // The account's sign-in methods — null until the identities answer lands.
  const [identities, setIdentities] = useState<AccountIdentity[] | null>(null)
  const [identityNote, setIdentityNote] = useState('')
  // Account deletion waits on a typed URL name so a stray tap cannot fire
  // it — and the confirmation panel itself stays behind a destructive row
  // until the owner asks for it.
  const [deleteConfirm, setDeleteConfirm] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleteNote, setDeleteNote] = useState('')
  const [deleteBusy, setDeleteBusy] = useState(false)
  // Owner slug save errors surface inside Settings, not in a toast that the
  // fixed surface would cover.
  const [settingsNote, setSettingsNote] = useState('')
  // The card overflow sheet (···) and the share/settings sheets it can
  // open are keyed by slug so they work without Details mounted beneath.
  const [shareSlug, setShareSlug] = useState<string | null>(null)
  const [galleryHashes, setGalleryHashes] = useState<Record<string, string>>({})
  const [menuSlug, setMenuSlug] = useState<string | null>(null)
  const [hiddenOpen, setHiddenOpen] = useState(false)
  // Cloud and Local collapse like Hidden does — user choice per session,
  // not persisted: the Library opens with every section showing.
  const [cloudOpen, setCloudOpen] = useState(true)
  const [localOpen, setLocalOpen] = useState(true)
  const [pinnedOpen, setPinnedOpen] = useState(true)
  // Quiet view: a rail toggle that sinks the gallery list's words to a
  // whisper, leaving only the photographs. Session-level — nothing to
  // persist, the Library forgets it like everything else the web holds.
  const [quiet, setQuiet] = useState(false)
  // A card only mounts inside an open section — a collapsed Pinned, Cloud
  // or Hidden list would leave the post-add scroll with nothing to find.
  const revealGallerySection = (gallery: GallerySummary) => {
    if (gallery.hiddenAt) setHiddenOpen(true)
    // A pinned gallery lives in two sections at once — reveal both.
    else if (gallery.pinnedAt) { setPinnedOpen(true); setCloudOpen(true) }
    else setCloudOpen(true)
  }
  // `?details=` opens the sheet once per page load. The marker lives on
  // documentElement rather than in state because hono/jsx can remount the
  // island when an update races a sheet's unmount — a remount replays this
  // initializer, and without the marker the closed sheet would reopen.
  const [galSettingsSlug, setGalSettingsSlug] = useState<string | null>(() => {
    if (!initialDetails || !initialGalleries.some((gallery) => gallery.slug === initialDetails)) return null
    if (typeof document !== 'undefined' && document.documentElement.dataset.detailsConsumed === initialDetails) return null
    return initialDetails
  })
  // The Free pin cap: when every permanent slot is taken, pinning opens a
  // chooser between the pinned galleries and the plan instead of a refusal.
  const [pinChoiceSlug, setPinChoiceSlug] = useState<string | null>(null)
  useEffect(() => () => releaseAllEncryptedDisplays(), [])
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(tick)
  }, [])

  // Library-load source freshness (#208): quietly probe each retained
  // source gallery whose last check is older than a day and refresh the
  // ones that moved — the product notices instead of the owner pressing
  // Refresh. Server-probeable sources answer changed/unchanged directly;
  // encrypted sources answer 'device' and this browser does the compare
  // when it holds the key, reporting the verdict back. Everything is
  // sequential and every failure is swallowed — a source check must
  // never make the Library slower or louder.
  useEffect(() => {
    const due = initialGalleries.filter((gallery) =>
      gallery.sourceUrl && gallery.retention === 'retained' && sourceCheckDue(gallery.lastSourceCheckAt))
    if (!due.length) return
    let cancelled = false
    const probePost = (slug: string, body: string) =>
      fetch(`/api/galleries/${encodeURIComponent(slug)}/probe`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
    const probeEncrypted = async (gallery: GallerySummary): Promise<boolean> => {
      if (!gallery.id) return false
      const source = await webGalleryKeyStore().get(gallery.id)
      // This device holds no key — the honest skip, nothing is reported.
      if (!source) return false
      // The library summary may be cover-only; the compare needs the
      // whole manifest, so fetch the full one first.
      const full = await fetch(`/api/galleries/${encodeURIComponent(gallery.slug)}`)
      const payload = await full.json().catch(() => ({})) as { gallery?: GallerySummary }
      if (!full.ok || !payload.gallery) return false
      const { openEncryptedSource } = await import('../lib/encrypted-client')
      const session = await openEncryptedSource(source)
      try {
        const listing = await session.listing
        const outcome = deviceListingOutcome(payload.gallery.images, listing)
        await probePost(gallery.slug, JSON.stringify({ reported: outcome })).catch(() => undefined)
        if (outcome !== 'changed') return false
        const refresh = await fetch(`/api/galleries/${encodeURIComponent(gallery.slug)}/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ manifest: { provider: session.provider, sourceUrl: session.sourceUrl, ...listing } }),
        })
        return refresh.ok
      } finally {
        session.dispose()
      }
    }
    const probeOne = async (gallery: GallerySummary): Promise<boolean> => {
      const response = await probePost(gallery.slug, '{}')
      const probe = await response.json().catch(() => ({})) as { status?: string }
      if (!response.ok || !probe.status) return false
      if (probe.status === 'device') return probeEncrypted(gallery)
      if (probe.status !== 'changed') return false
      const refresh = await fetch(
        `/api/galleries/${encodeURIComponent(gallery.slug)}/refresh`,
        await refreshRequestInit({ id: gallery.id, sourceUrl: gallery.sourceUrl }),
      )
      return refresh.ok
    }
    void (async () => {
      let touched = false
      for (const gallery of due) {
        if (cancelled) return
        try { touched = (await probeOne(gallery)) || touched } catch { /* one gallery's failure never stalls the rest */ }
      }
      if (touched && !cancelled) await refetchLibrary().catch(() => {})
    })()
    return () => { cancelled = true }
  }, [])

  const refreshIdentities = async () => {
    try {
      const response = await fetch('/api/account/identities')
      const payload = await response.json() as { identities?: AccountIdentity[] }
      if (response.ok && payload.identities) setIdentities(payload.identities)
    } catch {
      // A failed read just leaves the methods list hidden.
    }
  }

  // The OAuth link callback lands back here on `?linked=` / `?link=conflict`;
  // the params become a one-line note and are stripped so a refresh is quiet.
  // The synced device feed is account metadata — the same rows the desktops
  // mirror, deliberately carrying no paths. The web lists them compact and
  // thumbnail-less; writes stay bound to the devices that own the folders.
  const [deviceGalleries, setDeviceGalleries] = useState<DeviceGallery[]>([])
  // The account's device list. The web reads it so the owner can always see
  // which device a pill means — and never writes it: a browser is not a
  // device, so a web sign-in records nothing.
  const [devices, setDevices] = useState<Device[]>([])
  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const [galleriesResponse, devicesResponse] = await Promise.all([
          fetch('/api/device-galleries'),
          fetch('/api/devices'),
        ])
        const payload = await galleriesResponse.json() as { galleries?: DeviceGallery[] }
        const devicePayload = await devicesResponse.json() as { devices?: Device[] }
        if (!active) return
        if (galleriesResponse.ok && payload.galleries) setDeviceGalleries(payload.galleries)
        if (devicesResponse.ok && devicePayload.devices) setDevices(devicePayload.devices)
      } catch {
        // A failed read leaves the section hidden.
      }
    })()
    return () => { active = false }
  }, [])

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const response = await fetch('/api/account/identities')
        const payload = await response.json() as { identities?: AccountIdentity[] }
        if (active && response.ok && payload.identities) setIdentities(payload.identities)
      } catch {
        // A failed read just leaves the methods list hidden.
      }
    })()
    const params = new URLSearchParams(window.location.search)
    const linked = params.get('linked')
    if (linked) {
      setIdentityNote(`${signInMethodName(linked)} connected.`)
    } else if (params.get('link') === 'conflict') {
      setIdentityNote('That sign-in method belongs to a different account.')
    }
    if (params.has('linked') || params.has('link')) {
      params.delete('linked')
      params.delete('link')
      rewriteGalleryHistory(window, 'replace', null, `${window.location.pathname}${params.size ? `?${params}` : ''}`)
    }
    return () => { active = false }
  }, [])

  const removeIdentity = async (provider: AuthProvider) => {
    try {
      const response = await fetch(`/api/account/identities/${provider}`, { method: 'DELETE' })
      const payload = await response.json().catch(() => ({})) as { error?: string }
      if (!response.ok) {
        setIdentityNote(payload.error === 'last-identity'
          ? 'Keep at least one way to sign in.'
          : 'That sign-in method could not be removed.')
        return
      }
      setIdentityNote('')
      await refreshIdentities()
    } catch {
      setIdentityNote('That sign-in method could not be removed.')
    }
  }

  const removeAccount = async () => {
    setDeleteNote('')
    setDeleteBusy(true)
    try {
      const response = await fetch('/api/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: deleteConfirm.trim() }),
      })
      const payload = await response.json().catch(() => ({})) as { error?: string }
      if (!response.ok) throw new Error(payload.error || 'Your account could not be deleted right now')
      // The API has already expired the session cookie; leaving for the
      // landing drops the owner straight into the signed-out state.
      window.location.assign('/')
    } catch (error) {
      setDeleteNote(error instanceof Error ? error.message : 'Your account could not be deleted right now')
      setDeleteBusy(false)
    }
  }

  const [ownerSlugDraft, setOwnerSlugDraft] = useState(owner)
  const [adsShow, setAdsShow] = useState(false)
  const [accountAd, setAccountAd] = useState<AdFrame | null>(null)
  const [theme, setTheme] = useState<Theme>(() =>
    readStoredTheme(typeof localStorage === 'undefined' ? null : localStorage))

  // The web account surface carries the same sponsored slot the native
  // Library does. The slot stays empty until the switch answers — a
  // suppressed day should never flash the plate — but a failed fetch
  // still means show: suppression is a courtesy switch, not a gate.
  useEffect(() => {
    let live = true
    // Seeded client-side — the daily creative can't be part of the SSR
    // markup or a midnight straddle would hydrate it into the wrong frame.
    setAccountAd(houseAdFrameFor('library'))
    void fetch('/api/ads/visibility')
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: unknown) => {
        if (live) setAdsShow(payload !== null ? (payload as { show?: boolean }).show !== false : true)
      })
      .catch(() => { if (live) setAdsShow(true) })
    return () => { live = false }
  }, [])

  // Quick-add resume. The `manorama_oauth_next` cookie is the real record
  // of an interrupted /<share-url> flow; this is the fallback for when it
  // expired (10 min) but the visitor did finish signing in. Cleared on
  // read either way, so it can never fire twice.
  useEffect(() => {
    let pending: string | null = null
    try {
      pending = localStorage.getItem('manorama:pending-source')
      if (pending) localStorage.removeItem('manorama:pending-source')
    } catch {
      return
    }
    if (!pending) return
    // Already handled by the OAuth `next` redirect if a gallery from this
    // link exists — addGallery's 409 path reports that harmlessly.
    setSourceUrl(pending)
    setAddOpen(true)
    announce('Your shared link is ready to add — press Add gallery to finish.')
  }, [])

  useEffect(() => {
    applyTheme(theme, document.documentElement)
    storeTheme(localStorage, theme)
  }, [theme])

  const pageRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    pageRef.current?.setAttribute('data-admin-ready', 'true')
    const sync = () => {
      const page = pageRef.current
      if (!page) return
      const [left, right] = readRuntimeFoldLayout().controlRegions
      const segmented = Boolean(left && right && right.x > left.x + left.width)
      page.toggleAttribute('data-admin-segmented', segmented)
      if (segmented) {
        page.style.setProperty('--admin-left-end', `${left.x + left.width}px`)
        page.style.setProperty('--admin-right-start', `${right.x}px`)
        page.style.setProperty('--admin-pane-limit', `${left.x + left.width}px`)
      } else {
        for (const name of ['--admin-left-end', '--admin-right-start', '--admin-pane-limit']) page.style.removeProperty(name)
      }
    }
    sync()
    return subscribeToRuntimeFoldLayout(sync)
  }, [])

  const compactGridRef = useRef<HTMLUListElement | null>(null)
  const hiddenGridRef = useRef<HTMLUListElement | null>(null)
  useMasonry(compactGridRef)
  useMasonry(hiddenGridRef)

  // Browser Back/Forward across the account Settings surface. It occupies
  // one history entry ({surface} state + search param); a popstate moves the
  // app back to whichever surface the entry names, and a plain library entry
  // closes everything. The Gallery settings sheet is transient — it holds
  // no history entry of its own.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const slug = params.get('details')
    // `reorder=1` was the dashboard's own reorder deep-link — editing now
    // lives in the gallery picker's Edit mode, so old links land there.
    if (slug && params.get('reorder') === '1' && galleries.some((gallery) => gallery.slug === slug)) {
      window.location.replace(`/${owner}/${slug}?edit=1`)
      return
    }
    if (slug && galleries.some((gallery) => gallery.slug === slug) && document.documentElement.dataset.detailsConsumed !== slug) {
      document.documentElement.dataset.detailsConsumed = slug
      setGalSettingsSlug(slug)
    } else if (params.get('settings') === '1') {
      // Settings is session chrome, not a destination — a reload lands on
      // the Library. Rewriting the entry drops the param so a stale Forward
      // can't reopen the pane either; popstate still owns Back/Forward.
      params.delete('settings')
      rewriteGalleryHistory(window, 'replace', null, `${window.location.pathname}${params.size ? `?${params}` : ''}`)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      const state = event.state as { surface?: string; slug?: string } | null
      if (state?.surface === 'settings') {
        setSettingsOpen(true)
      } else {
        setSettingsOpen(false)
        setShareSlug(null)
      }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const [settingsOpen, setSettingsOpen] = useState(false)
  const openSettings = () => {
    setSettingsOpen(true)
    setSettingsNote('')
    setDeleteOpen(false)
    setDeleteConfirm('')
    setDeleteNote('')
    const params = new URLSearchParams(window.location.search)
    params.set('settings', '1')
    rewriteGalleryHistory(window, 'push', { surface: 'settings' }, `${window.location.pathname}?${params}`)
  }
  const closeSettings = () => {
    if (!settingsOpen) return
    window.history.back()
  }

  const panState = useRef<{ pointerId: number; startX: number; startScrollLeft: number } | null>(null)
  const activeTouchPointers = useRef<Set<number>>(new Set())
  // Rail items are links now, so a drag that began on one must not also
  // navigate on release. The tracker watches displacement independent of
  // whether the gesture became a pan; the click is suppressed only past
  // the threshold — an ordinary tap still activates the anchor.
  const railDrag = useRef<{ pointerId: number; startX: number; moved: boolean } | null>(null)

  const galleryPath = (slug: string) => `/${owner}/${slug}`
  const galleryAddress = (slug: string) => `${publicHost}${galleryPath(slug)}`
  const galleryAddressWithKey = (gallery: GallerySummary) =>
    `${galleryAddress(gallery.slug)}${gallery.id ? galleryHashes[gallery.id] ?? '' : ''}`
  // The ids this tab can actually decrypt — sessionStorage custody means a
  // gallery added or opened elsewhere has no key here, and its covers stay
  // holes unless the card renders the provider placeholder instead.
  const [keyedGalleryIds, setKeyedGalleryIds] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    let live = true
    for (const gallery of galleries) {
      if (gallery.manifestVersion !== 2 || !gallery.id || !gallery.sourceUrl || !isEncryptedSourceUrl(gallery.sourceUrl)) continue
      void webGalleryKeyStore().get(gallery.id).then((source) => {
        if (!live || !source || !gallery.id) return
        const id = gallery.id
        setKeyedGalleryIds((previous) => previous.has(id) ? previous : new Set(previous).add(id))
        const hash = galleryHashForSource(source, id)
        setGalleryHashes((previous) => previous[id] === hash ? previous : { ...previous, [id]: hash })
      })
    }
    return () => { live = false }
  }, [galleries])
  const openGallery = (gallery: GallerySummary, suffix = '') => {
    const target = `${galleryPath(gallery.slug)}${suffix}`
    if (gallery.manifestVersion !== 2 || !gallery.id || !gallery.sourceUrl || !isEncryptedSourceUrl(gallery.sourceUrl)) {
      window.location.assign(target)
      return
    }
    void webGalleryKeyStore().get(gallery.id).catch(() => null).then((source) => {
      window.location.assign(`${target}${source ? galleryHashForSource(source, gallery.id) : ''}`)
    })
  }
  const openSource = (gallery: GallerySummary) => {
    if (!gallery.sourceUrl) return
    if (gallery.manifestVersion !== 2 || !gallery.id || !isEncryptedSourceUrl(gallery.sourceUrl)) return
    void webGalleryKeyStore().get(gallery.id).then((source) => {
      if (source) window.open(source, '_blank', 'noopener,noreferrer')
    })
  }
  // One navigation seam covers rail, cover, title, and shared-sheet anchors.
  // Modified clicks and new tabs retain normal browser behavior; the durable
  // full-link copy action is available even when this tab has no key.
  useEffect(() => {
    const follow = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[href]')
      if (!anchor || anchor.target === '_blank') return
      const url = new URL(anchor.href, window.location.href)
      if (url.origin !== window.location.origin) return
      const parts = url.pathname.split('/').filter(Boolean)
      if (parts.length !== 2 || parts[0] !== owner) return
      const gallery = galleries.find((item) => item.slug === parts[1] && item.manifestVersion === 2)
      if (!gallery) return
      event.preventDefault()
      openGallery(gallery, url.search)
    }
    document.addEventListener('click', follow)
    return () => document.removeEventListener('click', follow)
  }, [galleries, owner])
  const cancelOwnerSlugEditing = () => {
    setOwnerSlugDraft(owner)
  }

  /** Changes the owner URL and follows the dashboard to its new address.
   * The gentle reminder below the field notes the consequence before the
   * save, not after. */
  const saveOwnerSlug = async () => {
    const value = ownerSlugDraft.trim().toLowerCase()
    if (value.length < 3 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) {
      setSettingsNote('Use at least 3 lowercase letters, numbers, and single hyphens')
      return
    }
    if (value === owner) {
      cancelOwnerSlugEditing()
      return
    }
    if (busy) return
    setBusy(true)
    setSettingsNote('')
    try {
      const response = await fetch('/api/account', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerSlug: value }),
      })
      const payload = await response.json() as { ownerSlug?: string; error?: string }
      if (!response.ok || !payload.ownerSlug) throw new Error(payload.error || 'That URL could not be saved')
      sessionStorage.setItem('manorama-toast', `Your address is now manorama.xyz/${payload.ownerSlug}`)
      window.location.assign(`/${payload.ownerSlug}`)
    } catch (error) {
      setSettingsNote(error instanceof Error ? error.message : 'That URL could not be saved')
      setBusy(false)
    }
  }

  const trackTouchPointer = (event: PointerEvent) => {
    if (event.pointerType === 'touch') activeTouchPointers.current.add(event.pointerId)
    railDrag.current = { pointerId: event.pointerId, startX: event.clientX, moved: false }
  }

  const startStripPan = (event: PointerEvent) => {
    if (event.pointerType === 'touch') {
      if (activeTouchPointers.current.size < 2) return
    } else if (event.target !== event.currentTarget) {
      return
    }
    const frame = event.currentTarget as HTMLDivElement
    try { frame.setPointerCapture(event.pointerId) } catch {}
    panState.current = { pointerId: event.pointerId, startX: event.clientX, startScrollLeft: frame.scrollLeft }
    event.preventDefault()
  }

  const moveStripPan = (event: PointerEvent) => {
    if (railDrag.current?.pointerId === event.pointerId && Math.abs(event.clientX - railDrag.current.startX) > 6) railDrag.current.moved = true
    if (panState.current?.pointerId !== event.pointerId) return
    const frame = event.currentTarget as HTMLDivElement
    frame.scrollLeft = panState.current.startScrollLeft - (event.clientX - panState.current.startX)
    event.preventDefault()
  }

  const finishStripPan = (event: PointerEvent) => {
    if (event.pointerType === 'touch') activeTouchPointers.current.delete(event.pointerId)
    if (panState.current?.pointerId === event.pointerId) panState.current = null
    // A cancelled gesture cannot end in a click; a released one may, so the
    // flag survives pointerup and is consumed by the click handler.
    if (event.type === 'pointercancel') railDrag.current = null
  }

  const suppressDraggedClick = (event: MouseEvent) => {
    if (!railDrag.current?.moved) return
    event.preventDefault()
    event.stopPropagation()
    railDrag.current = null
  }

  // Verify runs the same dry scan the create endpoint will run again —
  // a second provider call is the price of not asking for metadata on a
  // link that was never going to work.
  const addVerifySeq = useRef(0)
  const addVerifyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const addEncryptedSession = useRef<EncryptedClientSession | null>(null)
  const resetAddVerification = () => {
    if (addVerifyTimer.current) clearTimeout(addVerifyTimer.current)
    addVerifySeq.current += 1
    addEncryptedSession.current?.dispose()
    addEncryptedSession.current = null
    setAddVerifiedTitle(null)
    setAddChecking(false)
  }
  const verifyAddUrl = async (url: string) => {
    const seq = ++addVerifySeq.current
    setAddChecking(true)
    try {
      if (isEncryptedSourceUrl(url)) {
        const { openEncryptedSource } = await import('../lib/encrypted-client')
        const session = await openEncryptedSource(url)
        const { title } = await session.listing
        if (seq !== addVerifySeq.current) { session.dispose(); return }
        addEncryptedSession.current?.dispose()
        addEncryptedSession.current = session
        setAddError(null)
        setAddVerifiedTitle(title)
        setAddName((current) => current.trim() ? current : title)
        return
      }
      const response = await fetch('/api/galleries/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      })
      const payload = await response.json() as { scan?: { title?: string }; error?: string }
      if (seq !== addVerifySeq.current) return
      if (!response.ok || !payload.scan) {
        setAddVerifiedTitle(null)
        setAddError(payload.error || 'That link could not be read')
        return
      }
      setAddError(null)
      const title = payload.scan.title ?? ''
      setAddVerifiedTitle(title)
      // The scanned name pre-fills only an untouched field — a name the
      // owner typed while the scan was in flight is never clobbered.
      setAddName((current) => current.trim() ? current : title)
    } catch (error) {
      if (seq === addVerifySeq.current) setAddError(friendlySourceError(error))
    } finally {
      if (seq === addVerifySeq.current) setAddChecking(false)
    }
  }
  const onAddUrlChange = (value: string) => {
    setSourceUrl(value)
    setAddError(null)
    resetAddVerification()
    const url = value.trim()
    // A plausible URL earns a debounced verify; anything shorter still
    // reads as "typing" and costs no request.
    if (/^https?:\/\/\S+\.\S+/.test(url)) {
      addVerifyTimer.current = setTimeout(() => void verifyAddUrl(url), 700)
    }
  }
  const onAddUrlCommit = (value: string) => {
    setSourceUrl(value)
    setAddError(null)
    resetAddVerification()
    const url = value.trim()
    if (/^https?:\/\/\S+\.\S+/.test(url)) void verifyAddUrl(url)
  }

  const addGallerySubmit = async (input: { url: string; name: string; caption: string }) => {
    const url = input.url.trim()
    if (!url) return
    setAddError(null)
    setBusy(true)
    announce('Adding gallery…', true)
    try {
      let body: Record<string, unknown> = { url, ...(input.name ? { title: input.name } : {}), ...(input.caption ? { caption: input.caption } : {}) }
      if (isEncryptedSourceUrl(url)) {
        const session = addEncryptedSession.current ?? await (await import('../lib/encrypted-client')).openEncryptedSource(url)
        addEncryptedSession.current = session
        const listing = await session.listing
        body = {
          manifest: {
            provider: session.provider,
            sourceUrl: session.sourceUrl,
            ...listing,
          },
          ...(input.name ? { title: input.name } : {}),
          ...(input.caption ? { caption: input.caption } : {}),
        }
      }
      const response = await fetch('/api/galleries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = await response.json() as { gallery?: GallerySummary; error?: string }
      if (isEncryptedSourceUrl(url) && payload.gallery?.id) {
        // A storage failure (quota, private mode) must not swallow a
        // successful create — the gallery exists; custody can be deferred.
        await webGalleryKeyStore().put(payload.gallery.id, url).catch((error) => console.warn('encrypted key custody deferred:', error))
      }
      // 409 "already exists" still carries the gallery — that is a
      // successful reopen, not a scan failure: keep the card, point at it,
      // and say so instead of showing a could-not-read error.
      if (response.status === 409 && payload.gallery) {
        const reopened = payload.gallery
        setGalleries((previous) => sortRecent([...previous.filter((item) => item.slug !== reopened.slug), reopened]))
        setSourceUrl('')
        setAddName('')
        setAddCaption('')
        resetAddVerification()
        setAddOpen(false)
        scrollToGalleryCard(reopened.slug, () => revealGallerySection(reopened))
        announce(payload.error || 'That link is already one of your galleries.')
        return
      }
      if (!response.ok || !payload.gallery) {
        if (response.status === 403) { announce(''); setAddError(payload.error || 'That gallery could not be added'); return }
        throw new Error(payload.error || 'That gallery could not be added')
      }
      const added = payload.gallery
      setGalleries((previous) => sortRecent([...previous.filter((item) => item.slug !== added.slug), added]))
      setSourceUrl('')
      setAddName('')
      setAddCaption('')
      resetAddVerification()
      setAddOpen(false)
      scrollToGalleryCard(added.slug, () => revealGallerySection(added))
      announce('Done! ' + added.title + ' is at the top.')
    } catch (error) {
      announce('')
      setAddError(friendlySourceError(error))
    } finally {
      setBusy(false)
    }
  }

  const pinGallery = async (slug: string, pinned: boolean) => {
    const response = await fetch(`/api/galleries/${encodeURIComponent(slug)}/pin`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned }),
    })
    const payload = await response.json() as { error?: string }
    if (!response.ok) throw new Error(payload.error || 'That gallery could not be pinned')
  }

  const libraryRequestSeq = useRef(0)
  const refetchLibrary = async () => {
    const request = ++libraryRequestSeq.current
    const fresh = await fetch('/api/library')
    const list = await fresh.json() as { galleries?: GallerySummary[]; error?: string }
    if (!fresh.ok || !list.galleries) throw new Error(list.error || 'The library could not be reloaded')
    // Overlapping reads resolve out of order — only the latest may publish.
    if (request === libraryRequestSeq.current) setGalleries(sortRecent(list.galleries))
  }

  /** Pinning changes the strip/compact split, so the lean list is
   *  refetched rather than patched — covers and rails come back in sync.
   *  A Free owner at the pin cap is not refused outright: the chooser
   *  makes them pick which permanent gallery to give up, or the plan. */
  const togglePin = async (gallery: GallerySummary) => {
    const pinning = !effectivePinned(gallery)
    setBusy(true)
    setMenuSlug(null)
    try {
      await pinGallery(gallery.slug, pinning)
      await refetchLibrary()
      announce(pinning ? `“${gallery.title}” pinned` : `“${gallery.title}” unpinned`)
    } catch (error) {
      announce(error instanceof Error ? error.message : 'That gallery could not be pinned')
    } finally {
      setBusy(false)
    }
  }

  /** Clears the account-wide concealment — the same flag every device's
   *  Library honors, so an unhidden gallery returns to the normal layout
   *  everywhere at once. */
  const unhideGallery = async (gallery: GallerySummary) => {
    setBusy(true)
    setMenuSlug(null)
    try {
      const response = await fetch(`/api/galleries/${encodeURIComponent(gallery.slug)}/hide`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hidden: false }),
      })
      const payload = await response.json() as { error?: string }
      if (!response.ok) throw new Error(payload.error || 'That gallery could not be unhidden')
      await refetchLibrary()
      announce(`“${gallery.title || gallery.slug}” is back in the Library`)
    } catch (error) {
      announce(error instanceof Error ? error.message : 'That gallery could not be unhidden')
    } finally {
      setBusy(false)
    }
  }

  /** The stopwatch popover's permanence calls: promote into a free slot,
   *  or swap position and expiry with a named permanent gallery. */
  const keepGallery = async (temp: GallerySummary, withSlug?: string) => {
    const response = await fetch(`/api/galleries/${encodeURIComponent(temp.slug)}/swap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(withSlug ? { with: withSlug } : {}),
    })
    const payload = await response.json() as { error?: string }
    if (!response.ok) throw new Error(payload.error || 'That gallery could not be kept')
  }
  const runKeep = async (temp: GallerySummary, withSlug?: string, victim?: GallerySummary) => {
    setBusy(true)
    try {
      await keepGallery(temp, withSlug)
      await refetchLibrary()
      setPinChoiceSlug(null)
      announce(victim
        ? `“${temp.title}” is permanent — “${victim.title}” takes its expiry`
        : `“${temp.title}” is permanent`)
    } catch (error) {
      announce(error instanceof Error ? error.message : 'That gallery could not be kept')
    } finally {
      setBusy(false)
    }
  }

  // A card can cross its expiry while the dashboard stays open (the `now`
  // ticker rerenders every minute): expired pipeline galleries are already
  // gone logically and drop out of the next fetch, so skip them here too.
  const liveGalleries = galleries.filter((gallery) => !isGalleryExpired(gallery, new Date(now).toISOString()))
  // Which galleries earn a rail and which collapse to a row is decided by
  // the shared layout rule, recomputed here so a PATCH response carrying a
  // full summary or a missing `layout` field never changes the shape.
  // A hidden gallery opens by link but never lists — concealment is
  // account-wide, so the web Library honors the same flag the desktops set.
  const layout = libraryLayout(liveGalleries.filter((gallery) => !gallery.hiddenAt), tier)
  const bySlug = new Map(liveGalleries.map((gallery) => [gallery.slug, gallery]))
  const stripGalleries = layout.strips.map((slug) => bySlug.get(slug)).filter((gallery): gallery is GallerySummary => Boolean(gallery))
  const compactGalleries = layout.compact.map((slug) => bySlug.get(slug)).filter((gallery): gallery is GallerySummary => Boolean(gallery))
  const hiddenGalleries = liveGalleries.filter((gallery) => gallery.hiddenAt)
  // A device row published as a cloud gallery collapses into that card —
  // the same dedupe the desktop Library applies to its synced mirrors.
  const publishedSlugs = new Set(liveGalleries.map((gallery) => gallery.slug))
  const standaloneDeviceRows = deviceGalleries.filter((gallery) => !gallery.publicGallerySlug || !publishedSlugs.has(gallery.publicGallerySlug))
  const visibleDeviceRows = standaloneDeviceRows.filter((gallery) => !gallery.hidden)
  const hiddenDeviceRows = standaloneDeviceRows.filter((gallery) => gallery.hidden)

  /** Proton's API answers CORS only to drive.proton.me itself, so a real
   *  browser can never reach it — the same verdict `protonTransport`
   *  enforces, kept synchronous here for render. Native shells ride their
   *  own networking and clear the block. */
  const protonBlockedHere = typeof window === 'undefined'
    ? true
    : !('__TAURI_INTERNALS__' in window) &&
      !((window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.() === true)

  /** Which provider leaves a media hole in this shell — Proton refuses
   *  web transport outright, MEGA and Ente resolve only while the tab
   *  holds the gallery key. Null means the surface renders normally. */
  const blockedProviderFor = (gallery: GallerySummary): 'mega' | 'ente' | 'proton' | null => {
    if (gallery.manifestVersion !== 2 || !gallery.id || !gallery.sourceUrl || !isEncryptedSourceUrl(gallery.sourceUrl)) return null
    const provider = encryptedProviderForUrl(gallery.sourceUrl)
    if (!provider) return null
    if (provider === 'proton') return protonBlockedHere ? provider : null
    return keyedGalleryIds.has(gallery.id) ? null : provider
  }
  const blockedNoteFor = (provider: 'mega' | 'ente' | 'proton') =>
    provider === 'proton' ? 'in the manorama app' : 'your link holds the key'

  /** One card shape for every gallery list — the compact grid and the
   *  recoverable Hidden section both render it. */
  const compactCard = (gallery: GallerySummary) => {
    const title = gallery.title || gallery.slug
    const locked = isLocked(gallery)
    const blocked = blockedProviderFor(gallery)
    // A Proton gallery is a dead end on the web — the card explains that
    // in place rather than navigating to the app-only interstitial.
    const deadEnd = blocked === 'proton'
    // One visible cover item is all the card needs — a state
    // summary carrying more never leaks past the render slice.
    const cover = gallery.images.find((image) => !image.hidden)
    return <li key={gallery.slug} class="lib-compact-card" data-gallery-card={gallery.slug} data-retention={gallery.retention}>
      <a class="lib-compact-cover" href={deadEnd ? undefined : galleryPath(gallery.slug)} draggable="false" aria-label={`${title} cover`}>
        {blocked
          ? <EncryptedCoverPlaceholder provider={blocked} label={sourceLabelFor(gallery.sourceUrl)} note={blockedNoteFor(blocked)} storedWidth={cover?.width} storedHeight={cover?.height} />
          : cover ? <CompactCoverImg src={cover.src} preview={cover.variants?.[0]?.src} media={cover.media} previewMedia={cover.variants?.[0]?.media} galleryId={gallery.id} filename={cover.filename} storedWidth={cover.width} storedHeight={cover.height} /> : null}
      </a>
      <div class="lib-compact-body">
        <div class="lib-compact-main">
          <a class="lib-card-title" href={deadEnd ? undefined : galleryPath(gallery.slug)} draggable="false">{title}</a>
          {locked ? (
            <button type="button" class="lib-temp-flag" aria-label={`Temporary gallery${gallery.expiresAt ? ` — expires in ${expiryCountdownText(gallery.expiresAt, now)}` : ''}`} onClick={() => setPinChoiceSlug(gallery.slug)}>
              <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="10" x2="14" y1="2" y2="2"/><line x1="12" x2="15" y1="14" y2="11"/><circle cx="12" cy="14" r="8"/></svg>
            </button>
          ) : null}
          <p class="lib-card-sub">
            {cardCountSource(formatMediaCount(summaryMediaCount(gallery)), sourceLabelFor(gallery.sourceUrl))}
            {locked ? ` · Temporary gallery${gallery.expiresAt ? ` · expires in ${expiryCountdownText(gallery.expiresAt, now)}` : ''}` : ''}
          </p>
        </div>
        <button type="button" class="lib-card-menu lib-compact-menu" aria-label={`${title} actions`} aria-haspopup="dialog" onClick={() => setMenuSlug(gallery.slug)}>···</button>
      </div>
    </li>
  }

  const pinnedCount = liveGalleries.filter((gallery) => gallery.pinnedAt).length
  const retainedCount = liveGalleries.filter((gallery) => gallery.retention !== 'pipeline').length
  const retainedLimit = tier === 'pro' ? PAID_RETAINED_LIMIT : FREE_RETAINED_LIMIT
  const temporaryCount = liveGalleries.filter(isLocked).length
  const menuGallery = menuSlug ? liveGalleries.find((gallery) => gallery.slug === menuSlug) ?? null : null
  const galSettingsGallery = galSettingsSlug ? liveGalleries.find((gallery) => gallery.slug === galSettingsSlug) ?? null : null
  const pinChoiceGallery = pinChoiceSlug ? liveGalleries.find((gallery) => gallery.slug === pinChoiceSlug) ?? null : null
  // The chooser lists the permanent set — on Free that set is what the pin
  // cap actually bounds, pinned flag or not.
  const permanentGalleries = liveGalleries.filter((gallery) => gallery.retention !== 'pipeline')
  const shareGallery = shareSlug ? liveGalleries.find((gallery) => gallery.slug === shareSlug) ?? null : null
  // client_reference_id is how the Stripe webhook maps a completed checkout
  // back to this account — hex-encoded because Stripe drops ids outside its
  // safe charset. Never strip it.
  const upgradeHref = upgradeUrl && accountId ? `${upgradeUrl}?client_reference_id=${encodeStripeAccountRef(accountId)}` : 'mailto:mahesh@thecontrarian.in?subject=Manorama%20upgrade'

  return (
    <>
      <main class="admin-page admin-page--selector" ref={pageRef}>
      {/* The chrome is the shared top bar: centred mark, Settings gear right.
          The edge tab and account drawer are gone (D6) — Settings is the
          pushed surface it always was, Privacy lives on it and in the site
          footer. */}
      {/* The top bar is gone — its 52px was dead space once the wordmark
          moved into the column. Settings is a pill beside Add Gallery, and
          the pushed surface it opens is unchanged: Privacy lives on it and
          in the site footer. */}
      {/* Import and curation remain usable at any window or segment width. */}
      <div class="admin-content">
      {/* The Library is a two-column surface on any wide-enough viewport —
          a narrow sticky rail (mark, heading, actions, sponsored slot) on
          the left, the gallery cards scrolling on the right. Single-column
          screens stack the rail above the list. */}
      <aside class={quiet ? 'admin-rail lib-quiet-rail' : 'admin-rail'}>
        <div class="admin-brand">
          <img class="admin-brand-mark" src="/manorama-merged-logo.png" alt="manorama" width="280" height="94" />
          <p class="admin-version">version {buildCommit}</p>
        </div>
        <div class="admin-library-heading">
          <h1 class="admin-galleries-heading" id="galleries-heading">Library</h1>
          <div class="admin-heading-actions">
            {/* Settings leads the row — the same leading position it holds
                in the desktop shell — and the mode's own actions follow. */}
            <button type="button" class="admin-button admin-settings-pill" aria-label="Settings" aria-expanded={settingsOpen ? 'true' : 'false'} onClick={() => { settingsOpen ? closeSettings() : openSettings() }}>
              <SettingsIcon />
            </button>
            {/* Quiet view: sinks every word in the gallery list to a whisper
                so only the photographs remain. The rail dims to half — the
                toggle stays the way back. */}
            <button
              type="button"
              class="admin-button lib-quiet-toggle"
              aria-pressed={quiet ? 'true' : 'false'}
              aria-label={quiet ? 'Show the words' : 'Quiet view — hide the words'}
              title={quiet ? 'Show the words' : 'Quiet view — hide the words'}
              onClick={() => { syncQuietFade(document.querySelector('.gallery-list')); setQuiet((on) => !on) }}
            >
              <QuietIcon />
            </button>
            <button type="button" class="admin-button admin-button--solid admin-add-pill" onClick={() => { setAddError(null); setAddOpen(true) }} disabled={busy}><span aria-hidden="true">+</span> Add Gallery</button>
          </div>
        </div>
        <p class="admin-library-sub">{tier === 'pro' ? (
          <>You are a manorama <strong>Visionary</strong> hosting <strong>{retainedCount}</strong> of {PAID_RETAINED_LIMIT} Cloud galleries{deviceGalleries.length ? <> plus <strong>{deviceGalleries.length}</strong> Local {deviceGalleries.length === 1 ? 'gallery' : 'galleries'} on personal devices</> : null}.</>
        ) : (
          <>You are a manorama <strong>Free User</strong> hosting <strong>{retainedCount}</strong> of {FREE_RETAINED_LIMIT} Cloud galleries{temporaryCount ? <> and <strong>{temporaryCount}</strong> temporary {temporaryCount === 1 ? 'gallery' : 'galleries'}</> : null}{deviceGalleries.length ? <> plus <strong>{deviceGalleries.length}</strong> Local {deviceGalleries.length === 1 ? 'gallery' : 'galleries'} on personal devices</> : null}. <a class="admin-upgrade-link" href={upgradeHref}>Upgrade to Visionary?</a></>
        )}</p>
        {adsShow && accountAd ? (
          /* The sponsored panel sits between the Library heading and the
             cards — the same portrait-shaped house slot as native. */
          <aside class="account-ad" aria-label={`${accountAd.badge}: ${accountAd.advertiser}`}>
            <span class="account-ad-badge">{accountAd.badge}</span>
            <div class="account-ad-media">
              {accountAd.image ? (
                accountAd.cta ? (
                  <a class="account-ad-media-link" href={accountAd.cta.url} target="_blank" rel="noopener" aria-label={accountAd.cta.label}>
                    <img src={accountAd.image.src} width={accountAd.image.width} height={accountAd.image.height} alt="" />
                  </a>
                ) : (
                  <img src={accountAd.image.src} width={accountAd.image.width} height={accountAd.image.height} alt="" />
                )
              ) : (
                <span class="account-ad-placeholder">Vertical photograph, fit to height</span>
              )}
            </div>
            <div class="account-ad-copy">
              <strong class="account-ad-headline">{accountAd.headline ?? accountAd.advertiser}</strong>
              <span class="account-ad-sub">A placeholder until sponsored photographs arrive.</span>
              {accountAd.cta ? <a class="account-ad-cta" href={accountAd.cta.url} target="_blank" rel="noopener">{accountAd.cta.label}</a> : null}
            </div>
          </aside>
        ) : null}
        <DeviceLegend devices={devices} />
        <p class="admin-copyright">© 2026 Mahesh Shantaram / <a href="https://thecontrarian.in" target="_blank" rel="noopener">thecontrarian.in</a><br />Photographs in galleries belong to their respective owners.</p>
      </aside>
      <section class={quiet ? 'gallery-list lib-quiet' : 'gallery-list'} aria-labelledby="galleries-heading" hidden={settingsOpen || undefined}>
        {stripGalleries.length ? <section aria-labelledby="lib-strips-title">
          <button
            type="button"
            id="lib-strips-title"
            class="lib-section-title lib-compact-title lib-hidden-toggle"
            aria-expanded={pinnedOpen}
            onClick={() => setPinnedOpen((open) => !open)}
          >
            <SectionChevron open={pinnedOpen} />
            Pinned galleries <span class="lib-hidden-count">({stripGalleries.length})</span>
          </button>
          {pinnedOpen ? (<>
          <p class="lib-section-sub">Pinned galleries show up as strips here and download entirely — the card also stays in its own section below. Pinning is a display choice, not permanence.</p>
          <ul class="lib-list">{stripGalleries.map((gallery) => {
          const title = gallery.title || gallery.slug
          const locked = isLocked(gallery)
          const blocked = blockedProviderFor(gallery)
          const deadEnd = blocked === 'proton'
          return <li key={gallery.slug}><article class="lib-card" data-gallery-card={gallery.slug} data-retention={gallery.retention}>
            <div class="admin-gallery-strip-frame" aria-label={`${title} images`} onPointerDownCapture={trackTouchPointer} onPointerDown={startStripPan} onPointerMove={moveStripPan} onPointerUp={finishStripPan} onPointerCancel={finishStripPan} onClickCapture={suppressDraggedClick} onWheel={(event) => { const frame = event.currentTarget as HTMLDivElement; const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX; frame.scrollLeft += delta; event.preventDefault() }}>
              {blocked
                ? <div class="lib-strip-encrypted"><EncryptedCoverPlaceholder provider={blocked} label={sourceLabelFor(gallery.sourceUrl)} note={blockedNoteFor(blocked)} fill /></div>
                : <ul class="admin-gallery-strip" aria-label={`${title} photographs`}>
                {gallery.images.map((image, imageIndex) => <li class={`admin-gallery-strip-item${image.hidden ? ' is-hidden' : ''}`} key={image.id} data-image-id={image.id}>
                  <a href={galleryPath(gallery.slug)} draggable="false" aria-label={`${title}, ${image.hidden ? 'hidden ' : ''}${itemKind(image)} ${imageIndex + 1} of ${gallery.imageCount}`}>
                    <HeicImg src={image.src} preview={image.variants?.[0]?.src} media={image.media} previewMedia={image.variants?.[0]?.media} galleryId={gallery.id} filename={image.filename} alt="" loading="lazy" draggable="false" style={{ aspectRatio: `${image.width} / ${image.height}` }} onLoad={(event: Event) => {
                      const img = event.currentTarget as HTMLImageElement
                      // Stored dims are the placeholder's shape — the decoded
                      // derivative (an EXIF-rotated frame, a video poster) owns
                      // the real ratio once it lands.
                      if (img.naturalWidth && img.naturalHeight) img.style.aspectRatio = `${img.naturalWidth} / ${img.naturalHeight}`
                      img.classList.add('is-loaded')
                    }} onError={(event: Event) => {
                      // A transient upstream 5xx otherwise leaves a permanent
                      // hole — the viewer's stall watchdog answers the same
                      // problem for frames; one bounded retry covers thumbs.
                      // The marker tracks the source that failed, so a src
                      // swapped in later earns its own retry, the retried
                      // load failing again does not reschedule, and the
                      // callback only fires while that source is still set.
                      const img = event.currentTarget as HTMLImageElement
                      const baseOf = (src: string) => src.replace(/([?&])mreload=\d+&?/, '$1').replace(/[?&]$/, '')
                      const failed = baseOf(img.getAttribute('src') ?? '')
                      if (!failed || img.dataset.retriedSrc === failed) return
                      img.dataset.retriedSrc = failed
                      window.setTimeout(() => {
                        if (baseOf(img.getAttribute('src') ?? '') === failed) {
                          img.src = `${failed}${failed.includes('?') ? '&' : '?'}mreload=1`
                        }
                      }, 1500)
                    }} />
                    {isVideoPreview(image) ? <span class="admin-strip-badge" aria-hidden="true">{videoBadge(image)}</span> : null}
                    {image.hidden
                      ? <span class="admin-strip-badge admin-strip-badge--hidden" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/><path d="m4 4 16 16"/></svg></span>
                      : null}
                  </a>
                </li>)}
              </ul>}
            </div>
            <div class="lib-card-head">
              <a class="lib-card-title" href={deadEnd ? undefined : galleryPath(gallery.slug)} draggable="false">{title}</a>
              {locked ? (
                <button type="button" class="lib-temp-flag" aria-label={`Temporary gallery${gallery.expiresAt ? ` — expires in ${expiryCountdownText(gallery.expiresAt, now)}` : ''}`} onClick={() => setPinChoiceSlug(gallery.slug)}>
                  <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="10" x2="14" y1="2" y2="2"/><line x1="12" x2="15" y1="14" y2="11"/><circle cx="12" cy="14" r="8"/></svg>
                </button>
              ) : null}
              <button type="button" class="lib-card-menu" aria-label={`${title} actions`} aria-haspopup="dialog" onClick={() => setMenuSlug(gallery.slug)}>···</button>
            </div>
            <p class="lib-card-sub">
              {cardCountSource(formatMediaCount(summaryMediaCount(gallery)), sourceLabelFor(gallery.sourceUrl))}
              {locked ? ` · Temporary gallery${gallery.expiresAt ? ` · expires in ${expiryCountdownText(gallery.expiresAt, now)}` : ''}` : ''}
            </p>
            {gallery.caption?.trim() ? <p class="lib-card-caption">{gallery.caption}</p> : null}
          </article></li>
        })}</ul></>) : null}</section> : null}
        {compactGalleries.length ? (
          <section aria-labelledby="lib-compact-title">
            <button
              type="button"
              id="lib-compact-title"
              class="lib-section-title lib-compact-title lib-hidden-toggle"
              aria-expanded={cloudOpen}
              onClick={() => setCloudOpen((open) => !open)}
            >
              <SectionChevron open={cloudOpen} />
              Cloud galleries <span class="lib-hidden-count">({compactGalleries.length})</span>
            </button>
            {/* A masonry feed of cover cards — the cover keeps its own
                ratio (nothing is ever cropped), so card heights vary the
                way a pin feed does. */}
            {cloudOpen ? (
              <ul class="lib-compact-grid" ref={compactGridRef}>{compactGalleries.map(compactCard)}</ul>
            ) : null}
          </section>
        ) : null}
        {/* The synced device feed in compact form — titles, counts and the
            device each folder lives on, no covers: the rows carry no paths
            and the web keeps them that way. */}
        <DeviceGalleriesSection galleries={visibleDeviceRows} devices={devices} open={localOpen} onToggle={() => setLocalOpen((open) => !open)} />
        {/* Concealed galleries stay reachable — the flag is account-wide,
            so a gallery hidden on a device can be restored from the
            browser too. Collapsed by default: hidden means out of sight,
            not gone. */}
        {hiddenGalleries.length || hiddenDeviceRows.length ? (
          <section aria-labelledby="lib-hidden-title" class="lib-hidden-section">
            <button
              type="button"
              id="lib-hidden-title"
              class="lib-section-title lib-compact-title lib-hidden-toggle"
              aria-expanded={hiddenOpen}
              onClick={() => setHiddenOpen((open) => !open)}
            >
              <SectionChevron open={hiddenOpen} />
              Hidden galleries <span class="lib-hidden-count">({hiddenGalleries.length + hiddenDeviceRows.length})</span>
            </button>
            {hiddenOpen ? (
              <>
                <ul class="lib-compact-grid" ref={hiddenGridRef}>{hiddenGalleries.map(compactCard)}</ul>
                {hiddenDeviceRows.length ? <DeviceGalleriesGrid galleries={hiddenDeviceRows} devices={devices} /> : null}
              </>
            ) : null}
          </section>
        ) : null}
        {!liveGalleries.length ? (
          <div class="lib-empty">
            <h3>No galleries yet</h3>
            <p>Paste a link to a folder or album you already share. Nothing is copied or moved.</p>
            <button type="button" class="m-btn m-btn--primary" onClick={() => { setAddError(null); setAddOpen(true) }} disabled={busy}>Add a gallery</button>
          </div>
        ) : null}
      </section>
      {/* Settings takes over the galleries column itself — the rail stays
          mounted beside it and the gear becomes the way back. */}
      {settingsOpen ? (
        <WebSettings
          presentation="pane"
          ownerName={ownerName}
          ownerSlug={owner}
          ownerSlugDraft={ownerSlugDraft}
          onOwnerSlugDraft={(value) => { setOwnerSlugDraft(value); setSettingsNote('') }}
          onSaveOwnerSlug={() => void saveOwnerSlug()}
          ownerSlugBusy={busy}
          ownerSlugNote={settingsNote}
          identities={identities}
          identityNote={identityNote}
          onUnlinkIdentity={(provider) => void removeIdentity(provider)}
          tier={tier}
          retainedCount={retainedCount}
          retainedLimit={retainedLimit}
          temporaryCount={temporaryCount}
          upgradeHref={upgradeHref}
          theme={theme}
          onTheme={setTheme}
          deleteConfirm={deleteConfirm}
          onDeleteConfirmChange={setDeleteConfirm}
          deleteOpen={deleteOpen}
          onRequestDelete={() => { setDeleteOpen(true); setDeleteNote('') }}
          onCancelDelete={() => { setDeleteOpen(false); setDeleteConfirm(''); setDeleteNote('') }}
          deleteBusy={deleteBusy}
          deleteNote={deleteNote}
          onDeleteAccount={() => void removeAccount()}
          onBack={closeSettings}
        />
      ) : null}
      </div>

      {status ? <div class="admin-toast" role="status" aria-live="polite">{status}</div> : null}
      </main>

      <AddGallerySheet
        open={addOpen}
        url={sourceUrl}
        name={addName}
        caption={addCaption}
        checking={addChecking}
        verifiedTitle={addVerifiedTitle}
        busy={busy}
        error={addError}
        onUrlChange={onAddUrlChange}
        onVerify={onAddUrlCommit}
        onNameChange={(value) => setAddName(value)}
        onCaptionChange={(value) => setAddCaption(value)}
        onClose={() => { if (!busy) { setAddOpen(false); setAddError(null); resetAddVerification() } }}
        onSubmit={(input) => void addGallerySubmit(input)}
      />

      {menuGallery ? (
        <Sheet open onClose={() => setMenuSlug(null)} title={menuGallery.title || menuGallery.slug}>
          {/* Native buttons and links, not menu/menuitem roles: there is no
              arrow-key roving focus here, so the menu role would overpromise. */}
          <div class="lib-menu">
            {/* The pin adds a strip view in "Pinned galleries" — the card
                stays put in its own section. A display choice, never
                permanence. */}
            <button
              type="button"
              disabled={busy}
              onClick={() => { void togglePin(menuGallery) }}
            >{effectivePinned(menuGallery) ? 'Unpin gallery' : 'Pin gallery'}</button>
            <button type="button" onClick={() => { setShareSlug(menuGallery.slug); setMenuSlug(null) }}>Share link</button>
            {/* The gallery's own Settings — the same two-layer dialog the
                viewer's Settings popover hosts, so the owner edits in place. */}
            <button type="button" onClick={() => { setGalSettingsSlug(menuGallery.slug); setMenuSlug(null) }}>Gallery Settings</button>
            {menuGallery.hiddenAt ? (
              <button type="button" disabled={busy} onClick={() => { void unhideGallery(menuGallery) }}>Unhide gallery</button>
            ) : null}
          </div>
        </Sheet>
      ) : null}

      {galSettingsGallery ? (
        <GallerySettingsSheet
          open
          onClose={() => setGalSettingsSlug(null)}
          owner={owner}
          slug={galSettingsGallery.slug}
          title={galSettingsGallery.title}
          caption={galSettingsGallery.caption}
          sourceLabel={sourceLabelFor(galSettingsGallery.sourceUrl)}
          galleryId={galSettingsGallery.id}
          sourceUrl={galSettingsGallery.sourceUrl}
          temporary={isLocked(galSettingsGallery)}
          expiresAt={galSettingsGallery.expiresAt}
          mediaCount={summaryMediaCount(galSettingsGallery)}
          libraryHref={`/${owner}`}
          upgradeHref={upgradeHref}
          onOpen={blockedProviderFor(galSettingsGallery) === 'proton' ? undefined : () => { openGallery(galSettingsGallery) }}
          onOpenSource={galSettingsGallery.sourceUrl ? () => {
            // The menu's old View source row: an encrypted v2 gallery
            // resolves its real URL through the key store first;
            // every other source opens the stored link directly.
            if (galSettingsGallery.manifestVersion === 2 && galSettingsGallery.id && isEncryptedSourceUrl(galSettingsGallery.sourceUrl!)) {
              openSource(galSettingsGallery)
            } else {
              window.open(galSettingsGallery.sourceUrl!, '_blank', 'noopener,noreferrer')
            }
          } : undefined}
          onReorder={blockedProviderFor(galSettingsGallery) === 'proton' ? undefined : () => { openGallery(galSettingsGallery, '?edit=1') }}
          // The share sheet's address: the key fragment rides along
          // when this tab holds custody, and the row refuses to copy
          // a keyless link that would only open locked.
          shareHref={`https://${galleryAddressWithKey(galSettingsGallery)}`}
          shareDisabled={Boolean(galSettingsGallery.manifestVersion === 2 && galSettingsGallery.id && !galleryHashes[galSettingsGallery.id])}
          shareNote="This tab does not hold the key. Open the full gallery link before sharing; a keyless address opens locked."
          currentPhotoId={() => ''}
          onTitleSaved={(next) => setGalleries((previous) => previous.map((item) => item.slug === galSettingsGallery.slug ? { ...item, title: next } : item))}
          onCaptionSaved={(next) => setGalleries((previous) => previous.map((item) => item.slug === galSettingsGallery.slug ? { ...item, caption: next } : item))}
          // The sheet stays open on a refresh — refetch the list in place
          // instead of relying on a same-URL navigation to reload counts.
          onRefreshed={() => { void refetchLibrary().catch(() => {}) }}
          onRemoved={() => {
            // The D1 row is gone; this tab's custody copy of the key
            // goes with it — the cleanup the retired card-confirm ran.
            if (galSettingsGallery.id) {
              void webGalleryKeyStore().remove(galSettingsGallery.id).catch(() => {})
              releaseEncryptedGallery(galSettingsGallery.id)
            }
            window.location.assign(`/${owner}`)
          }}
        />
      ) : null}

      {pinChoiceGallery ? (
        <Sheet open onClose={() => setPinChoiceSlug(null)} title="Temporary gallery">
          <div class="lib-pin-choice">
            <p class="lib-pin-choice-copy">
              “{pinChoiceGallery.title || pinChoiceGallery.slug}” is a temporary gallery{pinChoiceGallery.expiresAt ? ` and expires in ${expiryCountdownText(pinChoiceGallery.expiresAt, now)}.` : '.'} Choose a plan, or swap its place with a permanent gallery —
              the two trade permanence, position and expiry, nothing else moves.
            </p>
            <ul class="lib-pin-choice-list">
              <li>
                <span class="lib-pin-choice-name">Visionary — unlimited permanent galleries</span>
                <a class="m-btn" href={upgradeHref}>Upgrade</a>
              </li>
              {tier === 'pro' || retainedCount < FREE_RETAINED_LIMIT ? (
                <li>
                  <span class="lib-pin-choice-name">Keep it permanently — {tier === 'pro' ? 'Visionary is unlimited' : 'a slot is free'}</span>
                  <button type="button" class="m-btn" disabled={busy} onClick={() => { void runKeep(pinChoiceGallery) }}>Keep it</button>
                </li>
              ) : null}
              {permanentGalleries.map((gallery) => (
                <li key={gallery.slug}>
                  <span class="lib-pin-choice-name">{gallery.title || gallery.slug}</span>
                  <button type="button" class="m-btn" disabled={busy} onClick={() => { void runKeep(pinChoiceGallery, gallery.slug, gallery) }}>Swap</button>
                </li>
              ))}
            </ul>
          </div>
        </Sheet>
      ) : null}

      {shareGallery ? (
        <GalleryShareSheet
          payload={{
            title: shareGallery.title,
            caption: shareGallery.caption,
            url: `https://${galleryAddressWithKey(shareGallery)}`,
          }}
          onClose={() => setShareSlug(null)}
          onCopy={copyText}
          shareDisabled={Boolean(shareGallery.manifestVersion === 2 && shareGallery.id && !galleryHashes[shareGallery.id])}
          shareWarning="This tab does not hold the key. Open the full gallery link before sharing; a keyless address opens locked."
        />
      ) : null}

    </>
  )
}
