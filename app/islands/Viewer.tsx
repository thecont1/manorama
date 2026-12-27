import { useEffect as useHonoEffect, useLayoutEffect, useMemo, useRef, useState, type Child } from 'hono/jsx'
import { formatMediaCount, isVideoItem, mediaCountOf, type ExifData, type GalleryImage, type GalleryMediaItem, type MediaCount, type VideoItem } from '../lib/imagesource'
import { heicObjectUrl, isHeicFilename } from '../lib/heic'
import { encryptedSourceFromGalleryHash, type MediaReference } from '../../packages/core/encrypted-source'
import { rewriteGalleryHistory } from '../lib/gallery-url'
import type { EncryptedMediaResolver } from '../lib/encrypted-resolver'
import type { WebGalleryKeyStore } from '../lib/key-store'
import { imageWithSettings, loadStoredGallerySettings, shouldAutoSpread, type GallerySettings, type ViewerMode } from '../lib/gallery-settings'
import { attachMagnifier, magnifierSupported, type MagnifierHandle } from '../lib/magnifier'
import { deviceImageDpr, effectiveImageDpr, imageStageSize, videoStageSize } from '../lib/image-staging'
import VideoSlide, { formatDuration } from './VideoSlide'
import { connectionOf, videoMountsFor, type ConnectionLike } from '../lib/video-playback'
import ViewerChrome from '../components/viewer/ViewerChrome'
import SettingsSheet from '../components/viewer/SettingsSheet'
import { PhotoWall, wallTile } from '../components/ui/PhotoWall'
import PickerEditor, { BROWSE_HINT, loadGalleryItems, loadPickerItemH, PickerEditButton, PickerSizer, savePickerItemH, type PickerEditActions, type PickerEditItem } from '../components/viewer/PickerEditor'
import { HeicImg } from '../components/ui/HeicImg'
import OwnerGalleryPanel, { OwnerGalleryHead } from '../components/viewer/OwnerGalleryPanel'
import ShortcutsSheet from '../components/viewer/ShortcutsSheet'
import InfoSheet from '../components/viewer/InfoSheet'
import { ActionGroup, ActionRow } from '../components/ui/ActionRow'
import { createCredentialQueue, type CredentialResult, type CredentialStatus } from '../lib/credential-queue'
import SeededDoodleBackground from './SeededDoodleBackground'
import { DEFAULT_BACKGROUND, type BackgroundPreference } from '../lib/background-preference'
import { advanceEasedPosition, clamp, glideEase } from '../lib/sizing'
import type { FoldLayout, FoldSegment, FoldVerticalBarEdge } from '../../packages/core/fold'
import { flatSpreadSegments, insetSpreadRegion, spreadRanges } from '../../packages/core/spread'

// A Tauri or Capacitor webview reports the real backing scale; the open web
// cannot be trusted to — pinch zoom and compat shims lie about the ratio.
// The truth lives in the shell, so the check runs once at module scope.
const deviceReportedDpr = typeof window !== 'undefined' &&
  ('__TAURI_INTERNALS__' in window || 'Capacitor' in window)

const reportedDpr = () => deviceReportedDpr
  ? deviceImageDpr(window.devicePixelRatio)
  : effectiveImageDpr(window.devicePixelRatio)

type Mode = ViewerMode
type DragSample = { x: number; time: number }

const EMBEDDED_FOLD_GLIDE_MS = 1600

export type ViewerDemoHandle = {
  enter(): Promise<void>
  advance(): Promise<'photo' | 'end'>
  rewind(): Promise<void>
  setPaused(paused: boolean): void
  measure(): void
  showChrome(): void
}

export type ViewerChromeControl = 'library' | 'position' | 'settings' | 'info'
export type ViewerChromeHandle = {
  activate(control: ViewerChromeControl): void
  setActive(active: boolean): void
  focusStage(): void
}

/** A focus restore owed to native chrome across a Viewer remount — the
 *  same-gallery Global View pick re-seeds the island and kills its refs,
 *  so the pending invoker lives at module scope instead. */
let pendingNativeFocus: ViewerChromeControl | null = null

type Props = {
  slug: string
  galleryTitle?: string
  images: readonly GalleryMediaItem[]
  /** Present only after the client fragment/key store unlocks an encrypted
   *  gallery. Null during SSR keeps keyless refs off the network. */
  encryptedResolver?: EncryptedMediaResolver | null
  /** The gallery's immutable id — the key store's lookup key when picker
   *  cells resolve encrypted media refs. Absent on plain-source galleries. */
  galleryId?: string
  settings: GallerySettings
  /** Native shells route the existing position pill to their vault-backed
   *  global thumbnail picker. Web and desktop keep the local filmstrip. */
  onOpenGlobalView?: (index: number) => void
  /** The host's picker surface is mounted outside this tree (native Global
   *  View). The viewer treats it as its own modal: chrome activity, the
   *  activate() gate and the native focus-restore path behave exactly as
   *  they do for the in-tree filmstrip. */
  nativePickerOpen?: boolean
  /** Native-only actions remain in the controls panel, never on the stage. */
  onReturnToGalleries?: () => void
  /** Browser fullscreen is web-only; native and desktop shells suppress it. */
  allowFullscreen?: boolean
  /** Mount-time frame entry — the global grid lands the stage on the tapped
   *  frame instead of the first photograph. Applied once; later navigation
   *  belongs to the viewer. */
  initialIndex?: number
  /** A native shell's handle on the stage: it asks the Viewer to move, it
   *  never sets the index.
   *
   *  This is a handle rather than a request prop on purpose. A request
   *  prop can only be delivered by re-rendering, and the DOM renderer
   *  this bundle uses replaces the container's children rather than
   *  diffing them — so a re-render destroys the Viewer and mounts a new
   *  one. The fresh viewer starts at its first frame with an unmeasured
   *  strip, and the strip's scroll then settles on the last frame
   *  instead of the one that was asked for. A handle asks the mounted
   *  Viewer to move, so the strip keeps its measurements and the
   *  commanded photograph sticks. */
  navigationRef?: { current: { goTo(index: number): void } | null }
  chromeRef?: { current: ViewerChromeHandle | null }
  onChromeFocus?: (control: ViewerChromeControl) => void
  /** Host-owned actions admitted into the horizontal top chrome. They are
   *  temporary viewer chrome too — hidden, inert and timer-controlled with
   *  the bar rather than permanent overlays on the photograph. */
  chromeTopAccessory?: Child
  /** An inert, self-running showcase uses the real stage without owning the
   *  host page's history, storage, keyboard, or global pointer listeners. */
  embedded?: boolean
  demoRef?: { current: ViewerDemoHandle | null }
  /** The outer device scale belongs to the showcase, not the source image:
   *  it corrects the open-web density budget inside the scaled screen. */
  demoDisplayScaleRef?: { current: number }
  /** Native shells keep the bottom navigation row visible; the web remains
   *  photo-first and follows the gallery preference. */
  /** Reports the committed media item, never the end card:
   *  once after mount and whenever a glide settles on a new index. */
  onPositionChange?: (position: { imageId: string; index: number }) => void
  /** The tone behind the top edge of the screen: the canvas once the gallery
   *  is entered, dark under the curtain and the picker, `null` once the viewer
   *  is no longer what the screen shows. For hosts drawing system text there. */
  onStageGround?: (ground: BackgroundPreference | null) => void
  /** Owner-only Details, with the stable media identity at the time it opens. */
  onOpenDetails?: (position: { imageId: string; index: number }) => void
  /** Mounts the stage inert and aria-hidden for a session suspended under
   *  another surface — no keyboard, pointer or wheel input, no modal, the
   *  active video pauses; layout and decode state are untouched so a resume
   *  shows the identical frame. */
  suspended?: boolean
  /** Who is looking, resolved by the route — stored for later phases. */
  viewerRole?: 'owner' | 'member' | 'visitor'
  /** The gallery owner's URL slug — a member's "Add to Library" call
   *  identifies the source gallery as {owner, slug}. */
  galleryOwner?: string
  /** "Add to Library" in the Details chrome slot — the web viewer derives
   *  this from viewerRole; native passes its own handler for a remote
   *  gallery. Prop wins over the derived one. */
  onAddToLibrary?: () => void
  addToLibraryBusy?: boolean
  addToLibraryLabel?: string
  /** Visitor's "Sign in" pill in the same slot — the web viewer derives
   *  the href itself; a caller may supply one directly. */
  signInHref?: string
  /** Where the owner's library lives, resolved by the route — stored for
   *  later phases. */
  libraryHref?: string
  /** Optional API base + auth token for non-web shells (desktop). */
  apiBase?: string
  authToken?: string
  /** The web owner's inline gallery management — the route fills it for
   *  viewerRole 'owner' and the Settings popover edits in place. A shell
   *  that passes onOpenDetails instead (native) keeps its own Details
   *  handoff and never gets this panel. */
  ownerGallery?: {
    title: string
    caption: string
    sourceLabel: string
    sourceUrl?: string | null
    readOnly?: boolean
    mediaCount: MediaCount
  }
  /** `?edit=1` — the owner's reorder/hide intent, opening the picker
   *  straight into Edit mode (the retired dashboard overlay's place). */
  initialEdit?: boolean
  /** A non-API persistence for the picker's Edit mode — local catalogue
   *  galleries load from the on-device record and save into it, skipping
   *  the Worker summary/PATCH round-trip entirely. Its presence alone
   *  unlocks the Edit affordance, independent of the owner panel. */
  editStore?: {
    load: () => Promise<PickerEditItem[]>
    save: (order: string[], hidden: string[]) => Promise<void>
  }
  /** Device custody forwarded to the owner panel's encrypted refresh —
   *  the web's session store is the default; shells inject their own. */
  keyStore?: Pick<WebGalleryKeyStore, 'get' | 'put' | 'remove'>
  /** The link the panel's Share row copies — defaults to this origin's
   *  address, which a tauri:// shell must override. */
  shareHref?: string
  /** Post-save continuation for shells that cannot reload a URL — receives
   *  the on-stage photograph when the draft still shows it, else null. */
  onEditSaved?: (photoId: string | null) => void
  /** Owner-panel continuations for shells where the defaults' location
   *  navigation is impossible — rename, refresh, and remove land here. */
  onGalleryRenamed?: (slug: string) => void
  onGalleryRefreshed?: () => void
  onGalleryRemoved?: () => void
  /** Host protection required before owner cloud mutations. */
  beforeGalleryMutation?: () => Promise<void>
  foldLayout?: FoldLayout | null
  /** Homepage-only system-bar presentation; native geometry stays authoritative. */
  demoVerticalBarEdge?: FoldVerticalBarEdge
  demoVerticalStyle?: Record<string, string | undefined>
  /** Native identity, not a display title or a provider URL. */
  bookPreferenceScope?: string
  foldRenderer?: (props: {
    frames: readonly GalleryMediaItem[]
    activeIndex: number
    segments: readonly FoldSegment[]
    dpr: number
    onImageLoad: (id: string, src: string, width: number, height: number) => void
    renderVideo: (video: VideoItem, context: { width: number; height: number; active: boolean }) => unknown
  }) => unknown
  /** Native/local hosts only: lazily reads embedded IPTC/XMP metadata for
   *  a still when its Info sheet opens. The web app never passes this —
   *  manifest `exif` alone drives its rows. */
  readMetadata?: (image: GalleryImage) => Promise<ExifData | undefined>
  /** Hosts with a strict offline write allowlist can keep display choices
   *  for the session without persisting them. The web/default behavior is
   *  unchanged: layout, canvas and picker size are remembered locally. */
  persistPreferences?: boolean
}

/** The standalone C2PA viewer is a sibling homebrand: `I` deep-links the
 *  current photograph into it (`?uri=<absolute url>`), where the full
 *  EXIF/IPTC/C2PA readout lives without interrupting the strip. The free
 *  hosted verifier fetches the file itself — no key, nothing metered here. */
const C2PA_VIEWER_URL = 'https://c2pa.creds.im/app/'

/** Touch-primary devices hide the nav buttons by default; the settings
 *  toggle still brings them back. SSR cannot know the pointer — the gate
 *  runs in the mount effect, never in initial state, so hydration and
 *  server markup agree. */
const coarsePointer = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(pointer: coarse)').matches

/** The video size caps are a desktop rule: a phone keeps the full-bleed
 *  clip. "Desktop" here means a real pointer on a screen wide enough for
 *  the restraint to read as composition rather than a bug — the same
 *  720px line the stylesheet already treats as the mobile breakpoint. */
const DESKTOP_VIDEO_QUERY = '(min-width: 721px) and (pointer: fine)'

/** Keystrokes belong to the viewer unless focus sits in a text-entry
 *  field. Non-text inputs (radio, checkbox, range, …) never receive
 *  typed characters, so letting shortcuts through keeps I/M/Esc alive
 *  right after a mode radio is clicked. */
const isTypingTarget = (el: HTMLElement | null) =>
  !!el && (el.isContentEditable || /^(textarea|select)$/i.test(el.tagName) ||
    (/^input$/i.test(el.tagName) &&
      !/^(button|checkbox|radio|range|file|image|submit|reset|color|hidden)$/i.test((el as HTMLInputElement).type)))

// env(safe-area-inset-top) has no JS accessor — a one-time fixed probe
// resolves the px so the popover's max-height can stay under the top bar.
let measuredSafeAreaTop: number | null = null
const safeAreaTopPx = () => {
  if (measuredSafeAreaTop !== null) return measuredSafeAreaTop
  if (typeof document === 'undefined') return 0
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;top:env(safe-area-inset-top,0px);left:-999px;width:1px;height:1px'
  document.body.appendChild(probe)
  measuredSafeAreaTop = probe.getBoundingClientRect().top
  probe.remove()
  return measuredSafeAreaTop
}

// hono/jsx queues passive runners for a later animation frame; a second commit
// can collect the same runner or supersede it before that frame. Version each
// scheduled closure and cleanup or one keypress can duplicate every listener.
type PassiveEffectSlot = {
  deps?: readonly unknown[]
  version: number
  ranVersion: number
  activeVersion: number
  cleanup?: () => void
}

const passiveDepsChanged = (prev: readonly unknown[] | undefined, deps?: readonly unknown[]) =>
  !prev || !deps || prev.length !== deps.length || deps.some((dep, index) => dep !== prev[index])

const useEffect = (effect: () => void | (() => void), deps?: readonly unknown[]) => {
  const slotRef = useRef<PassiveEffectSlot>({ version: 0, ranVersion: 0, activeVersion: 0 })
  const slot = slotRef.current
  if (passiveDepsChanged(slot.deps, deps)) {
    slot.deps = deps
    slot.version += 1
  }
  const version = slot.version
  // Unmount can land between render and the queued runner's frame — a layout
  // cleanup invalidates the version synchronously, so the runner fails its
  // check instead of calling effect() on a dead tree.
  useLayoutEffect(() => () => { slot.version += 1 }, [])
  useHonoEffect(() => {
    if (version === slot.version && version !== slot.ranVersion && slot.activeVersion === 0) {
      slot.ranVersion = version
      slot.activeVersion = version
      slot.cleanup = effect() ?? undefined
    }
    return () => {
      if (slot.activeVersion !== version) return
      slot.activeVersion = 0
      slot.cleanup?.()
      slot.cleanup = undefined
    }
  }, deps)
}

/** In vertical mode, frames beyond the viewport stay active only up to this
 *  many past the visible set — enough to not thrash on small scrolls, bounded
 *  so decoded HEIC blobs get revoked as frames scroll away. */
const VERTICAL_RETAIN = 6

/** Strip mode's decoded window is forward-biased — strips travel right
 *  far more than left, so two frames back and four ahead means the
 *  photograph about to enter was mounted and fetching before it showed. */
const STRIP_BACK = 2
const STRIP_AHEAD = 4

/** Frames that just left the strip window stay mounted for this many more
 *  index changes — panning back and forth doesn't re-mount and re-fetch —
 *  bounded so decoded HEIC blobs still get revoked once out of play. */
const STRIP_RETAIN = 6

/** Anonymous per-gallery viewing preferences: the view mode and the
 *  canvas choice are remembered in localStorage keyed by gallery slug,
 *  so a link recipient keeps their own preference without an account.
 *  The canvas *default* is Dark — the Blank canvas was retired by the
 *  owner, and a legacy stored 'none' is dropped here so such a gallery
 *  falls back to the default; a change inside a gallery lands on this
 *  bag only, never on the app-wide default. */
type ViewPrefs = { mode?: Mode; background?: BackgroundPreference }
const readViewPrefs = (slug: string): ViewPrefs => {
  try {
    const stored = JSON.parse(localStorage.getItem(`manorama:view:${slug}`) ?? '{}') as ViewPrefs
    return {
      mode: stored.mode && ['strip', 'vertical', 'single', 'spread'].includes(stored.mode) ? stored.mode : undefined,
      background: stored.background && ['light', 'dark'].includes(stored.background) ? stored.background : undefined,
    }
  } catch {
    return {}
  }
}
const writeViewPrefs = (slug: string, patch: Partial<ViewPrefs>) => {
  try {
    localStorage.setItem(`manorama:view:${slug}`, JSON.stringify({ ...readViewPrefs(slug), ...patch }))
  } catch {
    // Storage can be unavailable (private mode) — preferences are best-effort.
  }
}

/** Renders a gallery in strip, vertical, or single-image mode. Still images
 *  preserve their aspect ratio, fit height-first in strip mode, width-first in
 *  vertical mode (portraits contain both axes instead, so they cannot run
 *  past the fold), and within both axes in single mode without upscaling. */
export default function Viewer({ slug, galleryTitle, images: sourceImages, encryptedResolver = null, galleryId, settings: initialSettings, onOpenGlobalView, nativePickerOpen = false, onReturnToGalleries, allowFullscreen = true, initialIndex = 0, navigationRef, chromeRef, onChromeFocus, chromeTopAccessory, embedded = false, demoRef, demoDisplayScaleRef, suspended = false, onPositionChange, onStageGround, onOpenDetails, viewerRole, galleryOwner, onAddToLibrary, addToLibraryBusy, addToLibraryLabel, signInHref, libraryHref, apiBase = '', authToken, ownerGallery, initialEdit = false, editStore, foldLayout = null, demoVerticalBarEdge, demoVerticalStyle, bookPreferenceScope, foldRenderer, keyStore, shareHref, onEditSaved, onGalleryRenamed, onGalleryRefreshed, onGalleryRemoved, beforeGalleryMutation, readMetadata, persistPreferences = true }: Props) {
  const [settings, setSettings] = useState<GallerySettings>(initialSettings)
  // Never serialize the gallery (captions, alt text and all) for a display switch.
  const bookKey = bookPreferenceScope ? `manorama:book:${bookPreferenceScope}` : undefined
  const storedBookChoice = useMemo(() => {
    if (!bookKey || embedded || !persistPreferences) return undefined
    try {
      const value = localStorage.getItem(bookKey)
      return value === 'true' ? true : value === 'false' ? false : undefined
    } catch { return undefined }
  }, [bookKey, embedded, persistPreferences])
  const [bookChoice, setBookChoice] = useState<{ key: string; enabled: boolean } | null>(null)
  const bookIdentity = bookKey ?? slug
  const bookEnabled = bookChoice?.key === bookIdentity
    ? bookChoice.enabled : storedBookChoice ?? initialSettings.autoSpreadInBookPose === true
  const [manualPose, setManualPose] = useState<string | null>(null)
  useLayoutEffect(() => {
    // Commit the exit before the next pose can supersede a queued rAF.
    // A dropped or malformed sample alone is not a new book transition.
    if (foldLayout?.bookPose === false || manualPose !== bookIdentity) setManualPose(null)
  }, [bookIdentity, foldLayout?.bookPose, manualPose])
  const viewPrefs = useMemo(() => (embedded || typeof localStorage === 'undefined' ? {} : readViewPrefs(slug)), [slug, embedded])
  const [mode, setMode] = useState<Mode>(viewPrefs.mode ?? initialSettings.defaultMode)
  const [index, setIndex] = useState(() => clamp(initialIndex, 0, Math.max(0, sourceImages.length - 1)))
  const [resolvedMedia, setResolvedMedia] = useState<Record<string, { src?: string; previews: Record<number, string>; poster?: string }>>({})
  // The acquire window is incremental: only items entering the ±2/±8 frame
  // are fetched, only items leaving it are released. Aborting the whole
  // window on every step used to restart in-flight megabyte downloads for
  // refs that were still wanted — and evicted originals pointed resolved
  // frames at revoked blob URLs when the user stepped back.
  const resolvedWindowRef = useRef(new Map<string, { reference: MediaReference; preview: boolean }>())
  const resolvedSourceImages = useMemo(() => sourceImages.map((image) => {
    const resolved = resolvedMedia[image.id]
    if (!resolved) return image
    if (isVideoItem(image)) {
      // The poster is the clip's only still — the frame-ph <img>, the rail
      // thumb (variants[0]) and every preview surface all read it.
      const posterSrc = resolved.poster ?? image.poster.src
      return {
        ...image,
        src: resolved.src ?? image.src,
        poster: { ...image.poster, src: posterSrc },
        variants: image.variants?.map((variant) => ({ ...variant, src: posterSrc })),
      }
    }
    return {
      ...image,
      src: resolved.src ?? image.src,
      variants: image.variants?.map((variant, variantIndex) => ({ ...variant, src: resolved.previews[variantIndex] ?? variant.src })),
    }
  }), [sourceImages, resolvedMedia])
  const images = useMemo(() => resolvedSourceImages.map((image) => imageWithSettings(image, settings)), [resolvedSourceImages, settings])
  const [modalOpen, setModalOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [infoOpen, setInfoOpen] = useState(false)
  const [gridOpen, setGridOpen] = useState(false)
  // The picker's owner Edit mode: a fetched all-items list (the page
  // manifest omits hidden ones), a session draft, and the editor's
  // render-synced actions the chrome handlers consult.
  const [pickerEdit, setPickerEdit] = useState(false)
  const [editItems, setEditItems] = useState<PickerEditItem[] | null>(null)
  const [editLoading, setEditLoading] = useState(false)
  const [editNote, setEditNote] = useState<string | null>(null)
  // The photograph size is shared by both modes — it lives here so the
  // mode switch keeps the cell height and both sliders drive the same var.
  const [pickerItemH, setPickerItemHState] = useState(loadPickerItemH)
  const setPickerItemH = (height: number) => {
    if (persistPreferences) savePickerItemH(height)
    setPickerItemHState(height)
  }
  const persistViewPrefs = (patch: Partial<ViewPrefs>) => {
    if (persistPreferences) writeViewPrefs(slug, patch)
  }
  const editLoadingRef = useRef(false)
  // A Reorder tap that lands while the summary fetch is still in flight —
  // the mode flips the moment the items arrive, no second tap.
  const editWantedRef = useRef(false)
  const pickerActionsRef = useRef<PickerEditActions | null>(null)
  const [gridSel, setGridSel] = useState(index)
  const [gridClosing, setGridClosing] = useState(false)
  const gridOpenRef = useRef(false)
  const [showArrows, setShowArrows] = useState(initialSettings.defaultShowArrows)
  // Vertical scroll keeps arrows off by default regardless of the
  // gallery-wide setting — the feed scrolls natively, so they're only
  // ever an opt-in.
  const [showArrowsVertical, setShowArrowsVertical] = useState(false)
  // Canvas: Light or Dark — both paint the approved artwork field and
  // give every image a 10px optical margin. (The Blank canvas was
  // retired by the owner; no gallery surface renders without the
  // field.) 'none' survives only as the embedded marketing home demo's
  // bare edge-to-edge stage — that surface is not a gallery and keeps
  // its existing look. The initial read is 'none' for SSR so server and
  // client markup agree during hydration (the field was never a
  // server-rendered layer), then reconciled on mount to the default or
  // the stored pairing.
  const [background, setBackground] = useState<'none' | BackgroundPreference>('none')
  const [showCaptions, setShowCaptions] = useState(initialSettings.defaultShowCaptions)
  const [fullscreenAvailable, setFullscreenAvailable] = useState(false)
  const [fullscreenActive, setFullscreenActive] = useState(false)
  const [credentialState, setCredentialState] = useState<Record<string, CredentialStatus>>({})
  const [credentialStores, setCredentialStores] = useState<Record<string, unknown>>({})
  // Lazily-read embedded metadata, keyed by image id like credentialState:
  // a present key means the read settled (null = nothing found or failed —
  // either way the sheet simply shows no extra rows).
  const [embeddedExif, setEmbeddedExif] = useState<Record<string, ExifData | null>>({})
  const embeddedExifPending = useRef(new Set<string>())
  const [heicSrc, setHeicSrc] = useState<Record<string, string>>({})
  // A step moves two full-width frames together. Keep both mounted and
  // reject overlapping steps until the destination lands.
  const [singleSlide, setSingleSlide] = useState<{ from: number; to: number } | null>(null)
  const singleSlideBusyRef = useRef(false)
  const singleSlideSeqRef = useRef(0)
  // True from the moment the slide's keyframes are on screen, as opposed to
  // the decode wait before them. Only a running slide between neighbours can
  // be caught: a drag shows the frames either side of the current one, and
  // after a longer jump the photograph being left is neither of them.
  const singleSlideCatchableRef = useRef(false)
  // Decoded pixel truth for frames whose stored dims were wrong (4:3
  // fallbacks, stale scans). Held in state because hono/jsx rewrites
  // style.cssText on every render — an imperative aspectRatio write gets
  // reverted by the next state change unless the prop itself carries it.
  const [healedDims, setHealedDims] = useState<Record<string, { w: number; h: number }>>({})
  const [spreadDims, setSpreadDims] = useState<Record<string, { src: string; width: number; height: number }>>({})
  // Image watchdog bookkeeping: a mounted original that stays undecoded
  // past the stall window gets re-requested (cache-busted) instead of
  // sitting blank. Bounded per image; the retry rewrites src directly.
  const watchdogSeenRef = useRef(new WeakMap<HTMLImageElement, number>())
  const watchdogAttemptsRef = useRef<Record<string, number>>({})
  const [stageSize, setStageSize] = useState({ width: 0, height: 0, dpr: typeof window === 'undefined' ? 1 : reportedDpr() })
  const regularWidth = foldLayout?.source === 'ios'
    ? foldLayout.horizontalSizeClass === 'regular'
    : stageSize.width >= 1024 || (foldLayout?.source === 'native' && foldLayout.mode === 'diptych')
  const spreadAvailable = !embedded && regularWidth && Boolean(foldRenderer)
  const bookCapable = foldLayout?.mode === 'diptych' && foldLayout.segments[0].x !== foldLayout.segments[1].x &&
    (foldLayout.source === 'native' || foldLayout.source === 'ios')
  // Book posture overlays the deliberate mode. It never overwrites it, even
  // if settings arrive late or a renderer disappears during a resize.
  const automaticSpread = manualPose !== bookIdentity &&
    shouldAutoSpread({ autoSpreadInBookPose: bookEnabled }, foldLayout, spreadAvailable)
  const effectiveMode: Mode = automaticSpread ? 'spread' : mode === 'spread' && !spreadAvailable ? 'strip' : mode
  const selectMode = (next: Mode) => {
    if (foldLayout?.bookPose !== false) setManualPose(bookIdentity)
    setMode(next)
    if (!embedded) persistViewPrefs({ mode: next })
  }
  // Under a visible background (Light/Dark) every image carries a 10px
  // margin: strip frames stage against a stage 20px shorter so height-fit
  // images get 10px bands top and bottom, vertical rows against a stage
  // 20px narrower for 10px rails left and right. The trailing gutter —
  // right in strip, bottom in vertical — is frame margin in CSS. 'none'
  // (embedded home demo only) stages against the raw stage, so
  // photographs abut edge to edge.
  const imageMarginPx = background !== 'none' ? 10 : 0
  const stagingWidth = Math.max(0, stageSize.width - (effectiveMode === 'vertical' ? imageMarginPx * 2 : 0))
  const stagingHeight = Math.max(0, stageSize.height - (effectiveMode === 'strip' ? imageMarginPx * 2 : 0))
  /* The keyboard glide is wired on the first commit, when the canvas is
     still the SSR 'none' stage — getBounds reached through that path
     would read a stale imageMarginPx of 0, subtract nothing for the
     endcard's trailing gutter, and let End park the card one gutter
     inside the stage. Mirror the margin in a ref so every caller, stale
     closure included, measures against the live canvas. */
  const imageMarginPxRef = useRef(imageMarginPx)
  useLayoutEffect(() => {
    imageMarginPxRef.current = imageMarginPx
  }, [imageMarginPx])
  // Viewer-level sound: once a visitor unmutes, every subsequently
  // activated video starts audible. Deliberately NOT persisted — it
  // resets when the viewer unmounts, so a fresh visit is always quiet.
  const [soundOn, setSoundOn] = useState(false)
  const pausedVideosRef = useRef(new Set<string>())
  const [magnifierActive, setMagnifierActive] = useState(false)
  const [magnifierAvailable, setMagnifierAvailable] = useState(false)
  const [reducedMotion, setReducedMotion] = useState(false)
  // Desktop gates the video size caps. False during SSR and the hydration
  // render so server and client markup agree; the mount effect reconciles.
  const [isDesktop, setIsDesktop] = useState(false)
  // Network quality, for the "stay a still image on a poor connection"
  // rule. Starts undefined so SSR and the hydration render agree (the
  // server has no navigator); the mount effect reconciles it.
  const [connection, setConnection] = useState<ConnectionLike | undefined>(undefined)
  // Playback is gated by the opening curtain. Without React state here,
  // adding a body class does not rerender the active VideoSlide, so a
  // video-first gallery would remain mounted and autoplay behind the
  // curtain (or never start after entry, depending on mount timing).
  const [hdrNativeKey, setHdrNativeKey] = useState<string | null>(null)
  const [galleryEntered, setGalleryEntered] = useState(() =>
    !embedded && typeof document !== 'undefined' && document.body.classList.contains('gallery-entered'))
  const suspendedRef = useRef(suspended)
  suspendedRef.current = suspended
  const onStageGroundRef = useRef(onStageGround)
  onStageGroundRef.current = onStageGround
  useEffect(() => {
    onStageGroundRef.current?.(suspended ? null
      : galleryEntered && !gridOpen && !nativePickerOpen && background === 'light' ? 'light' : 'dark')
  }, [suspended, galleryEntered, gridOpen, nativePickerOpen, background])
  useEffect(() => () => onStageGroundRef.current?.(null), [])
  const magnifierRef = useRef<MagnifierHandle | null>(null)
  const magnifierKeyRef = useRef<((event: KeyboardEvent) => void) | null>(null)
  const heicPendingRef = useRef(new Set<string>())
  const heicUrlsRef = useRef(new Map<string, string>())
  const unmountedRef = useRef(false)
  const stageRef = useRef<HTMLDivElement | null>(null)
  // Fullscreen must cover the whole viewer surface — the chrome, the
  // picker and the sheets render outside the stage — so requests target
  // this wrapper, which carries no layout rules of its own.
  const fullscreenRootRef = useRef<HTMLDivElement | null>(null)
  // Vertical frame geometry must not breathe with the browser chrome:
  // the staging measurement reads this svh-sized sentinel inside the
  // stage instead of the stage's own live box.
  const svhProbeRef = useRef<HTMLDivElement | null>(null)
  // The curtain effect closes over its mount-time props; the ref keeps
  // the dismissal-time guard honest when a host toggles the capability.
  const allowFullscreenRef = useRef(allowFullscreen)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const demoPausedRef = useRef(false)
  const dismissCurtainRef = useRef<((onComplete?: () => void) => void) | null>(null)
  // Embedded demos ship their own curtain beside the island, and several
  // demos can share one document — so the lookup climbs from the stage and
  // takes the nearest ancestor holding a curtain. Structure-neutral by
  // design: nesting wrappers inside the viewer never move the answer, and
  // every demo carries its own curtain in its own container, so the
  // nearest hit is always its own. Ordinary galleries keep the
  // document-scoped lookup.
  const curtainElement = () => {
    if (!embedded) return document.querySelector<HTMLElement>('[data-curtain]')
    let node: HTMLElement | null = stageRef.current?.parentElement ?? null
    while (node) {
      const curtain = node.querySelector<HTMLElement>('[data-curtain]')
      if (curtain) return curtain
      node = node.parentElement
    }
    return null
  }
  const modalRef = useRef<HTMLDivElement | null>(null)
  const infoModalRef = useRef<HTMLDivElement | null>(null)
  const gridModalRef = useRef<HTMLDivElement | null>(null)
  const filmstripFrameRef = useRef<HTMLDivElement | null>(null)
  const filmstripPanRef = useRef<{ pointerId: number; y: number; scrollTop: number } | null>(null)
  const scrollTopAtDownRef = useRef(0)
  const gridSuppressClickRef = useRef(false)
  const gridCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const nextArrowRef = useRef<HTMLButtonElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const nativeInvokerRef = useRef<ViewerChromeControl | null>(null)
  const nativeChromeActiveRef = useRef(false)
  // "A modal is open" for always-on window key handlers: hono/jsx applies
  // the state write synchronously but commits the render later, so both
  // closures and render-synced values lag a setState call. The open/close
  // helpers write this at event time; the render line is the backstop.
  const anyModalOpenRef = useRef(false)
  anyModalOpenRef.current = modalOpen || infoOpen || gridOpen || shortcutsOpen || nativePickerOpen
  // A saved name propagates into the picker's header — the prop is the
  // SSR title, this override is the live one.
  const [titleOverride, setTitleOverride] = useState<string | undefined>(undefined)
  const [captionOverride, setCaptionOverride] = useState<string | undefined>(undefined)
  const displayTitle = titleOverride ?? galleryTitle
  // The web owner manages the gallery inline in the popover; everyone
  // else gets the role action only. One column at every width.
  const ownerInline = Boolean(ownerGallery) && !onOpenDetails
  // The picker's Edit mode unlocks for any gallery with a persistence
  // path — the owner's API summary, or a shell-provided store (locals).
  const canEdit = (ownerInline || Boolean(editStore)) && !ownerGallery?.readOnly
  const [popoverAnchor, setPopoverAnchor] = useState<Record<string, string | undefined>>({})
  const updatePopoverAnchor = () => {
    // The card anchors to the bottom nav, not the Settings pill: centred
    // on the nav's own centre line and clamped to 14px viewport margins,
    // it reads as the bar's panel rather than a bubble off one pill. Its
    // bottom edge floats 10px above the nav; its height fills the space
    // between the bars and the body scrolls when it must.
    const rect = document.querySelector<HTMLElement>('[data-chrome-bottom]')?.getBoundingClientRect()
    if (rect) {
      const width = Math.min(560, window.innerWidth - 28)
      const left = Math.round(clamp(rect.left + rect.width / 2 - width / 2, 14, Math.max(14, window.innerWidth - width - 14)))
      // rect.top reads mid-animation when the chrome is still sliding in —
      // the nav's settled offset (its own height + 16px dock) is the floor
      // so the card never lands flush against the bar.
      const bottom = Math.round(Math.max(window.innerHeight - rect.top, rect.height + 16) + 10)
      const viewportHeight = Math.round(window.visualViewport?.height ?? window.innerHeight)
      setPopoverAnchor({
        left: `${left}px`,
        right: 'auto',
        top: 'auto',
        bottom: `${bottom}px`,
        width: `${width}px`,
        maxHeight: `${Math.max(160, viewportHeight - bottom - (safeAreaTopPx() + 64))}px`,
      })
    }
  }
  const openSettings = () => {
    if (onChromeFocus) nativeInvokerRef.current ??= 'settings'
    previousFocusRef.current = displayButtonRef.current ?? (document.activeElement as HTMLElement | null)
    anyModalOpenRef.current = true
    updatePopoverAnchor()
    setModalOpen(true)
  }
  useEffect(() => {
    if (!chromeRef || !modalOpen) return
    updatePopoverAnchor()
    window.addEventListener('resize', updatePopoverAnchor)
    window.visualViewport?.addEventListener('resize', updatePopoverAnchor)
    return () => {
      window.removeEventListener('resize', updatePopoverAnchor)
      window.visualViewport?.removeEventListener('resize', updatePopoverAnchor)
    }
  }, [chromeRef, modalOpen, showArrows, showArrowsVertical, effectiveMode, stageSize.width, stageSize.height])
  const openImageInfo = () => {
    // Settings → info is a nested open: keep the first invoker so closing
    // the sheet returns focus to what opened the chain, not a panel control.
    if (previousFocusRef.current === null) previousFocusRef.current = document.activeElement as HTMLElement | null
    anyModalOpenRef.current = true
    setInfoOpen(true)
  }
  const openGrid = () => {
    if (onOpenGlobalView) {
      // The host owns this picker — its open commits asynchronously, so
      // the modal gate is marked now: a settings activation in the gap
      // must not stack a second surface on top of it. The host's close
      // flips nativePickerOpen and the render-time recompute clears it.
      anyModalOpenRef.current = true
      onOpenGlobalView(indexRef.current)
      return
    }
    if (gridCloseTimerRef.current) {
      clearTimeout(gridCloseTimerRef.current)
      gridCloseTimerRef.current = null
    }
    anyModalOpenRef.current = true
    gridOpenRef.current = true
    setGridSel(indexRef.current)
    setGridClosing(false)
    setGridOpen(true)
    // The owner's reorder fetch runs alongside the picker opening so a
    // tap on "Reorder photographs" is a mode flip, not a wait.
    if (canEdit) loadEditItems()
  }
  // Edit mode's draft lives in the summary — the page's manifest never
  // carries hidden items — fetched once per session, not per open. The
  // fetch starts when the picker opens, not when Reorder is tapped, so
  // the switch is a same-screen mode change instead of a load screen.
  const loadEditItems = () => {
    if (!canEdit || editItems || editLoadingRef.current) return
    editLoadingRef.current = true
    setEditLoading(true)
    setEditNote(null)
    void (async () => {
      try {
        const items = editStore ? await editStore.load() : await loadGalleryItems(slug, apiBase, authToken)
        setEditItems(items)
        if (editWantedRef.current) {
          editWantedRef.current = false
          if (gridOpenRef.current) {
            setGridSel(Math.max(0, items.findIndex((item) => item.id === images[indexRef.current]?.id)))
            setPickerEdit(true)
          }
        }
      } catch (error) {
        setEditNote(error instanceof Error ? error.message : 'The gallery could not be loaded for editing')
      } finally {
        editLoadingRef.current = false
        setEditLoading(false)
      }
    })()
  }
  const beginEdit = () => {
    if (!canEdit || pickerEdit) return
    if (editItems) {
      setGridSel(Math.max(0, editItems.findIndex((item) => item.id === images[indexRef.current]?.id)))
      setPickerEdit(true)
      return
    }
    // Items still in flight — the browse cells stay on screen until the
    // summary lands, then the mode flips without a second tap.
    editWantedRef.current = true
    loadEditItems()
  }
  const exitEdit = () => {
    pickerActionsRef.current = null
    editWantedRef.current = false
    setPickerEdit(false)
    setEditNote(null)
  }
  const closeModals = () => {
    anyModalOpenRef.current = false
    gridOpenRef.current = false
    setModalOpen(false)
    setShortcutsOpen(false)
    setInfoOpen(false)
    setGridOpen(false)
    // Leaving the picker ends any in-flight edit — the draft's component
    // unmounts, so its state dies with it. The fetched item list stays:
    // the manifest cannot change without a page reload (Save reloads),
    // so the next open is warm.
    setPickerEdit(false)
    editWantedRef.current = false
    pickerActionsRef.current = null
    setGridClosing(false)
    scheduleChromeHide()
  }
  const requestCloseModals = () => {
    if (!gridOpenRef.current) { closeModals(); return }
    if (gridCloseTimerRef.current) return
    setGridClosing(true)
    gridCloseTimerRef.current = setTimeout(() => {
      gridCloseTimerRef.current = null
      closeModals()
    }, 180)
  }
  // Temporary chrome: bars reveal on tap, a fine-pointer nudge, Tab or
  // focus, and fade out after 3s of disinterest. A viewer sheet or the
  // picker pauses the timer — closeModals restarts it — and navigation
  // (drag, wheel, arrow keys) always tucks the bars away.
  const [chromeVisible, setChromeVisible] = useState(false)
  const chromeVisibleRef = useRef(false)
  chromeVisibleRef.current = chromeVisible
  const chromeTimerRef = useRef<number | null>(null)
  const displayButtonRef = useRef<HTMLButtonElement | null>(null)
  const positionPillRef = useRef<HTMLButtonElement | null>(null)
  const clearChromeTimer = () => {
    if (chromeTimerRef.current === null) return
    window.clearTimeout(chromeTimerRef.current)
    chromeTimerRef.current = null
  }
  const scheduleChromeHide = () => {
    clearChromeTimer()
    chromeTimerRef.current = window.setTimeout(() => {
      chromeTimerRef.current = null
      if (anyModalOpenRef.current || suspendedRef.current || nativeChromeActiveRef.current) return
      setChromeVisible(false)
    }, 3000)
  }
  const showChrome = () => {
    if (suspendedRef.current || (!embedded && !document.body.classList.contains('gallery-entered')) || (embedded && !galleryEntered)) return
    chromeVisibleRef.current = true
    setChromeVisible(true)
    if (embedded && reducedMotion) clearChromeTimer()
    else scheduleChromeHide()
  }
  const hideChrome = () => {
    clearChromeTimer()
    chromeVisibleRef.current = false
    setChromeVisible(false)
    const active = document.activeElement as HTMLElement | null
    if (active?.closest?.('[data-chrome-top], [data-chrome-bottom]')) {
      stageRef.current?.focus({ preventScroll: true })
    }
  }
  // Focus that survives the inert window. A chrome target is inert until
  // the visibility re-render commits, and a single rAF cannot be trusted
  // to land after it: the frame can beat the commit, and with nothing
  // animating (reduced motion, a settled strip) the browser may produce
  // no further frames at all — the callback then fires only after some
  // later change, by which time a keypress on the body has re-hidden the
  // bars and the focus dies silently inside inert. Timers do not starve,
  // so retry on a timer while the target stays inert — the visible window
  // is three seconds, far longer than the commit takes — and stop once
  // focus lands or the window is genuinely spent.
  const focusRestored = (target: HTMLElement) => {
    let attempts = 0
    const attempt = () => {
      if (!target.isConnected) return
      if (document.activeElement === target) return
      if (target.closest('[inert]')) {
        if (++attempts < 40) window.setTimeout(attempt, 10)
        return
      }
      target.focus({ preventScroll: true })
    }
    attempt()
  }
  const pauseChrome = () => { clearChromeTimer() }
  const requestShowChrome = () => {
    showChrome()
    // The same inert window as the picker restore: the bars are inert
    // until the visibility commit lands, so the settings focus goes
    // through the retried path rather than a single frame that can fire
    // early or starve outright.
    requestAnimationFrame(() => {
      if (onChromeFocus) onChromeFocus('settings')
      else if (displayButtonRef.current) focusRestored(displayButtonRef.current)
    })
  }
  const draggingRef = useRef(false)
  const lastPointerRef = useRef({ x: 0, y: 0 })
  const dragSamplesRef = useRef<DragSample[]>([])
  const dragTargetXRef = useRef(0)
  const dragFrameRef = useRef<number | null>(null)
  const momentumRef = useRef<number | null>(null)
  const verticalRewindRef = useRef<number | null>(null)
  const c2paRef = useRef<any>(null)
  const currentXRef = useRef(0)
  // The strip X an in-flight button navigation is heading for. Rapid taps
  // anchor their advance at this pending destination, so N clicks carry
  // the strip N photos instead of collapsing into a single hop.
  const navDestXRef = useRef<number | null>(null)
  const indexRef = useRef(index)
  const modeRef = useRef(effectiveMode)
  const spreadActiveRef = useRef(false)
  // The fold index an in-flight step is heading for. Rapid wheel ticks and
  // key repeats land before the next render commits, so each step anchors
  // at this pending destination — the fold twin of navDestXRef.
  const pendingSpreadIndexRef = useRef<number | null>(null)
  const reportedIndexRef = useRef(index)
  // The frame a programmatic goTo was asked to land on. Position
  // reporting may not override it while that frame is on stage —
  // entering at a near-end photograph end-docks the strip before its
  // left edge can dock, and the gesture rule would otherwise report
  // the last photograph instead of the requested one.
  const explicitIndexRef = useRef<number | null>(null)
  // Seed a small window so the first vertical paint isn't placeholder-only;
  // the IntersectionObserver takes over immediately after mount.
  const [verticalActive, setVerticalActive] = useState<ReadonlySet<number>>(() => new Set([0, 1, 2]))
  const verticalMruRef = useRef<number[]>([])
  const [stripActive, setStripActive] = useState<ReadonlySet<number>>(() => new Set([0, 1, 2, 3]))
  const stripMruRef = useRef<number[]>([])
  useEffect(() => {
    if (!encryptedResolver) return
    // In vertical mode frames stack in document flow and the observer's
    // visibility set is the true original window — index proximity says
    // nothing about what is on screen. Previews get an eight-frame halo
    // past either end of the visible span; other modes keep the
    // index-centred windows.
    const verticalBounds = effectiveMode === 'vertical' && verticalActive.size > 0
      ? { min: Math.min(...verticalActive), max: Math.max(...verticalActive) }
      : null
    const nearOriginal = (imageIndex: number) =>
      verticalBounds ? verticalActive.has(imageIndex) : Math.abs(imageIndex - index) <= 2
    const nearPreview = (imageIndex: number) =>
      verticalBounds ? imageIndex >= verticalBounds.min - 8 && imageIndex <= verticalBounds.max + 8 : Math.abs(imageIndex - index) <= 8
    const desired = new Map<string, { image: GalleryMediaItem; reference: MediaReference; preview: boolean; variantIndex: number; target: 'src' | 'poster' | 'variant' }>()
    for (const [imageIndex, image] of sourceImages.entries()) {
      // A video's MP4 is an original-window item — the clip only mounts
      // inside the stage's mount radius anyway — while its poster is a
      // still, prefetched on the preview window like every other thumb.
      if (isVideoItem(image)) {
        if (image.media && nearOriginal(imageIndex)) desired.set(`original:${JSON.stringify(image.media)}`, { image, reference: image.media, preview: false, variantIndex: -1, target: 'src' })
        if (image.poster.media && nearPreview(imageIndex)) desired.set(`preview:${JSON.stringify(image.poster.media)}`, { image, reference: image.poster.media, preview: true, variantIndex: -1, target: 'poster' })
        continue
      }
      if (!image.media) continue
      if (nearOriginal(imageIndex)) desired.set(`original:${JSON.stringify(image.media)}`, { image, reference: image.media, preview: false, variantIndex: -1, target: 'src' })
      if (nearPreview(imageIndex)) {
        image.variants?.forEach((variant, variantIndex) => {
          if (variant.media) desired.set(`preview:${JSON.stringify(variant.media)}`, { image, reference: variant.media, preview: true, variantIndex, target: 'variant' })
        })
      }
    }
    const held = resolvedWindowRef.current
    for (const [key, request] of held) {
      if (!desired.has(key)) {
        encryptedResolver.release(request.reference, request.preview)
        held.delete(key)
      }
    }
    for (const [key, request] of desired) {
      if (held.has(key)) continue
      held.set(key, { reference: request.reference, preview: request.preview })
      void encryptedResolver.acquire(request.reference, request.preview).then((url) => {
        if (unmountedRef.current) return
        const { image, target } = request
        setResolvedMedia((previous) => {
          const current = previous[image.id] ?? { previews: {} }
          if (target === 'poster') return { ...previous, [image.id]: { ...current, poster: url } }
          // Several variants may share one media reference — a vaulted
          // lease points every rendition at the same entry — so a resolved
          // preview fills every slot whose ref matches, not just the one
          // the desired-map entry happened to record.
          const previews = { ...current.previews }
          if (target === 'variant') {
            const refJson = JSON.stringify(request.reference)
            image.variants?.forEach((variant, index) => {
              if (variant.media && JSON.stringify(variant.media) === refJson) previews[index] = url
            })
          }
          return { ...previous, [image.id]: { ...current, src: target === 'src' ? url : current.src, previews } }
        })
      }).catch(() => {
        // Drop the held mark so a later pass over the same frame retries —
        // corrupt or transient items stay on their SSR geometry, never a
        // server decryptor.
        held.delete(key)
      })
    }
  }, [sourceImages, index, effectiveMode, verticalActive, encryptedResolver])
  useEffect(() => () => {
    // Unmount or resolver swap: every held ref returns to the working set.
    const held = resolvedWindowRef.current
    for (const [, request] of held) encryptedResolver?.release(request.reference, request.preview)
    held.clear()
  }, [encryptedResolver])
  const positionFrameRef = useRef<number | null>(null)
  const viewportFrameRef = useRef<number | null>(null)
  const stageMeasurementsRef = useRef({ width: 0, height: 0, dpr: 0 })
  const boundsRef = useRef({ min: 0, max: 0 })
  const boundsDirtyRef = useRef(true)
  // The "The End." card is mounted in the track but excluded from the
  // pan range until the visitor pushes past the last photograph — then
  // it joins the bounds and stays reachable for the session.
  const endcapRevealedRef = useRef(false)
  // Mirrored into state purely so the card's Rewind and Library links
  // join the tab order only while it is on screen — bounds math keeps
  // reading the ref synchronously.
  const [endcapRevealed, setEndcapRevealed] = useState(false)
  // One-by-one has no pan range for the card to join: stepping next on the
  // last photograph fades the card in over the current slide instead.
  const singleEndcapRef = useRef(false)
  const [singleEndcap, setSingleEndcap] = useState(false)

  const currentImage = images[index] ?? images[0]
  const spreads = useMemo(() => spreadRanges(images), [images])
  const spreadNumber = Math.max(0, spreads.findIndex((range) => index >= range.start && index < range.end))
  const currentSpread = spreads[spreadNumber] ?? { start: 0, end: 0 }
  // Spread is explicit. A physical division only supplies its geometry; it
  // never substitutes a spread for Strip or another saved mode.
  const spreadActive = effectiveMode === 'spread' && Boolean(foldRenderer)
  spreadActiveRef.current = spreadActive
  const dividedControls = foldLayout?.mode === 'diptych' && foldLayout.controlRegions.length === 2
  const foldControlRegion = dividedControls ? foldLayout!.controlRegions[1] : null
  const systemBarEdge = foldLayout?.verticalBarEdge ?? demoVerticalBarEdge ?? 'unspecified'
  const verticalSystemBars = spreadActive || systemBarEdge !== 'unspecified'
  const verticalBarEdge = verticalSystemBars ? 'trailing' : 'unspecified'
  const verticalControlRegion = verticalSystemBars ? foldLayout?.controlRegions.at(-1) ?? null : null
  const foldChromeStyle = foldControlRegion ? {
    left: `${foldControlRegion.x}px`,
    right: 'auto',
    width: `${foldControlRegion.width}px`,
  } : undefined
  const hasMultiple = images.length > 1
  const arrowsOn = effectiveMode === 'vertical' ? showArrowsVertical : showArrows
  const verticalChromeStyle = verticalControlRegion ? {
    left: `${verticalControlRegion.x + Math.max(0, verticalControlRegion.width - 60)}px`,
    top: `${verticalControlRegion.y}px`,
    right: 'auto',
    bottom: 'auto',
    width: '60px',
    height: `${verticalControlRegion.height}px`,
    padding: arrowsOn && images.length > 1 ? '60px 8px' : '8px',
    gap: '4px',
  } : embedded ? demoVerticalStyle : undefined
  const foldArrowStyle = verticalControlRegion ? {
    ...verticalChromeStyle,
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-between',
    padding: '8px',
  } : foldChromeStyle
  const demoFoldTopStyle = foldControlRegion ? {
    ...foldChromeStyle,
    top: `${foldControlRegion.y}px`,
    ...(embedded ? { padding: '0' } : {}),
  } : undefined
  const demoFoldBottomStyle = foldControlRegion ? {
    ...foldChromeStyle,
    ...(embedded ? {
      top: `${foldControlRegion.y + 56}px`,
      bottom: 'auto',
      padding: '0',
    } : {
      bottom: `${Math.max(0, foldLayout!.viewport.height - foldControlRegion.y - foldControlRegion.height)}px`,
    }),
  } : undefined
  const panelRegion = verticalControlRegion ?? foldControlRegion
  const foldPanelStyle = panelRegion ? {
    position: 'absolute',
    left: `${panelRegion.x}px`,
    top: `${panelRegion.y}px`,
    width: `${panelRegion.width}px`,
    height: `${panelRegion.height}px`,
    right: 'auto',
    bottom: 'auto',
    maxWidth: 'none',
    maxHeight: 'none',
    margin: '0',
    overflow: 'auto',
    boxSizing: 'border-box',
  } : undefined
  const foldSheetStyle = panelRegion ? {
    ...foldPanelStyle,
    position: 'fixed',
    left: `${panelRegion.x + Math.max(8, panelRegion.width - 568)}px`,
    top: `${panelRegion.y + 8}px`,
    width: `${Math.max(0, Math.min(560, panelRegion.width - 16))}px`,
    height: 'auto',
    maxHeight: `${Math.max(0, panelRegion.height - 16)}px`,
    transform: 'none',
  } : undefined
  const foldStripEndcapStyle = foldControlRegion ? {
    flex: `0 0 ${foldControlRegion.width}px`,
    alignSelf: 'flex-start',
    marginTop: `${foldControlRegion.y}px`,
    height: `${foldControlRegion.height}px`,
    marginRight: '0',
    boxSizing: 'border-box',
    minWidth: '0',
  } : undefined
  const foldFeedEndcapStyle = foldControlRegion ? {
    width: `${foldControlRegion.width}px`,
    marginLeft: `${Math.max(0, foldControlRegion.x - (background === 'none' ? 0 : 10))}px`,
    boxSizing: 'border-box',
    minWidth: '0',
  } : undefined
  useEffect(() => {
    const curtain = curtainElement()
    if (!curtain) return
    if (foldControlRegion) {
      curtain.style.paddingLeft = `${foldControlRegion.x + 28}px`
      curtain.style.paddingRight = `${Math.max(28, (foldLayout?.viewport.width ?? 0) - foldControlRegion.x - foldControlRegion.width + 28)}px`
      curtain.style.paddingTop = `${foldControlRegion.y + 28}px`
      curtain.style.paddingBottom = `${Math.max(28, (foldLayout?.viewport.height ?? 0) - foldControlRegion.y - foldControlRegion.height + 28)}px`
    } else {
      curtain.style.removeProperty('padding-left')
      curtain.style.removeProperty('padding-right')
      curtain.style.removeProperty('padding-top')
      curtain.style.removeProperty('padding-bottom')
    }
  }, [embedded, foldControlRegion?.x, foldControlRegion?.y, foldControlRegion?.width, foldControlRegion?.height, foldLayout?.viewport.width, foldLayout?.viewport.height])
  // The info panel speaks about whichever medium is on screen, and EXIF
  // only exists on photographs — narrow once here rather than at each use.
  const currentVideo = currentImage && isVideoItem(currentImage) ? currentImage : null
  const currentIsVideo = Boolean(currentVideo)
  const currentManifestExif = currentImage && !isVideoItem(currentImage) ? currentImage.exif : undefined
  // Manifest EXIF wins per field over lazily-read embedded metadata —
  // a scanned-in IPTC title fills gaps but never overwrites what the
  // provider manifest already asserted.
  const infoExif = useMemo<ExifData | undefined>(() => {
    if (!currentImage || isVideoItem(currentImage)) return undefined
    const embedded = embeddedExif[currentImage.id]
    const manifest = currentManifestExif
    if (!embedded && !manifest) return undefined
    const merged: ExifData = { ...(embedded ?? {}) }
    if (manifest) {
      for (const key of Object.keys(manifest) as (keyof ExifData)[]) {
        const value = manifest[key]
        if (value !== undefined) (merged as Record<string, unknown>)[key] = value
      }
    }
    return merged
  }, [currentImage?.id, currentManifestExif, embeddedExif])

  useLayoutEffect(() => { indexRef.current = index; pendingSpreadIndexRef.current = null }, [index])
  useEffect(() => { modeRef.current = effectiveMode }, [effectiveMode])

  // Galleries always land on a canvas: the stored Light/Dark pairing,
  // else Dark. The Library theme never picks one — an unchosen canvas
  // is the app default, not a theme echo. The embedded home demo keeps
  // its bare stage (it mounts no field at all).
  useEffect(() => {
    setBackground(embedded ? 'none' : readViewPrefs(slug).background ?? DEFAULT_BACKGROUND)
  }, [slug, viewPrefs, embedded])

  useEffect(() => {
    const loaded = embedded ? initialSettings : loadStoredGallerySettings(slug, initialSettings)
    setSettings(loaded)
    // viewPrefs is memoized per slug and can lag a just-written pref —
    // read it fresh so this refire honors the mode the user picked.
    const saved = embedded ? {} : readViewPrefs(slug)
    const resolved = saved.mode ?? loaded.defaultMode
    setMode(resolved)
    setShowArrows(loaded.defaultShowArrows && !coarsePointer())
    setShowCaptions(loaded.defaultShowCaptions)
    const curtain = curtainElement()
    const updateText = (selector: string, value: string) => {
      const element = curtain?.querySelector<HTMLElement>(selector)
      if (element) element.textContent = value
    }
    // Kicker, date and the stored prompt left the curtain in the redesign —
    // only the title and caption remain gallery-owned.
    updateText('[data-curtain-title]', loaded.title)
    updateText('[data-curtain-caption]', loaded.caption)
  }, [slug, initialSettings, viewPrefs, embedded])

  useEffect(() => {
    if (embedded) return
    const clearPositionHash = () => {
      const sourceHash = encryptedSourceFromGalleryHash(window.location.hash) ? window.location.hash : ''
      if (window.location.hash !== sourceHash || window.location.search) {
        // The rewrite preserves the current hash when the target lacks one —
        // only an explicit empty fragment can drop a non-source hash.
        rewriteGalleryHistory(window, 'replace', null, `${window.location.pathname}${sourceHash || '#'}`)
      }
    }
    clearPositionHash()
    window.addEventListener('hashchange', clearPositionHash)
    return () => window.removeEventListener('hashchange', clearPositionHash)
  }, [embedded])

  useEffect(() => {
    allowFullscreenRef.current = allowFullscreen
  })

  useEffect(() => {
    if (embedded) return
    const updateFullscreenState = () => {
      setFullscreenAvailable(allowFullscreen && Boolean(document.fullscreenEnabled && fullscreenRootRef.current?.requestFullscreen))
      setFullscreenActive(Boolean(document.fullscreenElement))
      // A sheet can't show over the fullscreen stage, and its overlay's
      // inert would freeze the strip — closing it releases the input.
      if (document.fullscreenElement) requestCloseModals()
    }
    updateFullscreenState()
    document.addEventListener('fullscreenchange', updateFullscreenState)
    return () => document.removeEventListener('fullscreenchange', updateFullscreenState)
  }, [allowFullscreen, embedded])

  useEffect(() => {
    if (embedded) return
    const preventButtonFocus = (event: MouseEvent) => {
      if ((event.target as HTMLElement).closest('button')) event.preventDefault()
    }
    document.addEventListener('mousedown', preventButtonFocus)
    return () => document.removeEventListener('mousedown', preventButtonFocus)
  }, [embedded])

  // The end card carries Rewind only — the chrome's own Library pill is
  // the way back, not a second exit under "The End."
  // Reorder moved from a dashboard overlay into this picker — the
  // panel's row just closes the popover and opens Edit mode.
  const openPickerEdit = () => {
    closeModals()
    openGrid()
    beginEdit()
  }
  // Entered straight into Edit from outside the gallery (the Library's
  // card menu, the legacy reorder link) — terminal exits (Save, Close)
  // land back on that screen, not on a gallery the user never opened.
  const pickerDoneHref = initialEdit ? libraryHref : undefined
  // The same chrome slot serves the member and the visitor. A member's
  // "Add to Library" copies the gallery into their account and lands on
  // the copy — the 409 duplicate path answers the existing gallery's URL,
  // so every resolved response navigates somewhere. A visitor gets a
  // Sign in pill whose `next` brings them back here — as a member, with
  // the adopt pill waiting.
  const adoptResetRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [adoptState, setAdoptState] = useState<'idle' | 'busy' | 'failed'>('idle')
  const [adoptError, setAdoptError] = useState<{ message: string } | null>(null)
  const addToLibrary = onAddToLibrary ?? (viewerRole === 'member' && galleryOwner ? () => {
    if (adoptState === 'busy') return
    if (adoptResetRef.current) clearTimeout(adoptResetRef.current)
    setAdoptState('busy')
    setAdoptError(null)
    void (async () => {
      try {
        const response = await fetch('/api/galleries/adopt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ owner: galleryOwner, slug }),
        })
        const payload = await response.json().catch(() => ({})) as { galleryUrl?: string; error?: string; code?: string }
        if ((response.ok || response.status === 409) && typeof payload.galleryUrl === 'string') {
          window.location.assign(payload.galleryUrl)
          return
        }
        setAdoptError({ message: payload.error || 'That gallery could not be added. Try again.' })
      } catch {
        setAdoptError({ message: 'That gallery could not be added. Check your connection and try again.' })
      }
      setAdoptState('failed')
      adoptResetRef.current = setTimeout(() => setAdoptState('idle'), 3200)
    })()
  } : undefined)
  const resolvedSignInHref = signInHref ?? (viewerRole === 'visitor' && galleryOwner
    ? `/?next=${encodeURIComponent(`/${galleryOwner}/${slug}`)}`
    : undefined)
  // The end card's "Make your own" — a plain link to the landing page's
  // sign-in surface carrying ?via=gallery&o={ownerSlug}. No beacon, no
  // cookie, no request: attribution is only written if the visitor
  // completes sign-up, which is what keeps the no-view-history promise.
  // In a native shell a bare `/` resolves to the app's local bundle, so
  // the link goes absolute — the web keeps the relative form.
  const inNativeShell = typeof window !== 'undefined' && (
    'Capacitor' in window || '__TAURI_INTERNALS__' in window
      || ['capacitor:', 'tauri:', 'manorama:'].includes(window.location.protocol)
      || (window.location.protocol === 'https:' && window.location.hostname === 'localhost')
  )
  const makeYourOwnHref = viewerRole !== 'owner' && galleryOwner
    ? `${inNativeShell ? 'https://manorama.xyz' : ''}/?via=gallery&o=${encodeURIComponent(galleryOwner)}`
    : null

  // The Settings popover's role-bound section. A shell that passes
  // onOpenDetails (native) keeps its single Details handoff; the web
  // owner's management moved inline into OwnerGalleryPanel, so the web
  // viewer no longer navigates away for editing.
  const settingsActions = onOpenDetails ? (
    <ActionGroup>
      <ActionRow label="More Settings" onClick={() => onOpenDetails({ imageId: images[index]?.id ?? '', index })} />
    </ActionGroup>
  ) : ownerGallery ? null : addToLibrary ? (
    <ActionGroup>
      <ActionRow
        label={addToLibraryLabel ?? (adoptState === 'busy' ? 'Adding…' : adoptState === 'failed' ? 'Couldn’t add — try again' : 'Add to Library')}
        onClick={addToLibrary}
        disabled={addToLibraryBusy ?? adoptState === 'busy'}
      />
      {adoptError ? <p class="m-note m-panel-note" role="alert">{adoptError.message}</p> : null}
    </ActionGroup>
  ) : resolvedSignInHref ? (
    <ActionGroup>
      <ActionRow label="Sign in" href={resolvedSignInHref} />
    </ActionGroup>
  ) : null
  // The owner's gallery management drills into the Settings popover's
  // gallery page: the hoisted head is the intro, the panel the body. The
  // viewer is already inside the gallery, so no "Open gallery" row. The
  // front layer carries only the common actions — share, reorder,
  // refresh — and More Settings holds the rest.
  const ownerPanelProps = ownerInline && ownerGallery ? {
    owner: galleryOwner ?? '',
    slug,
    // The saved overrides, not the SSR values: a panel that remounts
    // (the sheet closes and reopens) must open on the name and caption
    // the owner actually saved, same as the intro head below.
    title: titleOverride ?? ownerGallery.title,
    caption: captionOverride ?? ownerGallery.caption,
    sourceLabel: ownerGallery.sourceLabel,
    galleryId,
    sourceUrl: ownerGallery.sourceUrl,
    readOnly: ownerGallery.readOnly,
    mediaCount: ownerGallery.mediaCount,
    libraryHref,
    headless: true,
    apiBase,
    authToken,
    keyStore,
    shareHref,
    onRenamed: onGalleryRenamed,
    onRefreshed: onGalleryRefreshed,
    onRemoved: onGalleryRemoved,
    beforeGalleryMutation,
    onReorder: openPickerEdit,
    currentPhotoId: () => images[indexRef.current]?.id ?? '',
    onTitleSaved: (title: string) => setTitleOverride(title),
    onCaptionSaved: (caption: string) => setCaptionOverride(caption),
  } : null
  const quickPanel = ownerPanelProps ? (
    <OwnerGalleryPanel {...ownerPanelProps} layer="quick" />
  ) : undefined
  const galleryPanel = ownerPanelProps ? (
    <OwnerGalleryPanel {...ownerPanelProps} layer="rest" />
  ) : undefined
  // The gallery page's intro: the gallery's own identity — title, source
  // line, caption — so the drilled page reads what it manages.
  const galleryIntro = ownerInline && ownerGallery ? (
    <OwnerGalleryHead
      title={titleOverride ?? ownerGallery.title}
      caption={captionOverride ?? ownerGallery.caption}
      sourceLabel={ownerGallery.sourceLabel}
      readOnly={ownerGallery.readOnly}
      mediaCount={ownerGallery.mediaCount}
    />
  ) : undefined
  const arrowsVisible = arrowsOn && hasMultiple

  const getBounds = () => {
    if (!boundsDirtyRef.current) return boundsRef.current
    const viewport = stageRef.current?.clientWidth ?? window.innerWidth
    const content = trackRef.current?.scrollWidth ?? 0
    let max = Math.max(0, content - viewport)
    // The "The End." card stays out of the pan range until the visitor
    // pushes past the last photograph — subtract its footprint (width
    // plus its trailing margin) while it is unrevealed.
    if (!endcapRevealedRef.current) {
      const cap = trackRef.current?.querySelector<HTMLElement>('[data-endcard]')
      if (cap) max = Math.max(0, max - cap.offsetWidth - imageMarginPxRef.current)
    }
    boundsRef.current = { min: 0, max }
    boundsDirtyRef.current = false
    return boundsRef.current
  }

  // "Active" is the frame holding the stage's left edge — the docked
  // image under the left-align rule. Nearest-center reporting drifts:
  // a narrow docked portrait loses to a wide successor's center, which
  // then makes the next advance skip a frame.
  const leftmostFrameIndex = (leftEdge: number) => {
    const frames = trackRef.current?.querySelectorAll<HTMLElement>('[data-index]') ?? []
    let nearest = 0
    for (const frame of frames) {
      const frameIndex = Number(frame.dataset.index ?? 1) - 1
      if (frame.offsetLeft <= leftEdge + 1) nearest = frameIndex
      else break
    }
    return nearest
  }

  // Whether any part of a frame spans the stage's visible window —
  // the visibility check that lets an explicit destination survive
  // end-dock reporting only when the photograph is truly on stage.
  const frameOnStage = (frameIndex: number, leftEdge: number) => {
    const stage = stageRef.current
    const frame = trackRef.current?.querySelector<HTMLElement>(`[data-index="${frameIndex + 1}"]`)
    if (!stage || !frame) return false
    return frame.offsetLeft < leftEdge + stage.clientWidth && frame.offsetLeft + frame.offsetWidth > leftEdge
  }

  // The endcard joins the pan range the first time a gesture pushes past
  // the last photograph, and is disarmed by its own Rewind so a return
  // visit earns the reveal again.
  const revealEndcap = () => {
    if (endcapRevealedRef.current) return
    endcapRevealedRef.current = true
    setEndcapRevealed(true)
    boundsDirtyRef.current = true
  }

  const easeInOutCubic = (t: number) =>
    t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2

  // Rewind runs home in a fixed 0.75s ease-in-out whatever the distance —
  // a deliberate return, not a jump; reduced motion jumps. The endcard
  // stays in the pan range for the ride so the strip travels back through
  // it smoothly; it disarms on landing, not at the click.
  const rewind = (onComplete?: () => void) => {
    pendingEntryRef.current = null
    const disarmEndcap = () => {
      endcapRevealedRef.current = false
      setEndcapRevealed(false)
      boundsDirtyRef.current = true
    }
    singleEndcapRef.current = false
    setSingleEndcap(false)
    const reduced = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (effectiveMode === 'single' || spreadActiveRef.current) { disarmEndcap(); goTo(0); onComplete?.(); return }
    if (effectiveMode === 'vertical') {
      const stage = stageRef.current
      reportedIndexRef.current = 0
      explicitIndexRef.current = 0
      setIndex(0)
      disarmEndcap()
      if (!stage || reduced) { if (stage) stage.scrollTop = 0; onComplete?.(); return }
      const from = stage.scrollTop
      let started = performance.now()
      let previousNow = started
      const tick = (now: number) => {
        verticalRewindRef.current = null
        if (unmountedRef.current) return
        if (demoPausedRef.current) {
          started += now - previousNow
          previousNow = now
          verticalRewindRef.current = requestAnimationFrame(tick)
          return
        }
        previousNow = now
        const k = Math.min(1, (now - started) / 750)
        stage.scrollTop = from * (1 - easeInOutCubic(k))
        if (k < 1) verticalRewindRef.current = requestAnimationFrame(tick)
        else onComplete?.()
      }
      cancelVerticalRewind()
      verticalRewindRef.current = requestAnimationFrame(tick)
      return
    }
    stopMomentum()
    cancelPositionReport()
    reportedIndexRef.current = 0
    explicitIndexRef.current = 0
    setIndex(0)
    if (reduced) { disarmEndcap(); navDestXRef.current = null; renderX(0, false); onComplete?.(); return }
    navDestXRef.current = 0
    const from = currentXRef.current
    let started = performance.now()
    let previousNow = started
    const tick = (now: number) => {
      if (demoPausedRef.current) {
        started += now - previousNow
        previousNow = now
        momentumRef.current = requestAnimationFrame(tick)
        return
      }
      previousNow = now
      const k = Math.min(1, (now - started) / 750)
      renderX(from * (1 - easeInOutCubic(k)), false)
      if (k < 1) momentumRef.current = requestAnimationFrame(tick)
      else {
        momentumRef.current = null
        navDestXRef.current = null
        disarmEndcap()
        reportStripPosition()
        onComplete?.()
      }
    }
    momentumRef.current = requestAnimationFrame(tick)
  }

  const reportStripPosition = () => {
    if (positionFrameRef.current !== null) return
    positionFrameRef.current = requestAnimationFrame(() => {
      positionFrameRef.current = null
      const stage = stageRef.current
      const track = trackRef.current
      if (!stage || !track) return
      // Docked at the strip's end the last photograph owns the position:
      // a frame narrower than the viewport never reaches the left edge,
      // so leftmost-frame reporting would stall the counter one short.
      // An explicit goTo destination outranks that inference while the
      // requested frame is on stage — it just cannot reach the edge.
      const x = -currentXRef.current
      const max = getBounds().max
      const explicit = explicitIndexRef.current
      const nearest = max > 0 && x >= max - 1
        ? (explicit !== null && frameOnStage(explicit, x) ? explicit : images.length - 1)
        : leftmostFrameIndex(x)
      if (pendingEntryRef.current === null && reportedIndexRef.current !== nearest) {
        reportedIndexRef.current = nearest
        setIndex(nearest)
      }
      // The navigation this report settles is over — drop the pending
      // destination so the next tap anchors at the real position.
      navDestXRef.current = null
    })
  }

  const cancelPositionReport = () => {
    if (positionFrameRef.current !== null) {
      cancelAnimationFrame(positionFrameRef.current)
      positionFrameRef.current = null
    }
  }

  const cancelVerticalRewind = () => {
    if (verticalRewindRef.current !== null) {
      cancelAnimationFrame(verticalRewindRef.current)
      verticalRewindRef.current = null
    }
  }

  const renderX = (next: number, shouldReport = true) => {
    let bounds = getBounds()
    // Pushing past the last photograph — drag, flick, or wheel — wakes
    // the endcard: its footprint rejoins the bounds and the gesture
    // carries straight into the reveal. Programmatic re-docks settle
    // silently instead, so entering at the tail never shows the card
    // uninvited.
    if (shouldReport && effectiveMode === 'strip' && !spreadActiveRef.current && !endcapRevealedRef.current && next < -bounds.max - 1) {
      revealEndcap()
      bounds = getBounds()
    }
    const value = clamp(next, -bounds.max, 0)
    const moved = value !== currentXRef.current
    currentXRef.current = value
    trackRef.current?.style.setProperty('transform', `translate3d(${value}px, 0, 0)`)
    if (shouldReport) {
      // Input-driven motion (drag, wheel, momentum) retires any pending
      // explicit destination: the strip now reports where it landed. A
      // report that moved nothing — an idle tap on the stage — must not.
      if (moved) {
        explicitIndexRef.current = null
        pendingEntryRef.current = null
      }
      reportStripPosition()
    }
    return value
  }

  const flushDragTarget = () => {
    if (dragFrameRef.current !== null) {
      cancelAnimationFrame(dragFrameRef.current)
      dragFrameRef.current = null
    }
    renderX(dragTargetXRef.current)
  }

  const scheduleDragTarget = () => {
    if (dragFrameRef.current !== null) return
    dragFrameRef.current = requestAnimationFrame(() => {
      dragFrameRef.current = null
      renderX(dragTargetXRef.current)
    })
  }

  const stopMomentum = () => {
    if (momentumRef.current !== null) {
      cancelAnimationFrame(momentumRef.current)
      momentumRef.current = null
    }
  }

  const glideCompleteRef = useRef<(() => void) | null>(null)
  const completionPollRef = useRef<number | null>(null)
  const cancelCompletionPoll = () => {
    if (completionPollRef.current !== null) {
      cancelAnimationFrame(completionPollRef.current)
      completionPollRef.current = null
    }
  }

  const settleTo = (target: number, instant = false, reportOnComplete = false, onComplete?: () => void) => {
    // A superseded glide still owes its completion — flush it so a commanded advance resolves.
    const superseded = glideCompleteRef.current
    glideCompleteRef.current = null
    stopMomentum()
    marginRedockPendingRef.current = false
    superseded?.()
    const from = currentXRef.current
    const bounds = getBounds()
    const destination = clamp(target, -bounds.max, 0)
    if (instant || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      renderX(destination, false)
      // An instant dock is a landing, not a trip. A destination still in
      // flight now resolves to where the strip actually sits, so the next
      // viewport-page action measures from the re-docked position instead
      // of the target the re-dock just abandoned.
      if (navDestXRef.current !== null) navDestXRef.current = destination
      if (reportOnComplete) reportStripPosition()
      onComplete?.()
      return
    }
    glideCompleteRef.current = onComplete ?? null
    let started = performance.now()
    let previousNow = started
    // Ease-out, not ease-in-out: a symmetric curve's motionless first
    // third reads as the tap being ignored — the "isn't smooth" complaint.
    // cubic-bezier(0.22, 1, 0.36, 1) is the app's signature ease (curtain,
    // single-mode slide): the glide launches on the frame the tap lands and
    // settles with a long, gentle deceleration. Duration scales with
    // travel distance — a full-gallery rewind still glides back
    // deliberately instead of covering tens of thousands of px in a blur.
    const baseDuration = Math.abs(destination - from) / 10
    const duration = embedded ? clamp(baseDuration * 1.25, 650, 3500) : clamp(baseDuration, 650, 2800)
    let previousEase = 0
    const tick = (now: number) => {
      if (demoPausedRef.current) {
        started += now - previousNow
        previousNow = now
        momentumRef.current = requestAnimationFrame(tick)
        return
      }
      previousNow = now
      const progress = Math.min(1, (now - started) / duration)
      const eased = glideEase(progress)
      // Chase navDestX live: a mid-flight retarget (queued taps, or a
      // healed frame shifting the destination's offset) is absorbed into
      // the remaining travel instead of cancelling the navigation. The
      // chase is re-clamped every tick — a programmatic destination past
      // the bound (e.g. End docking a photo narrower than the stage)
      // must never read as the visitor pushing into the endcard.
      const liveDest = clamp(navDestXRef.current ?? destination, -getBounds().max, 0)
      // Consume only this tick's share of the remaining ease. Re-evaluating
      // from + distance*eased jumps by delta*eased when a decoded frame
      // changes liveDest. This is identical for a fixed target, but a new
      // target joins the remaining travel instead of teleporting the canvas.
      const next = advanceEasedPosition(currentXRef.current, liveDest, previousEase, eased)
      previousEase = eased
      renderX(next, false)
      if (progress < 1) momentumRef.current = requestAnimationFrame(tick)
      else {
        momentumRef.current = null
        glideCompleteRef.current = null
        if (reportOnComplete) reportStripPosition()
        onComplete?.()
        if (marginRedockPendingRef.current) {
          marginRedockPendingRef.current = false
          // The landing report needs a frame to commit the index, so the
          // re-dock waits two: the anchor must read the post-glide
          // position, not the pre-glide one a paging advance just left.
          requestAnimationFrame(() => requestAnimationFrame(() => {
            if (modeRef.current !== 'strip' || spreadActiveRef.current || draggingRef.current || momentumRef.current !== null) return
            if (endcapRevealedRef.current && -currentXRef.current >= getBounds().max - 1) {
              settleTo(-getBounds().max, true)
              return
            }
            const anchor = pendingEntryRef.current ?? indexRef.current
            settleTo(-imageStart(anchor), true, pendingEntryRef.current === null)
          }))
        }
      }
    }
    momentumRef.current = requestAnimationFrame(tick)
  }

  const imageStart = (imageIndex: number) => {
    if (imageIndex <= 0) return 0
    return trackRef.current?.querySelector<HTMLElement>(`[data-index="${imageIndex + 1}"]`)?.offsetLeft ?? 0
  }

  // How far below the stage top a frame's docked edge sits: the lead row
  // alone carries the feed's top margin, so its dock line sits one image
  // margin lower. 'none' backgrounds carry no margins — offset stays 0.
  const verticalDockOffset = (frame: HTMLElement) =>
    frame.dataset.index === '1' ? imageMarginPxRef.current : 0

  const dockVerticalFrame = (target: HTMLElement, behavior: ScrollBehavior) => {
    const stage = stageRef.current
    // scrollIntoView also moves the homepage document; only the device
    // stage may scroll. Measure against the stage so the lead row can
    // dock one margin below the top — a flush align would scroll the
    // lead space away.
    if (stage && (embedded || verticalDockOffset(target) > 0)) {
      // getBoundingClientRect reports rendered screen pixels; scrollTop is
      // in the stage's local CSS pixels. An embedded stage can be scaled,
      // which separates the two — convert before combining, and keep the
      // dock margin (already CSS px) in the same units.
      const scale = stage.offsetHeight > 0 ? stage.getBoundingClientRect().height / stage.offsetHeight : 1
      const drop = (target.getBoundingClientRect().top - stage.getBoundingClientRect().top) / (scale || 1)
      stage.scrollTo({ top: stage.scrollTop + drop - verticalDockOffset(target), behavior })
      return
    }
    target.scrollIntoView({ block: 'start', behavior })
  }

  // The swipe writes its offset straight onto the track: a custom property
  // the frames read, never a render per pointer event. The track carries no
  // `style` prop, so a render cannot wipe it mid-gesture.
  const clearSingleDrag = () => {
    const track = trackRef.current
    if (!track) return
    track.removeAttribute('data-drag')
    track.style.removeProperty('--single-drag')
    track.style.removeProperty('--single-from')
    track.style.removeProperty('--single-duration')
  }

  const finishSlide = (seq: number) => {
    if (seq !== singleSlideSeqRef.current || unmountedRef.current) return
    singleSlideSeqRef.current++
    singleSlideBusyRef.current = false
    singleSlideCatchableRef.current = false
    clearSingleDrag()
    setSingleSlide(null)
  }

  const goTo = (nextIndex: number, instant = false) => {
    const next = clamp(nextIndex, 0, images.length - 1)
    // The slide locks input for its whole run: a press that
    // lands mid-slide is dropped, never queued or overlapped.
    if (effectiveMode === 'single' && !instant && singleSlideBusyRef.current) return
    // A later navigation retires the entry anchor. The entry call itself
    // passes the pending target and must keep it.
    if (pendingEntryRef.current !== null && pendingEntryRef.current !== next) pendingEntryRef.current = null
    cancelPositionReport()
    reportedIndexRef.current = next
    explicitIndexRef.current = next
    singleEndcapRef.current = false
    setSingleEndcap(false)
    if (effectiveMode === 'single' && next !== index && !instant && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      singleSlideBusyRef.current = true
      const seq = ++singleSlideSeqRef.current
      const from = indexRef.current
      // Decode before moving, with a cap for a stalled request.
      const targetImg = trackRef.current?.querySelector<HTMLImageElement>(`[data-index="${next + 1}"] img`)
      const decoded = targetImg?.decode ? targetImg.decode().catch(() => {}) : Promise.resolve()
      const cap = new Promise<void>((resolve) => window.setTimeout(resolve, 800))
      void Promise.race([decoded, cap]).then(() => {
        if (seq !== singleSlideSeqRef.current || unmountedRef.current) return
        if (modeRef.current !== 'single') { singleSlideBusyRef.current = false; clearSingleDrag(); return }
        singleSlideCatchableRef.current = Math.abs(next - from) === 1
        setSingleSlide({ from, to: next })
        setIndex(next)
        // The animation normally releases the lock. A hidden or detached
        // track may never dispatch animationend.
        window.setTimeout(() => finishSlide(seq), 500)
      })
    } else {
      // An instant landing retires any in-flight slide outright.
      if (singleSlideBusyRef.current) {
        singleSlideSeqRef.current += 1
        singleSlideBusyRef.current = false
        singleSlideCatchableRef.current = false
        setSingleSlide(null)
      }
      if (effectiveMode === 'single') clearSingleDrag()
      setIndex(next)
    }
    if (effectiveMode === 'strip' && !spreadActiveRef.current) {
      navDestXRef.current = -imageStart(next)
      settleTo(navDestXRef.current, instant)
    }
    if (effectiveMode === 'vertical') {
      requestAnimationFrame(() => {
        const target = stageRef.current?.querySelector<HTMLElement>(`[data-image-id="${images[next]?.id}"]`)
        if (target) dockVerticalFrame(target, instant ? 'auto' : 'smooth')
      })
    }
  }

  // Vertical arrows step relative to what is actually on screen — free
  // scrolling leaves `index` stale, so measure the frames directly.
  // Down docks the first frame starting below the top edge; up docks the
  // straddling frame (or the one before it when already aligned).
  const verticalStep = (direction: -1 | 1) => {
    const stageTop = stageRef.current?.getBoundingClientRect().top ?? 0
    // The end card is a feed frame too — down on the last photograph
    // scrolls it into view rather than stopping at the photo.
    const frames = [...(trackRef.current?.querySelectorAll<HTMLElement>('[data-index], [data-endcard]') ?? [])]
    if (direction === 1) {
      const next = frames.find((f) => f.getBoundingClientRect().top > stageTop + 8 + verticalDockOffset(f))
      if (!next) return
      if (next.dataset.endcard !== undefined) { dockVerticalFrame(next, 'smooth'); return }
      goTo(Number(next.dataset.index) - 1)
      return
    }
    const above = frames.filter((f) => f.getBoundingClientRect().top < stageTop - 8 && f.dataset.index !== undefined)
    goTo(above.length ? Number(above[above.length - 1].dataset.index) - 1 : 0)
  }

  const step = (direction: -1 | 1) => {
    if (!hasMultiple) return
    if (spreadActiveRef.current) {
      if (singleEndcapRef.current) {
        if (direction === -1) { singleEndcapRef.current = false; setSingleEndcap(false) }
        return
      }
      const anchor = pendingSpreadIndexRef.current ?? indexRef.current
      const current = Math.max(0, spreads.findIndex((range) => anchor >= range.start && anchor < range.end))
      if (direction === 1 && current === spreads.length - 1) {
        singleEndcapRef.current = true
        setSingleEndcap(true)
        return
      }
      const next = spreads[clamp(current + direction, 0, spreads.length - 1)]?.start ?? 0
      pendingSpreadIndexRef.current = next
      goTo(next)
    } else if (effectiveMode === 'strip') {
      const next = clamp(index + direction, 0, images.length - 1)
      goTo(next)
    } else if (effectiveMode === 'vertical') {
      verticalStep(direction)
    } else {
      // One-by-one has no pan range: next on the last photograph fades
      // the end card in over it, prev while the card is open simply
      // closes it — Rewind inside the card handles the jump home.
      if (singleSlideBusyRef.current) return
      if (singleEndcapRef.current) {
        if (direction === -1) { singleEndcapRef.current = false; setSingleEndcap(false) }
        return
      }
      if (direction === 1 && index === images.length - 1) {
        singleEndcapRef.current = true
        setSingleEndcap(true)
        return
      }
      goTo(index + direction)
    }
  }

  const advanceStripByViewport = (direction: -1 | 1, onComplete?: (result: 'photo' | 'end') => void) => {
    pendingEntryRef.current = null
    if (spreadActiveRef.current) {
      if (embedded && onComplete && direction === 1) {
        const from = indexRef.current
        if (from >= images.length - 1) { onComplete('end'); return }
        // The homepage rests on spreads, while native fold input can still
        // move the active position between the two photographs in a pair.
        goTo(Math.min(from + 2, images.length - 1))
        cancelCompletionPoll()
        let elapsed = 0
        let previous: number | null = null
        const settled = (now: number) => {
          completionPollRef.current = null
          if (unmountedRef.current) return
          if (previous !== null && !demoPausedRef.current) elapsed += now - previous
          previous = now
          if (elapsed >= EMBEDDED_FOLD_GLIDE_MS) { onComplete('photo'); return }
          completionPollRef.current = requestAnimationFrame(settled)
        }
        completionPollRef.current = requestAnimationFrame(settled)
        return
      }
      step(direction)
      onComplete?.('photo')
      return
    }
    if (effectiveMode !== 'strip') {
      if (!embedded || !onComplete || direction === -1) { step(direction); onComplete?.('photo'); return }
      if (effectiveMode === 'single') {
        const from = indexRef.current
        if (singleEndcapRef.current) { onComplete('end'); return }
        if (from === images.length - 1) {
          singleEndcapRef.current = true
          setSingleEndcap(true)
        } else {
          goTo(from + 1)
        }
        const settled = () => {
          completionPollRef.current = null
          if (unmountedRef.current) return
          if (singleEndcapRef.current) { onComplete('end'); return }
          if (!singleSlideBusyRef.current && indexRef.current !== from) { onComplete('photo'); return }
          completionPollRef.current = requestAnimationFrame(settled)
        }
        cancelCompletionPoll()
        completionPollRef.current = requestAnimationFrame(settled)
        return
      }
      const stage = stageRef.current
      const stageTop = stage?.getBoundingClientRect().top ?? 0
      const frames = [...(trackRef.current?.querySelectorAll<HTMLElement>('[data-index], [data-endcard]') ?? [])]
      const atScrollLimit = stage !== null && stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 1
      // At the limit the first frame below the top edge may be one that can
      // never dock (the feed is shorter than the stage below it) — targeting
      // it again would loop forever, so finish on the last frame instead.
      const target = atScrollLimit
        ? frames[frames.length - 1]
        : frames.find((frame) => frame.getBoundingClientRect().top > stageTop + 8 + verticalDockOffset(frame))
      if (!target) { onComplete('end'); return }
      step(direction)
      const docked = () => {
        completionPollRef.current = null
        if (unmountedRef.current) return
        if (demoPausedRef.current) { completionPollRef.current = requestAnimationFrame(docked); return }
        const top = target.getBoundingClientRect().top
        const currentStageTop = stage?.getBoundingClientRect().top ?? stageTop
        // The feed can run out of scroll before a frame reaches the stage
        // top — a short end card, or a last photograph with too little feed
        // below it. At the limit, a frame in view is docked as deep as it goes.
        const limitDock = stage !== null &&
          stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 1 &&
          top < currentStageTop + stage.clientHeight
        if (Math.abs(top - (currentStageTop + verticalDockOffset(target))) <= 8 || limitDock) {
          onComplete(target.dataset.endcard !== undefined ? 'end' : 'photo')
          return
        }
        completionPollRef.current = requestAnimationFrame(docked)
      }
      cancelCompletionPoll()
      completionPollRef.current = requestAnimationFrame(docked)
      return
    }
    // Viewport paging is gesture-like: no single frame was requested,
    // so any explicit destination stops counting here.
    explicitIndexRef.current = null
    // The strip is bounded: forward at the end rests on the "The End."
    // card rather than wrapping; left arrow at the first image still
    // jumps to the last.
    const bounds = getBounds()
    // Rapid taps accumulate: anchor each advance at the pending in-flight
    // destination (or the real position when idle), so the tap count
    // becomes the photo count travelled.
    const base = -(navDestXRef.current ?? currentXRef.current)
    if (direction === 1 && base >= bounds.max - 1) {
      // At the last photograph a forward step reveals the endcard — the
      // strip glides it in flush right rather than wrapping to the start.
      if (endcapRevealedRef.current) { onComplete?.('end'); return }
      revealEndcap()
      navDestXRef.current = -getBounds().max
      settleTo(navDestXRef.current, false, true, () => onComplete?.('end'))
      return
    }
    if (direction === -1 && base <= 1) { goTo(images.length - 1); onComplete?.('photo'); return }
    const viewportWidth = stageRef.current?.clientWidth ?? window.innerWidth
    const frames = [...(trackRef.current?.querySelectorAll<HTMLElement>('[data-index], [data-endcard]') ?? [])]
    let frame: HTMLElement | null = frames[0] ?? null
    for (const candidate of frames) {
      if (candidate.offsetLeft > base + 1) break
      frame = candidate
    }
    let advance: number
    if (direction === 1) {
      // Dock the next image: scroll until the following frame's left edge
      // reaches the stage's left edge. Inside images wider than the stage
      // that distance exceeds a viewport, so it pages through in viewport
      // chunks and docks the next frame on the final step.
      const target = frame?.nextElementSibling as HTMLElement | null
      advance = Math.min(viewportWidth, Math.max(0, (target?.offsetLeft ?? base + viewportWidth) - base))
    } else {
      // Moving left: cover the lesser of the viewport width or the part of the
      // active image still hidden to the left of the stage edge. When the
      // active image's left edge is already at the stage edge, the remaining
      // width belongs to the frame before it.
      let remaining = frame ? base - frame.offsetLeft : 0
      while (remaining <= 0 && frame) {
        frame = frame.previousElementSibling as HTMLElement | null
        remaining = frame ? base - frame.offsetLeft : 0
      }
      // Walking off the front of the track leaves `frame` null: the only
      // distance left is the canvas margin itself, so the advance docks
      // at zero rather than parking on a leading offset.
      if (!frame) remaining = base
      advance = Math.min(viewportWidth, Math.max(0, remaining))
    }
    navDestXRef.current = clamp(-(base + direction * advance), -bounds.max, 0)
    settleTo(navDestXRef.current, false, true, () => onComplete?.('photo'))
  }

  useEffect(() => {
    if (!currentImage) return
    const state = credentialState[currentImage.id]
    if (state === 'verified' || state === 'unavailable' || state === 'none') return
    if (!currentImage.c2pa) {
      setCredentialState((previous) => ({ ...previous, [currentImage.id]: 'unavailable' }))
    }
  }, [currentImage?.id, currentImage?.c2pa])

  useEffect(() => {
    const curtain = curtainElement()
    const entered = () => {
      if (!embedded) document.body.classList.add('gallery-entered')
      setGalleryEntered(true)
    }
    // No curtain — or one already dissolved — means the gallery is entered:
    // nothing will ever fire the dismiss path that gates video playback.
    if (!curtain || curtain.hidden) {
      entered()
      return
    }
    // A remount landing mid-dissolve finishes instantly — the veil would
    // otherwise hang transparent over an entered gallery forever.
    if (curtain.classList.contains('fading')) {
      curtain.classList.remove('fading')
      curtain.hidden = true
      entered()
      return
    }
    // The class is the page's "a gallery is open and the veil has lifted"
    // flag, and nothing takes it off again. Inside a page that mounts more
    // than one gallery — the desktop shell's Library does — a second gallery
    // would inherit the first one's flag and count as entered before its
    // veil had lifted. The flag comes off until this gallery says otherwise.
    if (!embedded) document.body.classList.remove('gallery-entered')
    setGalleryEntered(false)
    let finishTimer: number | undefined
    let pointerStart: { x: number; y: number; id: number } | null = null
    let ignoreClick = false
    // A lifted curtain is the gallery-open gesture, and the only one a
    // mobile visitor makes before the first photograph — so it is the
    // one moment the browser will accept an element fullscreen request
    // without a second prompt. Touch devices open straight into the
    // immersive stage; fine pointers keep the manual chrome toggle,
    // and platforms without element fullscreen (iPhone Safari) no-op
    // through the capability check. Hosts that disable fullscreen —
    // the native GalleryList and the desktop Catalogue — never reach
    // the request. A refusal — the browser or the user remembering a
    // denial — must never cost the entry itself.
    const requestAutoFullscreen = () => {
      if (embedded || !allowFullscreenRef.current || !coarsePointer() || !document.fullscreenEnabled || document.fullscreenElement) return
      try {
        void fullscreenRootRef.current?.requestFullscreen()?.catch(() => {})
      } catch {
        // A void-returning implementation must never cost the entry.
      }
    }
    const dismiss = (onComplete?: () => void) => {
      if (curtain.hidden || curtain.classList.contains('fading')) { onComplete?.(); return }
      // Drop focus before aria-hidden so a focused node never sits inside
      // a hidden subtree; the stage receives it below, at the tap — the
      // one thing that changes while the veil dissolves.
      if (document.activeElement === curtain) curtain.blur()
      curtain.setAttribute('aria-hidden', 'true')
      curtain.classList.add('fading')
      // gallery-entered opens the input gates immediately: a key or tap
      // landing mid-dissolve still reaches the viewer. The React twin
      // waits for finish() — it is what reveals the chrome and mounts
      // ambient media, and those belong to the photograph being clear.
      if (!embedded) document.body.classList.add('gallery-entered')
      requestAutoFullscreen()
      const focusTarget = nextArrowRef.current && !nextArrowRef.current.disabled ? nextArrowRef.current : displayButtonRef.current
      if (!embedded) focusTarget?.focus({ preventScroll: true })
      const finish = () => {
        if (embedded && demoPausedRef.current) {
          finishTimer = window.setTimeout(finish, 100)
          return
        }
        curtain.removeEventListener('transitionend', onFadeEnd)
        if (finishTimer) window.clearTimeout(finishTimer)
        curtain.classList.remove('fading')
        curtain.hidden = true
        // The viewer controls appear once the photograph is clear.
        setGalleryEntered(true)
        onComplete?.()
      }
      const onFadeEnd = (event: TransitionEvent) => {
        if (event.target === curtain && event.propertyName === 'opacity') finish()
      }
      curtain.addEventListener('transitionend', onFadeEnd)
      // The dissolve is 1.1s — the timer is only a backstop for engines
      // that drop transitionend on an interrupted backdrop-filter.
      finishTimer = window.setTimeout(finish, 1400)
    }
    dismissCurtainRef.current = dismiss
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        dismiss()
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      pointerStart = { x: event.clientX, y: event.clientY, id: event.pointerId }
      curtain.setPointerCapture?.(event.pointerId)
    }
    const onPointerUp = (event: PointerEvent) => {
      if (!pointerStart || pointerStart.id !== event.pointerId) return
      curtain.releasePointerCapture?.(event.pointerId)
      const horizontal = Math.abs(event.clientX - pointerStart.x)
      const upward = pointerStart.y - event.clientY
      ignoreClick = horizontal > 12 || Math.abs(upward) > 12
      pointerStart = null
      if (upward >= 48 && upward > horizontal * 1.25) dismiss()
      // A swipe dissolution often starts in touchmove — which carries no
      // user activation — so by the release dismiss() has nothing left to
      // do and its own request never runs. The release is the gesture's
      // trusted-activation moment: any upward-ended swipe that leaves the
      // curtain dissolving requests fullscreen here, whether or not the
      // dismiss above was the one that started it.
      if (upward > 12 && upward > horizontal && (curtain.hidden || curtain.classList.contains('fading'))) {
        requestAutoFullscreen()
      }
    }
    const onPointerCancel = (event: PointerEvent) => {
      if (pointerStart?.id === event.pointerId) pointerStart = null
    }
    const onTouchMove = (event: TouchEvent) => {
      if (!pointerStart) return
      const touch = event.touches[0]
      if (touch && pointerStart.y - touch.clientY >= 32) dismiss()
    }
    const onClick = () => {
      if (ignoreClick) { ignoreClick = false; return }
      dismiss()
    }
    curtain.addEventListener('click', onClick)
    curtain.addEventListener('keydown', onKey)
    curtain.addEventListener('pointerdown', onPointerDown)
    curtain.addEventListener('pointerup', onPointerUp)
    curtain.addEventListener('pointercancel', onPointerCancel)
    curtain.addEventListener('touchmove', onTouchMove, { passive: true })
    // curtain-boot.js measures gestures from page load, so it can complete a
    // swipe this island's tracking never saw — one that started before
    // hydration and ends after it. The boot hands such a dismissal over
    // synchronously through this event; the island runs its own dismiss so
    // the veil and the entry state can never drift apart.
    const onBootDismiss = () => dismiss()
    curtain.addEventListener('manorama:curtain-dismiss', onBootDismiss)
    return () => {
      curtain.removeEventListener('click', onClick)
      curtain.removeEventListener('keydown', onKey)
      curtain.removeEventListener('pointerdown', onPointerDown)
      curtain.removeEventListener('pointerup', onPointerUp)
      curtain.removeEventListener('pointercancel', onPointerCancel)
      curtain.removeEventListener('touchmove', onTouchMove)
      curtain.removeEventListener('manorama:curtain-dismiss', onBootDismiss)
      if (finishTimer) window.clearTimeout(finishTimer)
      if (dismissCurtainRef.current === dismiss) dismissCurtainRef.current = null
    }
  }, [embedded])

  // While the curtain is down the raised chrome's Library exit must still
  // exist — otherwise the veil is a dead end for anyone who followed a
  // link and wants back. The curtain clone wakes on pointer movement or
  // focus (a keyboard Tab reaches the curtain first) and tucks away on
  // the same 3s idle clock the chrome uses; galleryEntered unmounts it so
  // the real chrome takes over without a seam.
  const curtainLibraryHref = viewerRole && viewerRole !== 'visitor' ? libraryHref : undefined
  const hasCurtainLibrary = !embedded && Boolean(onReturnToGalleries || curtainLibraryHref)
  const curtainLibraryContents = verticalSystemBars
    ? <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m14 5-7 7 7 7" /></svg>
    : <><span aria-hidden="true">‹</span> Library</>
  const [curtainLibraryShown, setCurtainLibraryShown] = useState(false)
  const curtainChromeIdleRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    if (galleryEntered || !hasCurtainLibrary) return
    // Touch has no hover idiom — a tap opens the gallery, so the pill would
    // be unreachable. On a coarse pointer it stays raised while the veil is.
    if (coarsePointer()) { setCurtainLibraryShown(true); return }
    let hideTimer: number | undefined
    const focusHeld = () => {
      if (nativeChromeActiveRef.current) return true
      const active = document.activeElement
      if (!active) return false
      const veil = document.querySelector('[data-veil-chrome]')
      const curtain = document.querySelector('[data-curtain]')
      return Boolean((veil && veil.contains(active)) || (curtain && curtain.contains(active)))
    }
    const scheduleHide = () => {
      window.clearTimeout(hideTimer)
      hideTimer = window.setTimeout(() => { if (!focusHeld()) setCurtainLibraryShown(false) }, 3000)
    }
    const reveal = () => {
      const curtain = document.querySelector<HTMLElement>('[data-curtain]')
      if (!curtain || curtain.hidden || curtain.classList.contains('fading')) return
      setCurtainLibraryShown(true)
      scheduleHide()
    }
    const onFocusOut = () => {
      // activeElement still names the leaving element at focusout — settle
      // first, then restart the idle clock only when focus left both surfaces.
      window.setTimeout(() => { if (!focusHeld()) scheduleHide() })
    }
    curtainChromeIdleRef.current = scheduleHide
    window.addEventListener('pointermove', reveal, { passive: true })
    window.addEventListener('focusin', reveal)
    window.addEventListener('focusout', onFocusOut)
    return () => {
      curtainChromeIdleRef.current = null
      window.clearTimeout(hideTimer)
      window.removeEventListener('pointermove', reveal)
      window.removeEventListener('focusin', reveal)
      window.removeEventListener('focusout', onFocusOut)
    }
  }, [galleryEntered, hasCurtainLibrary])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    if (spreadActive) return
    boundsDirtyRef.current = true
    // The vertical basis is the stable probe, the others the stage's own
    // box — a mode switch flips the measurement source, and no resize
    // observer fires for it.
    applyStageMetrics()
    const target = effectiveMode === 'strip' ? -imageStart(index) : 0
    renderX(target, false)
    if (effectiveMode === 'vertical') requestAnimationFrame(() => {
      const target = stageRef.current?.querySelector<HTMLElement>(`[data-image-id="${currentImage?.id}"]`)
      if (target) dockVerticalFrame(target, 'auto')
    })
  }, [effectiveMode, spreadActive])

  const applyStageMetrics = () => {
    const stage = stageRef.current
    if (!stage) return
    const visibleHeight = embedded
      ? Math.max(1, stage.clientHeight)
      : Math.max(1, Math.round(window.visualViewport?.height ?? window.innerHeight))
    stage.style.setProperty('--viewer-stage-height', `${visibleHeight}px`)
    const displayScale = embedded ? Math.max(0.01, demoDisplayScaleRef?.current ?? 1) : 1
    // Embedded: real backing scale × displayScale (HomeDemo caps at 2); the web cap would double-cap and upscale.
    const dprBasis = embedded ? deviceImageDpr(window.devicePixelRatio) : reportedDpr()
    // Vertical frames stage against the small-viewport height, never the
    // live one: the probe inside the stage carries the same svh-and-arrows
    // arithmetic the frame CSS caps by, so a browser-chrome slide mid-scroll
    // cannot re-stage the photographs out from under the gesture. The stage
    // window itself stays dynamic — only content geometry is stabilized.
    const probedHeight = !embedded && modeRef.current === 'vertical' ? svhProbeRef.current?.clientHeight ?? 0 : 0
    const measured = { width: stage.clientWidth, height: probedHeight > 0 ? probedHeight : stage.clientHeight, dpr: dprBasis * displayScale }
    // Observers may repeat the same box after a decoded image commits. That
    // is not an orientation change and must not cancel an active glide.
    const previous = stageMeasurementsRef.current
    if (previous.width === measured.width && previous.height === measured.height && previous.dpr === measured.dpr) return
    stageMeasurementsRef.current = measured
    setStageSize((previous) => previous.width === measured.width && previous.height === measured.height && previous.dpr === measured.dpr ? previous : measured)
    boundsDirtyRef.current = true
    if (modeRef.current === 'strip' && !spreadActiveRef.current) {
      const anchor = pendingEntryRef.current ?? indexRef.current
      settleTo(-imageStart(anchor), true)
    }
  }

  // The native shell's handle on the stage.
  //
  // The Viewer keeps sole ownership of the index: the handle asks it to
  // move, it never sets it. `instant` matches what Home and End already
  // do, so a jump lands without the single-image mode's slide.
  //
  // The handle is refreshed on every render so it always holds the
  // current `goTo` — it closes over the mode and the index, and a stale
  // closure would move from the wrong place. It is not cleared between
  // renders: a shell may call it at any moment, and a gap in which the
  // handle is null is a command that goes nowhere. Only unmounting
  // clears it.
  useEffect(() => {
    if (!navigationRef) return
    navigationRef.current = {
      goTo: (nextIndex: number) => goTo(nextIndex, true),
    }
  })
  useEffect(() => () => {
    if (navigationRef) navigationRef.current = null
  }, [])

  useEffect(() => {
    if (!embedded || !demoRef) return
    demoRef.current = {
      enter: () => new Promise<void>((resolve) => {
        const curtain = curtainElement()
        if (!curtain || curtain.hidden) { resolve(); return }
        const dismiss = dismissCurtainRef.current
        if (dismiss) dismiss(resolve)
        else resolve()
      }),
      advance: () => new Promise<'photo' | 'end'>((resolve) => advanceStripByViewport(1, resolve)),
      rewind: () => new Promise<void>((resolve) => rewind(resolve)),
      setPaused: (paused) => {
        demoPausedRef.current = paused
        const gallery = stageRef.current?.parentElement
        for (const animation of gallery?.getAnimations({ subtree: true }) ?? []) {
          const target = (animation.effect as KeyframeEffect | null)?.target
          // A paused remount must not freeze a newly decoded photograph at opacity 0.
          if (paused && target instanceof HTMLImageElement && target.classList.contains('frame-img')) animation.finish()
          else if (paused) animation.pause()
          else animation.play()
        }
      },
      measure: applyStageMetrics,
      showChrome: () => chromeActionsRef.current.show(),
    }
  })
  useEffect(() => () => {
    if (demoRef) demoRef.current = null
  }, [])

  // Enter-at-frame: instant and pre-paint, so the curtain dissolves onto the
  // tapped photograph rather than the strip travelling to it in view.
  const entryFrameRef = useRef<number | null>(initialIndex > 0 ? clamp(initialIndex, 0, images.length - 1) : null)
  // While the entry is the active destination, a late decode or stage-metric
  // change re-docks that frame. A frame-count heuristic retired too early and
  // let a slow decode drift a nonzero initialIndex / ?photo= entry.
  const pendingEntryRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (entryFrameRef.current === null) return
    const target = entryFrameRef.current
    entryFrameRef.current = null
    pendingEntryRef.current = target
    goTo(target, true)
    return () => { pendingEntryRef.current = null }
  }, [])

  useLayoutEffect(() => {
    applyStageMetrics()
  }, [])

  useEffect(() => {
    const stageElement = stageRef.current
    const onResize = () => {
      if (viewportFrameRef.current !== null) cancelAnimationFrame(viewportFrameRef.current)
      viewportFrameRef.current = requestAnimationFrame(() => {
        viewportFrameRef.current = null
        applyStageMetrics()
      })
    }
    const visualViewport = window.visualViewport
    const stageObserver = stageElement && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null
    if (stageElement) stageObserver?.observe(stageElement)
    onResize()
    if (!embedded) {
      window.addEventListener('resize', onResize)
      window.addEventListener('orientationchange', onResize)
      visualViewport?.addEventListener('resize', onResize)
      visualViewport?.addEventListener('scroll', onResize)
    }
    return () => {
      stageObserver?.disconnect()
      if (!embedded) {
        window.removeEventListener('resize', onResize)
        window.removeEventListener('orientationchange', onResize)
        visualViewport?.removeEventListener('resize', onResize)
        visualViewport?.removeEventListener('scroll', onResize)
      }
      if (viewportFrameRef.current !== null) cancelAnimationFrame(viewportFrameRef.current)
    }
  }, [embedded])

  useEffect(() => {
    boundsDirtyRef.current = true
    if (modeRef.current !== 'strip' || spreadActiveRef.current) return
    const frame = requestAnimationFrame(() => {
      const anchor = pendingEntryRef.current ?? indexRef.current
      settleTo(-imageStart(anchor), true, pendingEntryRef.current === null)
    })
    return () => cancelAnimationFrame(frame)
  }, [stageSize, spreadActive])

  // A canvas switch restages every strip frame — the 10px image margin
  // appears or disappears — but nothing else notices: bounds and the
  // docked transform are both stale, leaving the strip parked past the
  // new end with Rewind out of reach. Mirror the stage-size re-dock:
  // hold the endcard when it was docked, otherwise re-anchor the current
  // photograph. Bounds are dirtied even mid-gesture so the gesture's own
  // settle clamps against the new margin; only the re-dock itself waits
  // for rest. The first run is mount — the stage-size effect covers it.
  const marginRedockInitRef = useRef(false)
  // Set when the canvas margin changes mid-glide: the in-flight settle
  // finishes at the pre-switch destination, so a re-dock is owed for
  // when motion ends. Any new settleTo supersedes it.
  const marginRedockPendingRef = useRef(false)
  useEffect(() => {
    if (!marginRedockInitRef.current) {
      marginRedockInitRef.current = true
      return
    }
    // Read the pre-change bounds before dirtying: wasAtEnd means "docked
    // on the card at the OLD end", measured against the bounds the
    // transform was last settled with.
    const wasAtEnd = endcapRevealedRef.current
      && -currentXRef.current >= boundsRef.current.max - 1
    boundsDirtyRef.current = true
    if (modeRef.current !== 'strip' || spreadActiveRef.current || draggingRef.current) return
    if (momentumRef.current !== null) {
      marginRedockPendingRef.current = true
      return
    }
    const frame = requestAnimationFrame(() => {
      if (wasAtEnd) {
        settleTo(-getBounds().max, true)
        return
      }
      const anchor = pendingEntryRef.current ?? indexRef.current
      settleTo(-imageStart(anchor), true, pendingEntryRef.current === null)
    })
    return () => cancelAnimationFrame(frame)
  }, [imageMarginPx])

  useEffect(() => () => {
    cancelPositionReport()
  }, [])

  useLayoutEffect(() => {
    if (embedded) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && anyModalOpenRef.current) {
        // A consumed Escape (overlay stack, dialog, or the editor putting
        // a held photograph back) must not also close the picker.
        if (event.defaultPrevented) return
        // Focus outside the dialog skips its onKeyDown, so the editor's
        // first claim on Escape routes through here too.
        if (pickerActionsRef.current?.onKey(event)) return
        event.preventDefault()
        requestCloseModals()
        return
      }
      if (isTypingTarget(event.target as HTMLElement | null)) return
      if (event.key === 'Tab') {
        if (!suspendedRef.current && !anyModalOpenRef.current) chromeActionsRef.current.tab(event)
        return
      }
      if (suspendedRef.current || anyModalOpenRef.current || !document.body.classList.contains('gallery-entered')) return
      // The overlay stack marks the Escape it consumed — the same keydown
      // must not fall through and also tuck the bars away.
      if (event.defaultPrevented) return
      // A modifier alone, or a key handled inside the chrome or the rest
      // bubble, is interaction — not a cue to hide the bars. Navigation
      // keys still fall through: arrows must reach the strip even while
      // focus sits on a control.
      if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') return
      // Combos belong to the browser — Alt+Left is history-back, not a
      // strip move — so they neither hide the chrome nor navigate.
      if (event.altKey || event.ctrlKey || event.metaKey) return
      // The video Play/Mute cluster counts as chrome too — a key pressed on
      // it is control interaction, not a cue to hide what is being pressed.
      const inChrome = (event.target as HTMLElement | null)?.closest?.('[data-chrome-top], [data-chrome-bottom], .m-chrome-skip, [data-video-controls]')
      if (!inChrome) chromeActionsRef.current.hide()
      if (event.key === 'ArrowRight') { event.preventDefault(); advanceStripByViewport(1) }
      if (event.key === 'ArrowLeft') { event.preventDefault(); advanceStripByViewport(-1) }
      if (event.key === 'Home') { event.preventDefault(); goTo(0, true) }
      if (event.key === 'End') { event.preventDefault(); goTo(images.length - 1, true) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // modalOpen/infoOpen deliberately absent: hono/jsx removes the old
    // listener at commit and re-arms it in a later async flush, so every
    // modal transition would unplug the handler for a few frames. The
    // gate reads anyModalOpenRef (written at event time) instead.
  }, [index, effectiveMode, images.length, embedded])

  useEffect(() => {
    if (embedded) return
    const onKey = (event: KeyboardEvent) => {
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.defaultPrevented) return
      if (isTypingTarget(event.target as HTMLElement | null)) return
      const actions = gridActionsRef.current
      if (gridOpenRef.current) {
        // Edit mode claims its keys first; unconsumed arrows fall through
        // to the same selection stepping as browse.
        if (pickerActionsRef.current?.onKey(event)) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') { event.preventDefault(); actions.stepGridSel(event.key); return }
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); actions.commitGridSel(); return }
      }
      if (event.key === 'Escape' && gridOpenRef.current) { event.preventDefault(); actions.requestCloseModals(); return }
      if (event.key !== 'g' && event.key !== 'G') return
      if (suspendedRef.current || !document.body.classList.contains('gallery-entered')) return
      event.preventDefault()
      if (gridOpenRef.current) actions.requestCloseModals()
      else if (!anyModalOpenRef.current) actions.openGrid()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [embedded])

  // `?edit=1` is an opening intent, not an address — the owner lands
  // inside the picker's Edit mode and the param goes away so a reload
  // lands on the plain gallery.
  useEffect(() => {
    if (!initialEdit) return
    openGrid()
    beginEdit()
    const url = new URL(window.location.href)
    url.searchParams.delete('edit')
    rewriteGalleryHistory(window, 'replace', null, `${url.pathname}${url.search}${url.hash}`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!gridOpen) return
    setGridSel(indexRef.current)
    const openedFrom = document.activeElement as HTMLElement
    previousFocusRef.current = openedFrom
    const frame = requestAnimationFrame(() => {
      const container = filmstripFrameRef.current
      const active = gridModalRef.current?.querySelector<HTMLElement>('[data-grid-active]')
      if (container && active) container.scrollTop = active.offsetTop + active.offsetHeight / 2 - container.clientHeight / 2
      active?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [gridOpen])

  // The host picker mounts outside this tree, so gridOpen never tracks it.
  // When it opens without going through activate() (a keyboard 'g'), its
  // semantic origin is still the position control — record that so the
  // restore effect below lands on the right capsule.
  useEffect(() => {
    if (nativePickerOpen && onChromeFocus) {
      nativeInvokerRef.current ??= 'position'
      pendingNativeFocus ??= 'position'
    }
  }, [nativePickerOpen, onChromeFocus])

  useEffect(() => {
    if (gridOpen || modalOpen || infoOpen || shortcutsOpen || nativePickerOpen) return
    const nativeControl = nativeInvokerRef.current
      ?? pendingNativeFocus
      ?? (onChromeFocus && previousFocusRef.current === positionPillRef.current && previousFocusRef.current ? 'position' : null)
    if (nativeControl && onChromeFocus) {
      nativeInvokerRef.current = null
      pendingNativeFocus = null
      previousFocusRef.current = null
      showChrome()
      requestAnimationFrame(() => onChromeFocus(nativeControl))
      return
    }
    if (previousFocusRef.current) {
      const target = previousFocusRef.current
      previousFocusRef.current = null
      // A chrome pill is inert while the bars hide — reveal them long
      // enough for the focus restore to land, then the 3s window tucks
      // them away again (hideChrome returns the focus to the stage).
      if (target.closest?.('[data-chrome-top], [data-chrome-bottom]')) {
        setChromeVisible(true)
        scheduleChromeHide()
      }
      focusRestored(target)
    }
  }, [gridOpen, modalOpen, infoOpen, shortcutsOpen, nativePickerOpen])

  useEffect(() => {
    if (!gridOpen) return
    magnifierRef.current?.deactivate()
    setMagnifierActive(false)
  }, [gridOpen])

  const startFilmstripPan = (event: PointerEvent) => {
    const frame = filmstripFrameRef.current
    if (!frame) return
    filmstripPanRef.current = { pointerId: event.pointerId, y: event.clientY, scrollTop: frame.scrollTop }
    scrollTopAtDownRef.current = frame.scrollTop
    gridSuppressClickRef.current = false
  }
  const moveFilmstripPan = (event: PointerEvent) => {
    const pan = filmstripPanRef.current
    const frame = filmstripFrameRef.current
    if (!pan || !frame || pan.pointerId !== event.pointerId) return
    frame.scrollTop = pan.scrollTop - (event.clientY - pan.y)
    if (Math.abs(frame.scrollTop - scrollTopAtDownRef.current) > 6) {
      gridSuppressClickRef.current = true
      if (!frame.hasPointerCapture(event.pointerId)) frame.setPointerCapture(event.pointerId)
    }
  }
  const endFilmstripPan = (event: PointerEvent) => {
    const frame = filmstripFrameRef.current
    if (!filmstripPanRef.current || filmstripPanRef.current.pointerId !== event.pointerId) return
    if (frame?.hasPointerCapture(event.pointerId)) frame.releasePointerCapture(event.pointerId)
    filmstripPanRef.current = null
  }
  const wheelFilmstrip = (event: WheelEvent) => {
    const frame = filmstripFrameRef.current
    if (!frame) return
    event.preventDefault()
    const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX
    const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frame.clientWidth : 1
    frame.scrollTop += delta * factor
  }
  const selectFilmstripImage = (imageIndex: number) => {
    if (gridSuppressClickRef.current) { gridSuppressClickRef.current = false; return }
    if (gridCloseTimerRef.current) return
    setGridSel(imageIndex)
    setGridClosing(true)
    gridCloseTimerRef.current = setTimeout(() => {
      gridCloseTimerRef.current = null
      // Return focus to the selector trigger rather than wherever the
      // gallery happened to focus last (e.g. the next-arrow auto-focused
      // by the curtain dismiss), so a stray Enter after commit re-opens
      // the selector instead of stepping the strip.
      previousFocusRef.current = positionPillRef.current
      closeModals()
      goTo(imageIndex)
    }, 180)
  }
  // Selection follows the pink box (data-grid-active), never DOM focus —
  // arrows work whether or not a thumbnail has had time to take focus.
  const gridItems = () => [...(gridModalRef.current?.querySelectorAll<HTMLButtonElement>('[data-grid-item]') ?? [])]
  const stepGridSel = (key: string) => {
    const items = gridItems()
    if (!items.length) return
    const current = Math.max(0, items.findIndex((el) => el.hasAttribute('data-grid-active')))
    const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1 : (current + (key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1) + items.length) % items.length
    setGridSel(next)
    items[next]?.focus()
    items[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  const commitGridSel = () => {
    const sel = gridItems().findIndex((el) => el.hasAttribute('data-grid-active'))
    if (sel >= 0) selectFilmstripImage(sel)
  }
  // The window key handler subscribes once and reaches these through a ref —
  // deps like [gridOpen] would unplug it for a few frames on every open/close
  // (hono/jsx re-arms passive effects asynchronously) and swallow a fast G.
  const gridActionsRef = useRef({ openGrid, closeModals, requestCloseModals, stepGridSel, commitGridSel })
  gridActionsRef.current = { openGrid, closeModals, requestCloseModals, stepGridSel, commitGridSel }

  const tabToChrome = (event: KeyboardEvent) => {
    if (onChromeFocus && document.body.classList.contains('gallery-entered')) {
      // The chrome handoff belongs at the end of the stage's own tab
      // order, not on every Tab: an interior Tab keeps the browser's
      // traversal so the stage's own controls — the video cluster, the
      // end card's Rewind — stay keyboard-reachable, and only a forward
      // Tab past the last focusable exits to the native chrome. Focus
      // outside the stage (body after a sheet closes) keeps the old
      // entry handoff; an empty stage has no interior to traverse.
      const stage = stageRef.current
      const active = document.activeElement as HTMLElement | null
      const focusables = stage
        ? [...stage.querySelectorAll<HTMLElement>('button, input, a[href], [tabindex]:not([tabindex="-1"])')].filter((el) => !el.hasAttribute('disabled') && !el.closest('[inert]'))
        : []
      const index = active ? focusables.indexOf(active) : -1
      const insideStage = Boolean(stage && active && stage.contains(active) && active !== stage)
      const atEnd = index >= 0 && index === focusables.length - 1
      if ((!event.shiftKey && (!insideStage || atEnd)) || (event.shiftKey && !insideStage)) {
        event.preventDefault()
        requestShowChrome()
      }
      return
    }
    showChrome()
  }
  const chromeActionsRef = useRef({ show: showChrome, hide: hideChrome, toggle: () => {}, pause: pauseChrome, tab: tabToChrome })
  chromeActionsRef.current = {
    show: showChrome,
    hide: hideChrome,
    toggle: () => { if (chromeVisibleRef.current) hideChrome(); else showChrome() },
    pause: pauseChrome,
    tab: tabToChrome,
  }

  // The `i`/`I` key handler subscribes once and reaches these through a ref —
  // deps like [index] would unplug it for a few frames on every commit
  // (hono/jsx re-arms passive effects asynchronously) and swallow a fast I.
  const infoActionsRef = useRef({ provenance: () => {}, external: () => {} })

  // Lifting the curtain is the first reveal cue. The ref guard matters:
  // hono re-invokes effects on later renders, and every state churn would
  // otherwise restart the auto-hide window and pin the bars open.
  const chromeShownForEntryRef = useRef(false)
  useEffect(() => {
    if (!galleryEntered) { chromeShownForEntryRef.current = false; return }
    if (chromeShownForEntryRef.current) return
    chromeShownForEntryRef.current = true
    showChrome()
  }, [galleryEntered])

  // Magnifier availability is a media-query question, answered on the
  // client only: the server cannot know the pointer type, so the shortcut
  // row and the key binding appear after mount.
  useEffect(() => {
    setMagnifierAvailable(!embedded && magnifierSupported())
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => setReducedMotion(query.matches)
    sync()
    query.addEventListener?.('change', sync)
    return () => query.removeEventListener?.('change', sync)
  }, [embedded])

  // Desktop/mobile, tracked live: resizing across the breakpoint (or
  // dragging the window to another display) must re-apply or release the
  // video size caps rather than leave a stale first-paint decision.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(DESKTOP_VIDEO_QUERY)
    const sync = () => setIsDesktop(query.matches)
    sync()
    query.addEventListener?.('change', sync)
    return () => query.removeEventListener?.('change', sync)
  }, [])

  // Network quality, tracked live: a visitor who walks out of wifi onto a
  // weak cell link should see the clips fall back to their stills rather
  // than stall. The API is absent in Safari and Firefox, where the read
  // is simply undefined and video behaves normally.
  useEffect(() => {
    if (typeof navigator === 'undefined') return
    const source = connectionOf(navigator) as (ConnectionLike & {
      addEventListener?: (type: string, listener: () => void) => void
      removeEventListener?: (type: string, listener: () => void) => void
    }) | undefined
    if (!source) return
    // Copy the live object's fields: it mutates in place, so storing the
    // reference itself would never register as a state change.
    const sync = () => setConnection({
      saveData: source.saveData,
      effectiveType: source.effectiveType,
      downlink: source.downlink,
    })
    sync()
    source.addEventListener?.('change', sync)
    return () => source.removeEventListener?.('change', sync)
  }, [])

  useEffect(() => {
    if (!magnifierAvailable) return
    magnifierRef.current?.destroy()
    const handle = attachMagnifier(stageRef.current)
    magnifierRef.current = handle
    return () => {
      handle?.destroy()
      if (magnifierRef.current === handle) magnifierRef.current = null
    }
  }, [magnifierAvailable])

  // Opening either modal dismisses the lens: a loupe floating over a
  // dialog is both confusing and unreachable.
  useEffect(() => {
    if (!modalOpen && !infoOpen && !gridOpen) return
    magnifierRef.current?.deactivate()
    setMagnifierActive(false)
  }, [modalOpen, infoOpen, gridOpen])

  useEffect(() => () => {
    if (gridCloseTimerRef.current) clearTimeout(gridCloseTimerRef.current)
    magnifierRef.current?.destroy()
    magnifierRef.current = null
  }, [])

  // `M` toggles the lens under exactly the same gates as the nav keys.
  // Esc closes it when no modal is open (a modal's own Esc handler wins).
  useEffect(() => {
    if (!magnifierAvailable) return
    if (magnifierKeyRef.current) window.removeEventListener('keydown', magnifierKeyRef.current)
    const onKey = (event: KeyboardEvent) => {
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      // Never steal a keystroke from a text field.
      if (isTypingTarget(target)) return
      if (event.key === 'Escape') {
        if (anyModalOpenRef.current) return
        if (!magnifierRef.current?.isActive()) return
        event.preventDefault()
        magnifierRef.current.deactivate()
        setMagnifierActive(false)
        return
      }
      if (event.key !== 'm' && event.key !== 'M') return
      if (suspendedRef.current || anyModalOpenRef.current || !document.body.classList.contains('gallery-entered')) return
      event.preventDefault()
      const handle = magnifierRef.current
      if (!handle) return
      if (handle.isActive()) { handle.deactivate(); setMagnifierActive(false) }
      else { handle.activate(); setMagnifierActive(true) }
    }
    magnifierKeyRef.current = onKey
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (magnifierKeyRef.current === onKey) magnifierKeyRef.current = null
    }
    // Same deliberate omission as the nav handler: re-arming on modal
    // transitions would leave a window where M/Esc presses vanish.
  }, [magnifierAvailable])

  // `?` opens the shortcut sheet — pointer:fine only, under the same gates
  // as the other chrome keys. While any sheet is open the key stays out;
  // the sheet's own row reaches it from inside Settings instead.
  useEffect(() => {
    if (!magnifierAvailable) return
    /** Opens the shortcuts sheet on `?` — the same gates as the nav keys. */
    const onKey = (event: KeyboardEvent) => {
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.defaultPrevented) return
      if (isTypingTarget(event.target as HTMLElement | null)) return
      if (event.key !== '?') return
      if (suspendedRef.current || anyModalOpenRef.current || !document.body.classList.contains('gallery-entered')) return
      event.preventDefault()
      setShortcutsOpen(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [magnifierAvailable])

  // `I` is the magnifier's companion key: the stage keeps no button for it.
  // Same gates as the nav keys — no repeat spam (each press is a new tab),
  // never stolen from a text field, inert behind the curtain or a modal.
  useEffect(() => {
    if (embedded) return
    const onKey = (event: KeyboardEvent) => {
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (isTypingTarget(target)) return
      if (event.key !== 'i' && event.key !== 'I') return
      if (suspendedRef.current || anyModalOpenRef.current || !document.body.classList.contains('gallery-entered')) return
      event.preventDefault()
      // I opens the in-gallery info sheet directly; ⇧I jumps to the
      // standalone C2PA viewer instead (falling back to the sheet for
      // sources it cannot fetch).
      if (event.shiftKey) infoActionsRef.current.external()
      else infoActionsRef.current.provenance()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [embedded])

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (event: WheelEvent) => {
      if (effectiveMode === 'vertical') return
      event.preventDefault()
      // Normalise to pixels before any threshold or travel math: line- and
      // page-mode wheels emit small deltas that would never reach the fold
      // step threshold otherwise.
      const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientWidth : 1
      const rawDelta = Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX
      const delta = rawDelta * factor
      if (spreadActiveRef.current) {
        if (Math.abs(delta) > 8) step(delta > 0 ? 1 : -1)
        return
      }
      if (effectiveMode === 'single') {
        if (Math.abs(rawDelta) > 8) step(rawDelta > 0 ? 1 : -1)
        return
      }
      renderX(currentXRef.current + delta * -1)
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [effectiveMode, index, spreadActive])

  // One by one: the photograph is under the finger for the whole swipe, with
  // its neighbour alongside, and the release only decides where the pair
  // comes to rest. Arrows, keys and the wheel keep the plain slide.
  const stepRef = useRef(step)
  stepRef.current = step
  useEffect(() => {
    const stage = stageRef.current
    if (!stage || effectiveMode !== 'single') return
    type Swipe = { id: number; startX: number; base: number; slop: number; moved: boolean; follow: boolean; samples: { x: number; time: number }[] }
    let swipe: Swipe | null = null
    let settleTimer = 0
    const track = () => trackRef.current
    // Past either end there is nothing to bring in, so the photograph
    // gives a little and no more.
    const give = (travel: number) =>
      (travel > 0 && indexRef.current === 0) || (travel < 0 && indexRef.current === images.length - 1) ? 0.28 : 1
    const resisted = (travel: number) => travel * give(travel)
    const settle = () => {
      const el = track()
      if (!el || !el.hasAttribute('data-drag')) return
      el.setAttribute('data-drag', 'settle')
      // Flush, so the transition starts from where the finger left it.
      void el.offsetWidth
      el.style.setProperty('--single-drag', '0px')
      window.clearTimeout(settleTimer)
      settleTimer = window.setTimeout(() => { if (!swipe && !singleSlideBusyRef.current) clearSingleDrag() }, 280)
    }
    const onPointerDown = (event: PointerEvent) => {
      if (swipe || !event.isPrimary) return
      if (event.pointerType === 'mouse' && event.button !== 0) return
      const target = event.target as HTMLElement
      if (target.closest('button, a[href]')) return
      // A photograph still sliding or springing back can be caught where it is.
      let base = 0
      const el = track()
      const moving = singleSlideCatchableRef.current || el?.getAttribute('data-drag') === 'settle'
      if (el && moving) {
        const current = el.querySelector<HTMLElement>('.viewer-frame[aria-current="true"]')
        if (current) base = new DOMMatrixReadOnly(getComputedStyle(current).transform).m41
        // What is on screen has already been resisted; the drag resists it
        // again, so carry the finger's travel and not the photograph's.
        base /= give(base)
        if (singleSlideCatchableRef.current) finishSlide(singleSlideSeqRef.current)
      }
      window.clearTimeout(settleTimer)
      const follow = !singleSlideBusyRef.current && !singleEndcapRef.current && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
      swipe = { id: event.pointerId, startX: event.clientX, base: follow ? base : 0, slop: 0, moved: base !== 0, follow, samples: [{ x: event.clientX, time: performance.now() }] }
      if (follow && el && base !== 0) {
        el.style.setProperty('--single-drag', `${resisted(base)}px`)
        el.setAttribute('data-drag', 'active')
      }
      stage.setPointerCapture(event.pointerId)
    }
    const onPointerMove = (event: PointerEvent) => {
      if (!swipe || event.pointerId !== swipe.id) return
      const now = performance.now()
      swipe.samples.push({ x: event.clientX, time: now })
      swipe.samples = swipe.samples.filter((sample) => now - sample.time < 100)
      const dx = event.clientX - swipe.startX
      if (!swipe.moved) {
        // A tap wobbles; it is not a swipe until it has travelled.
        if (Math.abs(dx) < 6) return
        swipe.moved = true
        swipe.slop = Math.sign(dx) * 6
      }
      const el = track()
      if (!swipe.follow || !el) return
      el.style.setProperty('--single-drag', `${resisted(swipe.base + dx - swipe.slop)}px`)
      el.setAttribute('data-drag', 'active')
      stage.classList.add('is-dragging')
    }
    const onPointerUp = (event: PointerEvent) => {
      // Only a pointerdown that armed a swipe may step — a pointerup that
      // bubbles up from a button click would otherwise read startX = 0
      // and fire a phantom back-step.
      if (!swipe || event.pointerId !== swipe.id) return
      const ended = swipe
      swipe = null
      stage.releasePointerCapture?.(event.pointerId)
      stage.classList.remove('is-dragging')
      const dx = event.clientX - ended.startX
      // A cancelled gesture is an interruption, not a swipe.
      if (event.type === 'pointercancel') { settle(); return }
      if (!ended.follow) {
        if (Math.abs(dx) > 42) stepRef.current(dx < 0 ? 1 : -1)
        return
      }
      // Something else moved the gallery during the swipe; it owns the slide.
      if (singleSlideBusyRef.current) return
      if (!ended.moved) { settle(); return }
      // Speed at the moment of release: a finger that paused before
      // lifting has none, however fast it travelled to get there.
      const now = performance.now()
      const samples = [...ended.samples, { x: event.clientX, time: now }].filter((sample) => now - sample.time < 100)
      const first = samples[0]
      const last = samples[samples.length - 1]
      const velocity = (last.x - first.x) / Math.max(16, last.time - first.time)
      const travel = ended.base + dx - ended.slop
      // Where the photograph would coast to: a short flick counts as much
      // as a long slow drag.
      const projected = travel + velocity * 180
      const width = stage.clientWidth || 1
      const commits = Math.abs(projected) > Math.min(width * 0.3, 160) && Math.sign(projected) === Math.sign(travel || projected)
      if (!commits) { settle(); return }
      const direction = projected < 0 ? 1 : -1
      const target = indexRef.current + direction
      if (target < 0 || target > images.length - 1) {
        // Off the last photograph is the end card; off the first, nothing.
        settle()
        stepRef.current(direction)
        return
      }
      const el = track()
      if (el) {
        const remaining = Math.max(0, width - Math.abs(travel))
        const duration = clamp(remaining / Math.max(Math.abs(velocity), width / 320), 140, 320)
        el.style.setProperty('--single-from', `${travel}px`)
        el.style.setProperty('--single-duration', `${Math.round(duration)}ms`)
        // Held where it was let go until the next photograph has decoded.
        el.style.setProperty('--single-drag', `${travel}px`)
        el.setAttribute('data-drag', 'held')
      }
      stepRef.current(direction)
      // The step was refused: nothing will run the slide, so let go.
      if (!singleSlideBusyRef.current) settle()
    }
    stage.addEventListener('pointerdown', onPointerDown)
    stage.addEventListener('pointermove', onPointerMove)
    stage.addEventListener('pointerup', onPointerUp)
    stage.addEventListener('pointercancel', onPointerUp)
    return () => {
      stage.removeEventListener('pointerdown', onPointerDown)
      stage.removeEventListener('pointermove', onPointerMove)
      stage.removeEventListener('pointerup', onPointerUp)
      stage.removeEventListener('pointercancel', onPointerUp)
      window.clearTimeout(settleTimer)
      stage.classList.remove('is-dragging')
      clearSingleDrag()
    }
  }, [effectiveMode, images.length])

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || !spreadActive) return
    let startX = 0
    let pointerId: number | null = null
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement
      if (target.closest('button, a[href]')) return
      startX = event.clientX
      pointerId = event.pointerId
      stage.setPointerCapture?.(event.pointerId)
    }
    const onPointerUp = (event: PointerEvent) => {
      if (pointerId !== event.pointerId) return
      pointerId = null
      stage.releasePointerCapture?.(event.pointerId)
      const distance = event.clientX - startX
      if (Math.abs(distance) > 42) step(distance < 0 ? 1 : -1)
    }
    // A canceled gesture is an interruption, not a swipe — release the
    // tracked pointer without stepping the viewer.
    const onPointerCancel = (event: PointerEvent) => {
      if (pointerId !== event.pointerId) return
      pointerId = null
      stage.releasePointerCapture?.(event.pointerId)
    }
    stage.addEventListener('pointerdown', onPointerDown)
    stage.addEventListener('pointerup', onPointerUp)
    stage.addEventListener('pointercancel', onPointerCancel)
    return () => {
      stage.removeEventListener('pointerdown', onPointerDown)
      stage.removeEventListener('pointerup', onPointerUp)
      stage.removeEventListener('pointercancel', onPointerCancel)
    }
  }, [spreadActive, index])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    let tap: { x: number; y: number; t: number; chromeWasVisible: boolean } | null = null
    let lastFine: { x: number; y: number } | null = null
    const onTapDown = (event: PointerEvent) => {
      if (!event.isPrimary) return
      const el = event.target as HTMLElement
      if (el.closest('button, a, video, input, select, textarea, [data-nav-arrow], .viewer-filmstrip, .m-sheet-host')) return
      tap = { x: event.clientX, y: event.clientY, t: performance.now(), chromeWasVisible: chromeVisibleRef.current }
    }
    const onTapUp = (event: PointerEvent) => {
      if (!tap) return
      const held = tap
      tap = null
      if (event.type !== 'pointerup') return
      if (Math.hypot(event.clientX - held.x, event.clientY - held.y) < 6 && performance.now() - held.t < 400) {
        // The tap means flip the chrome from where it was at pointerdown —
        // a show/hide that landed mid-press must not invert the intent.
        if (held.chromeWasVisible) chromeActionsRef.current.hide(); else chromeActionsRef.current.show()
      }
    }
    const onFineMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || event.buttons !== 0) return
      const last = lastFine ?? { x: event.clientX, y: event.clientY }
      lastFine = { x: event.clientX, y: event.clientY }
      if (Math.hypot(event.clientX - last.x, event.clientY - last.y) > 4) chromeActionsRef.current.show()
    }
    const onWheel = () => chromeActionsRef.current.hide()
    stage.addEventListener('pointerdown', onTapDown)
    stage.addEventListener('pointerup', onTapUp)
    stage.addEventListener('pointercancel', onTapUp)
    stage.addEventListener('pointermove', onFineMove, { passive: true })
    stage.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      stage.removeEventListener('pointerdown', onTapDown)
      stage.removeEventListener('pointerup', onTapUp)
      stage.removeEventListener('pointercancel', onTapUp)
      stage.removeEventListener('pointermove', onFineMove)
      stage.removeEventListener('wheel', onWheel)
    }
  }, [])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const beginDrag = (event: PointerEvent) => {
      chromeActionsRef.current.hide()
      stopMomentum()
      draggingRef.current = true
      lastPointerRef.current = { x: event.clientX, y: event.clientY }
      dragTargetXRef.current = currentXRef.current
      dragSamplesRef.current = [{ x: 0, time: performance.now() }]
      stage.setPointerCapture(event.pointerId)
      stage.classList.add('is-dragging')
    }
    const onPointerDown = (event: PointerEvent) => {
      const stripTarget = event.target as HTMLElement
      if (effectiveMode !== 'strip' || spreadActiveRef.current || stripTarget.closest('button, a[href]')) return
      beginDrag(event)
    }
    const onPointerMove = (event: PointerEvent) => {
      if (!draggingRef.current) return
      // Vertical thumb scroll counts toward the strip: swipe up slides
      // images right-to-left, swipe down slides them left-to-right.
      const move = event.clientX - lastPointerRef.current.x + event.clientY - lastPointerRef.current.y
      lastPointerRef.current = { x: event.clientX, y: event.clientY }
      dragTargetXRef.current += move
      const now = performance.now()
      const previous = dragSamplesRef.current.at(-1)?.x ?? 0
      dragSamplesRef.current.push({ x: previous + move, time: now })
      dragSamplesRef.current = dragSamplesRef.current.filter((sample) => now - sample.time < 100)
      scheduleDragTarget()
    }
    const onPointerUp = (event: PointerEvent) => {
      if (!draggingRef.current) return
      flushDragTarget()
      draggingRef.current = false
      stage.releasePointerCapture?.(event.pointerId)
      stage.classList.remove('is-dragging')
      if (event.type === 'pointercancel' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
      const samples = dragSamplesRef.current
      const first = samples[0]
      const last = samples.at(-1)
      if (!first || !last) return
      const velocity = (last.x - first.x) / Math.max(16, last.time - first.time)
      const isTouch = event.pointerType === 'touch'
      let velocityPx = clamp(velocity * (isTouch ? 42 : 14), isTouch ? -42 : -18, isTouch ? 42 : 18)
      if (Math.abs(velocityPx) < 0.7) return
      let previousTime = performance.now()
      const glide = (now: number) => {
        const frameScale = clamp((now - previousTime) / (1000 / 60), 0.5, 2)
        previousTime = now
        velocityPx *= Math.pow(isTouch ? 0.9 : 0.8, frameScale)
        const next = renderX(currentXRef.current + velocityPx * frameScale)
        const bounds = getBounds()
        const atEdge = next === 0 || next === -bounds.max
        if (Math.abs(velocityPx) > (isTouch ? 0.18 : 0.25) && !atEdge) momentumRef.current = requestAnimationFrame(glide)
        else momentumRef.current = null
      }
      momentumRef.current = requestAnimationFrame(glide)
    }
    stage.addEventListener('pointerdown', onPointerDown)
    stage.addEventListener('pointermove', onPointerMove)
    stage.addEventListener('pointerup', onPointerUp)
    stage.addEventListener('pointercancel', onPointerUp)
    return () => {
      stage.removeEventListener('pointerdown', onPointerDown)
      stage.removeEventListener('pointermove', onPointerMove)
      stage.removeEventListener('pointerup', onPointerUp)
      stage.removeEventListener('pointercancel', onPointerUp)
      if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current)
      stopMomentum()
    }
  }, [effectiveMode])

  // Spike B (P2-3): on Android the WebView clamps Ultra HDR to SDR, so the
  // settled active photograph is carried by a native ImageView behind a
  // transparent WebView. Android-only and dynamically imported so the web
  // bundle never pulls the plugin in. During a drag or glide the web <img>
  // stays the renderer; the native surface swaps in only once the frame is
  // still, and any plugin error falls back to the web <img>.
  useEffect(() => {
    const stage = stageRef.current
    const platform = (window as unknown as { Capacitor?: { getPlatform(): string } }).Capacitor?.getPlatform?.()
    if (!stage || platform !== 'android' || !galleryEntered || (effectiveMode !== 'strip' && effectiveMode !== 'single' && effectiveMode !== 'vertical')) return
    let cancelled = false
    let frame = 0
    let detach: (() => void) | null = null
    void (async () => {
      const { createHdrStageController, hdrFollow, hdrSheetClip, shouldUseNativeStage } = await import('../../native/lib/hdr-stage')
      const { bearerHeaders } = await import('../../native/lib/api')
      if (cancelled) return
      const controller = createHdrStageController()
      // No gain-map capability: never start the tick loop at all.
      if (!shouldUseNativeStage('android', await controller.capabilities())) return
      if (cancelled) return
      type Box = { x: number; y: number; width: number; height: number }
      const boxOf = (el: Element): Box => {
        const r = el.getBoundingClientRect()
        return { x: r.x, y: r.y, width: r.width, height: r.height }
      }
      let lastKey = ''
      let stableRect = ''
      let stableCount = 0
      let revision = 0
      let pending = false
      // The photograph on the native surface: its web twin, the box it was
      // shown at, and the last position the native layer was sent.
      let shown: { img: HTMLImageElement; box: Box; sent: Box } | null = null
      let retiring = false
      const shell = stage.closest<HTMLElement>('.gallery-shell')
      let clip = ''
      const setClip = (next: string) => {
        if (next === clip || !shell) return
        clip = next
        shell.toggleAttribute('data-hdr-backdrop', !!clip)
        if (clip) shell.style.setProperty('--hdr-sheet-clip', clip)
        else shell.style.removeProperty('--hdr-sheet-clip')
      }
      // Fully opaque frames only: under the end card, or parked behind the
      // current photograph in One by one, a frame is not on show.
      const carried = (el: HTMLImageElement) => {
        const figure = el.closest<HTMLElement>('.viewer-frame')
        return !!figure && getComputedStyle(figure).opacity === '1'
      }
      // The photographs either side: their originals are fetched ahead, at
      // the same time as the page fetches its own copies, so the next step
      // brightens as it lands. Not over a connection that is metered or
      // asked to save data.
      const neighbours = (el: HTMLImageElement) => {
        const connection = (navigator as Navigator & { connection?: { saveData?: boolean; type?: string } }).connection
        if (connection?.saveData || connection?.type === 'cellular') return []
        const figure = el.closest('.viewer-frame')
        return [figure?.nextElementSibling, figure?.previousElementSibling]
          .map((frame) => frame?.querySelector<HTMLImageElement>('img.frame-img'))
          .map((twin) => twin?.currentSrc || twin?.src || '')
          .filter(Boolean)
          .map((src) => new URL(src, window.location.href).href)
      }
      const hide = () => {
        setClip('')
        stableCount = 0
        stableRect = ''
        retiring = false
        if (!pending && !shown) return
        revision++
        pending = false
        shown?.img.removeAttribute('id')
        shown = null
        document.documentElement.classList.remove('hdr-native-active')
        setHdrNativeKey(null)
        void controller.hide(true)
      }
      // Scroll moves the page on the compositor, ahead of script; the
      // native layer would trail it, so there the photograph is given up.
      const canFollow = effectiveMode !== 'vertical'
      const tick = () => {
        if (cancelled) return
        frame = requestAnimationFrame(tick)
        const img = stage.querySelector<HTMLImageElement>('.viewer-frame[aria-current="true"] img.frame-img')
        const moving = momentumRef.current !== null || singleSlideBusyRef.current || draggingRef.current
        if (shown) {
          // One renderer carries the photograph for its whole journey: it
          // keeps its brightness while it moves, and is only swapped for
          // web pixels once it is out of sight or the gallery has come to
          // rest on another photograph.
          // A frame that is fading or faded is no longer the native layer's to carry.
          const now = shown.img.isConnected && carried(shown.img) ? boxOf(shown.img) : null
          const action = hdrFollow(shown.box, shown.sent, now, { width: window.innerWidth, height: window.innerHeight }, canFollow)
          if (action === 'drop' || !now) { hide(); return }
          if (action === 'move') { shown.sent = now; controller.move(now.x, now.y) }
          if (shell) {
            const sheet = shell.querySelector('.m-sheet:not(.m-sheet--entering)')
            setClip(sheet ? hdrSheetClip(now, sheet.getBoundingClientRect()) : '')
          }
          if (img === shown.img || retiring) { stableCount = 0; stableRect = ''; return }
          // Another photograph is now the current one while this is still
          // in view. Once the gallery rests on it, ease this one down to
          // standard range first, so the swap happens where it cannot be seen.
          const resting = img && img.complete && img.naturalWidth > 0 ? Object.values(boxOf(img)).map((n) => n.toFixed(1)).join() : ''
          if (moving || !resting || resting !== stableRect) { stableRect = resting; stableCount = 0; return }
          stableCount += 1
          if (stableCount < 3) return
          retiring = true
          const request = revision
          void controller.dim().then(() => { if (!cancelled && revision === request && retiring) hide() })
          return
        }
        if (momentumRef.current !== null || singleSlideBusyRef.current) { hide(); return }
        if (!img || !img.complete || img.naturalWidth === 0 || !carried(img)) { hide(); return }
        const rect = boxOf(img)
        const key = `${img.currentSrc || img.src}`
        const geometry = Object.values(rect).map((n) => n.toFixed(1)).join()
        if (key !== lastKey) { lastKey = key; hide(); return }
        // A decode in flight is for the box it was asked at.
        if (pending && geometry !== stableRect) { hide(); return }
        // The strip captures even a stationary tap; never promote a frame
        // mid-gesture.
        if (draggingRef.current) return
        if (geometry !== stableRect) { stableRect = geometry; stableCount = 0; return }
        stableCount += 1
        if (stableCount === 3 && !controller.isShowing() && !pending) {
          const url = new URL(img.currentSrc || img.src, window.location.href).href
          const ground = getComputedStyle(stage).getPropertyValue('--gallery-canvas').trim() || '#101010'
          const request = ++revision
          pending = true
          void bearerHeaders().then(async (headers) => {
            if (cancelled || revision !== request) return
            // Asked alongside the show, not after it: the current photograph
            // takes the first download slot and a neighbour the second.
            const showing = controller.show(key, url, rect, headers, ground)
            controller.prepare(neighbours(img), headers)
            const ok = await showing
            if (cancelled || revision !== request) return
            pending = false
            if (ok) {
              shown = { img, box: rect, sent: rect }
              img.id = 'hdr-native-twin'
            }
            document.documentElement.classList.toggle('hdr-native-active', ok)
            setHdrNativeKey(ok ? key : null)
          }).catch(() => { if (!cancelled && revision === request) hide() })
        }
      }
      frame = requestAnimationFrame(tick)
      detach = () => {
        setClip('')
        shown?.img.removeAttribute('id')
        shown = null
        setHdrNativeKey(null)
        void controller.hide()
      }
    })()
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
      document.documentElement.classList.remove('hdr-native-active')
      detach?.()
    }
  }, [galleryEntered, effectiveMode])

  // Vertical mode scrolls natively for touch and wheel; map a mouse or
  // pen drag onto scrollTop so the feed answers a grabbed drag too.
  // Presses that land on a control are left to the control, never
  // turned into a drag.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage || effectiveMode !== 'vertical') return
    let dragging = false
    let lastY = 0
    const beginDrag = (event: PointerEvent) => {
      chromeActionsRef.current.hide()
      dragging = true
      lastY = event.clientY
      stage.setPointerCapture(event.pointerId)
      stage.classList.add('is-dragging')
      event.preventDefault()
    }
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      const target = event.target as HTMLElement
      if (target.closest('button, a[href]')) return
      beginDrag(event)
    }
    const onPointerMove = (event: PointerEvent) => {
      if (!dragging) return
      stage.scrollTop += lastY - event.clientY
      lastY = event.clientY
    }
    const onPointerUp = (event: PointerEvent) => {
      if (!dragging) return
      dragging = false
      stage.releasePointerCapture?.(event.pointerId)
      stage.classList.remove('is-dragging')
    }
    stage.addEventListener('pointerdown', onPointerDown)
    stage.addEventListener('pointermove', onPointerMove)
    stage.addEventListener('pointerup', onPointerUp)
    stage.addEventListener('pointercancel', onPointerUp)
    return () => {
      stage.removeEventListener('pointerdown', onPointerDown)
      stage.removeEventListener('pointermove', onPointerMove)
      stage.removeEventListener('pointerup', onPointerUp)
      stage.removeEventListener('pointercancel', onPointerUp)
    }
  }, [effectiveMode])

  // Escape and the Tab trap live on the dialog element itself — attached
  // at commit — while a render-synced ref lets the always-on window key
  // handler cover keys pressed with focus anywhere (e.g. Escape in the
  // first frames after opening, before a passive effect could attach a
  // document listener).
  const onModalKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') { event.preventDefault(); requestCloseModals(); return }
    if (event.key !== 'Tab') return
    const modal = event.currentTarget as HTMLElement
    const focusable = [...modal.querySelectorAll<HTMLElement>('button, input, a[href], [tabindex]:not([tabindex="-1"])')].filter((element) => !element.hasAttribute('disabled'))
    if (!focusable.length) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
  }

  useEffect(() => {
    if (!modalOpen && !infoOpen) return
    const modal = modalOpen ? modalRef.current : infoModalRef.current
    requestAnimationFrame(() => {
      modal?.querySelector<HTMLElement>('[data-c2pa-panel]')?.scrollIntoView({ block: 'start' })
    })
  }, [modalOpen, infoOpen])

  // Content Credential checks run through a serial queue: one check in
  // flight keyed by image id, the newest queued request supersedes a
  // still-waiting one, and results land in per-id state so a settled
  // check can never surface against another photograph.
  const credentialQueueRef = useRef<ReturnType<typeof createCredentialQueue> | null>(null)
  const imagesRef = useRef(images)
  imagesRef.current = images
  const credentialChecker = async (imageId: string): Promise<CredentialResult> => {
    const image = imagesRef.current.find((item) => item.id === imageId)
    if (!image?.c2pa || isVideoItem(image)) return 'unavailable'
    const [{ createC2pa }, _webComponents] = await Promise.all([
      import('@contentauth/c2pa-web') as Promise<{ createC2pa: (config: { wasmSrc: string }) => Promise<any> }>,
      import('c2pa-wc'),
    ])
    if (!c2paRef.current) c2paRef.current = await createC2pa({ wasmSrc: '/vendor/c2pa_bg.wasm' })
    const response = await fetch(image.src, { cache: 'force-cache' })
    const blob = await response.blob()
    // fromBlob resolves null when the asset carries no C2PA manifest —
    // that is an answer ('none'), not a failed check. A throw still
    // propagates and lands as 'unavailable' in the queue.
    const c2paReader = await c2paRef.current.reader.fromBlob(blob.type, blob)
    if (!c2paReader) return 'none'
    try {
      const store = await c2paReader.manifestStore()
      const hasManifest = Boolean(store && JSON.stringify(store).length > 2)
      if (hasManifest) setCredentialStores((previous) => ({ ...previous, [imageId]: store }))
      return hasManifest ? 'verified' : 'none'
    } finally {
      await c2paReader.free()
    }
  }
  if (!credentialQueueRef.current) credentialQueueRef.current = createCredentialQueue(credentialChecker)

  // Embedded IPTC/XMP reads are lazy and host-supplied: they fire once per
  // photograph the first time its Info sheet opens, never for videos, and
  // a late result can only land under its own image id. Failures and
  // empty results both settle to null — the sheet just shows fewer rows.
  useEffect(() => {
    if (!infoOpen || !readMetadata || !currentImage || isVideoItem(currentImage)) return
    const imageId = currentImage.id
    if (imageId in embeddedExif || embeddedExifPending.current.has(imageId)) return
    embeddedExifPending.current.add(imageId)
    void Promise.resolve()
      .then(() => readMetadata(currentImage))
      .then((result) => setEmbeddedExif((previous) => ({ ...previous, [imageId]: result ?? null })))
      .catch(() => setEmbeddedExif((previous) => ({ ...previous, [imageId]: null })))
      .finally(() => { embeddedExifPending.current.delete(imageId) })
  }, [infoOpen, readMetadata, currentImage?.id])

  const openCredentials = () => {
    if (!currentImage) return
    if (!currentImage.c2pa) {
      setCredentialState((previous) => ({ ...previous, [currentImage.id]: 'unavailable' }))
      return
    }
    const imageId = currentImage.id
    setCredentialState((previous) => ({ ...previous, [imageId]: 'loading' }))
    void credentialQueueRef.current!.enqueue(imageId).then((result) => {
      // A request superseded while still queued resolves 'unavailable'
      // without ever running — its queue status stays idle, and idle
      // must not surface as a failed check.
      const settled = credentialQueueRef.current!.statusOf(imageId)
      setCredentialState((previous) => ({ ...previous, [imageId]: settled === 'idle' ? 'idle' : result }))
    })
  }

  const openImageProvenance = () => {
    openImageInfo()
    // Unset counts as idle: the check fires the first time Info opens on
    // a flagged still, then dedupes while it is loading or settled.
    if (currentImage?.c2pa && !currentIsVideo && (credentialState[currentImage.id] ?? 'idle') === 'idle') openCredentials()
  }

  /** The external viewer fetches the file itself, so only absolute http(s)
   *  sources can travel — data/blob stubs and local files keep the
   *  in-gallery sheet, and so do videos (the viewer speaks stills). */
  const openCurrentImageInfo = () => {
    if (!currentImage) return
    const absolute = new URL(currentImage.src, window.location.href).href
    if (currentIsVideo || !/^https?:/i.test(absolute)) { openImageProvenance(); return }
    window.open(`${C2PA_VIEWER_URL}?uri=${encodeURIComponent(absolute)}`, '_blank', 'noopener')
  }
  infoActionsRef.current = { provenance: openImageProvenance, external: openCurrentImageInfo }

  useEffect(() => {
    if (!chromeRef) return
    chromeRef.current = {
      activate(control) {
        if (suspendedRef.current || anyModalOpenRef.current) return
        if (control === 'library') { onReturnToGalleries?.(); return }
        if (!document.body.classList.contains('gallery-entered')) return
        nativeInvokerRef.current = control
        if (control === 'position') openGrid()
        else if (control === 'settings') openSettings()
        else openImageProvenance()
      },
      setActive(active) {
        nativeChromeActiveRef.current = active
        if (active) clearChromeTimer()
        else {
          scheduleChromeHide()
          curtainChromeIdleRef.current?.()
        }
      },
      focusStage() {
        nativeChromeActiveRef.current = false
        if (anyModalOpenRef.current) return
        stageRef.current?.focus({ preventScroll: true })
        scheduleChromeHide()
      },
    }
  })
  useEffect(() => () => { if (chromeRef) chromeRef.current = null }, [chromeRef])

  // HEIC originals can't render in a browser, so decode them at full
  // resolution via libheif WASM — lazily, only when a frame enters the
  // active window. The 256px JPEG variant shows while decoding.
  // Videos never take the HEIC path: their src is an MP4 proxy URL and
  // their filename is a caption, which could otherwise end in ".heic".
  const isHeic = (image: GalleryMediaItem) => !isVideoItem(image) && isHeicFilename(image.filename)
  const storeHeicSrc = (id: string, url: string) => {
    // A decode finishing after teardown must not retain the blob.
    if (unmountedRef.current) {
      URL.revokeObjectURL(url)
      return
    }
    heicUrlsRef.current.set(id, url)
    setHeicSrc((previous) => ({ ...previous, [id]: url }))
  }

  const decodeHeic = async (image: GalleryMediaItem) => {
    if (heicPendingRef.current.has(image.id)) return
    heicPendingRef.current.add(image.id)
    try {
      // heicObjectUrl owns the fetch + ftyp sniff + canvas encode; null
      // means the bytes never arrived, so the browser keeps the proxy URL
      // (Safari renders HEIC natively; elsewhere the preview shows).
      storeHeicSrc(image.id, (await heicObjectUrl(image.src)) ?? image.src)
    } finally {
      // Clear pending so a pruned entry can decode again on re-entry.
      heicPendingRef.current.delete(image.id)
    }
  }

  // Vertical mode stacks every frame in document flow, so index windows
  // mean nothing there — track the real viewport with an observer and keep
  // only what intersects (with a viewport of preload margin) plus a small
  // MRU tail of recently visible frames.
  useEffect(() => {
    if (effectiveMode !== 'vertical' || typeof IntersectionObserver === 'undefined') return
    const track = trackRef.current
    if (!track) return
    const visible = new Set<number>()
    const observer = new IntersectionObserver((entries) => {
      let changed = false
      for (const entry of entries) {
        const frameIndex = Number((entry.target as HTMLElement).dataset.index ?? 0) - 1
        if (frameIndex < 0) continue
        if (entry.isIntersecting) {
          if (!visible.has(frameIndex)) { visible.add(frameIndex); changed = true }
        } else if (visible.delete(frameIndex)) changed = true
      }
      if (!changed) return
      const tail = verticalMruRef.current.filter((i) => !visible.has(i))
      verticalMruRef.current = [...visible, ...tail].slice(0, visible.size + VERTICAL_RETAIN)
      setVerticalActive(new Set(verticalMruRef.current))
    }, { rootMargin: '100% 0px' })
    track.querySelectorAll<HTMLElement>('[data-index]').forEach((frame) => observer.observe(frame))
    return () => {
      observer.disconnect()
      verticalMruRef.current = []
      setVerticalActive(new Set())
    }
  }, [effectiveMode, images])

  // Strip's decoded window slides with `index`; a bounded MRU tail of
  // frames that just left it stays mounted so quick pans back don't
  // re-mount and re-fetch. Bounded so eager media and decoded HEIC blobs
  // still get released once truly out of play.
  useEffect(() => {
    if (effectiveMode !== 'strip') {
      stripMruRef.current = []
      return
    }
    const base = new Set<number>()
    for (let i = Math.max(0, index - STRIP_BACK); i <= Math.min(images.length - 1, index + STRIP_AHEAD); i += 1) base.add(i)
    const tail = stripMruRef.current.filter((i) => !base.has(i))
    stripMruRef.current = [...base, ...tail].slice(0, base.size + STRIP_RETAIN)
    setStripActive(new Set(stripMruRef.current))
  }, [index, effectiveMode, images.length])

  /**
   * Which frames may own a media element. `isFrameActive` is a window
   * (plus retention, in strip mode) — too wide for video, which would
   * mount a `<video>` per retained frame. A video mounts on the current
   * slide and its immediate neighbours, so stepping onto one finds a clip
   * that is ALREADY running rather than one that starts on arrival. On a
   * poor connection nothing mounts and the poster is the whole frame.
   */
  const isVideoSlideActive = (imageIndex: number) =>
    videoMountsFor({
      imageIndex,
      index,
      frameActive: isFrameActive(imageIndex),
      galleryEntered,
      blocked: modalOpen || infoOpen || gridOpen,
      connection,
    })

  const isFrameActive = (imageIndex: number) => {
    if (effectiveMode === 'vertical') {
      return typeof IntersectionObserver === 'undefined'
        ? Math.abs(imageIndex - index) <= 3
        : verticalActive.has(imageIndex)
    }
    if (spreadActive) return imageIndex >= currentSpread.start && imageIndex < currentSpread.end
    return effectiveMode === 'strip' ? stripActive.has(imageIndex) : imageIndex === index
  }

  useEffect(() => {
    const keep = new Set<string>()
    // The photograph sliding out stays decoded until it has left; dropped
    // at the start, it would turn back into its preview in full view.
    const leaving = effectiveMode === 'single' && singleSlide ? images[singleSlide.from] : undefined
    if (leaving) keep.add(leaving.id)
    images.forEach((image, imageIndex) => {
      if (!isFrameActive(imageIndex)) return
      keep.add(image.id)
      // Encrypted entries hold an empty src until the resolver materializes
      // bytes, and a vaulted lease holds the placeholder — either way
      // decoding early fetches something that is not the photograph and
      // caches it as this frame's "decoded" image permanently.
      if (isHeic(image) && image.src && image.src !== image.placeholder && !heicSrc[image.id]) void decodeHeic(image)
    })
    // Decoded blobs are megabytes each — drop entries that leave the
    // window and revoke their object URLs.
    setHeicSrc((previous) => {
      const entries = Object.entries(previous)
      if (entries.every(([id]) => keep.has(id))) return previous
      const next: Record<string, string> = {}
      for (const [id, url] of entries) {
        if (keep.has(id)) next[id] = url
        else {
          heicUrlsRef.current.delete(id)
          URL.revokeObjectURL(url)
        }
      }
      return next
    })
  }, [index, effectiveMode, images, heicSrc, verticalActive, stripActive, singleSlide])

  useEffect(() => () => {
    unmountedRef.current = true
    cancelCompletionPoll()
    cancelVerticalRewind()
    for (const url of heicUrlsRef.current.values()) URL.revokeObjectURL(url)
    heicUrlsRef.current.clear()
  }, [])

  // The watchdog's job: a mounted image that still hasn't decoded well
  // after it should have arrived is stalled or broken — re-request it
  // rather than leaving a blank frame. Two bounds keep it honest:
  // MAX_ATTEMPTS per image, and never while bytes are still moving
  // (Resource Timing exposes an in-flight fetch — a slow original is a
  // download, not a stall). data:/blob: bytes are final — nothing to
  // re-fetch — and lazy images are skipped until the browser asks.
  useEffect(() => {
    if (!galleryEntered) return
    const STALL_MS = 9000
    const MAX_ATTEMPTS = 2
    const tick = () => {
      const track = trackRef.current
      if (!track || navigator.onLine === false) return
      const now = performance.now()
      track.querySelectorAll<HTMLImageElement>('img.frame-img, img.frame-ph').forEach((img) => {
        if (img.loading === 'lazy') return
        if (img.complete && img.naturalWidth > 0) {
          watchdogSeenRef.current.delete(img)
          return
        }
        const seen = watchdogSeenRef.current.get(img)
        if (seen === undefined) {
          watchdogSeenRef.current.set(img, now)
          return
        }
        if (now - seen < STALL_MS) return
        const href = img.currentSrc || img.src
        const entries = performance.getEntriesByName(href) as PerformanceResourceTiming[]
        const latest = entries[entries.length - 1]
        if (latest && latest.responseStart > 0 && latest.responseEnd === 0) return
        const id = img.closest<HTMLElement>('.viewer-frame')?.dataset.imageId
        const src = img.getAttribute('src') ?? ''
        const retryable = /^https?:\/\//i.test(src) || src.startsWith('/')
        const attempts = id ? (watchdogAttemptsRef.current[id] ?? 0) : MAX_ATTEMPTS
        if (!id || !retryable || attempts >= MAX_ATTEMPTS) {
          // Park it — a permanently dead image shouldn't re-arm forever.
          watchdogSeenRef.current.set(img, Number.POSITIVE_INFINITY)
          return
        }
        watchdogAttemptsRef.current[id] = attempts + 1
        watchdogSeenRef.current.delete(img)
        // Re-request imperatively: a bumped prop would route through the
        // vnode diff, but the stash can point at a detached node after
        // remounts — the live element is what needs the new fetch.
        const clean = src.replace(/([?&])mreload=\d+&?/, '$1').replace(/[?&]$/, '')
        img.src = `${clean}${clean.includes('?') ? '&' : '?'}mreload=${attempts + 1}`
      })
    }
    const interval = window.setInterval(tick, 2500)
    return () => window.clearInterval(interval)
  }, [galleryEntered])

  useEffect(() => {
    if (!currentImage || credentialState[currentImage.id] !== 'verified') return
    const summary = document.querySelector('cai-manifest-summary') as HTMLElement & { manifestStore?: unknown } | null
    if (summary && credentialStores[currentImage.id]) summary.manifestStore = credentialStores[currentImage.id]
  }, [credentialState, credentialStores, currentImage?.id])

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await fullscreenRootRef.current?.requestFullscreen()
    } catch {
      // Some mobile browsers intentionally do not allow element fullscreen.
    }
  }

  // Suspending freezes the session in place: modals close, keyboard is
  // gated by suspendedRef, pointer/wheel input dies with the inert root,
  // and the active video pauses — nothing about index, offset or decode
  // state is touched, so un-suspending resumes the identical frame.
  // Suspension freezes the session in place: modals close, keyboard is
  // gated by suspendedRef, pointer/wheel input dies with the inert root,
  // and VideoSlide treats suspended as an autoplay-disallowed input —
  // nothing about index, offset or decode state is touched, so
  // un-suspending resumes the identical frame.
  useEffect(() => {
    if (!suspended) return
    requestCloseModals()
    clearChromeTimer()
    setChromeVisible(false)
  }, [suspended])

  // Report settled media positions, never intermediate drag offsets or the end card.
  useEffect(() => {
    const image = images[index]
    if (image && onPositionChange) onPositionChange({ imageId: image.id, index })
  }, [index])

  const spreadStartIndex = currentSpread.start
  const spreadFrames = images.slice(currentSpread.start, currentSpread.end).map((image) => {
    const src = isHeic(image) ? heicSrc[image.id] ?? image.variants?.[0]?.src ?? image.placeholder : image.src
    const measured = spreadDims[image.id]
    const dimensions = measured?.src === src ? measured : image
    return { ...image, width: dimensions.width, height: dimensions.height, src }
  })
  const spreadActiveIndex = Math.max(0, index - spreadStartIndex)
  const flatSpreadWidth = stageSize.width || foldLayout?.viewport.width || 0
  const flatSpreadHeight = stageSize.height || foldLayout?.viewport.height || 0
  const railLeft = verticalControlRegion
    ? verticalControlRegion.x + verticalControlRegion.width - 60
    : flatSpreadWidth - 60
  const spreadCanvas = (region: FoldSegment) => {
    const besideRail = !verticalControlRegion || (region.y < verticalControlRegion.y + verticalControlRegion.height && region.y + region.height > verticalControlRegion.y)
    return insetSpreadRegion({
      ...region,
      width: besideRail ? Math.max(0, Math.min(region.x + region.width, railLeft) - region.x) : region.width,
    })
  }
  const flatCanvas = spreadCanvas({ x: 0, y: 0, width: flatSpreadWidth, height: flatSpreadHeight })
  const spreadRenderSegments = foldLayout?.mode === 'diptych' && foldLayout.segments.length === 2
    ? foldLayout.segments.slice(0, spreadFrames.length).map(spreadCanvas)
    : spreadFrames[0] && isVideoItem(spreadFrames[0])
      ? [flatCanvas]
      : flatSpreadSegments(spreadFrames, flatCanvas, stageSize.dpr)

  // Suspension must make the WHOLE viewer subtree unreachable — the pill,
  // arrows, bubble and modals render outside the stage, so inerting only
  // the stage would leave them keyboard- and reader-reachable behind the
  // details layer. The wrapper is display:contents so layout and sibling
  // selectors are unchanged.
  return (
    <div style="display:contents" inert={suspended || undefined} aria-hidden={suspended ? 'true' : undefined}>
      <div ref={fullscreenRootRef} class="viewer-fullscreen-root">
        {/* The approved photographic field sits inside the isolated stage,
            behind the moving track, and stays put as photographs travel. */}
        <div
          ref={stageRef}
          class={`viewer-stage mode-${effectiveMode} bg-${background}${arrowsVisible ? ' has-arrow-bar' : ''}${chromeVisible && !suspended ? ' chrome-on' : ''}`}
          data-stage
          aria-label={`${slug} photograph viewer`}
          tabIndex={-1}
        >
          {/* A single decorative layer beneath the gallery content. Inside
              the stage's isolated stacking context at z-index 0, it shows
              through only the transparent gaps between tiles and the
              exposed canvas — never over photographs or UI. */}
          {embedded ? null : <SeededDoodleBackground enabled={background !== 'none'} />}
          <div ref={svhProbeRef} class="viewer-svh-probe" aria-hidden="true" />
          {spreadActive && foldRenderer ? foldRenderer({
            frames: spreadFrames,
            activeIndex: spreadActiveIndex,
            segments: spreadRenderSegments,
            dpr: stageSize.dpr,
            onImageLoad: (id, src, width, height) => setSpreadDims((previous) => {
              const current = previous[id]
              return current?.src === src && current.width === width && current.height === height
                ? previous : { ...previous, [id]: { src, width, height } }
            }),
            renderVideo: (video, { width, height, active }) => isVideoSlideActive(index) && video.src ? (
              <VideoSlide
                item={video}
                isActive={active}
                soundOn={soundOn}
                initiallyPaused={pausedVideosRef.current.has(video.id)}
                onExplicitPause={(paused) => { if (paused) pausedVideosRef.current.add(video.id); else pausedVideosRef.current.delete(video.id) }}
                prefersReducedMotion={reducedMotion}
                suspended={suspended}
                onToggleSound={setSoundOn}
                boxStyle={{ width: `${width}px`, height: `${height}px` }}
                onActivity={pauseChrome}
                onIdle={scheduleChromeHide}
              />
            ) : (
              <img
                src={video.poster.src}
                alt={video.alt}
                width={video.width}
                height={video.height}
                style={{ width: `${width}px`, height: `${height}px`, objectFit: 'contain' }}
                decoding="async"
              />
            ),
          }) : <div
            ref={trackRef}
            data-slide={effectiveMode === 'single' && singleSlide ? singleSlide.to > singleSlide.from ? 'forward' : 'back' : undefined}
            onAnimationEnd={(event) => {
              if (singleSlide && event.animationName === 'single-arrive' && (event.target as HTMLElement).classList.contains('viewer-frame--entering')) {
                finishSlide(singleSlideSeqRef.current)
              }
            }}
            class={`viewer-track ${effectiveMode === 'vertical' ? 'viewer-track--vertical' : ''} ${effectiveMode === 'single' ? 'viewer-track--single' : ''}`}
            data-track
            data-demo-strip={embedded ? '' : undefined}
          >
            {images.map((image, imageIndex) => {
              const isActive = isFrameActive(imageIndex)
              // Single mode also keeps the outgoing frame's media mounted
              // through the whole slide, and pre-mounts the immediate
              // neighbours so a step starts from decoded pixels, not a fetch.
              const mountsMedia = isActive || (effectiveMode === 'single' && (imageIndex === singleSlide?.from || Math.abs(imageIndex - index) <= 1))
              const healed = healedDims[image.id]
              const frameW = healed?.w ?? image.width
              const frameH = healed?.h ?? image.height
              const isPortrait = frameH > frameW
              const video = isVideoItem(image) ? image : null
              const staged = video ? null : imageStageSize({
                mode: effectiveMode === 'spread' ? 'single' : effectiveMode,
                naturalWidthPx: frameW,
                naturalHeightPx: frameH,
                stageWidthCssPx: stagingWidth,
                stageHeightCssPx: stagingHeight,
                dpr: stageSize.dpr,
                trustDeviceDpr: deviceReportedDpr,
              })
              // Desktop restrains video: 70% of stage height in the strip,
              // 60% of stage width in vertical scroll. `capped: false` means
              // the rule does not apply (mobile, single mode, unmeasured
              // stage) and the frame keeps its previous full-bleed sizing.
              const stagedVideo = video ? videoStageSize({
                mode: effectiveMode === 'spread' ? 'single' : effectiveMode,
                naturalWidthPx: frameW,
                naturalHeightPx: frameH,
                stageWidthCssPx: stagingWidth,
                stageHeightCssPx: stagingHeight,
                isDesktop,
              }) : null
              const stagedStyle = staged && staged.width > 0 && staged.height > 0 ? { width: `${staged.width}px`, height: `${staged.height}px` } : undefined
              // A photograph whose own pixels cannot fill the stage is still
              // shown at its honest size — `imageStageSize` decides that from the
              // source's dimensions against this screen's format and density, and
              // nothing here second-guesses it. What the *frame* does with the
              // room left over is a presentation question, and the answer is not
              // a shorter frame: the strip is one continuous canvas, so a short
              // frame punches a hole in the run and the hole reads as a rendering
              // fault rather than as a print hung on a wall. The frame keeps the
              // stage's full height, the photograph stays centred inside it at
              // its honest size, and `.viewer-frame--short` marks the plate so the
              // canvas around it can read as a mount.
              const plateShort = staged !== null && effectiveMode === 'strip' && stagingHeight > 0 && staged.height > 0 && staged.height < stagingHeight - 1
              // A capped video gets an explicit box. Strip frames are laid
              // out edge-to-edge, so the frame keeps full stage height and
              // only the media inside it shrinks — that is what centres the
              // clip vertically instead of leaving it top-aligned above a
              // gap. Vertical frames are full-width rows, so the row height
              // follows the capped media height.
              const cappedVideo = stagedVideo?.capped && stagedVideo.width > 0 && stagedVideo.height > 0 ? stagedVideo : null
              const frameStyle = effectiveMode === 'strip'
                ? cappedVideo
                  ? { width: `${cappedVideo.width}px`, height: stagingHeight > 0 ? `${stagingHeight}px` : '100%' }
                  : staged && staged.width > 0 && staged.height > 0
                    ? { width: `${staged.width}px`, height: `${plateShort ? stagingHeight : staged.height}px` }
                    : video && stagingHeight > 0 && frameW > 0 && frameH > 0
                      ? { width: `${(stagingHeight * frameW) / frameH}px`, aspectRatio: `${frameW} / ${frameH}` }
                      : { aspectRatio: `${frameW} / ${frameH}` }
                : effectiveMode === 'vertical'
                  ? video
                    ? cappedVideo
                      ? { width: '100%', height: `${cappedVideo.height}px` }
                      : undefined
                    : staged && staged.height > 0
                      ? { width: '100%', height: `${staged.height}px` }
                      : { width: '100%', aspectRatio: `${frameW} / ${frameH}` }
                  : undefined
              // The media box inside a capped frame.
              const cappedMediaStyle = cappedVideo ? { width: `${cappedVideo.width}px`, height: `${cappedVideo.height}px` } : undefined
              return (
                <figure
                  class={`viewer-frame ${isPortrait ? 'viewer-frame--portrait' : 'viewer-frame--landscape'} ${effectiveMode === 'single' ? (imageIndex === singleSlide?.from ? 'viewer-frame--leaving' : imageIndex === singleSlide?.to ? 'viewer-frame--entering' : imageIndex === index ? '' : 'viewer-frame--hidden') : ''} ${video ? 'viewer-frame--video' : ''} ${cappedVideo ? 'viewer-frame--video-capped' : ''} ${plateShort ? 'viewer-frame--short' : ''}`}
                  data-image-id={image.id}
                  data-photo-id={embedded ? image.id : undefined}
                  data-index={imageIndex + 1}
                  data-orientation={isPortrait ? 'portrait' : 'landscape'}
                  data-media-type={video ? 'video' : 'image'}
                  aria-current={imageIndex === index ? 'true' : undefined}
                  aria-hidden={effectiveMode === 'single' && imageIndex !== index ? 'true' : undefined}
                  style={frameStyle}
                >
                  {video ? (
                    <>
                      {/* The poster holds the frame's aspect-ratio canvas and
                          stays the accessible still for every frame whose
                          video is not mounted — including neighbours that
                          ARE mounted but silently looping behind the active
                          clip. An active slide whose video is unmounted
                          (reduced motion, slow connection, blocked by a
                          modal) keeps its poster exposed with video.alt so
                          the slide is never left without a name. */}
                      {(() => {
                      // A vaulted clip mounts only once the MP4 is material —
                      // src='' resolves to the page URL and errors before the
                      // resolver lands, so the poster carries the frame until
                      // then.
                      const videoMounted = isVideoSlideActive(imageIndex) && Boolean(video.src)
                      return <>
                      <img
                        class="frame-ph"
                        src={video.poster.src}
                        alt={videoMounted && imageIndex === index ? '' : video.alt}
                        aria-hidden={videoMounted && imageIndex === index ? 'true' : undefined}
                        width={frameW}
                        height={frameH}
                        decoding="async"
                        loading={isActive ? 'eager' : 'lazy'}
                        style={cappedMediaStyle}
                      />
                      {videoMounted ? (
                        <VideoSlide
                          item={video}
                          isActive={imageIndex === index}
                          soundOn={soundOn}
                          initiallyPaused={pausedVideosRef.current.has(video.id)}
                          onExplicitPause={(paused) => { if (paused) pausedVideosRef.current.add(video.id); else pausedVideosRef.current.delete(video.id) }}
                          prefersReducedMotion={reducedMotion}
                          suspended={suspended}
                          onToggleSound={setSoundOn}
                          boxStyle={cappedMediaStyle}
                          onActivity={pauseChrome}
                          onIdle={scheduleChromeHide}
                        />
                      ) : null}
                      </>
                      })()}
                    </>
                  ) : (
                  <>
                  {/* The preview layer occupies the same honest staged box
                      as the full image — the frame-ph 100%/100% CSS would
                      otherwise stretch a small source's thumbnail across the
                      whole frame, painting pixels it does not have. */}
                  <img
                    class="frame-ph"
                    src={image.variants?.[0]?.src || image.placeholder}
                    alt=""
                    aria-hidden="true"
                    width={frameW}
                    height={frameH}
                    style={stagedStyle}
                    decoding="async"
                    loading={isActive ? 'eager' : 'lazy'}
                  />
                  {mountsMedia && (isHeic(image) ? heicSrc[image.id] : image.src) ? (
                    <img
                      class="frame-img"
                      src={isHeic(image) ? heicSrc[image.id] : image.src}
                      data-full-src={image.src}
                      data-active={isActive ? 'true' : undefined}
                      alt={image.alt}
                      width={frameW}
                      height={frameH}
                      style={stagedStyle}
                      decoding="async"
                      loading="eager"
                      onError={(event: Event) => {
                        // A hard failure is already "stuck" — flag it so
                        // the watchdog re-requests on its next pass rather
                        // than waiting out the full stall window.
                        watchdogSeenRef.current.set(event.currentTarget as HTMLImageElement, 0)
                        if (!isHeic(image)) return
                        // The browser couldn't decode the fallback HEIC bytes
                        // either — swap to the JPEG preview so the frame still
                        // shows a full-size image, not just the stretched thumb.
                        const preview = image.variants?.[0]?.src ?? image.placeholder
                        if (preview && heicSrc[image.id] !== preview) storeHeicSrc(image.id, preview)
                      }}
                      onLoad={(event: Event) => {
                        const img = event.currentTarget as HTMLImageElement
                        img.classList.add('is-loaded')
                        // Records can carry guessed dims (4:3 fallback, stale
                        // scans): once the real pixels decode, reshape the
                        // frame so geometry always matches the photograph.
                        if (img.naturalWidth && img.naturalHeight && (img.naturalWidth !== frameW || img.naturalHeight !== frameH)) {
                          const frame = img.closest<HTMLElement>('.viewer-frame')
                          if (frame) {
                            const healed = { w: img.naturalWidth, h: img.naturalHeight }
                            setHealedDims((previous) => previous[image.id]?.w === healed.w && previous[image.id]?.h === healed.h ? previous : { ...previous, [image.id]: healed })
                            if (effectiveMode === 'strip') {
                              const oldWidth = frame.offsetWidth
                              // The strip frame hugs the staged image, so the
                              // heal must land the new dims now — before the
                              // rAF delta measures the track shift.
                              const restaged = imageStageSize({
                                mode: 'strip',
                                naturalWidthPx: img.naturalWidth,
                                naturalHeightPx: img.naturalHeight,
                                stageWidthCssPx: stagingWidth,
                                stageHeightCssPx: stagingHeight,
                                dpr: stageSize.dpr,
                                trustDeviceDpr: deviceReportedDpr,
                              })
                              if (restaged.width > 0) {
                                // The frame keeps the stage's height whenever the
                                // healed source still cannot fill it — see
                                // `plateShort` above. Without this a heal would
                                // shrink the plate back and punch the hole again.
                                const stillShort = stagingHeight > 0 && restaged.height > 0 && restaged.height < stagingHeight - 1
                                frame.style.width = `${restaged.width}px`
                                frame.style.height = `${stillShort ? stagingHeight : restaged.height}px`
                                frame.classList.toggle('viewer-frame--short', stillShort)
                              }
                              // A corrected frame changes track geometry —
                              // drop the cached bounds, then once layout
                              // settles either carry an in-flight nav across
                              // the shift or dock on the frame holding the
                              // stage's left edge.
                              boundsDirtyRef.current = true
                              requestAnimationFrame(() => {
                                // A decode width change is the reflow the entry
                                // anchor follows. Re-dock before any shift-carry
                                // that assumes the heuristic has already retired.
                                if (pendingEntryRef.current !== null) {
                                  settleTo(-imageStart(pendingEntryRef.current), true)
                                  return
                                }
                                const delta = frame.offsetWidth - oldWidth
                                if (delta !== 0 && momentumRef.current !== null && navDestXRef.current !== null && frame.offsetLeft < -navDestXRef.current) {
                                  navDestXRef.current -= delta
                                }
                                // An in-flight navigation chases navDestX
                                // live, so the shift is already absorbed.
                                if (momentumRef.current !== null && navDestXRef.current !== null) return
                                navDestXRef.current = null
                                // The healed frame sat left of the stage
                                // edge — its growth shoved the held pixels
                                // right. Pull the transform back by the same
                                // delta so the strip stays pixel-stable:
                                // no docking, no snap — idle, dragged, or
                                // gliding alike. A frame still ahead of the
                                // edge shifts nothing held.
                                if (delta === 0 || frame.offsetLeft >= -currentXRef.current) return
                                renderX(currentXRef.current - delta)
                                if (draggingRef.current) dragTargetXRef.current -= delta
                              })
                            }
                            frame.classList.toggle('viewer-frame--portrait', img.naturalHeight > img.naturalWidth)
                            frame.classList.toggle('viewer-frame--landscape', img.naturalHeight <= img.naturalWidth)
                          }
                        }
                      }}
                    />
                  ) : null}
                  {/* Any still whose img has no `is-loaded` yet is in flight —
                      provider fetch, decrypt+materialize, or HEIC decode alike.
                      The bar is indeterminate on purpose: no honest endpoint
                      exists to fill toward, so a percentage would lie. The
                      sibling rule retires it the moment pixels arrive. */}
                  {mountsMedia ? <span class="viewer-frame-progress" aria-hidden="true" /> : null}
                  </>
                  )}
                </figure>
              )
            })}
            {/* The end of the strip: a borderless, full-height faux frame
                that slides in behind the last photograph, so reaching the
                end reads as an ending instead of a jarring wrap to the
                start. `inert` until revealed — it sits past the pan bound
                before then, so its links must not take focus or announce. */}
            {effectiveMode === 'strip' ? (
              <div class="viewer-endcap" data-endcard data-demo-endcard={embedded ? '' : undefined} inert={!endcapRevealed} style={foldStripEndcapStyle}>
                <span class="endcap-line">The End.</span>
                <div class="endcap-actions">
                  <button class="endcap-reset" onClick={() => rewind()}>Rewind</button>
                  {makeYourOwnHref ? <a class="endcap-reset endcap-cta" href={makeYourOwnHref}>Make your own</a> : null}
                </div>
              </div>
            ) : null}
            {/* The same card ends the vertical feed — a footer frame in the
                scroll, always revealed, since the feed has no pan bound to
                keep it out of. */}
            {effectiveMode === 'vertical' ? (
              <div class="viewer-endcap viewer-endcap--feed" data-endcard style={foldFeedEndcapStyle}>
                <span class="endcap-line">The End.</span>
                <div class="endcap-actions">
                  <button class="endcap-reset" onClick={() => rewind()}>Rewind</button>
                  {makeYourOwnHref ? <a class="endcap-reset endcap-cta" href={makeYourOwnHref}>Make your own</a> : null}
                </div>
              </div>
            ) : null}
          </div>}
          {/* One-by-one: the same card fades in over the last photograph —
              no pan range exists to hold it, so it mounts as a stage overlay. */}
          {effectiveMode === 'single' || spreadActive ? (
            <div class={`viewer-endcap viewer-endcap--single${singleEndcap ? ' is-open' : ''}`} data-endcard inert={!singleEndcap} style={foldPanelStyle}>
              <span class="endcap-line">The End.</span>
              <div class="endcap-actions">
                <button class="endcap-reset" onClick={() => rewind()}>Rewind</button>
                {makeYourOwnHref ? <a class="endcap-reset endcap-cta" href={makeYourOwnHref}>Make your own</a> : null}
              </div>
            </div>
          ) : null}
          {/* data-magnifier-ignore: the lens mirrors photographs, not the
              page's own controls. The container always renders so the
              sequence bubble keeps its dock when arrows are opted out. */}
          <div class={`stage-arrows ${effectiveMode === 'vertical' ? 'stage-arrows--vertical' : ''} ${verticalSystemBars ? `stage-arrows--system-side stage-arrows--system-${verticalBarEdge}` : ''} ${arrowsVisible ? '' : 'stage-arrows--bare'}`} style={foldArrowStyle} data-magnifier-ignore role="group" aria-label="Image navigation">
            {arrowsVisible ? (
              <>
                <button class="stage-nav-arrow stage-nav-arrow--previous" data-nav-arrow aria-label="Previous photograph" onClick={() => advanceStripByViewport(-1)} disabled={effectiveMode === 'single' && index === 0 && !singleEndcap}>{effectiveMode === 'vertical' ? '↑' : '←'}</button>
                <button class="stage-nav-arrow stage-nav-arrow--next" ref={nextArrowRef} data-nav-arrow aria-label="Next photograph" onClick={() => advanceStripByViewport(1)} disabled={effectiveMode === 'single' && singleEndcap}>{effectiveMode === 'vertical' ? '↓' : '→'}</button>
              </>
            ) : null}
          </div>
        </div>

        {/* The curtain's own Library exit — identical chrome chrome, awake
            while the veil is down and unmounted the moment it lifts. The
            bar stays pointer-transparent; only the pill is clickable. */}
        {!galleryEntered && hasCurtainLibrary ? (
          <header
            class={`m-chrome ${verticalSystemBars ? `m-chrome--side m-chrome--side-${verticalBarEdge}` : 'm-chrome--top'} ${curtainLibraryShown && !suspended ? 'is-visible' : ''}`}
            inert={curtainLibraryShown && !suspended ? undefined : true}
            aria-hidden={curtainLibraryShown && !suspended ? undefined : 'true'}
            style={verticalSystemBars ? verticalChromeStyle : demoFoldTopStyle}
            data-veil-chrome
          >
            {curtainLibraryHref ? (
              <a class="m-chrome-pill" href={curtainLibraryHref} aria-label="Library" title="Library" data-chrome-library onClick={(event) => event.stopPropagation()}>
                {curtainLibraryContents}
              </a>
            ) : (
              <button type="button" class="m-chrome-pill" aria-label="Library" title="Library" data-chrome-library onClick={(event) => { event.stopPropagation(); onReturnToGalleries?.() }}>
                {curtainLibraryContents}
              </button>
            )}
          </header>
        ) : null}

        <ViewerChrome
          visible={chromeVisible && !suspended}
          demo={embedded}
          position={{ index, total: images.length }}
          positionLabel={spreadActive
            ? spreadFrames.length === 1
              ? `${spreadStartIndex + 1} of ${images.length}`
              : `${spreadStartIndex + 1}–${currentSpread.end} of ${images.length}`
            : undefined}
          onReturnToGalleries={onReturnToGalleries}
          libraryHref={viewerRole && viewerRole !== 'visitor' ? libraryHref : undefined}
          onOpenSettings={openSettings}
          onOpenInfo={openImageProvenance}
          onOpenPicker={openGrid}
          pickerAriaLabel={`Photograph ${index + 1} of ${images.length} — open ${displayTitle || slug}`}
          onRequestShow={requestShowChrome}
          onActivity={pauseChrome}
          onIdle={scheduleChromeHide}
          settingsRef={(el) => { displayButtonRef.current = el }}
          positionRef={(el) => { positionPillRef.current = el }}
          verticalBarEdge={verticalBarEdge}
          topAccessory={chromeTopAccessory}
          topStyle={demoFoldTopStyle}
          bottomStyle={demoFoldBottomStyle}
          verticalStyle={verticalChromeStyle}
        />

        {gridOpen ? <>
          <div class={`filmstrip-scrim ${gridClosing ? 'is-closing' : ''}`} aria-hidden="true" onPointerDown={() => { if (pickerActionsRef.current) pickerActionsRef.current.cancel(); else requestCloseModals() }} />
          <div ref={gridModalRef} class={`viewer-filmstrip ${gridClosing ? 'is-closing' : ''}`} style={{ '--picker-item-h': `${pickerItemH}dvh`, ...foldPanelStyle }} role="dialog" aria-modal="true" aria-label={`${displayTitle || slug} photographs`} onKeyDown={(event) => {
            if (pickerActionsRef.current?.onKey(event)) return
            if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
              event.preventDefault()
              stepGridSel(event.key)
              return
            }
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              commitGridSel()
              return
            }
            onModalKeyDown(event)
          }}>
            {pickerEdit && editItems ? (
              <PickerEditor
                slug={slug}
                displayTitle={displayTitle}
                galleryId={galleryId}
                apiBase={apiBase}
                token={authToken}
                items={editItems}
                selIndex={gridSel}
                frameRef={filmstripFrameRef}
                pan={{ onPointerDown: startFilmstripPan, onPointerMove: moveFilmstripPan, onPointerUp: endFilmstripPan, onPointerCancel: endFilmstripPan, onWheel: wheelFilmstrip }}
                suppressClickRef={gridSuppressClickRef}
                actionsRef={pickerActionsRef}
                itemHeight={pickerItemH}
                onItemHeight={setPickerItemH}
                currentPhotoId={() => images[indexRef.current]?.id ?? ''}
                onExit={exitEdit}
                onDone={pickerDoneHref ? () => window.location.assign(pickerDoneHref) : requestCloseModals}
                doneHref={pickerDoneHref}
                onSaved={editStore || onEditSaved ? (photoId) => {
                  // A store-backed save does not reload the page the way the
                  // API flow does — the cached edit list must invalidate or
                  // the next Reorder opens on the pre-save order, unchanged
                  // viewer key notwithstanding. A host with an onEditSaved
                  // continuation takes the callback too — without it the
                  // API path falls through to PickerEditor's own reload,
                  // which inside a shell abandons the mounted viewer. The
                  // plain web keeps that reload fallback, which is also
                  // what closes the picker after Save.
                  setEditItems(null)
                  onEditSaved?.(photoId)
                } : undefined}
                onSaveOrder={editStore?.save}
                beforeGalleryMutation={editStore ? undefined : beforeGalleryMutation}
              />
            ) : (
            <>
            {/* The top bar names the mode; the controls — sizer, mode
                switch, and the mode's own action — live in the bottom
                bar's right side. While the owner summary is still in
                flight the picker's cells stay on screen and the
                description says the mode change is coming. */}
            <div class="viewer-picker-top">
              <div class="viewer-picker-title">
                <strong class="viewer-picker-mode">{pickerEdit ? 'Reorder Photos' : 'Photo Picker'}</strong>
                <p class="viewer-picker-desc">{pickerEdit ? 'Loading the gallery…' : BROWSE_HINT}</p>
              </div>
            </div>
            <div ref={filmstripFrameRef} class="viewer-filmstrip-frame" onPointerDown={startFilmstripPan} onPointerMove={moveFilmstripPan} onPointerUp={endFilmstripPan} onPointerCancel={endFilmstripPan} onWheel={wheelFilmstrip}>
              <PhotoWall class="viewer-filmstrip-track">
                {images.map((image, imageIndex) => {
                  const video = isVideoItem(image)
                  // Items without rendition variants render their own
                  // bytes — the rail's rule; the placeholder box is the
                  // last resort, not the default. Videos never put their
                  // file in an <img>, so they keep the poster/placeholder.
                  const thumb = image.variants?.[0]?.src ?? (!video && image.src ? image.src : image.placeholder)
                  // A HEIC with no rendition at all decodes through
                  // HeicImg's libheif path — an encrypted ref uses the same
                  // component via `media`.
                  const heicNoRendition = !video && !image.media && !image.variants?.length && isHeicFilename(image.filename)
                  return <button
                    type="button"
                    class={`viewer-filmstrip-item ${imageIndex === gridSel ? 'is-active' : ''}`}
                    data-grid-item
                    {...wallTile(image.width, image.height, image.media ? undefined : thumb, video ? undefined : image.src)}
                    data-grid-active={imageIndex === gridSel ? 'true' : undefined}
                    data-image-id={image.id}
                    aria-current={imageIndex === gridSel ? 'true' : undefined}
                    aria-label={`${video ? 'Video' : 'Photograph'} ${imageIndex + 1} of ${images.length}`}
                    onPointerMove={() => {
                      if (filmstripPanRef.current || imageIndex === gridSel) return
                      setGridSel(imageIndex)
                    }}
                    onClick={() => selectFilmstripImage(imageIndex)}
                  >
                    {!video && (image.media || heicNoRendition)
                      ? <HeicImg src={image.src} preview={heicNoRendition ? null : thumb} media={image.media} previewMedia={image.variants?.[0]?.media} encryptedResolver={encryptedResolver} galleryId={galleryId} filename={image.filename} loading="lazy" alt="" draggable={false} onLoad={(event: Event) => (event.currentTarget as HTMLImageElement).classList.add('is-loaded')} />
                      : <img src={thumb} loading="lazy" alt="" draggable={false} onLoad={(event: Event) => (event.currentTarget as HTMLImageElement).classList.add('is-loaded')} />}
                    {video ? <span class="viewer-filmstrip-badge">▶{formatDuration(image.durationSeconds) ? ` ${formatDuration(image.durationSeconds)}` : ''}</span> : null}
                  </button>
                })}
              </PhotoWall>
            </div>
            </>
            )}
            {/* The bottom bar is the same in both modes — the gallery title
                and its media count bottom-left, like the picker's always
                had, with the controls clustered bottom-right. In reorder
                mode the editor renders its own copy of this bar (its
                count covers the working set and its actions differ), so
                the shared one stands down while it is mounted. */}
            {pickerEdit && editItems ? null : (
            <header class="viewer-picker-header">
              <strong>
                <span>{displayTitle || slug}</span>
                <span class="viewer-picker-meta">
                  {pickerEdit && editItems
                    ? formatMediaCount({
                        stills: editItems.filter((item) => !item.video && !item.hidden).length,
                        videos: editItems.filter((item) => item.video && !item.hidden).length,
                        hidden: editItems.filter((item) => item.hidden).length,
                      })
                    : formatMediaCount(mediaCountOf(images))}
                </span>
                {editNote ? <span class="viewer-picker-alert" role="alert">{editNote}</span> : null}
              </strong>
              <div class="viewer-picker-actions">
                <PickerSizer value={pickerItemH} onChange={setPickerItemH} />
                {ownerInline || Boolean(editStore) ? (
                  <PickerEditButton readOnly={ownerGallery?.readOnly} loading={editLoading} onBegin={beginEdit} />
                ) : null}
                <button type="button" class="viewer-picker-end" onClick={pickerDoneHref ? () => window.location.assign(pickerDoneHref) : requestCloseModals} aria-label={`Close ${displayTitle || slug}`}>Close</button>
              </div>
            </header>
            )}
          </div>
        </> : null}

        <div ref={modalRef}>
          <SettingsSheet
            open={modalOpen}
            onClose={requestCloseModals}
            mode={effectiveMode}
            onMode={selectMode}
            spreadAvailable={spreadAvailable}
            autoSpreadInBookPose={bookEnabled}
            onAutoSpreadInBookPose={bookCapable ? (enabled) => {
              setBookChoice({ key: bookIdentity, enabled })
              setManualPose(null)
              if (bookKey && !embedded && persistPreferences) {
                try { localStorage.setItem(bookKey, String(enabled)) } catch { /* Session only. */ }
              }
            } : undefined}
            /* The sheet only ever offers the two surviving pairings; the
               transient SSR/embedded 'none' reads as the default there. */
            background={background === 'none' ? DEFAULT_BACKGROUND : background}
            onBackground={(next) => { setBackground(next); persistViewPrefs({ background: next }) }}
            arrowsOn={arrowsOn}
            onArrows={(on) => { if (effectiveMode === 'vertical') setShowArrowsVertical(on); else setShowArrows(on) }}
            fullscreenAvailable={fullscreenAvailable}
            fullscreenActive={fullscreenActive}
            onFullscreen={() => { void toggleFullscreen() }}
            showShortcuts={magnifierAvailable}
            actions={settingsActions}
            quickPanel={quickPanel}
            galleryPanel={galleryPanel}
            galleryIntro={galleryIntro}
            onOpenShortcuts={() => { setModalOpen(false); setShortcutsOpen(true) }}
            panelStyle={{ ...popoverAnchor, ...foldSheetStyle }}
          />
          <ShortcutsSheet
            open={shortcutsOpen}
            onClose={() => { setShortcutsOpen(false); scheduleChromeHide() }}
            magnifierAvailable={magnifierAvailable}
            magnifierActive={magnifierActive}
          />
        </div>

        <div ref={infoModalRef}>
          <InfoSheet
            open={infoOpen}
            onClose={requestCloseModals}
            index={index}
            total={images.length}
            image={currentImage}
            isVideo={currentIsVideo}
            mimeType={currentVideo?.mimeType}
            durationSeconds={currentVideo?.durationSeconds}
            caption={currentImage?.caption}
            exif={infoExif}
            hdrVerified={!!currentImage && hdrNativeKey !== null && hdrNativeKey === new URL(currentImage.src, typeof window !== 'undefined' ? window.location.href : 'https://manorama.xyz').href}
            credentialState={currentImage ? credentialState[currentImage.id] : undefined}
            credentialStore={currentImage ? credentialStores[currentImage.id] : undefined}
            onRetryCredentials={openCredentials}
            panelStyle={foldSheetStyle}
          />
        </div>
      </div>
    </div>
  )
}
