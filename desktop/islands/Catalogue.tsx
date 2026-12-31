import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'hono/jsx'
import { hasMacosShell, publishAddFolder, publishAddGallery, publishChrome, publishClose, publishNavigation, publishRefresh, shellPost } from '../lib/shell'
import GalleryShell from '../../app/components/GalleryShell'
import Viewer, { type ViewerChromeControl, type ViewerChromeHandle } from '../../app/islands/Viewer'
import EncryptedGallery from '../../app/islands/EncryptedGallery'
import { defaultGallerySettings, type GallerySettings } from '../../app/lib/gallery-settings'
import { announce } from '../../app/lib/announce'
import type { GalleryManifest } from '../../app/lib/imagesource'
import { cardCountSource, formatMediaCount, summaryMediaCount } from '../../app/lib/imagesource'
import { LibraryUnlock } from './LibraryUnlock'
import { blockDesktopOfflineGallery, revokeDesktopOfflineLibrary, unlockDesktopOfflineLibrary, type OfflineUnlockResult } from '../lib/offline-access'
import { inspectDesktopOfflineLaunch, type OfflineLaunchInspection } from '../lib/offline-startup'
import OfflineLibrary from './OfflineLibrary'
import { OfflineEnrollmentSheet } from './OfflineEnrollment'
import { OfflineLibrarySecurity } from './OfflineLibrarySecurity'
import { OfflineLifecycleError, reactivateDesktopOfflineLibrary, syncDesktopOfflineLibrarySession } from '../lib/offline-lifecycle'
import { reconcileDesktopOfflineLibrary, OfflineReconciliationError, type OfflineUpdateNotice } from '../lib/offline-reconciliation'
import { LIBRARY_PREFS_FILE, requireLibraryPrefs, serializeLibraryPrefs, type LibraryPrefs } from '../lib/library-prefs'
import { canUseCameraRoll, GALLERY_READ_ONLY_MESSAGE } from '../../packages/core/account'
import { libraryLayout } from '../../packages/core/library-layout'
import {
  classifyRoot,
  galleryTitleForRoot,
  mergeRescannedItems,
  scanLocalDirectory,
  toGalleryMediaItem,
  type LocalGalleryItem,
  baseName,
} from '../lib/local-scan'
import {
  assertCatalogueMutation,
  deserializeLocalCatalogue,
  newCatalogue,
  probeAllAvailability,
  probeAvailability,
  serializeLocalCatalogue,
  UUID_PATTERN,
  coverItemFor,
  visibleItemsFor,
  type GalleryAvailability,
  type LocalCatalogue,
  type LocalGalleryRecord,
} from '../lib/catalogue'
import {
  buildLocalRecord,
  dedupeDroppedPaths,
  existingRootMap,
  findExistingRecord,
  normalizeRootPath,
  recordForCandidate,
  scanDroppedFolders,
  selectAllSelection,
  toggleSelection,
  type DroppedFolderCandidate,
} from '../lib/folder-drop'
import { buildReferencedRecord, isReferencedRecord, referencedServingItems, referencedServingPath, refreshedReferencedRecord, scanReferenceAvailable } from '../lib/referenced-gallery'
import { graduateReferencedRecord } from '../lib/event-graduation'
import { galleryFolderNameForTitle } from '../../packages/core/event-clustering'
import ReferencedGalleryViewer from '../../app/components/events/ReferencedGalleryViewer'
import { eventClusteringClient, getRawDumpStatus } from '../lib/event-clustering'
import { confirmIndex, ExploreVisionary, tryCameraRoll } from '../../app/components/events/ExploreVisionary'
import { assetUrl, commitDroppedRoots, discardDroppedRoots, isDesktopRuntime, onFolderDrop, pathExists, pickGalleryFolder, readDirEntries, readFileBytes, readFileRange, registerSavedGalleryRoots, revealGalleryRoot, sharePost } from '../lib/tauri'
import { readEmbeddedMetadata } from '../../packages/core/embedded-metadata'
import { invoke } from '@tauri-apps/api/core'
import { applyCatalogueSync, removeDeviceGallery, syncDeviceGalleries } from '../lib/sync'
import { copyText } from '../../app/lib/gallery-share'
import { requireCreationAccess, type AccountProfile, AccountApiError, createAccountGallery, deleteAccount, deleteDeviceGalleryRecord, fetchAccountGalleries, fetchAccountGallery, fetchAccountIdentities, fetchAccountProfile, fetchDeviceGalleries, fetchDevices, forgetDevice, mintLinkHandoff, patchAccountOwnerSlug, probeAccountGallery, refreshAccountGallery, registerDevice, scanGalleryLink, setAccountGalleryHidden, setAccountGalleryPin, setAccountGalleryPositions, setDeviceGalleryHidden, standaloneDeviceGalleries, unlinkAccountIdentity } from '../lib/account'
import { previewSrcFor, sourceLabelFor, LibraryMediaLoader, mimeTypeForItem, coverSourceIdentity } from '../../native/lib/library-media'
import { vaultOfflineCardDetail } from '../lib/offline-card-details'
import { coverEntryId } from '../../native/lib/thumbs'
import { AccountCellImg } from './LibraryCoverCell'
import UpgradeLink from './UpgradeLink'
import { postToXPhotos, type PostToXPhoto } from '../../native/lib/post-to-x'
import { cloudPhotoReader, localPhotoReader, localPostPhotos, type PostPhotoReader } from '../lib/post-to-x'
import PostToX from './PostToX'
import type { GallerySummary } from '../../app/lib/gallery-repository'
import type { DeviceGallery } from '../../packages/core/device-gallery'
import { DEVICE_KIND_NAME, UNKNOWN_DEVICE_LABEL, deviceShortName, findDevice, isDeviceKind, type Device, type DeviceKind } from '../../packages/core/devices'
import { DeviceLegend } from '../../app/components/library/DeviceLegend'
import { DevicePill } from '../../app/components/library/DevicePill'
import { DeviceIndex, ForgetDeviceSheet, OtherDevicesSection } from '../../app/components/library/OtherDevices'
import type { StandaloneDeviceGallery } from '../lib/account'
import { cancelProviderConnect, handleProviderDeepLink } from '../lib/providers/oauth'
import { encryptedProviderForUrl, encryptedSourceFromGalleryHash, galleryHashForSource, isEncryptedSourceUrl, keylessSourceUrl } from '../../packages/core/encrypted-source'
import type { EncryptedMediaResolver } from '../../app/lib/encrypted-resolver'
import { SIGN_IN_PROVIDERS } from '../../app/lib/signin'
import { desktopScreen, showPasteFallback } from '../lib/welcome'
import ShareFlow from './ShareFlow'
import LocalGalleryDetails from './LocalGalleryDetails'
import CameraRoll, { CameraRollFolderAction, LibraryPlaces, type EventViewerOpenChange } from './EventClusters'
import { DropFoldersSheet, DropVeil } from './DropFoldersSheet'
import { Sheet } from '../../app/components/ui/Sheet'
import { LinkIcon, SourceIcon, RefreshIcon, FolderIcon } from '../../app/components/admin-icons'
import { LibraryActions, LibraryRail, LibrarySettingsButton, type LibraryRequest } from './LibraryRail'
import { AddGallerySheet } from '../../app/components/AddGallerySheet'
import OwnerGalleryPanel from '../../app/components/viewer/OwnerGalleryPanel'
import type { PickerEditItem } from '../../app/components/viewer/PickerEditor'
import { HeicImg } from '../../app/components/ui/HeicImg'
import { useMasonry } from '../../app/components/library/useMasonry'
import { CompactCoverImg } from '../../app/components/library/CompactCoverImg'
import { LocalCoverImg } from './LocalCoverImg'
import { SectionChevron } from '../../app/components/library/SectionChevron'
import { configureEncryptedDisplayKeyStore } from '../../app/lib/encrypted-display'
import { desktopKeyStore } from '../lib/key-store'
import { desktopOfflineStore, desktopVaultPersistence, openDesktopEncryptedSession, createDesktopVaultSettings } from '../lib/offline-gallery'
import { desktopVault } from '../lib/vault'
import { libraryScope } from '../../native/lib/vault'
import { localCoverGalleryId, vaultLocalCover } from '../lib/local-covers'
import { readLibraryRecord } from '../../native/lib/library-record'
import { reconcileLibrary } from '../../native/lib/library-acquisition'
import { gridPreviewSrcFor } from '../../native/lib/library-media'
import { runVaultKeyMigration, vaultMigrationStatus } from '../lib/keychain-migration'
import { EncryptedSourceLockedError, EncryptedSourceMismatchError } from '../../native/lib/encrypted-gallery'
import { clearDesktopKeySync, installDesktopKeyVault } from '../lib/key-sync'
import { openGalleryNetworkFirst, offlineGalleryId, OfflineGalleryUnavailableError, type OfflineGallerySummary, type OfflineGridGallery } from '../../native/lib/offline-gallery'
import { applyVaultCap, galleryPolicyKey, loadGalleryStreamOnly, loadVaultCapPreference, loadVaultLoadPolicy, saveGalleryStreamOnly, type GalleryLoadOverride, type VaultLoadPolicy } from '../../native/lib/vault-settings'
import UnlockGallerySheet from '../../native/islands/UnlockGallerySheet'
import { configureKeyCustody, isKeySyncEnrolled, keySyncResetNotice, keyVaultStatus, subscribeGalleryKeys, syncGalleryKeysIfEnrolled, type KeyVaultStatus } from '../../native/lib/key-sync'
import VaultSettings, { formatBytes } from '../../native/islands/VaultSettings'
import { Meter } from '../../app/components/ui/Meter'
import { WebSettings, type AccountIdentityWeb } from '../../app/components/WebSettings'
import { ActionGroup, ActionRow } from '../../app/components/ui/ActionRow'
import { Switch } from '../../app/components/ui/Switch'
import { GALLERY_ROWS } from '../../app/components/GalleryDetailsView'
import { Button } from '../../app/components/ui/Button'
import { friendlySourceError } from '../../app/lib/source-errors'
import type { EncryptedClientSession } from '../../app/lib/encrypted-resolver'
import { applyTheme, readStoredTheme, storeTheme, type Theme } from '../lib/theme'
import { onRefreshCommand } from '../../app/lib/refresh-command'
import { RefreshRing, showRing } from '../../app/components/library/RefreshRing'
import { deviceListingOutcome, sourceCheckDue, sourceCheckDueOnRequest } from '../../app/lib/source-freshness'
import { refreshRequestInit } from '../../app/lib/encrypted-refresh'
import { checkDesktopAppUpdate, updateStillPending, type AppUpdate } from '../lib/app-update'
import {
  beginDesktopSignIn,
  clearSession,
  completeDesktopSignIn,
  getSession,
  installDesktopAuth,
  linkResultFromDeepLink,
  normalizeApiBase,
  storeSession,
  accountServiceReachable,
  checkDesktopAccount,
  matchesExpiredBoundToken,
  offlineSessionProofFromToken,
  proveOfflineSession,
  type AuthProvider,
  type DesktopSession,
} from '../lib/session'

const CATALOGUE_FILE = 'catalogue.json'
const PREFS_FILE = LIBRARY_PREFS_FILE
// The catalogue's device label is the owner's own name for the machine
// (scutil ComputerName → hostname → generic), resolved natively once per
// launch. Two of the owner's Macs stop reading identically.
const FALLBACK_DEVICE_LABEL = 'This Mac'
const resolveDeviceLabel = () => invoke<string>('device_label').then((label) => label || FALLBACK_DEVICE_LABEL).catch(() => FALLBACK_DEVICE_LABEL)
// The generic kind the account records — never the model or the name. The
// shell reports its own platform; a browser preview falls back to Mac, which
// is the only surface this catalogue has ever run on.
const resolveDeviceKind = () => invoke<string>('device_kind')
  .then((kind) => isDeviceKind(kind) ? kind : 'mac')
  .catch(() => 'mac' as DeviceKind)

/** The device indicator that never lies. A registered device wears its pill;
 *  this Mac falls back to its own name while registration is in flight; any
 *  other id is honestly "Another device" rather than a name the server no
 *  longer keeps. */
const DeviceIndicator = ({ id, devices, selfId, selfKind }: {
  id: string | undefined
  devices: readonly Device[]
  selfId: string | undefined
  selfKind: DeviceKind
}) => {
  const device = findDevice(devices, id)
  if (device) return <DevicePill device={device} devices={devices} />
  return (
    <span class="device-pill" data-colour="none">
      {id && id === selfId ? `This ${DEVICE_KIND_NAME[selfKind]}` : UNKNOWN_DEVICE_LABEL}
    </span>
  )
}

const openExternal = (url: string) => {
  // External links leave the app for the system browser via the opener
  // plugin; a plain-browser preview has no IPC, so it degrades to
  // window.open for the same URL.
  if (isDesktopRuntime()) {
    void import('@tauri-apps/plugin-opener').then(({ openUrl }) => openUrl(url))
  } else {
    window.open(url, '_blank', 'noopener')
  }
}

const PRIVACY_URL = 'https://manorama.xyz/privacy'
const AUTHOR_URL = 'https://thecontrarian.in'

/** The footer markup the web and mobile shells use, verbatim, with the click
 *  routed to the system browser: inside the desktop webview a bare external
 *  href would navigate the app itself away from the catalogue. */
const externalAnchor = (url: string) => ({
  href: url,
  target: '_blank',
  rel: 'noopener',
  onClick: (event: MouseEvent) => {
    event.preventDefault()
    openExternal(url)
  },
})

type CardMenu =
  | { kind: 'account'; gallery: GallerySummary }
  | { kind: 'local'; record: LocalGalleryRecord }
  | { kind: 'device'; gallery: DeviceGallery }

/** A Library card mid-drag: which section owns it, where the pointer is,
 *  and the slot the drop would take. `key` is the shared layout slug —
 *  'account:<slug>' or 'local:<recordId>' — the same identity
 *  libraryLayout partitions on. */
type LibraryCardDrag = {
  key: string
  section: 'pinned' | 'local' | 'cloud'
  /** The card's data-gallery-card value — its handle inside the section's ul. */
  ident: string
  label: string
  startX: number
  startY: number
  x: number
  y: number
  active: boolean
  /** Viewport-space drop line, null until the pointer finds a slot. */
  line: { top: number; left: number; width: number } | null
}

/** Where a drop at (x, y) lands inside a section list: the index among
 *  the remaining cards plus the viewport-space line marking the slot.
 *  Reading order decides — a card counts as "after" the pointer when its
 *  centre sits below the pointer's row, or on the pointer's row to its
 *  right — which reads correctly for both the vertical strip list and
 *  the row-ordered masonry grid. */
const cardIdentOf = (item: Element): string | null =>
  (item as HTMLElement).dataset?.galleryCard
    ?? item.querySelector<HTMLElement>('[data-gallery-card]')?.dataset.galleryCard
    ?? null

const insertionSlot = (list: HTMLUListElement, excludeIdent: string, x: number, y: number) => {
  // Direct children only — strip thumbnails nest their own li's inside a
  // card, and the card's data attr sits on the li for compact cards but
  // on the article for strip cards.
  const items = Array.from(list.children).filter((item) => {
    const ident = cardIdentOf(item)
    return ident !== null && ident !== excludeIdent
  })
  let index = items.length
  let target: Element | null = null
  for (let i = 0; i < items.length; i += 1) {
    const rect = items[i]!.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    if (cy > y || (Math.abs(cy - y) <= rect.height / 2 && cx > x)) {
      index = i
      target = items[i]!
      break
    }
  }
  const anchor = target ?? items[items.length - 1]
  if (!anchor) return { index: 0, line: null }
  const rect = anchor.getBoundingClientRect()
  return {
    index,
    line: {
      top: target ? rect.top - 1 : rect.bottom + 1,
      left: rect.left,
      width: rect.width,
    },
  }
}

/* The strip/card helpers the web Library uses — same badges, same temp
 *  wording, so an owner sees one product across the two shells. */
type SummaryImage = GallerySummary['images'][number]
const isLocked = (gallery: { readOnly?: boolean }) => gallery.readOnly === true
const isVideoPreview = (image: SummaryImage) => (image as { type?: string }).type === 'video'
const itemKind = (image: SummaryImage) => isVideoPreview(image) ? 'video' : 'image'
const videoBadge = (image: SummaryImage) => {
  const seconds = isVideoPreview(image) ? (image as { durationSeconds?: number }).durationSeconds : undefined
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '▶'
  const total = Math.round(seconds)
  return `▶ ${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}
const readOnlyFlag = () => <span class="m-note">Read-only</span>
const readOnlyWording = (gallery: GallerySummary) => isLocked(gallery) ? ' · Read-only' : ''
/** Strips overflow horizontally; a vertical wheel gesture pans them so a
 *  mouse/trackpad never strands the rail — same mapping the web uses. */
const stripWheel = (event: WheelEvent) => {
  const frame = event.currentTarget as HTMLDivElement
  const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX
  frame.scrollLeft += delta
  event.preventDefault()
}
/* A transient upstream 5xx otherwise leaves a permanent hole in a remote
   strip — one bounded retry, keyed on the source so a swapped-in src earns
   its own. Same guard the web strip carries. */
const stripImgRetry = (event: Event) => {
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
}

/** An encrypted-manifest item ships dead rendition URLs by design — media
 *  refs are its only route to bytes. Its `remote` must never reach the
 *  loader's fallback fetch: the dead URL resolves to the site shell and
 *  would vault an HTML page as cover bytes. */
const carriesEncryptedRefs = (image: SummaryImage) =>
  Boolean(image.media || image.variants?.[0]?.media)

/** A vaulted entry is handed to <img> only when the item's own filename
 *  names a renderable format — `thumb:` entries hold the materialized
 *  original, and a HEIC one must keep the materialize-then-decode path
 *  instead of being painted as raw bytes. */
const RENDERABLE_VAULT_NAME = /\.(jpe?g|png|webp|avif|gif)$/i

/** The encrypted rendition a cell already paid to decrypt is kept as the
 *  gallery's `cover:` entry — the same bargain `ensureCover` runs for
 *  remote previews, except the bytes are already in hand. Next visit the
 *  probe hits and the materialize — the encrypted cover's only slow step —
 *  never runs. */
const vaultCoverFromResolved = (vaultGalleryId: string, image: SummaryImage, url: string) => {
  // A HEIC-named item's read gate would never take the vault path — a cover
  // entry for it could only sit unused, so the write is skipped too.
  if (!RENDERABLE_VAULT_NAME.test(image.filename ?? '')) return
  const mimeType = mimeTypeForItem({ filename: image.filename ?? '', variants: image.variants })
  void desktopOfflineStore.ensureCoverBytes?.({
    galleryId: vaultGalleryId,
    entryId: coverEntryId(image.id),
    mimeType,
    itemId: image.id,
    identity: coverSourceIdentity(image),
    load: async () => {
      const response = await fetch(url).catch(() => null)
      if (!response?.ok) return null
      return new Uint8Array(await response.arrayBuffer())
    },
  })
}

/** The Gallery Settings sheet's preview strip — the same filmstrip anatomy
 *  the Library card carries, but a window onto the gallery rather than a
 *  scroller: it never scrolls, so only as many cells as the frame can hold
 *  are mounted (plus one spare that covers the edge while decoded ratios
 *  replace the stored ones). */
/** The cells mounted before the frame can be measured — enough to paint
 *  the first strip, then the aspect walk takes over. */
const PREVIEW_FALLBACK_CELLS = 8
/** Past this a refresh has failed, whatever the connection says. */
const REFRESH_TIMEOUT_MS = 20_000

const DetailsPreviewStrip = ({ gallery, galleryUrl, onOpen }: {
  /** The media-bearing shape the strip needs — a GallerySummary supplies
   *  it directly, a local record adapts through `detailsStripGallery`. */
  gallery: Pick<GallerySummary, 'id' | 'slug' | 'title' | 'imageCount' | 'images'>
  galleryUrl: string
  onOpen(imageId: string, index: number): void
}) => {
  const frameRef = useRef<HTMLDivElement>(null)
  const [count, setCount] = useState(() => Math.min(gallery.images.length, PREVIEW_FALLBACK_CELLS))
  // Stored dims are the placeholder's shape — a decoded frame that owns a
  // different ratio shrinks the strip's coverage, so it re-seats the
  // mounted prefix. Ratios that agree keep the existing count.
  const [decodedRatios, setDecodedRatios] = useState<Record<string, readonly [number, number]>>({})
  const title = gallery.title || gallery.slug
  useEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    const update = () => {
      const width = frame.clientWidth
      const height = frame.clientHeight
      if (!width || !height) return
      let used = 0
      let next = 0
      for (const image of gallery.images) {
        const ratio = decodedRatios[image.id]
        used += (height * Math.max(1, ratio?.[0] ?? image.width)) / Math.max(1, ratio?.[1] ?? image.height)
        next += 1
        if (used >= width) break
      }
      setCount((previous) => {
        const filled = Math.min(gallery.images.length, next + 1)
        return previous === filled ? previous : filled
      })
    }
    update()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(frame)
    return () => observer?.disconnect()
  }, [gallery.id, decodedRatios])
  return (
    <div class="admin-gallery-strip-frame" ref={frameRef} aria-label={`${title} images`}>
      <ul class="admin-gallery-strip" aria-label={`${title} photographs`}>
        {gallery.images.slice(0, count).map((image, index) => (
          <li class={`admin-gallery-strip-item${image.hidden ? ' is-hidden' : ''}`} key={image.id} data-image-id={image.id}>
            <a
              href={galleryUrl}
              onClick={(event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); onOpen(image.id, index) }}
              draggable={false}
              aria-label={`${title}, ${image.hidden ? 'hidden ' : ''}${itemKind(image)} ${index + 1} of ${gallery.imageCount}`}
            >
              <HeicImg
                src={image.src || previewSrcFor(image)}
                preview={previewSrcFor(image)}
                media={image.media}
                previewMedia={image.variants?.[0]?.media}
                galleryId={gallery.id}
                filename={image.filename}
                alt=""
                loading="lazy"
                draggable={false}
                style={{ aspectRatio: `${Math.max(1, image.width)} / ${Math.max(1, image.height)}` }}
                onLoad={(event: Event) => {
                  const img = event.currentTarget as HTMLImageElement
                  // Stored dims are the placeholder's shape — the decoded
                  // frame owns the real ratio once it lands.
                  if (img.naturalWidth && img.naturalHeight) {
                    img.style.aspectRatio = `${img.naturalWidth} / ${img.naturalHeight}`
                    if (img.naturalWidth * image.height !== image.width * img.naturalHeight) {
                      setDecodedRatios((previous) => previous[image.id]?.[0] === img.naturalWidth && previous[image.id]?.[1] === img.naturalHeight
                        ? previous
                        : { ...previous, [image.id]: [img.naturalWidth, img.naturalHeight] })
                    }
                  }
                  img.classList.add('is-loaded')
                }}
                onError={stripImgRetry}
              />
              {isVideoPreview(image) ? <span class="admin-strip-badge" aria-hidden="true">{videoBadge(image)}</span> : null}
              {image.hidden
                ? <span class="admin-strip-badge admin-strip-badge--hidden" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/><path d="m4 4 16 16"/></svg></span>
                : null}
            </a>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** A local record projected into the strip's gallery shape. The strip
 *  previews what "Open gallery" shows, so it walks the visible set — the
 *  same items the viewer manifest builds, in the same order, so a tap's
 *  index lands on the same photograph. Hidden items stay out rather than
 *  being badged: they are not in the viewer's manifest at all. */
/** Where a referenced item's serving path can be joined into the local
 *  channel — the macOS shell serves any path inside a granted root, and
 *  the dump is one. Everywhere else the item keeps its scan id, which no
 *  channel resolves: the surface degrades blank rather than asking the
 *  shell for a path its asset scope forbids. Lease-backed covers are the
 *  honest answer there and their own piece of work. */
const referencedLocalPath = (record: LocalGalleryRecord, item: LocalGalleryItem): string =>
  hasMacosShell() ? referencedServingPath(record, item) : item.path

const detailsStripGallery = (record: LocalGalleryRecord): Pick<GallerySummary, 'id' | 'slug' | 'title' | 'imageCount' | 'images'> => ({
  id: record.id,
  slug: record.id,
  title: record.title,
  imageCount: record.itemCount,
  images: visibleItemsFor(record).map((raw) => {
    const item = isReferencedRecord(record) ? { ...raw, path: referencedLocalPath(record, raw) } : raw
    const image = toGalleryMediaItem(item, assetUrl)
    // The summary-preview shape the strip types its items on: the
    // `variants` key must be present even though local items carry none.
    const { id, ref, filename, src, width, height, alt, placeholder } = image
    return { id, ref, filename, src, width, height, alt, placeholder, variants: undefined }
  }),
})

const readCatalogueFile = () => invoke<string | null>('read_private_file', { name: CATALOGUE_FILE })
const writeCatalogueFile = (contents: string) =>
  invoke('write_private_file', { name: CATALOGUE_FILE, contents })
const readPrefsFile = () => invoke<string | null>('read_private_file', { name: PREFS_FILE })
const writePrefsFile = (contents: string) =>
  invoke('write_private_file', { name: PREFS_FILE, contents })

/** The device identity lives apart from the catalogue on purpose: a
 *  catalogue reset or parse failure must not mint a new deviceId — every
 *  synced row would orphan as a foreign mirror that can never show a
 *  thumbnail. Where the shell answers `device_id` (a hardware-anchored id)
 *  it wins outright; `device.json` keeps the resolved id for shells
 *  without the command. */
const DEVICE_FILE = 'device.json'
const readDeviceFile = () => invoke<string | null>('read_private_file', { name: DEVICE_FILE })
const writeDeviceFile = (deviceId: string) =>
  invoke('write_private_file', { name: DEVICE_FILE, contents: JSON.stringify({ deviceId }) })
const parseDeviceIdentity = (raw: string | null): string | null => {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as { deviceId?: unknown }
    return typeof parsed.deviceId === 'string' && UUID_PATTERN.test(parsed.deviceId) ? parsed.deviceId : null
  } catch {
    return null
  }
}

type ViewerState = { galleryId: string; index: number; edit?: boolean }
/** A fetched cloud manifest riding the same Viewer the local records use. */
type AccountViewerState = { manifest: GalleryManifest; settings: GallerySettings; index: number; gallery?: GallerySummary; galleryId?: string; edit?: boolean; encryptedSourceUrl?: string; encryptedResolver?: EncryptedMediaResolver | null }

/** The app's gallery-key custody: an app is not a browser tab, so keys
 *  persist on this Mac (the webview's own storage, never synced) until the
 *  owner removes them. Passed explicitly so the web's session-only rule
 *  stays untouched. */
// The shared display resolver reads the session-scoped web store by
// default; this shell's custody is the durable local one.
configureEncryptedDisplayKeyStore(desktopKeyStore)
configureKeyCustody(desktopKeyStore)
type SyncState = 'idle' | 'syncing' | 'synced' | 'partial' | 'failed'

/** Dimensions learned from decoded thumbs — ephemeral by design, never
 *  persisted or synced. */
type DimsMap = Map<string, { w: number; h: number }>

/** The share sheet's steps, mirrored from ShareFlow so the host can gate
 *  dismissal on upload and settle a pending connect on early dismissal. */
type ShareStep = 'choose' | 'connecting' | 'confirm' | 'uploading' | 'done' | 'error'

/** A newly added folder's card mounts at the foot of the list: bring it into
 *  view the way the web dashboard brings a new gallery in. */
const scrollToGalleryCard = (id: string) => {
  requestAnimationFrame(() => {
    const card = document.querySelector<HTMLElement>(`[data-gallery-card="${id}"]`)
    if (!card) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    card.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' })
  })
}

/**
 * The desktop shell: a catalogue of user-picked folders and memory cards,
 * each referenced in place. No copying, no watching — a manual rescan is
 * the only inventory refresh, and the per-gallery "Share…" sheet is the
 * only path by which bytes leave the device.
 *
 * The surface is the web/iOS admin workbench: the galleries run the page's
 * full width, the account waits in a slide-out pane behind one quiet
 * left-edge tab, and the theme switch lives inside that pane.
 */
type AuthInbox = {
  queued: Array<() => void>
  callbacks?: { signedIn: (s: DesktopSession) => void; error: (s: string) => void; other: (url: string) => void }
}

/** A go-online attempt in flight or failed-transiently: the scope stays
 *  valid until verification itself decides — success or rejection ends it,
 *  an unreachable server offers the way back offline. */
type OfflineTransition = {
  result: OfflineUnlockResult
  status: 'checking' | 'unreachable'
}

/** How long the unlock screen waits for the account before showing the saved
 *  photographs instead. */
const CONNECT_GRACE_MS = 2500

/** The verification outcomes the online surface reports upward. */
type SessionVerificationOutcome = 'checking' | 'verified' | 'rejected' | 'unreachable' | 'connection-failed'

export default function Catalogue({ apiBase }: { apiBase: string }) {
  const [inspection, setInspection] = useState<OfflineLaunchInspection | null>(null)
  const [hasSession, setHasSession] = useState<boolean | null>(null)
  const [onlineChosen, setOnlineChosen] = useState(false)
  // This owner outlives the renderer subtree. Even a delayed effect from a
  // previous account view must see that its particular visit has ended.
  const accountVisit = useRef(new AbortController())
  const [request, setRequest] = useState<LibraryRequest>('sync')
  const [connectionFailed, setConnectionFailed] = useState(false)
  const [quiet, setQuiet] = useState(false)
  const [offlineResult, setOfflineResult] = useState<OfflineUnlockResult | null>(null)
  // Going online suspends rather than destroys the unlocked scope: only a
  // completed verification ends it, so a transient network failure can hand
  // the user back to their offline Library without the password again. The
  // ref mirror lets verification callbacks read the transition without
  // depending on render timing.
  const [offlineTransition, setOfflineTransition] = useState<OfflineTransition | null>(null)
  const offlineTransitionRef = useRef<OfflineTransition | null>(null)
  const updateOfflineTransition = useCallback((next: OfflineTransition | null) => {
    offlineTransitionRef.current = next
    setOfflineTransition(next)
  }, [])
  const offlineAuthorized = useRef(false)
  // Unlocking leads to the full Library by itself. `connect` says the account
  // can be reached; `awaitingNetwork` that the attempt should be repeated
  // when the connection returns.
  const [connect, setConnect] = useState(false)
  const awaitingNetwork = useRef(false)
  // The sign-in the server refused while the saved Library was opening. The
  // refusal is final, so it is acted on, never asked for a second time over a
  // connection that may be gone by then.
  const refusedToken = useRef<string | null>(null)
  const connectRun = useRef(0)
  const [locking, setLocking] = useState(false)
  const lockAccountView = useCallback(() => {
    accountVisit.current.abort()
    // Remove the account UI immediately. Do not let another unlock race the
    // native release of folder grants, event leases and the Camera Roll watch.
    setLocking(true)
    setOnlineChosen(false)
    setConnectionFailed(false)
    publishAddGallery(() => undefined)
    publishAddFolder(() => undefined)
    publishClose(() => undefined)
    void (async () => {
      try {
        await invoke('library_online', { online: false })
        const next = await inspectDesktopOfflineLaunch()
        setInspection(next.kind === 'unenrolled' ? { kind: 'repair' } : next)
        setHasSession(true)
      } catch {
        setInspection({ kind: 'repair' })
      } finally {
        setLocking(false)
      }
    })()
  }, [])
  const inbox = useRef<AuthInbox>({ queued: [] }).current
  useEffect(() => {
    let alive = true
    const stop = installDesktopAuth(normalizeApiBase(apiBase),
      signed => { if (alive) inbox.callbacks?.signedIn(signed) },
      error => { if (alive) inbox.callbacks?.error(error) },
      url => { if (alive) inbox.callbacks?.other(url) },
      deliver => {
        if (!alive) return
        if (inbox.callbacks) deliver()
        else if (inbox.queued.length < 16) inbox.queued.push(deliver)
      }).catch(() => undefined)
    void Promise.all([
      inspectDesktopOfflineLaunch(),
      getSession().then((stored) => stored !== null),
    ]).then(([next, stored]) => {
      if (!alive) return
      setInspection(next)
      setHasSession(stored)
      // Only the first confirmed-unenrolled launch inherits the historical
      // automatic verification path. Recovery later in this run never turns
      // a repair click into silent network use.
      if (next.kind === 'unenrolled') setOnlineChosen(true)
    })
    return () => {
      alive = false
      inbox.queued.length = 0
      void stop.then(unlisten => unlisten?.())
    }
  }, [apiBase])

  const stopConnecting = useCallback(() => {
    connectRun.current += 1
    awaitingNetwork.current = false
    setConnect(false)
  }, [])

  const chooseOnline = useCallback((action: LibraryRequest = 'sync', active: OfflineUnlockResult | null = offlineResult) => {
    if (active && (!offlineAuthorized.current || offlineTransitionRef.current)) return
    stopConnecting()
    accountVisit.current.abort()
    accountVisit.current = new AbortController()
    setRequest(action)
    setConnectionFailed(false)
    if (active) {
      // Suspend, never lock: the scope survives a verification that cannot
      // reach the server. close() releases the open lease and its media —
      // nothing stays decrypted in memory while the online surface is up —
      // while the scope itself remains valid for a possible return.
      active.scope.close()
      active.scope.conceal()
      updateOfflineTransition({ result: active, status: 'checking' })
      setOfflineResult(null)
    }
    setOnlineChosen(true)
  }, [offlineResult, stopConnecting, updateOfflineTransition])

  /** Whether going online now would get an answer: the full Library, or the
   *  sign-in screen when the sign-in has ended. Without a stored sign-in the
   *  owner signed out on purpose and is left with the saved photographs. */
  const canConnect = useCallback(async (): Promise<boolean> => {
    const stored = await getSession()
    if (!stored) return false
    const base = normalizeApiBase(apiBase)
    const material = inspection?.kind === 'enrolled' ? inspection.material : null
    if (await matchesExpiredBoundToken(stored.token, material)) return accountServiceReachable(base)
    const { status } = await checkDesktopAccount(base, stored.token)
    if (status === 'rejected') refusedToken.current = stored.token
    return status !== 'unreachable'
  }, [apiBase, inspection])

  /** Resolves true when the full Library should take over at once. An answer
   *  that comes after the grace period is handed to the saved Library, which
   *  moves on when nothing is open. */
  const tryConnect = useCallback(async (graceMs: number): Promise<boolean> => {
    const run = ++connectRun.current
    // A connection that returns while this is still waiting starts a new try.
    awaitingNetwork.current = true
    let late = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const answer = canConnect().catch(() => false).then((ready) => {
      if (connectRun.current !== run) return false
      awaitingNetwork.current = !ready
      if (ready && late) setConnect(true)
      return ready
    })
    const ready = await Promise.race([
      answer,
      new Promise<boolean>((resolve) => { timer = setTimeout(() => { late = true; resolve(false) }, graceMs) }),
    ])
    clearTimeout(timer)
    return ready
  }, [canConnect])

  const openUnlocked = useCallback(async (result: OfflineUnlockResult) => {
    const ready = await tryConnect(CONNECT_GRACE_MS)
    // The scope may have locked itself while the account was asked.
    if (!offlineAuthorized.current) return
    if (ready) chooseOnline('sync', result)
    else setOfflineResult(result)
  }, [chooseOnline, tryConnect])

  useEffect(() => {
    const retry = () => {
      if (awaitingNetwork.current) void tryConnect(0).then((ready) => { if (ready) setConnect(true) })
    }
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [tryConnect])

  const handleSessionVerification = useCallback((outcome: SessionVerificationOutcome) => {
    const transition = offlineTransitionRef.current
    if (!transition) return
    if (outcome === 'checking') {
      if (transition.status !== 'checking') updateOfflineTransition({ ...transition, status: 'checking' })
      return
    }
    if (outcome === 'connection-failed') {
      accountVisit.current.abort()
      // The server never verified or rejected the account. Keep the same
      // authorised scope, not a sign-in screen, underneath the failed action.
      updateOfflineTransition(null)
      setConnectionFailed(true)
      awaitingNetwork.current = true
      setOnlineChosen(false)
      setOfflineResult(transition.result)
      return
    }
    if (outcome === 'unreachable') {
      updateOfflineTransition({ ...transition, status: 'unreachable' })
      return
    }
    // Verified or rejected: the offline session's reason to exist is decided
    // either way — online access is restored, or the sign-in (and with it
    // the grant, revoked inside the verification path) is gone. lock() fires
    // the scope's onLock, which clears what is left of the transition.
    transition.result.scope.lock()
  }, [updateOfflineTransition])

  const resumeOffline = useCallback(() => {
    const transition = offlineTransitionRef.current
    // Reachable only from the unreachable state, where no verification run
    // is in flight — a retry flips the status back to checking first, which
    // is what keeps a stale outcome from locking a resumed scope.
    if (!transition || transition.status !== 'unreachable') return
    accountVisit.current.abort()
    updateOfflineTransition(null)
    setOnlineChosen(false)
    setOfflineResult(transition.result)
  }, [updateOfflineTransition])

  // The way back from the expired-bound sign-in routing: a suspended scope
  // resumes directly; a cold boot that never unlocked returns to the lock
  // screen, where the still-valid grant opens with its password.
  const returnToSavedOffline = useCallback(() => {
    const transition = offlineTransitionRef.current
    if (transition?.status === 'unreachable') {
      resumeOffline()
      return
    }
    accountVisit.current.abort()
    setOnlineChosen(false)
  }, [resumeOffline])

  const unlockOffline = useCallback(async (password: string) => {
    offlineAuthorized.current = true
    try {
      return await unlockDesktopOfflineLibrary({
        password,
        authorized: () => offlineAuthorized.current,
        onLock: () => {
          offlineAuthorized.current = false
          stopConnecting()
          setConnectionFailed(false)
          setOfflineResult(null)
          updateOfflineTransition(null)
        },
      })
    } catch (error) {
      offlineAuthorized.current = false
      throw error
    }
  }, [stopConnecting, updateOfflineTransition])

  if (locking) return <main class="desktop-shell library-lock-shell"><p role="status">Locking Library…</p></main>
  if (offlineResult) {
    return <div class="library-saved-host" key="saved">
      <OfflineLibrary result={offlineResult} onRequest={chooseOnline} connect={connect} quiet={quiet}
        failedRequest={connectionFailed ? request : null} onQuiet={() => setQuiet(value => !value)} />
    </div>
  }
  if (!onlineChosen) {
    return <LibraryUnlock
      inspection={inspection}
      hasSession={hasSession}
      onOnline={() => chooseOnline()}
      onOffline={openUnlocked}
      onInspection={setInspection}
      unlock={unlockOffline}
    />
  }
  const restricted = inspection?.kind !== 'unenrolled' && inspection?.kind !== 'enrolled'
  // A pending catalogue render can finish while the lock gate mounts. Keep
  // all account DOM under one disposable host so even a late child commit
  // cannot append a gallery beside the password field.
  return <div class="library-account-host" key="account"><OnlineCatalogue
    visit={accountVisit.current.signal}
    onLockLibrary={lockAccountView}
    request={request}
    quiet={quiet}
    onQuiet={() => setQuiet(value => !value)}
    apiBase={apiBase}
    inbox={inbox}
    restricted={restricted}
    offlineInspection={inspection}
    onOfflineInspection={setInspection}
    offlineResume={offlineTransition?.status === 'unreachable' ? { onReturn: resumeOffline } : null}
    onSessionVerification={handleSessionVerification}
    onReturnToOffline={returnToSavedOffline}
    refusedToken={refusedToken}
  /></div>
}

/** Medium date + short time in the user's locale — the same treatment the
 *  unlock gate gives the same fact. */
const offlineEndDate = (seconds: number) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(seconds * 1000))

function OnlineCatalogue({ apiBase, inbox, restricted, offlineInspection, onOfflineInspection, offlineResume, onSessionVerification, onReturnToOffline, request, quiet, onQuiet, onLockLibrary, visit, refusedToken }: {
  visit: AbortSignal
  /** A sign-in the server has already refused during this launch. */
  refusedToken: { current: string | null }
  onLockLibrary: () => void
  request: LibraryRequest
  quiet: boolean
  onQuiet: () => void
  apiBase: string
  inbox: AuthInbox
  restricted: boolean
  offlineInspection: OfflineLaunchInspection | null
  onOfflineInspection: (inspection: OfflineLaunchInspection) => void
  offlineResume: { onReturn(): void } | null
  onSessionVerification: (outcome: SessionVerificationOutcome) => void
  onReturnToOffline: () => void
}) {
  const base = normalizeApiBase(apiBase)
  const [catalogue, setCatalogue] = useState<LocalCatalogue | null>(null)
  const [availability, setAvailability] = useState<Record<string, GalleryAvailability>>({})
  const [viewerState, setViewerState] = useState<ViewerState | null>(null)
  const [accountViewer, setAccountViewer] = useState<AccountViewerState | null>(null)
  const [cameraRollOpen, setCameraRollOpen] = useState(false)
  const cameraRollTriggerRef = useRef<HTMLElement | null>(null)
  const cameraRollActions = useRef<{ rescan(): Promise<void>; chooseFolder(): Promise<void>; createFromSelection?(): void } | null>(null)
  const [rescanBusy, setRescanBusy] = useState(false)
  const [folderBusy, setFolderBusy] = useState(false)
  const closeCameraRoll = () => {
    setCameraRollOpen(false)
    requestAnimationFrame(() => cameraRollTriggerRef.current?.focus())
  }
  const [eventViewerOpen, setEventViewerOpen] = useState(false)
  const eventViewerCloseRef = useRef<(() => void) | null>(null)
  const handleEventViewerOpenChange: EventViewerOpenChange = (open, close) => {
    eventViewerCloseRef.current = open ? close ?? null : null
    setEventViewerOpen(open)
  }
  // The native shell's Gallery menu drives the mounted Viewer through this
  // handle. The Viewer keeps sole ownership of the index — the handle asks it
  // to move, it never sets it. Under Tauri there is no shell, so the handle
  // simply goes unused and the build is unchanged.
  const navigationRef = useRef<{ goTo(index: number): void } | null>(null)
  const chromeRef = useRef<ViewerChromeHandle | null>(null)
  const chromeProps = typeof document !== 'undefined' && document.documentElement.dataset.macosGlass === '1'
    ? { chromeRef, onChromeFocus: (control: ViewerChromeControl) => shellPost({ type: 'focus', control }) }
    : {}
  // Tell the native shell what the shell needs to know: whether a gallery is
  // open, and which photograph it is on. Both calls are no-ops without a
  // shell, so the Tauri build is unaffected.
  useEffect(() => {
    if (visit.aborted) return
    publishNavigation(navigationRef)
    publishChrome(chromeRef)
    // The shell's Gallery menu has a Close Gallery item; the page owns
    // what closing means, so the shell asks the page.
    publishClose(() => {
      if (eventViewerCloseRef.current) { eventViewerCloseRef.current(); return }
      if (accountViewer) { disposeOpenLease(); setAccountViewer(null) }
      setViewerState(null)
    })
    // The native menu's "Add Gallery…" opens the chooser when signed in;
    // "Open Folder…" runs the Library's direct folder flow.
    publishAddGallery(() => {
      if (visit.aborted) return
      if (session) setAddChooserOpen(true)
      else void addFolder()
    })
    publishAddFolder(() => { if (!visit.aborted) void addFolder() })
  })

  useEffect(() => {
    const open = accountViewer !== null || viewerState !== null || eventViewerOpen
    shellPost({ type: 'gallery', open, title: accountViewer?.manifest.title })
  }, [accountViewer, viewerState, eventViewerOpen])

  // Escape leaves the gallery, and only the native shell hears it: the
  // Tauri build has no shell on the other end, so its behaviour is
  // unchanged.
  //
  // The Viewer consumes Escape for its own overlays — the picker, the
  // information sheet — so the message goes out only when nothing else
  // claimed the key. The check waits for the dispatch to finish, because
  // the listener that claims Escape may run after this one.
  useEffect(() => {
    if (!viewerState && !accountViewer) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      queueMicrotask(() => {
        if (event.defaultPrevented) return
        shellPost({ type: 'escape' })
      })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [viewerState, accountViewer])

  // The Library is mounted. The shell needs to know: its own commands drive
  // the page, and a command sent before this would find nothing to drive.
  useEffect(() => { shellPost({ type: 'ready' }) }, [])

  // The encrypted on-device vault: galleries whose bytes already live in the
  // Keychain-locked store, the owner's load policy, and the per-gallery
  // stream-only overrides — the same three surfaces the iOS app carries.
  const [savedGalleries, setSavedGalleries] = useState<OfflineGallerySummary[]>([])
  // Grid entries mint the section's covers from vault thumbnails — object
  // URLs, revoked on the next refresh, never a durable URL to ciphertext.
  const [savedGridGalleries, setSavedGridGalleries] = useState<OfflineGridGallery[]>([])
  const [keyChecked, setKeyChecked] = useState<ReadonlySet<string>>(new Set())
  const [savedThumbs, setSavedThumbs] = useState<ReadonlyMap<string, string>>(new Map())
  const savedThumbsRef = useRef<ReadonlyMap<string, string>>(new Map())
  const [vaultLoadPolicy, setVaultLoadPolicy] = useState<VaultLoadPolicy | null>(null)
  const [streamOnlyPolicies, setStreamOnlyPolicies] = useState<Record<string, GalleryLoadOverride>>({})
  // Live rail tracker: usage + the cap actually enforced, re-polled so a
  // background fill, a purge, or a cap change in Settings shows through.
  const [vaultSpace, setVaultSpace] = useState<{ measuredBytes: number; cap: number | null } | null>(null)
  // The mounted viewer's lease on open results: an offline lease's object
  // URLs must not be revoked while the Viewer reads them, and an online
  // encrypted resolver must outlive the background cache fill.
  const openLeaseRef = useRef<{ dispose?(): void; cacheFill?: Promise<unknown> } | null>(null)
  /** In-flight Keep fills by owner/slug — the OFF path aborts one before
   *  purging so a superseded fetch can never start a cache behind a
   *  stream-only policy. */
  const vaultFillRef = useRef(new Map<string, AbortController>())
  const pendingPurgesRef = useRef(new Map<string, Promise<OfflineGallerySummary[] | undefined>>())
  const vaultOpenAbortRef = useRef<AbortController | null>(null)
  const localGridRef = useRef<HTMLUListElement | null>(null)
  const accountGridRef = useRef<HTMLUListElement | null>(null)
  const savedGridRef = useRef<HTMLUListElement | null>(null)
  const hiddenGridRef = useRef<HTMLUListElement | null>(null)
  useMasonry(localGridRef)
  useMasonry(accountGridRef)
  useMasonry(savedGridRef)
  useMasonry(hiddenGridRef)
  const pinnedListRef = useRef<HTMLUListElement | null>(null)
  // Activation state only — the ghost and drop line are positioned by
  // imperative style writes in the pointermove handler, so a drag never
  // re-renders the island (or re-runs useMasonry's layout pass) per tick.
  const [cardDrag, setCardDrag] = useState<{ label: string; x: number; y: number } | null>(null)
  const dragGhostRef = useRef<HTMLDivElement | null>(null)
  const dropLineRef = useRef<HTMLDivElement | null>(null)
  const dragCandidate = useRef<LibraryCardDrag | null>(null)
  // Set on pointerup after a real drag — the click the release synthesises
  // must not also open the card. Timestamped so a drag abandoned outside
  // the window can't eat a later genuine click.
  const suppressCardClickAt = useRef(0)
  // The window listeners below register once; everything they need from
  // the render scope arrives through this ref, reassigned every render.
  const dragContextRef = useRef<{
    listFor: (section: LibraryCardDrag['section']) => HTMLUListElement | null
    sectionKeys: (section: LibraryCardDrag['section'], list: HTMLUListElement) => string[]
    applyOrder: (section: LibraryCardDrag['section'], keys: string[]) => void
  } | null>(null)
  const [session, setSession] = useState<DesktopSession | null>(null)
  const [sessionVerification, setSessionVerification] = useState<'checking' | 'signed-out' | 'verified' | 'rejected' | 'unreachable'>('checking')
  const [unverifiedSession, setUnverifiedSession] = useState<DesktopSession | null>(null)
  // Set only by the expired-bound-token bypass: the signed-out screen then
  // offers the way back to the still-valid offline Library. Never set by
  // any server answer — a real rejection revokes and offers nothing.
  const [offlineReturnAvailable, setOfflineReturnAvailable] = useState(false)
  // verifyStoredSession deliberately does not depend on the inspection prop
  // — a re-created callback would re-run the launch effect and double the
  // verification — so the bypass reads the current inspection here.
  const offlineInspectionRef = useRef(offlineInspection)
  offlineInspectionRef.current = offlineInspection
  // Resolved once the stored session has been read and, when present, verified
  // — until then "no session" means "still looking", not "signed out".
  const [sessionResolved, setSessionResolved] = useState(false)
  const [accountGalleries, setAccountGalleries] = useState<GallerySummary[] | null>(null)
  const [deviceRows, setDeviceRows] = useState<DeviceGallery[]>([])
  // The account's device list — anonymous ids, kinds, numbers and pill
  // colours. This Mac's own row is the one whose id matches the catalogue.
  const [devices, setDevices] = useState<Device[]>([])
  const [registeredDeviceId, setRegisteredDeviceId] = useState<string | null>(null)
  // What this shell reports it is (Mac, Windows, Linux). Used only for the
  // fallback wording before the device list lands.
  const [deviceKind, setDeviceKind] = useState<DeviceKind>('mac')
  const [galleriesFailed, setGalleriesFailed] = useState(false)
  const [devicesFailed, setDevicesFailed] = useState(false)
  const [slugFailed, setSlugFailed] = useState(false)
  const accountNote = galleriesFailed || devicesFailed ? 'Cloud galleries could not be loaded — this Mac’s catalogue is unaffected.' : null
  const slugNote = slugFailed ? 'Gallery links may open at an older account address — the saved URL name could not be refreshed.' : null
  const serviceStatusNote = [accountNote, slugNote].filter(Boolean).join(' ')
  useEffect(() => {
    if (serviceStatusNote) announce(serviceStatusNote)
  }, [serviceStatusNote])
  const [ownerSlug, setOwnerSlug] = useState<string | null>(null)
  const [authError, setAuthError] = useState<string | null>(null)
  const [notice, setNoticeState] = useState<string | null>(null)
  // Visual toasts are conditional, so they are not reliable live regions.
  // Every transient note goes through the persistent announcer instead; the
  // toast remains the visual copy of the same message.
  const setNotice = useCallback((message: string | null) => {
    setNoticeState(message)
    if (message) announce(message)
  }, [])
  // Per-photograph progress repaints the visual copy only. Announcing every
  // count would flood a screen reader; completion and failure still use
  // setNotice and therefore reach the persistent announcer.
  const setProgressNotice = setNoticeState
  // Toasts retire themselves — a stale confirmation ("…is back in the
  // Library") sitting on screen reads as the result of whatever the user
  // taps next. The derived account/slug warnings are not timed: they stay
  // up until the underlying failure clears on the next refresh.
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 5000)
    return () => clearTimeout(timer)
  }, [notice])
  const [syncState, setSyncState] = useState<SyncState>('idle')
  const [pasteUrl, setPasteUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [shareGalleryId, setShareGalleryId] = useState<string | null>(null)
  const [shareOpen, setShareOpen] = useState(false)
  const [shareUploading, setShareUploading] = useState(false)
  const [shareStep, setShareStep] = useState<ShareStep>('choose')
  const [detailsId, setDetailsId] = useState<string | null>(() => new URLSearchParams(window.location.search).get('details'))
  const [cardMenu, setCardMenu] = useState<CardMenu | null>(null)
  const cardMenuTrigger = useRef<HTMLButtonElement | null>(null)
  // Drag-and-drop folder add — the shell scopes dropped directories into a
  // pending set before the page sees a path; the sheet commits or discards
  // it. `dropVeil` is the hover affordance (the folder count, or null),
  // `dropSheet` the open review, `dropCandidates` the resolved rows.
  const [dropVeil, setDropVeil] = useState<number | null>(null)
  const [dropSheet, setDropSheet] = useState<{ paths: string[] } | null>(null)
  const [dropCandidates, setDropCandidates] = useState<DroppedFolderCandidate[]>([])
  const [dropSelected, setDropSelected] = useState<ReadonlySet<string>>(new Set())
  const [dropCommitting, setDropCommitting] = useState(false)
  // The drop subscription is mount-stable, so everything that can go stale
  // — an open viewer, the account tier, the catalogue still loading — is
  // read through refs at event time, never captured.
  const dropContextRef = useRef({ blocked: false })
  const dropHandlerRef = useRef<(paths: string[], seq?: number) => void>(() => {})
  // A second drop replaces the sheet's contents — and must also retire the
  // first drop's in-flight scan, or its late rows would land on the new
  // sheet. Every drop (and every close) bumps the generation.
  const dropScanRef = useRef(0)
  // The shell's own sequence for the latest drop — echoed back on commit
  // so a stale in-flight commit cannot spend a successor's pending set.
  const dropTokenRef = useRef<number | undefined>(undefined)
  // A drop that lands while the catalogue is still loading is queued, not
  // lost: the shell's pending grants stay open (they expire on their own)
  // and the paths replay through the handler once the Library can act on
  // them. A viewer covering the surface still means ignore-and-discard.
  const pendingDropPaths = useRef<{ paths: string[]; drop?: number } | null>(null)
  // Hidden galleries — namespaced keys ("account:{slug}", "device:{id}",
  // "local:{id}") concealed from the pinned/compact sections into the
  // collapsed "Hidden galleries" section. Device-local display choice,
  // persisted in library-prefs.json; the optional password gates opening
  // that section (off by default). Visionary-only surface.
  const [prefs, setPrefs] = useState<LibraryPrefs>({ version: 1 })
  const [hiddenOpen, setHiddenOpen] = useState(false)
  // Cloud and Local collapse like Hidden does — plain toggles, no password:
  // the Library opens with every section showing.
  const [cloudOpen, setCloudOpen] = useState(true)
  const [localOpen, setLocalOpen] = useState(true)
  // Other devices' galleries open nothing here, so they start folded, as on
  // the phone.
  const [elsewhereOpen, setElsewhereOpen] = useState(false)
  // Only a device the account no longer lists asks from its own heading.
  const [forgetDeviceId, setForgetDeviceId] = useState<string | null>(null)
  const [pinnedOpen, setPinnedOpen] = useState(true)
  // Quiet view: sinks the gallery list's words to a whisper so only the
  // photographs remain. Session-level — a launch always opens with the
  // words on.
  // The card menu's own confirmations and sub-surfaces — the web keeps
  // the same range: pin, share, settings, reorder, source, rescan, remove.
  const [menuRemove, setMenuRemove] = useState(false)
  const [galSettingsSlug, setGalSettingsSlug] = useState<string | null>(null)
  // "Post to X" — the picker's target. The decryption session for an
  // encrypted source is held in the ref so closing the picker can dispose
  // it exactly once.
  const [postToX, setPostToX] = useState<{
    title: string
    url: string
    loadPhotos: () => Promise<PostToXPhoto[]>
    read: PostPhotoReader
    session: EncryptedClientSession | null
  } | null>(null)
  const postSessionRef = useRef<EncryptedClientSession | null>(null)
  // Opening an encrypted picker awaits the custody session — a second
  // launch or a close meanwhile must supersede the in-flight open.
  const postLaunchRef = useRef(0)
  /** Full-link fragments for encrypted galleries this device can share —
   *  keyed by gallery id, same contract as the web's galleryHashes. */
  const [galleryHashes, setGalleryHashes] = useState<Record<string, string>>({})
  const [theme, setTheme] = useState<Theme>(() => readStoredTheme(typeof localStorage === 'undefined' ? null : localStorage))
  // Signed-in gear opens the shared WebSettings — the same groups and
  // options the web dashboard shows, fed by bearer-token API calls.
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [offlineEnrollmentOpen, setOfflineEnrollmentOpen] = useState(false)
  const [offlineEnrollmentMode, setOfflineEnrollmentMode] = useState<'enroll' | 'refresh'>('enroll')
  const [offlineUpdateNotice, setOfflineUpdateNotice] = useState<OfflineUpdateNotice | null>(null)
  // The update offer belongs to exactly one toast — the Keep success that
  // earned it. A later unrelated notice never inherits the action.
  const [offlineUpdateOffer, setOfflineUpdateOffer] = useState<string | null>(null)
  const [reconcileTick, setReconcileTick] = useState(0)
  // Keychain migration is macOS-only: only that shell has the shared
  // access group the migration copies into. `null` means unknown or
  // unavailable — the row stays hidden rather than claiming zero.
  const [migrationRemaining, setMigrationRemaining] = useState<number | null>(null)
  const [migrationBusy, setMigrationBusy] = useState(false)
  const migrationStopRef = useRef(false)
  const migrationRunRef = useRef(0)
  // The account the current session proof was verified for, captured inside
  // session verification. Reconciliation only ever runs while this is known
  // to match the enrolled record's immutable account.
  const verifiedOfflineAccountRef = useRef<string | null>(null)
  const [verifiedOfflineAccount, setVerifiedOfflineAccount] = useState<string | null>(null)
  const [offlineSecurityOpen, setOfflineSecurityOpen] = useState(false)
  const [offlineDisableOpen, setOfflineDisableOpen] = useState(false)
  const [offlineActionBusy, setOfflineActionBusy] = useState(false)
  const offlineRowFocusRef = useRef<HTMLDivElement>(null)
  // The pane's exit is a fade, not a cut — it stays mounted for the
  // length of the animation, then the Library returns in the same commit.
  const [settingsClosing, setSettingsClosing] = useState(false)
  // Quiet view belongs to the Galleries library alone — the Camera Roll
  // mode, the Settings sheet and anything else outside the library never
  // wears the dim. The toggle state persists across those excursions; the
  // effect simply suspends and resumes with the library itself.
  const quietActive = quiet && !cameraRollOpen && !settingsOpen && !settingsClosing
  const settingsCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [ownerSlugDraft, setOwnerSlugDraft] = useState('')
  const [settingsNote, setSettingsNote] = useState<string | null>(null)
  const [identities, setIdentities] = useState<AccountIdentityWeb[] | null>(null)
  const [identityNote, setIdentityNote] = useState<string | null>(null)
  const [deleteConfirm, setDeleteConfirm] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleteNote, setDeleteNote] = useState<string | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const dimsRef = useRef<DimsMap>(new Map())
  // The deep-link sign-in callback is installed once at launch — a ref is
  // the only way it can sync the catalogue as it is THEN, not as it was.
  const catalogueRef = useRef<LocalCatalogue | null>(null)
  const sessionRef = useRef<DesktopSession | null>(null)
  const sessionVerificationRun = useRef(0)
  // The unlock form's sync passphrase reaches the account through this
  // shell's session and keeps its key in the Keychain. Installed during
  // render, not in an effect: effects wait for a frame the shell may not
  // have, and the form must never fall back to the shell's own origin.
  const keyVaultBase = useRef<string | null>(null)
  if (keyVaultBase.current !== base) {
    keyVaultBase.current = base
    installDesktopKeyVault(base, () => sessionRef.current?.token)
  }
  useEffect(() => {
    catalogueRef.current = catalogue
  }, [catalogue])
  useEffect(() => {
    sessionRef.current = session
  }, [session])
  // The shell reports folder drags and drops as events — the webview claims
  // file-URL drags before WebKit can turn them into a navigation. Under
  // Tauri these events never fire and the subscription is inert.
  useLayoutEffect(() => {
    if (visit.aborted) return
    let alive = true
    let unlisten: (() => void) | null = null
    void onFolderDrop({
      onDragEnter: (folders) => {
        if (!alive) return
        if (dropContextRef.current.blocked) { setDropVeil(null); return }
        setDropVeil(folders)
      },
      onDragLeave: () => { if (alive) setDropVeil(null) },
      onDrop: (paths, _files, drop) => {
        if (!alive || visit.aborted) return
        setDropVeil(null)
        dropHandlerRef.current(paths, drop)
      },
    }).then((release) => {
      if (alive) unlisten = release
      else void release()
    })
    return () => { alive = false; void unlisten?.() }
  }, [visit])
  // Catalogue writes serialize through one queue: each task merges onto the
  // catalogue as it stands when the task RUNS, so a slow folder scan or
  // dims backfill can't be overwritten by a snapshot built before it
  // landed. The ref and state move only after the disk write succeeds.
  const catalogueWrites = useRef<Promise<unknown>>(Promise.resolve())
  const enqueueCatalogueWrite = <T,>(task: () => Promise<T>): Promise<T> => {
    const run = catalogueWrites.current.then(task)
    catalogueWrites.current = run.then(() => undefined, () => undefined)
    return run
  }
  const commitCatalogue = async (next: LocalCatalogue, reconcile = false, surfaceWriteError = false): Promise<boolean> => {
    if (!reconcile && catalogueRef.current) assertCatalogueMutation(catalogueRef.current, next)
    try {
      await writeCatalogueFile(serializeLocalCatalogue(next))
    } catch (error) {
      if (surfaceWriteError) throw error
      return false
    }
    catalogueRef.current = next
    setCatalogue(next)
    return true
  }
  // Account state gates Camera Roll, not Local viewing. Sync carries the
  // reversible read-only flag onto each local catalogue record.
  const [accountProfile, setAccountProfile] = useState<AccountProfile | null>(null)
  const [accountRevision, setAccountRevision] = useState(0)
  /** Answers the refresh the owner asked for, while one is running. */
  const settleRefresh = useRef<((ok: boolean) => void) | null>(null)
  const checkSourcesNow = useRef(false)
  const refreshRingRef = useRef<HTMLElement | null>(null)
  const activationGeneration = useRef(0)
  const previousSyncState = useRef<SyncState>('idle')
  useEffect(() => {
    const refresh = () => { if (document.visibilityState !== 'hidden') setAccountRevision((revision) => revision + 1) }
    document.addEventListener('visibilitychange', refresh)
    return () => document.removeEventListener('visibilitychange', refresh)
  }, [])
  const accountTier = accountProfile?.tier ?? session?.tier ?? 'free'
  const [exploring, setExploring] = useState(false)
  const [, tickTrial] = useState(0)
  useEffect(() => {
    const end = Date.parse(accountProfile?.trialEndsAt ?? '')
    if (!Number.isFinite(end) || end <= Date.now()) return
    let timer: ReturnType<typeof setTimeout>
    const arm = () => {
      const remaining = end - Date.now()
      if (remaining <= 0) tickTrial(n => n + 1)
      else timer = setTimeout(arm, Math.min(remaining, 2_147_483_647))
    }
    arm()
    return () => clearTimeout(timer)
  }, [accountProfile?.trialEndsAt])
  const cameraRollAllowed = accountProfile !== null && canUseCameraRoll(accountProfile.tier ?? 'free', accountProfile.trialEndsAt)
  useEffect(() => {
    if (!cameraRollAllowed) setCameraRollOpen(false)
  }, [cameraRollAllowed])
  const checkCreation = async (cameraRoll = false) => {
    const active = sessionRef.current
    if (!active) throw new Error('Sign in to add a gallery')
    await requireCreationAccess(base, active.token, cameraRoll)
  }
  const accountReadOnly = (gallery: GallerySummary) => (accountGalleries?.find((item) => item.slug === gallery.slug) ?? gallery).readOnly === true
  const localReadOnly = (id: string) => (catalogueRef.current ?? catalogue)?.galleries.find((record) => record.id === id)?.readOnly === true
  const requireLocalEdit = (id: string) => {
    if (localReadOnly(id)) throw new Error(GALLERY_READ_ONLY_MESSAGE)
  }

  // What a drop is allowed to do right now: nothing while a viewer or the
  // loading shell owns the surface. Assigned
  // during render so the mount-stable subscription always reads the live
  // answer.
  dropContextRef.current = {
    blocked: Boolean(viewerState || accountViewer || eventViewerOpen) || catalogue === null,
  }

  // A seeded add waits for the correct account.
  useEffect(() => {
    if (!catalogue || !session) return
    const asked = (window as unknown as { __manoramaSeedRequested?: boolean }).__manoramaSeedRequested
    if (!asked) return
    ;(window as unknown as { __manoramaSeedRequested?: boolean }).__manoramaSeedRequested = false
    void addFolder()
  }, [catalogue, accountTier, session])

  // One loader per mounted Library — its queue and budgets are the whole
  // surface's media ceiling, shared by every account cover and strip cell.
  // A cover miss is a one-time fetch: the vault keeps it so every later
  // Library render resolves locally instead of paying the network again.
  const libraryLoader = useMemo(() => new LibraryMediaLoader({
    readLibrary: (id, identity) => readLibraryRecord(desktopVault, id, identity),
    read: (galleryId, entryId) => desktopOfflineStore.readThumbnail(galleryId, entryId),
    objectUrls: {
      create: (bytes, mimeType) => URL.createObjectURL(new Blob([bytes.slice().buffer], { type: mimeType })),
      revoke: (url) => URL.revokeObjectURL(url),
    },
    onRemoteFallback: (cell) => {
      if (!cell.galleryId || !cell.coverId || !cell.remote) return
      void desktopOfflineStore.ensureCover({
        galleryId: cell.galleryId,
        entryId: cell.coverId,
        remote: cell.remote,
        mimeType: cell.mimeType,
        identity: cell.identity,
      }).catch(() => {})
    },
  }), [])
  useEffect(() => () => libraryLoader.release(), [libraryLoader])
  // Each card's vault identity is a digest of owner+slug — computed once per
  // list revision so cover cells can ask for saved bytes by their real key.
  const [galleryIds, setGalleryIds] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!session || !accountGalleries?.length) {
      setGalleryIds({})
      return
    }
    let active = true
    void (async () => {
      const entries = await Promise.all(accountGalleries.map(async (gallery) =>
        [gallery.slug, await offlineGalleryId({ owner: ownerSlug ?? session.ownerSlug, slug: gallery.slug })] as const))
      if (active) setGalleryIds(Object.fromEntries(entries))
    })().catch(() => {})
    return () => { active = false }
  }, [session, ownerSlug, accountGalleries])

  useEffect(() => {
    if (!session || !accountGalleries?.length || viewerState || accountViewer || eventViewerOpen) return
    const task = reconcileLibrary(desktopVault, libraryLoader, accountGalleries, galleryIds, {
      metered: () => Boolean((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData),
    })
    return () => task.cancel()
  }, [session, accountGalleries, galleryIds, galleryHashes, viewerState, accountViewer, eventViewerOpen, libraryLoader])
  useEffect(() => {
    if (!catalogue || viewerState || accountViewer || eventViewerOpen) return
    let active = true
    void (async () => {
      for (const record of catalogue.galleries) {
        if (!active) return
        const item = coverItemFor(record)
        if (!item || availability[record.id] === 'unavailable') continue
        const path = isReferencedRecord(record) ? referencedLocalPath(record, item) : item.path
        await vaultLocalCover({ store: desktopOfflineStore, recordId: record.id, item,
          path, assetUrl: assetUrl(path), readBytes: readFileBytes }).catch(() => {})
      }
    })().catch(() => {})
    return () => { active = false }
  }, [catalogue, availability, viewerState, accountViewer, eventViewerOpen])

  // Every card the online Library paints also warms the offline grid's
  // detail line — the count and provenance the snapshot deliberately does
  // not carry, vaulted as display cache keyed exactly where the offline
  // reader looks. The facts are the card's own, so the line offline is
  // the line online; an unchanged payload never rewrites (the store's
  // identity stamp dedupes), and a row that never enters the snapshot
  // simply never reads what was warmed. Fire-and-forget throughout: a
  // detail is recognition, not evidence, and no failure is surfaced.
  useEffect(() => {
    if (!session || visit.aborted) return
    const owner = ownerSlug ?? session.ownerSlug
    if (accountGalleries) {
      for (const gallery of accountGalleries) {
        if (!owner) break
        const count = summaryMediaCount(gallery)
        void vaultOfflineCardDetail({
          store: desktopOfflineStore,
          row: { kind: 'cloud', owner, slug: gallery.slug },
          detail: {
            stills: count.stills,
            videos: count.videos,
            hidden: count.hidden,
            source: sourceLabelFor(gallery.sourceUrl),
          },
        })
      }
    }
    const selfDevice = findDevice(devices, catalogue?.deviceId)
    const selfPill = selfDevice
      ? { label: deviceShortName(selfDevice, devices), colour: selfDevice.colour }
      : { label: `This ${DEVICE_KIND_NAME[deviceKind]}`, colour: null }
    for (const record of catalogue?.galleries ?? []) {
      void vaultOfflineCardDetail({
        store: desktopOfflineStore,
        row: { kind: 'local', id: record.id },
        signal: visit,
        pendingDevice: !selfDevice && registeredDeviceId !== catalogue?.deviceId,
        detail: {
          stills: record.itemCount,
          videos: 0,
          hidden: 0,
          device: selfPill,
          // The first visible item is the cover's only valid source — the
          // offline resolver refuses any cover whose stamp names another,
          // so a concealment can never keep its photograph painting.
          ...(coverItemFor(record) ? { coverItemId: coverItemFor(record)!.id } : {}),
        },
      })
    }
    for (const gallery of deviceRows) {
      if (gallery.deviceId === catalogue?.deviceId) continue
      const device = findDevice(devices, gallery.deviceId)
      void vaultOfflineCardDetail({
        store: desktopOfflineStore,
        row: { kind: 'mirror', id: gallery.id },
        detail: {
          stills: gallery.itemCount,
          videos: 0,
          hidden: 0,
          device: device
            ? { label: deviceShortName(device, devices), colour: device.colour }
            : { label: UNKNOWN_DEVICE_LABEL, colour: null },
        },
      })
    }
  }, [session, ownerSlug, accountGalleries, catalogue, deviceRows, devices, deviceKind, registeredDeviceId, visit])

  // The vault's persisted preferences and saved index load once; the cap
  // re-applies on every tier change because Free and Visionary resolve
  // different ceilings for the same stored preference.
  useEffect(() => {
    if (!session || !catalogue) return
    let live = true
    void loadVaultLoadPolicy(desktopVaultPersistence).then(setVaultLoadPolicy).catch(() => {})
    void loadGalleryStreamOnly(desktopVaultPersistence).then(setStreamOnlyPolicies).catch(() => {})
    void desktopOfflineStore.listGalleries().then(rows => { if (live) setSavedGalleries(rows) }).catch(() => {})
    return () => { live = false }
  }, [session?.token, !!catalogue])
  useEffect(() => {
    if (!session || !catalogue) return
    void loadVaultCapPreference(desktopVaultPersistence)
      .then((preference) => applyVaultCap(desktopVault, preference))
      .catch(() => {})
  }, [session?.token, !!catalogue])
  // The rail tracker re-reads the vault on a short beat: a background fill
  // grows usage between renders and Settings can change the cap at any time,
  // so no state transition is a reliable refresh point. Each beat re-applies
  // the resolved cap first, so the figure shown is the cap actually enforced.
  // Hono can queue the same passive effect on several commits before the
  // next frame. Only its last cleanup survives. Bind this interval during
  // commit instead, so each replacement first cancels the previous poller.
  useLayoutEffect(() => {
    if (!session || !catalogue) return
    let cancelled = false
    const tick = () => {
      void loadVaultCapPreference(desktopVaultPersistence)
        .then(async (preference) => {
          if (cancelled) return
          applyVaultCap(desktopVault, preference)
          const usage = await desktopVault.usage()
          if (!cancelled) setVaultSpace({ measuredBytes: usage.measuredBytes, cap: desktopVault.cap })
        })
        .catch(() => {})
    }
    tick()
    const timer = window.setInterval(tick, 2500)
    return () => { cancelled = true; window.clearInterval(timer) }
  }, [savedGalleries, session?.token, !!catalogue])
  // The settings sheet's own vault card writes the same persistence this
  // state reads — closing it is the moment to re-pull policy and saved list.
  useEffect(() => {
    if (settingsOpen || !session || !catalogue) return
    void loadVaultLoadPolicy(desktopVaultPersistence).then(setVaultLoadPolicy).catch(() => {})
    void refreshSavedGalleries()
  }, [settingsOpen, session?.token, !!catalogue])
  const openViewer = (galleryId: string, index: number, edit = false) => {
    if (edit && localReadOnly(galleryId)) { setNotice(GALLERY_READ_ONLY_MESSAGE); return }
    setViewerState({ galleryId, index, edit })
  }
  // The share sheet's live state, mirrored in refs so the window-level history
  // listener (registered once, empty deps) sees the CURRENT flow instead of
  // closing over a stale render.
  const detailsIdRef = useRef<string | null>(detailsId)
  const shareStepRef = useRef<ShareStep>('choose')
  const shareUploadingRef = useRef(false)
  // The publish transition's own Back must not reset the share flow it
  // opens: closing details and opening share are one gesture, but the
  // popstate arrives after both.
  const shareResetSkipRef = useRef(false)
  useEffect(() => {
    detailsIdRef.current = detailsId
  }, [detailsId])
  useEffect(() => {
    const followHistory = () => {
      const detail = new URLSearchParams(window.location.search).get('details')
      if (shareUploadingRef.current) {
        // An upload in flight owns the details surface: navigation must not
        // dismiss or unmount it, or clear the share state while ShareFlow
        // keeps working. Restore the details URL so Back can still leave
        // once the upload settles.
        const current = detailsIdRef.current
        if (current && detail !== current) {
          const url = new URL(window.location.href)
          url.searchParams.set('details', current)
          window.history.pushState(window.history.state, '', url)
        }
        return
      }
      setDetailsId(detail)
      if (shareResetSkipRef.current) {
        shareResetSkipRef.current = false
        return
      }
      // Any navigation dismisses the share sheet and forgets its flow; a
      // dismissal mid-connect settles the pending flow exactly like the
      // sheet's own close.
      if (shareStepRef.current === 'connecting') cancelProviderConnect()
      resetShare()
    }
    window.addEventListener('popstate', followHistory)
    return () => window.removeEventListener('popstate', followHistory)
  }, [])

  // The drag's pointer tracking lives on window so the gesture survives
  // the pointer leaving the card. A 6px threshold keeps plain clicks
  // untouched; touch pointers are ignored so native scrolling stays native.
  useEffect(() => {
    const move = (event: PointerEvent) => {
      const candidate = dragCandidate.current
      if (!candidate) return
      if (!candidate.active && Math.hypot(event.clientX - candidate.startX, event.clientY - candidate.startY) < 6) return
      const next: LibraryCardDrag = { ...candidate, x: event.clientX, y: event.clientY, active: true }
      const list = dragContextRef.current?.listFor(next.section)
      if (list) {
        const slot = insertionSlot(list, next.ident, event.clientX, event.clientY)
        next.line = slot.line
      }
      dragCandidate.current = next
      if (!candidate.active) setCardDrag({ label: candidate.label, x: event.clientX, y: event.clientY })
      const ghost = dragGhostRef.current
      if (ghost) {
        ghost.style.left = `${event.clientX}px`
        ghost.style.top = `${event.clientY}px`
      }
      const line = dropLineRef.current
      if (line) {
        if (next.line) {
          line.style.top = `${next.line.top}px`
          line.style.left = `${next.line.left}px`
          line.style.width = `${next.line.width}px`
          line.style.display = ''
        } else {
          line.style.display = 'none'
        }
      }
      document.body.classList.add('lib-card-dragging')
    }
    const up = (event: PointerEvent) => {
      const candidate = dragCandidate.current
      dragCandidate.current = null
      document.body.classList.remove('lib-card-dragging')
      setCardDrag(null)
      if (!candidate?.active) return
      suppressCardClickAt.current = Date.now()
      const context = dragContextRef.current
      const list = context?.listFor(candidate.section)
      if (!context || !list) return
      const slot = insertionSlot(list, candidate.ident, event.clientX, event.clientY)
      const keys = context.sectionKeys(candidate.section, list).filter((key) => key !== candidate.key)
      const at = Math.min(slot.index, keys.length)
      context.applyOrder(candidate.section, [...keys.slice(0, at), candidate.key, ...keys.slice(at)])
    }
    const cancel = () => {
      dragCandidate.current = null
      setCardDrag(null)
      document.body.classList.remove('lib-card-dragging')
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', cancel)
    }
  }, [])

  // The release of a real drag synthesises a click on whatever sits under
  // the pointer — swallow it so the card doesn't also open.
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (Date.now() - suppressCardClickAt.current > 400) return
      suppressCardClickAt.current = 0
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('click', onClick, true)
    return () => window.removeEventListener('click', onClick, true)
  }, [])

  // Covers and titles carry draggable={false}, but images deeper in a
  // card don't — a native dragstart would steal the pointer mid-gesture.
  // Nothing in the Library uses native drag and drop.
  useEffect(() => {
    const prevent = (event: DragEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest?.('.desktop-catalogue') && !target.closest('[data-event-card]')) event.preventDefault()
    }
    document.addEventListener('dragstart', prevent)
    return () => document.removeEventListener('dragstart', prevent)
  }, [])

  const persistCatalogue = useCallback(
    (mutate: (current: LocalCatalogue) => LocalCatalogue): Promise<LocalCatalogue | null> =>
      enqueueCatalogueWrite(async () => {
        const current = catalogueRef.current
        if (!current) return null
        const next = mutate(current)
        // The write lands before the state does — a failed save answers
        // null so the caller can stop before deleting a synced row or
        // announcing a change the disk never took.
        if (!(await commitCatalogue(next, false, true))) {
          setNotice('The catalogue could not be saved locally')
          return null
        }
        return next
      }),
    [],
  )

  const nativeLibraryLock = prefs.lockRequired === true

  const openOfflineEnrollment = async (mode: 'enroll' | 'refresh' = 'enroll') => {
    // Offline setup saves copies whose keys may still sit in the legacy
    // keychain. A pending migration does not block setup — copies simply
    // verify after their keys migrate — but the owner should know why an
    // older save might not be found yet.
    if (hasMacosShell()) {
      void vaultMigrationStatus().then(({ remaining }) => {
        setMigrationRemaining(remaining)
      }, () => undefined)
    }
    // Settings can open before the asynchronous device registration lane has
    // learned the shell platform. Enrollment must probe the credential
    // backend for the real platform, never the Mac fallback used for copy.
    const kind = await resolveDeviceKind()
    setDeviceKind(kind)
    setOfflineEnrollmentMode(mode)
    setOfflineUpdateOffer(null)
    setOfflineEnrollmentOpen(true)
  }

  const completeOfflineEnrollment = (result: { slot: string; rows: number; exclusions: number }) => {
    const refresh = offlineEnrollmentMode === 'refresh'
    setOfflineEnrollmentOpen(false)
    if (refresh || result.rows > 0) {
      setPrefs((current) => {
        const { hiddenPassword: _legacy, ...rest } = current
        return { ...rest, version: 2, lockRequired: true }
      })
    }
    setHiddenOpen(false)
    void inspectDesktopOfflineLaunch().then(onOfflineInspection).catch(() => undefined)
    // A completed refresh rewrote the rows from current custody — reconciling
    // it against the pre-refresh summary list would re-block the very rows
    // it just proved. The fresh list is fetched first, and a failed fetch
    // simply skips this round rather than standing in as deletion evidence.
    const reconciliationToken = sessionRef.current?.token
    if (reconciliationToken) {
      void fetchAccountGalleries(base, reconciliationToken).then(
        (rows) => {
          if (sessionRef.current?.token !== reconciliationToken) return
          setAccountGalleries(rows)
          setReconcileTick((tick) => tick + 1)
        },
        () => undefined,
      )
    }
    requestAnimationFrame(() => offlineRowFocusRef.current?.focus())
    // The sheet's own persistent completion summary carries the accurate
    // per-reason exclusion counts; the toast only confirms the outcome.
    const message = result.rows === 0
      ? refresh
        ? 'No saved galleries were ready, so the existing offline Library was left unchanged.'
        : 'Offline viewing was not set up. No saved galleries are ready yet.'
      : refresh
        ? `Offline viewing is updated for ${result.rows === 1 ? 'one saved gallery' : `${result.rows} saved galleries`}.`
        : `Offline viewing is set up for ${result.rows === 1 ? 'one saved gallery' : `${result.rows} saved galleries`}.`
    setNotice(message)
  }

  // The enrolled record, when startup inspection found one: the source of
  // the immutable account, the grant state and the real expiry the Settings
  // rows speak about. Presence is not activation — `state` decides that.
  const offlineMaterial = offlineInspection?.kind === 'enrolled' ? offlineInspection.material : null
  const offlineSnapshotInconsistent = offlineInspection?.kind === 'enrolled' && offlineInspection.snapshot !== 'consistent'

  const refreshOfflineInspection = () => {
    void inspectDesktopOfflineLaunch().then(onOfflineInspection).catch(() => undefined)
  }

  const turnOffOfflineViewing = async () => {
    if (offlineActionBusy) return
    setOfflineActionBusy(true)
    try {
      await revokeDesktopOfflineLibrary()
      setOfflineDisableOpen(false)
      refreshOfflineInspection()
      setNotice('Offline viewing is off. Saved photographs stay in the Vault, and hidden galleries stay protected.')
    } catch {
      setNotice('Offline viewing could not be turned off. Try again.')
    } finally {
      setOfflineActionBusy(false)
    }
  }

  const reactivateOfflineViewing = async () => {
    if (offlineActionBusy || !sessionRef.current) return
    setOfflineActionBusy(true)
    try {
      // Reactivation is explicit user intent, but it still proves the current
      // sign-in against the server first — the verified online Library around
      // these settings was checked at launch, not necessarily moments ago.
      // The session is captured before the first await: the reactivation
      // commit must not land for a sign-in the owner has since left, and
      // the transition checks exactly this capture immediately before its
      // native commit — never a stale closure over a later render.
      const signing = sessionRef.current
      const proof = await proveOfflineSession(base, signing.token)
      if (!proof) {
        setNotice('Your sign-in could not be verified. Check your connection and try again.')
        return
      }
      await reactivateDesktopOfflineLibrary({
        session: proof,
        authorized: () => sessionRef.current === signing,
      })
      refreshOfflineInspection()
      setNotice('Offline viewing is on again.')
    } catch (error) {
      setNotice(error instanceof OfflineLifecycleError && error.kind === 'account-mismatch'
        ? 'Offline viewing on this device belongs to a different account.'
        : 'Offline viewing could not be turned on. Try again.')
    } finally {
      setOfflineActionBusy(false)
    }
  }

  const completeOfflineSecurityChange = (message: string) => {
    setOfflineSecurityOpen(false)
    // Rotation and reset advance the record generations — the rows speak
    // from a fresh inspection, never from the stale launch-time one.
    refreshOfflineInspection()
    setNotice(message)
    requestAnimationFrame(() => offlineRowFocusRef.current?.focus())
  }

  const persistPrefs = async (next: LibraryPrefs) => {
    if (restricted) throw new Error('Secure storage unavailable')
    // The write lands before the state does — a failed save must reach
    // the caller so a password set or removal is not treated as done.
    try {
      await writePrefsFile(serializeLibraryPrefs(next))
    } catch (error) {
      setNotice('Library preferences could not be saved')
      throw error
    }
    setPrefs(next)
  }

  const protectGalleryMutation = async (id: string | null | undefined) => {
    await blockDesktopOfflineGallery(typeof id === 'string' ? id : '')
  }

  /** Protect exactly the mirrors a device deletion is about to sweep. The
   *  rendered `deviceRows` cache is empty until its first read lands and can
   *  be stale after a failed refresh, so it must never decide that there is
   *  nothing to block. The collection read itself is unpaginated; if it or
   *  any block fails, the caller stops before the destructive DELETE. The
   *  encrypted snapshot does not carry remote devices at all — its mirror
   *  rows are exact server mirrors of this device's catalogue — so a fresh
   *  authoritative collection read is also the complete superset of any
   *  held mirror id the deletion can affect. */
  const protectDeviceMirrorsBeforeForget = async (token: string, deviceId: string) => {
    const rows = await fetchDeviceGalleries(base, token)
    for (const row of rows.filter((row) => row.deviceId === deviceId)) {
      await protectGalleryMutation(row.id)
    }
  }

  // Hidden galleries are an ACCOUNT-WIDE display choice, unlike the pin's
  // per-device one: cloud galleries PATCH hidden_at on the row, device
  // mirrors PATCH hidden on the synced row, and locals write hiddenAt into
  // the catalogue so the flag rides the next sync. The only device-local
  // piece is the optional password — it gates opening the section here,
  // not whether other devices honor the hide.
  const setGalleryHidden = async (menu: CardMenu, hidden: boolean) => {
    if (menu.kind === 'local' ? localReadOnly(menu.record.id) : menu.kind === 'account' ? accountReadOnly(menu.gallery) : (deviceRows.find((row) => row.id === menu.gallery.id) ?? menu.gallery).readOnly) { setNotice(GALLERY_READ_ONLY_MESSAGE); return }
    const hiding = hidden ? new Date().toISOString() : null
    setCardMenu(null)
    setMenuRemove(false)
    setBusy(true)
    let localOnly = false
    try {
      await protectGalleryMutation(menu.kind === 'account' ? menu.gallery.id : menu.kind === 'device' ? menu.gallery.id : menu.record.id)
      if (menu.kind === 'account') {
        if (!session) return
        await setAccountGalleryHidden(base, session.token, menu.gallery.slug, hidden)
        await refreshAccountGalleries(session.token)
      } else if (menu.kind === 'device') {
        if (!session) return
        await setDeviceGalleryHidden(base, session.token, menu.gallery.id, hidden)
        setDeviceRows((current) => current.map((row) => (row.id === menu.gallery.id ? { ...row, hidden } : row)))
      } else {
        if (!catalogue) return
        const next = await persistCatalogue((latest) => {
          const generation = (latest.syncGeneration ?? 0) + 1
          return {
            ...latest,
            syncGeneration: generation,
            galleries: latest.galleries.map((gallery) =>
              gallery.id === menu.record.id ? { ...gallery, hiddenAt: hiding, hiddenEditGeneration: generation } : gallery),
          }
        })
        if (!next) throw new Error('The catalogue could not be saved locally')
        if (session) {
          // PATCH the mirror row directly so the account flag does not wait
          // on the full sync; a row that is not synced yet is carried by
          // the sync PUT. When neither lands, the hide is local-only and
          // the notice below says so.
          let mirrored = false
          try {
            await setDeviceGalleryHidden(base, session.token, menu.record.id, hidden)
            mirrored = true
          } catch {
            // The mirror row may not exist yet — the sync PUT carries it.
          }
          const synced = await runSync(next, session)
          localOnly = !mirrored && !synced
        } else {
          localOnly = true
        }
      }
      const title = menu.kind === 'account' ? menu.gallery.title || menu.gallery.slug : menu.kind === 'device' ? menu.gallery.title : menu.record.title
      setNotice(hidden
        ? localOnly
          ? `“${title}” hidden on this Mac — the account sync did not go through; it will retry`
          : `“${title}” hidden — find it under Hidden galleries`
        : localOnly
          ? `“${title}” unhidden on this Mac — the account sync did not go through; it will retry`
          : `“${title}” is back in the Library`)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'That gallery could not be hidden')
    } finally {
      setBusy(false)
    }
  }

  // Collapsed-by-default is the section's whole privacy contract: the
  // Library's single user already crossed the gate — sign-in online, the
  // Library password offline — so expanding simply reveals and collapsing
  // re-screens. (Owner decision, 24 Dec 2026; the web and phone Libraries
  // always worked this way.)
  const toggleHiddenSection = () => {
    setHiddenOpen(!hiddenOpen)
  }

  const runSync = useCallback(
    async (cat: LocalCatalogue, active: DesktopSession | null): Promise<boolean> => {
      if (!active) return false
      // An emptied catalogue has nothing to publish — reset rather than
      // leave a prior outcome ("Up to date") showing for zero galleries.
      if (!cat.galleries.length) { setSyncState('idle'); return true }
      const generation = (catalogueRef.current ?? cat).syncGeneration ?? 0
      setSyncState('syncing')
      try {
        const result = await syncDeviceGalleries(base, active.token, cat)
        // The sync belongs to the account that started it — signing out or
        // into another account must not inherit its outcome.
        if (sessionRef.current?.token !== active.token) return false
        let committed = true
        await enqueueCatalogueWrite(async () => {
          const current = catalogueRef.current ?? cat
          // The queue is part of the race: a mirror refresh can land after
          // the network answer but before this task runs. Its newer result
          // supersedes this one and completes the progress indicator too.
          if (sessionRef.current?.token !== active.token) return
          if ((current.syncGeneration ?? 0) !== generation) {
            if (active.tier === 'free') {
              const locks = Object.fromEntries(Object.entries(result.states).filter(([, state]) => state.readOnly))
              if (Object.keys(locks).length) {
                committed = await commitCatalogue(applyCatalogueSync(current, { ...result, states: locks, adoptedHidden: [] }), true)
              }
            }
            setSyncState(result.failed === 0 ? 'synced' : result.synced === 0 ? 'failed' : 'partial')
            return
          }
          setSyncState(result.failed === 0 ? 'synced' : result.synced === 0 ? 'failed' : 'partial')
          committed = await commitCatalogue(applyCatalogueSync(current, result), true)
        })
        return committed && result.failed === 0
      } catch {
        if (sessionRef.current?.token !== active.token) return false
        if (((catalogueRef.current ?? cat).syncGeneration ?? 0) !== generation) { setSyncState('failed'); return false }
        setSyncState('failed')
        return false
      }
    },
    [base],
  )

  // Offline revocation and release of folder/event authority are one local
  // maintenance transition. The renderer queue orders this behind any earlier
  // unlock/rebind and before a following sign-in's rebind; the online session
  // file is cleared only after this promise has run.
  const revokeOfflineAccess = useCallback(async (): Promise<void> => {
    let revocationFailed = false
    let failed = false
    try {
      await revokeDesktopOfflineLibrary()
    } catch {
      revocationFailed = true
      failed = true
    }
    try {
      await invoke('library_online', { online: false })
    } catch {
      failed = true
    }
    if (failed) setRepair(true)
    // A failed native revocation must stop the session-file deletion: the
    // grant may still be active, so deleting the credential would leave the
    // Library unlockable offline after a sign-out the owner explicitly made.
    if (revocationFailed) throw new Error('Offline revocation could not be confirmed')
  }, [])

  const verifyStoredSession = useCallback(async (candidate: DesktopSession, alive: () => boolean = () => true): Promise<boolean> => {
    if (visit.aborted) return false
    const run = ++sessionVerificationRun.current
    sessionRef.current = null
    verifiedOfflineAccountRef.current = null
    setVerifiedOfflineAccount(null)
    setSession(null)
    setSessionVerification('checking')
    setAuthError(null)
    onSessionVerification('checking')
    setOfflineReturnAvailable(false)
    // A naturally expired online token must not travel: its certain 401
    // would read as a rejection and revoke an offline grant that outlives
    // the seven-day online token by design. Exactly one expired bearer is
    // exempted — the exact token the authenticated native record was bound
    // to, matched locally by fingerprint and original claims. This is only
    // ever a routing decision: the claims authorize nothing, the bearer is
    // never sent, and the grant is left untouched. Any other token follows
    // the ordinary path, where the server's answer decides.
    const boundMaterial = offlineInspectionRef.current?.kind === 'enrolled' ? offlineInspectionRef.current.material : null
    if (boundMaterial && await matchesExpiredBoundToken(candidate.token, boundMaterial).catch(() => false)) {
      if (visit.aborted || !(alive() && sessionVerificationRun.current === run)) return false
      setSessionResolved(true)
      setUnverifiedSession(null)
      setSessionVerification('signed-out')
      setAuthError(null)
      const now = Math.floor(Date.now() / 1000)
      const grantUsable = boundMaterial.state === 'active' && now < boundMaterial.exp && now >= boundMaterial.observedAt
      setOfflineReturnAvailable(grantUsable)
      setNotice(grantUsable
        ? 'Your online sign-in has ended. Sign in again for the full Library — the photographs saved on this device stay available offline.'
        : 'Your online sign-in has ended. Sign in again to open your Library.')
      // A suspended offline scope survives this exactly like an
      // unreachable verification: no server answer ever arrived, so there
      // is no reason to end what the grant still permits.
      onSessionVerification('unreachable')
      return false
    }
    const proof = refusedToken.current === candidate.token
      ? { status: 'rejected' as const }
      : await checkDesktopAccount(base, candidate.token)
    const outcome = proof.status
    const current = () => !visit.aborted && alive() && sessionVerificationRun.current === run
    if (!current()) return false
    setSessionResolved(true)
    if (proof.status === 'verified') {
      // Report before the offline-lifecycle sync work: the account is
      // verified regardless of whether the rebind or the native online
      // marker lands, and a suspended offline scope must not outlive that
      // fact. The sync below then rebinds or revokes the grant itself.
      onSessionVerification('verified')
      const offlineProof = await offlineSessionProofFromToken(base, candidate.token, proof.ownerSlug)
        .catch(() => null)
      verifiedOfflineAccountRef.current = offlineProof?.account ?? null
      setVerifiedOfflineAccount(offlineProof?.account ?? null)
      if (offlineProof) {
        try {
          await syncDesktopOfflineLibrarySession({ session: offlineProof })
          // A rebind advances the native slot — the launch-time inspection
          // every slot-guarded operation reads from is stale past this point.
          void inspectDesktopOfflineLaunch().then(next => { if (current()) onOfflineInspection(next) }).catch(() => undefined)
        } catch {
          if (current()) setRepair(true)
        }
      }
      if (!current()) return false
      try {
        await invoke('library_online', { online: true })
      } catch {
        if (current()) setRepair(true)
        return false
      }
      if (!current()) return false
      candidate = { ...candidate, ownerSlug: proof.ownerSlug }
      setUnverifiedSession(null)
      setSessionVerification('verified')
      sessionRef.current = candidate
      setSession(candidate)
      setAuthError(null)
      if (catalogueRef.current) void runSync(catalogueRef.current, candidate)
      return true
    }
    if (outcome === 'rejected') {
      onSessionVerification('rejected')
      void clearDesktopKeySync()
      const clearing = clearSession({ beforeDelete: revokeOfflineAccess })
      if (!current()) return false
      setUnverifiedSession(null)
      setSessionVerification('rejected')
      setAuthError('Your sign-in is no longer valid. Sign in again to open your Library.')
      await clearing.catch(() => { if (current()) setRepair(true) })
      return false
    }
    setUnverifiedSession(candidate)
    setSessionVerification('unreachable')
    setAuthError('manorama could not verify your sign-in. Check your connection, or try again in a moment.')
    onSessionVerification('connection-failed')
    return false
  }, [base, revokeOfflineAccess, runSync, onSessionVerification, onOfflineInspection, visit])

  // The dims backfill runs after the Library is up — catalogues scanned
  // before the shell reported image dims carry nothing but the 1200×800
  // render guess, and the picker's matrix cells mis-size off it. Each
  // attempt is stamped on the record so a folder that yields no dims is
  // not re-probed on every launch; a manual rescan always can. Results
  // merge into whatever the catalogue holds at merge time — owner edits
  // made while a folder scans are never overwritten.
  const backfillDims = async (cat: LocalCatalogue, avail: Record<string, GalleryAvailability>, alive: () => boolean) => {
    let current = cat
    while (alive()) {
      const record = current.galleries.find((gallery) =>
        !gallery.readOnly && !gallery.dimsScannedAt
        && avail[gallery.id] === 'available'
        && gallery.items.some((item) => !(item.width && item.height)))
      if (!record) return
      const stamp = new Date().toISOString()
      const fresh: Map<string, LocalGalleryItem> = await scanLocalDirectory(record.rootPath, readDirEntries)
        .then((scan) => new Map(scan.items.map((item) => [item.id, item])))
        .catch(() => new Map())
      // A failed scan still stamps the record — repeating it every launch
      // buys nothing; the manual rescan remains the repair path. The merge
      // and write run inside the shared queue: the snapshot is built from
      // the catalogue as it stands when the write executes, and ref/state
      // move only after the disk write lands. A failed write still advances
      // the loop cursor — the stamp simply isn't persisted.
      const next = await enqueueCatalogueWrite(async () => {
        if (!alive()) return current
        const latest = catalogueRef.current ?? current
        const merged: LocalCatalogue = {
          ...latest,
          galleries: latest.galleries.map((gallery) =>
            gallery.id !== record.id || gallery.readOnly ? gallery : {
              ...gallery,
              dimsScannedAt: stamp,
              items: gallery.items.map((item) => {
                const seen = fresh.get(item.id)
                return seen?.width && seen.height && !(item.width && item.height)
                  ? { ...item, width: seen.width, height: seen.height }
                  : item
              }),
            }),
        }
        await commitCatalogue(merged)
        return merged
      })
      current = next
    }
  }

  const [repair, setRepair] = useState(false)
  useEffect(() => {
    if (visit.aborted) return
    let active = true
    const initialRun = sessionVerificationRun.current
    inbox.callbacks = {
        signedIn: (signedIn) => { if (active) void verifyStoredSession(signedIn, () => active) },
        error: setAuthError,
        // Everything else on our scheme is either an upload-provider OAuth
        // redirect or a Connect flow's ?linked= result — the first settles
        // the pending connect, the second refreshes Settings' method list.
        other: (url) => {
          if (!sessionRef.current || handleProviderDeepLink(url)) return
          const result = linkResultFromDeepLink(url)
          if (!result) return
          if (result.kind === 'conflict') {
            setNotice('That sign-in method is already connected to another account.')
            return
          }
          const name = SIGN_IN_PROVIDERS.find((p) => p.id === result.provider)?.name ?? result.provider
          setNotice(`${name} connected.`)
          const active = sessionRef.current
          if (active) void fetchAccountIdentities(base, active.token).then(setIdentities).catch(() => {})
        },
    }
    for (const deliver of inbox.queued.splice(0)) deliver()
    void (async () => {
      const stored = await getSession()
      if (!active || visit.aborted || sessionVerificationRun.current !== initialRun) return
      if (stored) await verifyStoredSession(stored, () => active)
      else {
        setSessionVerification('signed-out')
        // No bearer exists to evaluate, so nothing was verified or rejected
        // — the exact shape of unreachable for the suspended offline scope:
        // it stays alive, and the signed-out screen offers the way back.
        // Without the report the transition waits on a checking state that
        // never resolves and the owner re-enters the password for no reason.
        onSessionVerification('unreachable')
      }
      if (active) setSessionResolved(true)
    })()
    return () => {
      active = false
      sessionVerificationRun.current += 1
      sessionRef.current = null
      for (const url of savedThumbsRef.current.values()) URL.revokeObjectURL(url)
      savedThumbsRef.current = new Map()
      inbox.callbacks = undefined
    }
  }, [base, verifyStoredSession, visit])

  // A failed launch check must not probe folders, mint a device ID or
  // rewrite the catalogue. A successful retry enters this effect once.
  useEffect(() => {
    if (!session || catalogueRef.current) return
    let active = true
    const verifiedSession = session
    void (async () => {
      const deviceLabel = await resolveDeviceLabel()
      if (!active) return
      // Resolve identity before the catalogue: the hardware-anchored id a
      // shell can offer survives reinstalls, the persisted device.json
      // covers everything else, and a catalogue that already exists
      // contributes its id as the last resort (adopted into device.json so
      // a later reset reuses it instead of minting a stranger).
      const hardwareDeviceIdRaw = await invoke<string>('device_id').catch(() => null)
      const hardwareDeviceId = hardwareDeviceIdRaw && UUID_PATTERN.test(hardwareDeviceIdRaw) ? hardwareDeviceIdRaw : null
      const storedDeviceId = parseDeviceIdentity(await readDeviceFile().catch(() => null))
      const inheritedDeviceId = hardwareDeviceId ?? storedDeviceId ?? crypto.randomUUID()
      let next: LocalCatalogue
      try {
        const contents = await readCatalogueFile()
        if (!active) return
        const parsed = contents === null ? newCatalogue(inheritedDeviceId, deviceLabel) : deserializeLocalCatalogue(contents)
        if (!parsed) throw new Error('Invalid catalogue')
        next = parsed
        const parsedPrefs = requireLibraryPrefs(await readPrefsFile())
        if (!active) return
        if (restricted && parsedPrefs.hidden?.length) throw new Error('Protected Library requires recovery')
        // The first Hidden galleries build parked hides in this file, device
        // — local. The account-wide flags live elsewhere now: migrate each
        // parked key once, then write the file back holding only the
        // password gate.
        if (parsedPrefs.hidden?.length) {
          let migrated = false
          // Keys whose migration did not land stay in the file — a missing
          // session or a failed write would otherwise drop the hide
          // silently, so they are retried on a later launch.
          const remaining: string[] = []
          for (const key of parsedPrefs.hidden) {
            if (!active) return
            const sep = key.indexOf(':')
            const kind = key.slice(0, sep); const id = key.slice(sep + 1)
            if (kind === 'local') {
              const record = next.galleries.find((gallery) => gallery.id === id)
              if (record && !record.hiddenAt) {
                record.hiddenAt = new Date().toISOString()
                migrated = true
              }
            } else if (kind === 'account' || kind === 'device') {
              if (!verifiedSession) { remaining.push(key); continue }
              const setter = kind === 'account' ? setAccountGalleryHidden : setDeviceGalleryHidden
              try {
                await setter(base, verifiedSession.token, id, true)
              } catch (error) {
                // A cloud-gallery 404 is not a transient migration failure:
                // the row the parked key named is already gone, so there is
                // nothing left to hide and retrying the key would park it
                // forever. Device mirrors are different — a 404 can still be
                // a not-yet-resynced ghost — so those keys stay retryable.
                if (kind !== 'account' || !(error instanceof AccountApiError) || error.status !== 404) remaining.push(key)
              }
            }
          }
          if (remaining.length || !active) throw new Error('Hidden migration incomplete')
          if (migrated) await writeCatalogueFile(serializeLocalCatalogue(next))
          if (!active) return
          const cleaned = { ...parsedPrefs, hidden: remaining }
          await writePrefsFile(serializeLibraryPrefs(cleaned))
          parsedPrefs.hidden = remaining
        }
        setPrefs(parsedPrefs)
      } catch {
        if (active) setRepair(true)
        return
      }
      // A stable identity outranks the catalogue's own: a catalogue written
      // by an earlier generation (or rebuilt after a reset) rejoins this
      // device, and the routine sync re-points every server row it owns.
      const resolvedDeviceId = hardwareDeviceId ?? storedDeviceId ?? next.deviceId
      if (next.deviceId !== resolvedDeviceId) next = { ...next, deviceId: resolvedDeviceId }
      if (resolvedDeviceId !== storedDeviceId) void writeDeviceFile(resolvedDeviceId).catch(() => {})
      // A catalogue written before labels were resolved still says the
      // generic "This Mac" — heal it once; an owner-set name is never
      // overwritten.
      if (next.deviceLabel === FALLBACK_DEVICE_LABEL && deviceLabel !== FALLBACK_DEVICE_LABEL) {
        next = { ...next, deviceLabel }
      }
      await registerSavedGalleryRoots().catch(() => {})
      if (!active) return
      const avail = await probeAllAvailability(next.galleries, pathExists)
      if (!active) return
      // Referenced records carry no folder of their own — their
      // availability is the scan's: a gallery of links is present exactly
      // when the Camera Roll it points into can still be reached.
      if (next.galleries.some((gallery) => isReferencedRecord(gallery))) {
        const status = await getRawDumpStatus().catch(() => null)
        const scanUp = scanReferenceAvailable(status)
        // Serving roots age: a drive remounting elsewhere leaves the
        // record's snapshot pointing at a path that no longer exists.
        // The status rows carry where each folder resolves now.
        next = {
          ...next,
          galleries: next.galleries.map((gallery) =>
            isReferencedRecord(gallery) ? refreshedReferencedRecord(gallery, status?.folders ?? []) ?? gallery : gallery
          ),
        }
        for (const gallery of next.galleries) {
          if (isReferencedRecord(gallery)) avail[gallery.id] = scanUp ? 'available' : 'unavailable'
        }
      }
      if (!active) return
      setCatalogue(next)
      setAvailability(avail)
      await writeCatalogueFile(serializeLocalCatalogue(next)).catch(() => {})
      // The dims backfill is deliberately detached — the Library is already
      // on screen; folder re-scans must never gate first paint.
      void backfillDims(next, avail, () => active)
      // Pin the ref before the sync starts — its result lands only while
      // the same account holds the session.
      if (active) void runSync(next, verifiedSession)
    })().catch(() => { if (active) setRepair(true) })
    return () => { active = false }
  }, [base, session?.token, runSync])

  // The account's galleries join the list once a session exists — the iOS
  // Library's feeds, applied as each one lands rather than batched: the cloud
  // cards appear the moment /api/galleries settles, and the device rows and
  // owner slug arrive whenever their own calls return. The slug lookup only
  // replaces the sign-in copy stored in session.json — it goes stale the
  // moment a rename happens elsewhere, so a failed refresh is worth a note.
  useEffect(() => {
    // Starting a sync is not itself a reason to read the mirrors: that read
    // would advance the generation and invalidate the sync that caused it.
    // Account/session/visibility changes during the sync still refresh, and
    // the terminal sync state still requests the usual post-sync read.
    const syncStarted = syncState === 'syncing' && previousSyncState.current !== 'syncing'
    previousSyncState.current = syncState
    if (!session) {
      setAccountProfile(null)
      setAccountGalleries(null)
      setDeviceRows([])
      setDevices([])
      setRegisteredDeviceId(null)
      setGalleriesFailed(false)
      setDevicesFailed(false)
      setSlugFailed(false)
      setOwnerSlug(null)
      return
    }
    if (syncStarted) return
    const controller = new AbortController()
    const alive = () => !controller.signal.aborted
    void fetchAccountGalleries(base, session.token, fetch, controller.signal).then(
      (rows) => { if (alive()) { setAccountGalleries(rows); setGalleriesFailed(false); setReconcileTick((tick) => tick + 1); settleRefresh.current?.(true) } },
      () => { if (alive()) { setGalleriesFailed(true); settleRefresh.current?.(false) } },
    )
    void fetchDeviceGalleries(base, session.token, fetch, controller.signal).then(
      (rows) => {
        if (!alive()) return
        setDeviceRows(rows)
        setDevicesFailed(false)
        // A refresh can learn a new flag even when the tier itself did not
        // change. Reconcile it before the next local editor command runs.
        void enqueueCatalogueWrite(async () => {
          if (!alive() || !catalogueRef.current) return
          await commitCatalogue(applyCatalogueSync(catalogueRef.current, {
            observed: true, synced: 0, failed: 0,
            adoptedHidden: rows.filter((row) => row.hidden).map((row) => row.id),
            states: Object.fromEntries(rows.map((row) => [row.id, { readOnly: row.readOnly === true, ...(row.createdAt ? { createdAt: row.createdAt } : {}), observedAt: Date.now() }])),
          }), true)
        }).catch(() => {})
      },
      () => { if (alive()) setDevicesFailed(true) },
    )
    void fetchDevices(base, session.token, fetch, controller.signal).then(
      (rows) => { if (alive()) setDevices(rows) },
      () => { /* A transient outage is not evidence that a device was removed. */ },
    )
    const generation = activationGeneration.current
    void fetchAccountProfile(base, session.token, fetch, controller.signal).then(
      (account) => {
        if (!alive() || generation !== activationGeneration.current) return
        setAccountProfile(account)
        setOwnerSlug(account.ownerSlug)
        setSlugFailed(false)
        // A downgrade observed here demotes the session immediately — the
        // Local galleries gate reads session.tier, and persisting keeps the
        // next launch honest too. An upgrade restores the sync the gate
        // suspended — push the catalogue now rather than waiting for the
        // next sign-in or launch.
        if (account.tier && account.tier !== session.tier) {
          const refreshed = { ...session, tier: account.tier }
          setSession(refreshed)
          void storeSession(refreshed).catch(() => {})
          if (catalogueRef.current) void runSync(catalogueRef.current, refreshed)
        }
      },
      () => { if (alive() && generation === activationGeneration.current) setSlugFailed(true) },
    )
    return () => controller.abort()
  }, [base, session, syncState, runSync, accountRevision])

  // Offline mutation reconciliation consumes only complete freshly verified
  // account summaries. It is triggered deliberately — a verified summary
  // load, a new Keep or a completed refresh — never by arbitrary optimistic
  // list edits, and it is guarded by the current session and the verified
  // account both before and after the serialized work. A failed list fetch
  // leaves the previous state untouched rather than masquerading as
  // deletion evidence.
  useEffect(() => {
    if (!reconcileTick) return
    const token = session?.token
    const owner = ownerSlug ?? session?.ownerSlug
    const account = verifiedOfflineAccountRef.current
    if (!session || !token || !owner || !account || !accountGalleries) return
    if (!offlineMaterial || (offlineMaterial.state !== 'active' && offlineMaterial.state !== 'revoked')) return
    if (offlineInspection?.kind !== 'enrolled' || offlineInspection.snapshot !== 'consistent') return
    if (offlineMaterial.account !== account) return
    const summaries = accountGalleries
    let live = true
    void reconcileDesktopOfflineLibrary({
      owner,
      account,
      summaries,
    }).then((result) => {
      // Post-async guard: the session this reconciliation belonged to must
      // still be the current one before its counts or blocks mean anything
      // to this surface.
      if (!live || sessionRef.current?.token !== token) return
      if (result.status !== 'reconciled') return
      setOfflineUpdateNotice(result.notice)
      if (result.blocked > 0) {
        // Blocks advance the authenticated slot — slot-guarded operations
        // like reset must read the current revision, not the launch-time one.
        void inspectDesktopOfflineLaunch().then(onOfflineInspection).catch(() => undefined)
      }
    }).catch((error) => {
      if (!live || sessionRef.current?.token !== token) return
      if (error instanceof OfflineReconciliationError && error.kind === 'snapshot-inconsistent') {
        // The snapshot file alone is inconsistent; the native record and the
        // verified online Library are not. Re-inspection surfaces the exact
        // rebuild state in Settings instead of tearing the whole Library down.
        setOfflineUpdateNotice(null)
        refreshOfflineInspection()
        return
      }
      setRepair(true)
    })
    return () => { live = false }
  }, [reconcileTick])

  // Registering is what earns this Mac its pill ("Mac 1") and colour, and
  // the account's device list is read back so the legend already carries this
  // Mac's own row. It waits for the catalogue because the device id lives
  // there; a failed register only costs the pill until the next launch.
  const deviceId = catalogue?.deviceId
  // One register per launch is enough: the server keeps the kind, number and
  // colour, and only the last-seen stamp moves. The ref keeps a re-render
  // (the session or the catalogue landing in stages) from re-sending it.
  const registeredRef = useRef<string | null>(null)
  useEffect(() => {
    if (!session || !deviceId) return
    const key = `${session.token}:${deviceId}`
    if (registeredRef.current === key) return
    registeredRef.current = key
    let active = true
    void (async () => {
      const kind = await resolveDeviceKind()
      if (!active) return
      setDeviceKind(kind)
      await registerDevice(base, session.token, deviceId, kind).catch(() => null)
      if (!active) return
      const rows = await fetchDevices(base, session.token).catch(() => null)
      if (active && rows) {
        setDevices(rows)
        setRegisteredDeviceId(deviceId)
      }
    })()
    return () => { active = false }
  }, [base, session?.token, deviceId])

  // The theme belongs to the catalogue, not to the stage — and not to the
  // sign-in surface either. While a photograph is in view the class is held
  // off: the curtain is dark in both themes, and a dark `--ink` would leave
  // its copy unreadable. The viewer reads the stored choice itself, for a
  // gallery that has no canvas of its own. Signed out, the
  // login page always launches dark; the stored choice only applies once an
  // owner is actually signed in. The choice itself is remembered either way.
  useEffect(() => {
    if (viewerState || (sessionResolved && !session)) {
      applyTheme('dark', document.documentElement)
      return
    }
    applyTheme(theme, document.documentElement)
    storeTheme(typeof localStorage === 'undefined' ? null : localStorage, theme)
  }, [theme, viewerState, session, sessionResolved])

  // The pane is a modal dialog: focus enters it, Tab stays inside it, and
  // Escape or a backdrop click hands the caret back to the tab that opened it.
  // Add-a-gallery state: the chooser sits in front of two paths — a folder
  // on this Mac (the existing local flow) or a shared cloud link, which
  // follows the web dashboard's verify-then-create contract exactly.
  const [addChooserOpen, setAddChooserOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [addUrl, setAddUrl] = useState('')
  const [addName, setAddName] = useState('')
  const [addCaption, setAddCaption] = useState('')
  const [addChecking, setAddChecking] = useState(false)
  const [addVerifiedTitle, setAddVerifiedTitle] = useState<string | null>(null)
  const [addError, setAddError] = useState<string | null>(null)
  const addVerifySeq = useRef(0)
  const addVerifyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const addEncryptedSession = useRef<EncryptedClientSession | null>(null)

  const addFolder = async () => {
    setNotice(null)
    setBusy(true)
    try {
      await checkCreation()
      const root = await pickGalleryFolder()
      if (!root || !catalogue) return
      const scan = await scanLocalDirectory(root, readDirEntries)
      if (!scan.items.length) {
        setNotice('That folder has no photos Manorama can display')
        return
      }
      const now = new Date().toISOString()
      const record = buildLocalRecord(root, scan, now)
      // Re-picking an existing root replaces its record — same source,
      // fresh scan, new id (the old remote row goes stale and is deleted).
      // The merge runs inside the write queue on the catalogue as it stands
      // when the write executes, so edits that landed during the scan are
      // never overwritten.
      const replaced = (catalogueRef.current ?? catalogue).galleries.find((g) => normalizeRootPath(g.rootPath) === record.rootPath)
      setAvailability((previous) => ({ ...previous, [record.id]: 'available' }))
      const saved = await persistCatalogue((latest) => ({
        ...latest,
        galleries: [...latest.galleries.filter((g) => normalizeRootPath(g.rootPath) !== record.rootPath), record],
      }))
      if (!saved) return
      if (session && replaced) void removeDeviceGallery(base, session.token, replaced)
      setNotice(`${record.title} added.`)
      scrollToGalleryCard(record.id)
      void runSync(saved, session)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'That folder could not be opened')
    } finally {
      setBusy(false)
    }
  }

  /** Live folder moves: the scan controller re-reads folder status as
   *  volumes come and go, and the rows it lands carry where each folder
   *  resolves NOW. Linked records serve from those roots, so a drive that
   *  returns at a different mount point must be re-pointed here — the same
   *  re-pointing the startup refresh does — and committed through the
   *  write queue so it cannot race an in-flight catalogue edit. Nothing
   *  is written when nothing moved, and a row whose folder is absent keeps
   *  its last known root exactly as the startup path leaves it. */
  const refreshReferencedRoots = (status: import('../../packages/core/event-clustering').RawDumpStatus | null) => {
    const rows = status?.folders
    if (!rows?.length) return
    void enqueueCatalogueWrite(async () => {
      const current = catalogueRef.current
      if (!current) return
      let changed = false
      const galleries = current.galleries.map((gallery) => {
        if (!isReferencedRecord(gallery)) return gallery
        const updated = refreshedReferencedRecord(gallery, rows)
        if (updated) changed = true
        return updated ?? gallery
      })
      if (!changed) return
      // Re-pointing is the device's own truth about where its folders
      // are, not an owner edit — it applies even under a sync read-only
      // flag, which is what reconcile means here.
      await commitCatalogue({ ...current, galleries }, true)
    })
  }

  // The CameraRoll surface forwards its status while it is mounted, but a
  // drive does not wait for the surface: unplugging and replugging while
  // the Library is showing must re-point the linked records all the same,
  // or a gallery opened in that window serves from a path the drive no
  // longer answers to. The listener is the catalogue's own — volume
  // events are the shell's broadcast, and the re-pointing is idempotent,
  // so both paths firing together costs nothing.
  const refreshReferencedRootsRef = useRef(refreshReferencedRoots)
  refreshReferencedRootsRef.current = refreshReferencedRoots
  // The listener exists only while there is something for it to protect:
  // a catalogue with no linked galleries has no serving roots to re-point,
  // and the Library's contract is that it holds no raw-dump listeners at
  // all. The first linked creation subscribes it; losing the last one
  // lets it go.
  const hasReferencedGalleries = (catalogueRef.current ?? catalogue)?.galleries.some(isReferencedRecord) ?? false
  useEffect(() => {
    if (!session || !hasReferencedGalleries) return
    let active = true
    let off: (() => void) | undefined
    void eventClusteringClient().changes((reason) => {
      if (!active || reason !== 'volumes') return
      void getRawDumpStatus()
        .then((status) => { if (active) refreshReferencedRootsRef.current(status) })
        .catch(() => {})
    }).then((unsub) => {
      if (!active) { unsub(); return }
      off = unsub
    }).catch(() => {})
    return () => {
      active = false
      off?.()
    }
  }, [session, hasReferencedGalleries])

  /** Registration tail for a linked Camera Roll creation. Nothing copies:
   *  the record is the frozen selection itself, and serving resolves the
   *  scan ids through the lease window when the gallery opens. */
  const registerReferencedEventGallery = async (ids: string[], title: string, scan: import('../../packages/core/event-clustering').RawDumpScanResult) => {
    const now = new Date().toISOString()
    const record = buildReferencedRecord({
      id: crypto.randomUUID(),
      title,
      entries: ids.map((id) => ({ id, name: baseName(id) })),
      scan,
      rootPath: scan.rootPath ?? '',
      now,
    })
    if (!record) throw new Error('The gallery could not be created')
    setAvailability((previous) => ({ ...previous, [record.id]: 'available' }))
    const saved = await persistCatalogue((latest) => ({
      ...latest,
      galleries: [...latest.galleries.filter((g) => g.id !== record.id), record],
    }))
    if (!saved) throw new Error('the catalogue could not be saved locally')
    setNotice(`${record.title} added — linked to the Camera Roll.`)
    setCameraRollOpen(false)
    scrollToGalleryCard(record.id)
    // The record is written — anything from here is a consequence, never a
    // creation failure. A sync rejection must not reach the sheet as
    // "could not be created" for a gallery that safely exists.
    void Promise.resolve(runSync(saved, session)).catch((error) => {
      console.error('[camera-roll] post-creation sync failed', error)
    })
  }

  /** Registration tail for a Camera Roll extraction. The copy bridge has
   *  already produced a real folder inside a user-picked parent; this scans
   *  and persists it through exactly the same catalogue/sync path as a
   *  manually added local gallery. */
  const registerCreatedEventGallery = async (rootPath: string, title: string, copy: { copied: number; failed: string[] }) => {
    const scan = await scanLocalDirectory(rootPath, readDirEntries)
    if (!scan.items.length) throw new Error('The copied gallery folder is empty')
    const now = new Date().toISOString()
    const built = buildLocalRecord(rootPath, scan, now)
    const record: LocalGalleryRecord = {
      ...built,
      creationSource: 'camera-roll',
      title: title.trim().slice(0, 120) || built.title,
    }
    const replaced = (catalogueRef.current ?? catalogue)?.galleries.find((g) => normalizeRootPath(g.rootPath) === record.rootPath)
    setAvailability((previous) => ({ ...previous, [record.id]: 'available' }))
    const saved = await persistCatalogue((latest) => ({
      ...latest,
      galleries: [...latest.galleries.filter((g) => normalizeRootPath(g.rootPath) !== record.rootPath), record],
    }))
    if (!saved) throw new Error('The catalogue could not be saved locally')
    if (session && replaced) void removeDeviceGallery(base, session.token, replaced)
    setNotice(copy.failed.length
      ? `${record.title} added with ${copy.copied} photos. ${copy.failed.length} could not be copied.`
      : `${record.title} added with ${copy.copied} photos.`)
    setCameraRollOpen(false)
    scrollToGalleryCard(record.id)
    void runSync(saved, session)
  }

  /** A ghost is a synced row this Mac owns but no longer has a record for —
   *  a catalogue reset or reinstall dropped the record, not the folder.
   *  Linking re-picks the folder and writes the record under the row's own
   *  id, so the next sync PUTs over it (keeping any published-gallery link
   *  the upsert preserves) and the mirror card becomes a real local card
   *  in one step. */
  const linkGhostFolder = async (ghost: DeviceGallery) => {
    setNotice(null)
    setBusy(true)
    setCardMenu(null)
    try {
      const root = await pickGalleryFolder()
      if (!root || !catalogue) return
      const scan = await scanLocalDirectory(root, readDirEntries)
      if (!scan.items.length) {
        setNotice('That folder has no photos Manorama can display')
        return
      }
      const { sourceKind, mountPoint } = classifyRoot(root)
      const now = new Date().toISOString()
      const record: LocalGalleryRecord = {
        id: ghost.id,
        title: ghost.title || galleryTitleForRoot(root),
        rootPath: root,
        sourceKind,
        ...(mountPoint ? { mountPoint } : {}),
        itemCount: scan.truncated ?? scan.items.length,
        items: scan.items,
        addedAt: now,
        lastSeenAt: now,
        // The row's account policy survives the relink even if the next
        // mirror read fails — the lock is already known on this client.
        ...(ghost.readOnly ? { readOnly: true, readOnlyObservedAt: Date.now() } : {}),
        // The row was hidden account-wide — the relinked record must keep
        // that flag or the next sync PUTs it back visible.
        ...(ghost.hidden ? { hiddenAt: now } : {}),
      }
      // Same staleness rule as addFolder: the merge runs inside the write
      // queue on the catalogue as it stands when the write executes.
      const replaced = (catalogueRef.current ?? catalogue).galleries.find((g) => g.rootPath === root && g.id !== ghost.id)
      setAvailability((previous) => ({ ...previous, [record.id]: 'available' }))
      const saved = await persistCatalogue((latest) => ({
        ...latest,
        galleries: [...latest.galleries.filter((g) => g.rootPath !== root && g.id !== ghost.id), record],
      }))
      if (!saved) return
      if (session && replaced) void removeDeviceGallery(base, session.token, replaced)
      setNotice(`“${record.title}” is linked to this Mac again.`)
      scrollToGalleryCard(record.id)
      void runSync(saved, session)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'That folder could not be opened')
    } finally {
      setBusy(false)
    }
  }

  // MARK: - Drag-and-drop folder add
  //
  // The shell owns the security scopes: a drop lands directories in a
  // pending set the page may scan and thumbnail but not yet keep.
  // `commitDroppedRoots` books the chosen ones into the folder store —
  // the same grant `pickGalleryRoot` writes — and `discardDroppedRoots`
  // releases everything else, including the whole set on Cancel, Escape,
  // a free-tier drop, or a drop over an open viewer. Page-side paths are
  // lookup keys only; a path that is not pending grants nothing.

  /** One dropped folder, no sheet: the addFolder pipeline with the grant
   *  commit deferred until the scan proves the folder is worth keeping.
   *  `gen` is the drop's review generation — a second drop that lands
   *  while this one's scan/commit is in flight retires every write it
   *  could still make, and its discards name only this drop's own path so
   *  a newer drop's pending set can never be released by accident. */
  const addDroppedFolder = async (path: string, gen: number, seq?: number) => {
    const ownsReview = () => gen === dropScanRef.current
    setNotice(null)
    setBusy(true)
    try {
      // Already catalogued is not an error — it is the card the owner is
      // looking at, so the answer is its card, not a second record.
      const existing = findExistingRecord(catalogueRef.current?.galleries ?? [], path)
      if (existing) {
        if (ownsReview()) {
          setNotice(`“${existing.title}” is already in your library.`)
          scrollToGalleryCard(existing.id)
        }
        void discardDroppedRoots([path])
        return
      }
      await checkCreation()
      const scan = await scanLocalDirectory(path, readDirEntries)
      if (!scan.items.length) {
        if (ownsReview()) {
          setNotice('That folder has no photos Manorama can display')
          void discardDroppedRoots([path])
        }
        return
      }
      // The generation must still be ours when the commit fires — and the
      // native side checks the drop's sequence itself, closing the gap
      // between this check and the invoke landing.
      if (!ownsReview()) return
      const committed = await commitDroppedRoots([path], seq)
      if (!committed.some((committedPath) => normalizeRootPath(committedPath) === path)) {
        if (ownsReview()) setNotice('That folder could not be opened')
        return
      }
      const record = buildLocalRecord(path, scan, new Date().toISOString())
      setAvailability((previous) => ({ ...previous, [record.id]: 'available' }))
      // The commit answered — those grants are durable now whether or not
      // the review is still ours, so the record reconciles regardless of
      // generation. Only the review's own state stays generation-gated.
      const saved = await persistCatalogue((latest) => ({
        ...latest,
        galleries: [...latest.galleries.filter((g) => normalizeRootPath(g.rootPath) !== record.rootPath), record],
      }))
      if (!saved) return
      if (ownsReview()) {
        setNotice(`${record.title} added.`)
        scrollToGalleryCard(record.id)
      }
      void runSync(saved, session)
    } catch (error) {
      if (ownsReview()) {
        setNotice(error instanceof Error ? error.message : 'That folder could not be opened')
        void discardDroppedRoots([path])
      }
    } finally {
      if (ownsReview()) setBusy(false)
    }
  }

  const handleFolderDrop = (rawPaths: string[], seq?: number) => {
    const paths = dedupeDroppedPaths(rawPaths)
    const { blocked } = dropContextRef.current
    // Drops belong to the Library surface alone — over an open viewer they
    // are ignored and the pending scopes go back. While the catalogue is
    // still loading the drop waits instead: the grants stay pending and
    // the paths replay through here once the Library can act on them.
    if (blocked) {
      if (catalogueRef.current === null && !viewerState && !accountViewer && !eventViewerOpen) {
        pendingDropPaths.current = { paths, drop: seq }
      } else {
        // Named, not all — a later drop may already own the pending set
        // by the time this invoke lands.
        void discardDroppedRoots(paths)
      }
      return
    }
    // A drop with nothing usable still owes the pending set its discard —
    // the shell counted loose files and packages separately.
    if (!paths.length) {
      setNotice("Drop folders of photographs — loose files aren't added.")
      void discardDroppedRoots(paths)
      return
    }
    // A fresh drop supersedes whatever the sheet was reviewing — the shell
    // has already released the previous pending set, and the generation
    // bump retires the old scan's late arrivals and any in-flight commit's
    // remaining writes (they check the generation before touching the
    // review). The busy flag moves to the new owner the same way.
    dropScanRef.current += 1
    dropTokenRef.current = seq
    setDropSheet(null)
    setDropCandidates([])
    setDropSelected(new Set())
    setDropCommitting(false)
    setBusy(false)
    if (paths.length === 1) {
      void addDroppedFolder(paths[0], dropScanRef.current, seq)
      return
    }
    setDropSheet({ paths })
    const scanId = dropScanRef.current
    const existing = existingRootMap(catalogueRef.current?.galleries ?? [])
    void scanDroppedFolders(paths, {
      readDir: readDirEntries,
      existing,
      onCandidate: (candidate) => {
        if (scanId !== dropScanRef.current) return
        setDropCandidates((previous) =>
          previous.some((known) => known.path === candidate.path) ? previous : [...previous, candidate])
        if (candidate.state === 'new') {
          setDropSelected((previous) => previous.has(candidate.path) ? previous : new Set(previous).add(candidate.path))
        }
      },
    })
  }
  dropHandlerRef.current = handleFolderDrop

  // Replay a drop that arrived during catalogue load. The handler re-reads
  // the live context, so by the time this fires the surface and tier are
  // the ones the drop actually sees.
  useEffect(() => {
    const pending = pendingDropPaths.current
    if (!pending || catalogue === null || viewerState || accountViewer || eventViewerOpen) return
    pendingDropPaths.current = null
    dropHandlerRef.current(pending.paths, pending.drop)
  }, [catalogue, viewerState, accountViewer, eventViewerOpen])

  const toggleDropCandidate = (path: string) => {
    const candidate = dropCandidates.find((c) => c.path === path)
    if (candidate) setDropSelected((previous) => toggleSelection(previous, candidate))
  }
  const selectAllDropCandidates = (select: boolean) => {
    setDropSelected(selectAllSelection(dropCandidates, select))
  }
  const closeDropSheet = () => {
    if (dropCommitting) return
    dropScanRef.current += 1
    setDropSheet(null)
    setDropCandidates([])
    setDropSelected(new Set())
    // Named, not all: a drop that landed shell-side but has not dispatched
    // its event yet owns whatever else is pending — it survives this.
    void discardDroppedRoots(dropSheet?.paths)
  }
  const commitDropSheet = async () => {
    if (dropCommitting || !dropSheet) return
    dropScanRef.current += 1
    // The commit owns the review only at this generation — a second drop
    // landing while the native call is in flight retires every review-state
    // write below. Committed roots still reconcile into the catalogue:
    // their grants are already durable regardless of who owns the sheet.
    const gen = dropScanRef.current
    const seq = dropTokenRef.current
    const ownsReview = () => gen === dropScanRef.current
    const selected = dropCandidates.filter((c) => c.state === 'new' && dropSelected.has(c.path))
    if (!selected.length) return
    setDropCommitting(true)
    try {
      await checkCreation()
      const committed = await commitDroppedRoots(selected.map((c) => c.path), seq)
      const committedPaths = new Set(committed.map(normalizeRootPath))
      // Whatever the shell still holds of THIS drop — deselected rows,
      // folders past the sheet's cap, a path that stopped being pending —
      // goes back at once, by name: an unscoped discard would also release
      // a newer drop's pending set. A stale completion skips the call
      // entirely — the shell already released this set for the new drop.
      const leftover = dropSheet.paths.filter((p) => !committedPaths.has(normalizeRootPath(p)))
      if (ownsReview() && leftover.length) await discardDroppedRoots(leftover)
      const now = new Date().toISOString()
      const records = selected
        .filter((c) => committedPaths.has(c.path))
        .map((c) => recordForCandidate(c, now))
      if (ownsReview()) {
        setDropSheet(null)
        setDropCandidates([])
        setDropSelected(new Set())
      }
      if (!records.length) {
        if (ownsReview()) setNotice('Those folders could not be remembered')
        return
      }
      setAvailability((previous) => {
        const next = { ...previous }
        for (const record of records) next[record.id] = 'available'
        return next
      })
      // One write for the whole drop, in dropped order — the same merge a
      // single addFolder performs, applied to every committed record.
      // Committed grants are durable: their records reconcile into the
      // catalogue even when a newer drop owns the review now.
      const addedRoots = new Set(records.map((record) => record.rootPath))
      const saved = await persistCatalogue((latest) => ({
        ...latest,
        galleries: [...latest.galleries.filter((g) => !addedRoots.has(normalizeRootPath(g.rootPath))), ...records],
      }))
      if (!saved) return
      const missed = selected.length - records.length
      if (ownsReview()) {
        setNotice(missed === 0
          ? `${records.length} ${records.length === 1 ? 'gallery' : 'galleries'} added.`
          : `${records.length} of ${selected.length} added — ${missed} ${missed === 1 ? 'folder' : 'folders'} could not be remembered.`)
        scrollToGalleryCard(records[0].id)
      }
      void runSync(saved, session)
    } catch (error) {
      if (ownsReview()) {
        setDropSheet(null)
        setDropCandidates([])
        setDropSelected(new Set())
        void discardDroppedRoots(dropSheet.paths)
        setNotice(error instanceof Error ? error.message : 'Those folders could not be remembered')
      }
    } finally {
      if (ownsReview()) setDropCommitting(false)
    }
  }

  // The verification contract is the web dashboard's: a plausible URL earns a
  // debounced check, a committed edit checks immediately, and the optional
  // name/caption fields only appear after the link scans clean.
  const resetAddVerification = () => {
    if (addVerifyTimer.current) {
      clearTimeout(addVerifyTimer.current)
      addVerifyTimer.current = null
    }
    addVerifySeq.current += 1
    addEncryptedSession.current?.dispose()
    addEncryptedSession.current = null
    setAddVerifiedTitle(null)
    setAddChecking(false)
  }

  // A manorama gallery link carries the provider share — and the gallery
  // key — in its # fragment. The decoded share is the real add target for
  // every step; the key is used locally only and never enters a request.
  // Links already provider shares (MEGA's own #key included) open verbatim.
  const galleryAddTarget = (url: string): string =>
    url.includes('#') ? (encryptedSourceFromGalleryHash(url.slice(url.indexOf('#'))) ?? url) : url

  const verifyAddUrl = async (url: string) => {
    if (!session) return
    const seq = ++addVerifySeq.current
    setAddChecking(true)
    try {
      const target = galleryAddTarget(url)
      if (isEncryptedSourceUrl(target)) {
        const { openEncryptedSource } = await import('../../app/lib/encrypted-client')
        const encrypted = await openEncryptedSource(target)
        const { title } = await encrypted.listing
        if (seq !== addVerifySeq.current) { encrypted.dispose(); return }
        addEncryptedSession.current?.dispose()
        addEncryptedSession.current = encrypted
        setAddError(null)
        setAddVerifiedTitle(title)
        setAddName((current) => (current.trim() ? current : title))
        return
      }
      // The fragment is URL data, not a secret to strip: iCloud shared
      // albums carry their album token in it, so the link goes to the scan
      // verbatim — the same body the web dashboard posts. The only
      // fragment that must stay in device custody is an encrypted
      // source's key, and those return above before this line.
      const result = await scanGalleryLink(base, session.token, target)
      if (seq !== addVerifySeq.current) return
      if (result.status < 200 || result.status >= 300 || !result.scan) {
        setAddVerifiedTitle(null)
        setAddError(result.error || 'That link could not be read')
        return
      }
      setAddError(null)
      const title = result.scan.title ?? ''
      setAddVerifiedTitle(title)
      // The scanned name pre-fills only an untouched field — a name typed
      // while the scan was in flight is never clobbered.
      setAddName((current) => (current.trim() ? current : title))
    } catch (error) {
      if (seq === addVerifySeq.current) setAddError(friendlySourceError(error))
    } finally {
      if (seq === addVerifySeq.current) setAddChecking(false)
    }
  }

  const onAddUrlChange = (value: string) => {
    setAddUrl(value)
    setAddError(null)
    resetAddVerification()
    const url = value.trim()
    if (/^https?:\/\/\S+\.\S+/.test(url)) {
      addVerifyTimer.current = setTimeout(() => void verifyAddUrl(url), 700)
    }
  }

  const onAddUrlCommit = (value: string) => {
    setAddUrl(value)
    setAddError(null)
    resetAddVerification()
    const url = value.trim()
    if (/^https?:\/\/\S+\.\S+/.test(url)) void verifyAddUrl(url)
  }

  const closeAddSheet = () => {
    setAddOpen(false)
    setAddUrl('')
    setAddName('')
    setAddCaption('')
    setAddError(null)
    resetAddVerification()
  }

  const refreshAccountGalleries = async (token: string) => {
    const galleries = await fetchAccountGalleries(base, token).catch(() => null)
    if (sessionRef.current?.token !== token) return
    if (galleries) { setAccountGalleries(galleries); setReconcileTick((tick) => tick + 1) }
    // Mutations change the shared cloud + mirror count, not merely this list.
    setAccountRevision((revision) => revision + 1)
  }

  // The Refresh command: the lists again, then a look at every source. An
  // open gallery has nothing to refresh, and is never closed to do it.
  const refreshLibrary = () => {
    if (settleRefresh.current || !session || viewerState || accountViewer || eventViewerOpen) return
    if (navigator.onLine === false) { setNotice('You’re offline. Try again when you reconnect.'); return }
    const finish = (ok: boolean) => {
      clearTimeout(giveUp)
      settleRefresh.current = null
      if (!ok) checkSourcesNow.current = false
      showRing(refreshRingRef.current, 'idle')
    }
    const giveUp = setTimeout(() => {
      finish(false)
      setNotice('Your Library could not be refreshed. Try again.')
    }, REFRESH_TIMEOUT_MS)
    settleRefresh.current = finish
    checkSourcesNow.current = true
    showRing(refreshRingRef.current, 'busy', 1)
    setAccountRevision((revision) => revision + 1)
  }
  const refreshLibraryRef = useRef(refreshLibrary)
  refreshLibraryRef.current = refreshLibrary
  useEffect(() => {
    const refresh = () => refreshLibraryRef.current()
    const release = onRefreshCommand(refresh)
    const retract = publishRefresh(refresh)
    return () => { release(); retract() }
  }, [])

  // Library-load source freshness (#208): probe each editable source
  // gallery whose check is older than a day and refresh the ones that
  // moved — the same contract the web Library runs. 'device' answers run
  // the compare here when this shell holds the source key and report the
  // verdict back, stamping the shared check. Sequential, every failure
  // swallowed — the list landing again is what re-arms the loop, and the
  // server stamp keeps a refetch from re-probing.
  useEffect(() => {
    if (!session || !accountGalleries?.length) return
    const force = checkSourcesNow.current
    checkSourcesNow.current = false
    const isDue = force ? sourceCheckDueOnRequest : sourceCheckDue
    const due = accountGalleries.filter((gallery) =>
      gallery.sourceUrl && !gallery.readOnly && isDue(gallery.lastSourceCheckAt))
    if (!due.length) return
    let live = true
    const probeEncrypted = async (gallery: GallerySummary): Promise<boolean> => {
      if (!gallery.id) return false
      const source = await desktopKeyStore().get(gallery.id)
      // This device holds no key — the honest skip, nothing is reported.
      if (!source) return false
      const { openEncryptedSource } = await import('../../app/lib/encrypted-client')
      const enc = await openEncryptedSource(source)
      try {
        const listing = await enc.listing
        const outcome = deviceListingOutcome(gallery.images, listing)
        await probeAccountGallery(base, session.token, gallery.slug, { reported: outcome }).catch(() => null)
        if (outcome !== 'changed') return false
        await protectGalleryMutation(gallery.id)
        await refreshAccountGallery(base, session.token, gallery.slug, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ manifest: { provider: enc.provider, sourceUrl: enc.sourceUrl, ...listing } }),
        })
        return true
      } finally {
        enc.dispose()
      }
    }
    const probeOne = async (gallery: GallerySummary): Promise<boolean> => {
      const probe = await probeAccountGallery(base, session.token, gallery.slug, force ? { force } : {})
      if (!probe) return false
      if (probe.status === 'device') return probeEncrypted(gallery)
      if (probe.status !== 'changed') return false
      await protectGalleryMutation(gallery.id)
      await refreshAccountGallery(
        base, session.token, gallery.slug,
        await refreshRequestInit({ id: gallery.id, sourceUrl: gallery.sourceUrl, keyStore: desktopKeyStore() }),
      )
      return true
    }
    void (async () => {
      let touched = false
      for (const gallery of due) {
        if (!live) return
        try { touched = (await probeOne(gallery)) || touched } catch { /* one gallery's failure never stalls the rest */ }
      }
      if (touched && live) await refreshAccountGalleries(session.token)
    })()
    return () => { live = false }
  }, [accountGalleries, session, base])

  // App freshness: the release pointer is checked once the Library is up.
  // A newer published version becomes the dismissible banner and the
  // Settings row; dismissal is per-version, so the next release re-arms.
  const [appUpdate, setAppUpdate] = useState<AppUpdate | null>(null)
  useEffect(() => {
    if (!session || !catalogue) return
    let live = true
    void checkDesktopAppUpdate()
      .then((update) => { if (live) setAppUpdate(update) })
      .catch(() => {})
    return () => { live = false }
  }, [session?.token, !!catalogue])
  const pendingUpdate = updateStillPending(appUpdate, prefs.dismissedUpdateVersion)
  const dismissUpdate = () => {
    if (!appUpdate) return
    void persistPrefs({ ...prefs, dismissedUpdateVersion: appUpdate.version }).catch(() => {})
  }

  // The sync passphrase, for the whole machine rather than one open gallery at
  // a time. This Mac or PC is usually where the links were pasted, so it holds
  // the keys the owner's phone is missing. Once the passphrase has been
  // entered here, every key it holds is shared, and every key another device
  // shared arrives, without asking again.
  const [keySyncEnrolled, setKeySyncEnrolled] = useState(false)
  const [keySyncSheet, setKeySyncSheet] = useState<KeyVaultStatus | null>(null)
  const [keyEpoch, setKeyEpoch] = useState(0)
  useEffect(() => subscribeGalleryKeys(() => setKeyEpoch((epoch) => epoch + 1)), [])
  const hasEncryptedGalleries = accountGalleries?.some((gallery) => gallery.sourceUrl && isEncryptedSourceUrl(gallery.sourceUrl)) ?? false
  useEffect(() => {
    if (!session || !accountGalleries) { setKeySyncEnrolled(false); setKeySyncSheet(null); return }
    let live = true
    void syncGalleryKeysIfEnrolled(accountGalleries).catch(() => null)
      .then(() => isKeySyncEnrolled())
      .then((enrolled) => { if (live) setKeySyncEnrolled(enrolled) })
      .catch(() => undefined)
    return () => { live = false }
  }, [session?.token, accountGalleries])
  const openKeySync = async () => {
    // An unreadable answer is not "none": it must never offer a second vault.
    const status = await keyVaultStatus()
    if (!status) { setNotice('Connect to the internet to set up your sync passphrase.'); return }
    setKeySyncSheet(status)
  }

  // Encrypted cards only produce a full link — the shareable form with the
  // fragment key — when this device holds it in custody. The map mirrors
  // the web dashboard's galleryHashes; a card without a hash shares its
  // keyless address and the sheet says so instead of pretending.
  useEffect(() => {
    let live = true
    for (const gallery of accountGalleries ?? []) {
      if (gallery.manifestVersion !== 2 || !gallery.id || !gallery.sourceUrl || !isEncryptedSourceUrl(gallery.sourceUrl)) continue
      void desktopKeyStore().get(gallery.id).then((source) => {
        if (!live || !gallery.id) return
        // A resolved check marks the gallery either way: keyed cards earn
        // their full link hash, keyless ones settle as locked rather than
        // staying an unexplained blank cover.
        setKeyChecked((previous) => previous.has(gallery.id!) ? previous : new Set(previous).add(gallery.id!))
        if (!source) return
        const hash = galleryHashForSource(source, gallery.id)
        setGalleryHashes((previous) => previous[gallery.id!] === hash ? previous : { ...previous, [gallery.id!]: hash })
      })
    }
    return () => { live = false }
  }, [accountGalleries, keyEpoch])

  // The card menu's account actions — the same calls the web dashboard
  // issues, against manorama.xyz with the desktop session's bearer. Every
  // mutation refetches the summaries so strip/compact and pin flags move
  // together rather than drifting.
  const togglePin = async (gallery: GallerySummary) => {
    if (!session) return
    const pinning = !gallery.pinnedAt
    setCardMenu(null)
    setMenuRemove(false)
    setBusy(true)
    try {
      await setAccountGalleryPin(base, session.token, gallery.slug, pinning)
      await refreshAccountGalleries(session.token)
      setNotice(pinning ? `“${gallery.title || gallery.slug}” pinned` : `“${gallery.title || gallery.slug}” unpinned`)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'That gallery could not be pinned')
    } finally {
      setBusy(false)
    }
  }

  // The local pin — same display contract as the account pin (a strip in
  // "Pinned galleries" while the card keeps its Local grid slot) but
  // persisted into catalogue.json, not the API: a local record has no
  // server row to PATCH.
  const toggleLocalPin = async (record: LocalGalleryRecord) => {
    if (!catalogue) return
    const pinning = !record.pinnedAt
    setCardMenu(null)
    setMenuRemove(false)
    setBusy(true)
    try {
      const saved = await persistCatalogue((latest) => ({
        ...latest,
        galleries: latest.galleries.map((gallery) => gallery.id === record.id
          ? { ...gallery, pinnedAt: pinning ? new Date().toISOString() : null } : gallery),
      }))
      if (!saved) return
      setNotice(pinning ? `“${record.title}” pinned` : `“${record.title}” unpinned`)
    } catch {
      setNotice('That gallery could not be pinned')
    } finally {
      setBusy(false)
    }
  }

  /** Forget a device: the account drops it, and the Local gallery rows it
   *  published go with it — they are the same fact. A device still in use
   *  re-registers on its next launch with a new number and colour. */
  const forgetDeviceConfirmed = async (device: Device) => {
    if (!session) return
    setBusy(true)
    try {
      // The server delete sweeps every mirror the device published, so the
      // same mutation protection the mirror-menu path applies must land
      // first, in the same order: a failed block stops the send entirely.
      await protectDeviceMirrorsBeforeForget(session.token, device.id)
      await forgetDevice(base, session.token, device.id)
      setDevices((current) => current.filter((row) => row.id !== device.id))
      setDeviceRows((current) => current.filter((row) => row.deviceId !== device.id))
      setNotice(`Forgot that ${DEVICE_KIND_NAME[device.kind]} — its Local galleries are off the list`)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'That device could not be forgotten')
    } finally {
      setBusy(false)
    }
  }

  const removeDeviceGalleryConfirmed = async (gallery: DeviceGallery) => {
    if (deviceRows.find((row) => row.id === gallery.id)?.readOnly) { setNotice(GALLERY_READ_ONLY_MESSAGE); return }
    if (!session) return
    setBusy(true)
    try {
      await protectGalleryMutation(gallery.id)
      await deleteDeviceGalleryRecord(base, session.token, gallery.id)
      setDeviceRows((current) => current.filter((row) => row.id !== gallery.id))
      setCardMenu(null)
      setMenuRemove(false)
      setNotice('Gallery removed')
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'That gallery could not be removed')
    } finally {
      setBusy(false)
    }
  }

  /** Forget the device a mirror belongs to — even one the device list no
   *  longer knows. The mirror row itself carries the device id, so this is
   *  the one path that still reaches a device whose row expired or was swept:
   *  the server deletes every mirror that device published, read-only rows
   *  included, because the device and its presence are one record. */
  const forgetUnlistedDevice = async (deviceId: string) => {
    if (!session) return
    setBusy(true)
    try {
      await protectDeviceMirrorsBeforeForget(session.token, deviceId)
      await forgetDevice(base, session.token, deviceId)
      setDevices((current) => current.filter((row) => row.id !== deviceId))
      setDeviceRows((current) => current.filter((row) => row.deviceId !== deviceId))
      setForgetDeviceId(null)
      setNotice('Forgot that device — its Local galleries are off the list')
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'That device could not be forgotten')
    } finally {
      setBusy(false)
    }
  }

  // "View source" resolves the full provider link for encrypted galleries —
  // the stored sourceUrl is keyless; this device's custody holds the key.
  const openSourceResolved = async (gallery: GallerySummary) => {
    if (!gallery.sourceUrl) return
    if (gallery.manifestVersion !== 2 || !gallery.id || !isEncryptedSourceUrl(gallery.sourceUrl)) return
    const source = await desktopKeyStore().get(gallery.id).catch(() => null)
    if (source) openExternal(source)
  }

  const addGallerySubmit = async (input: { url: string; name: string; caption: string }) => {
    const url = input.url.trim()
    if (!url || !session) return
    setAddError(null)
    setBusy(true)
    try {
      // The same normalization verification applied — for a manorama
      // link this is the decoded provider share; for anything else it is
      // the link itself, fragment included: iCloud album tokens live in
      // the fragment and providers' share data is legitimate URL content.
      // An encrypted source's key fragment still never enters the body —
      // the manifest below replaces this object entirely for those.
      const target = galleryAddTarget(url)
      let body: Record<string, unknown> = {
        url: target,
        ...(input.name ? { title: input.name } : {}),
        ...(input.caption ? { caption: input.caption } : {}),
      }
      if (isEncryptedSourceUrl(target)) {
        const encrypted =
          addEncryptedSession.current ??
          (await (await import('../../app/lib/encrypted-client')).openEncryptedSource(target))
        addEncryptedSession.current = encrypted
        const listing = await encrypted.listing
        body = {
          manifest: {
            provider: encrypted.provider,
            sourceUrl: encrypted.sourceUrl,
            ...listing,
          },
          ...(input.name ? { title: input.name } : {}),
          ...(input.caption ? { caption: input.caption } : {}),
        }
      }
      const result = await createAccountGallery(base, session.token, body)
      // The link's fragment is the gallery key — it never reached the
      // server (the manifest above carries the keyless source). Keep it
      // in this device's custody so the new card opens in-app rather than
      // on a locked web page.
      if (isEncryptedSourceUrl(target) && result.gallery?.id) {
        await desktopKeyStore().put(result.gallery.id, target).catch(() => {})
      }
      if (result.status === 409 && result.gallery) {
        await refreshAccountGalleries(session.token)
        closeAddSheet()
        scrollToGalleryCard(result.gallery.slug)
        setNotice(result.error || 'That link is already one of your galleries.')
        return
      }
      if (result.status < 200 || result.status >= 300 || !result.gallery) {
        setAddError(result.error || 'That gallery could not be added')
        return
      }
      await refreshAccountGalleries(session.token)
      closeAddSheet()
      scrollToGalleryCard(result.gallery.slug)
      setNotice(`${result.gallery.title ?? 'Gallery'} added.`)
    } catch (error) {
      setAddError(friendlySourceError(error))
    } finally {
      setBusy(false)
    }
  }

  const rescan = async (record: LocalGalleryRecord) => {
    requireLocalEdit(record.id)
    if (!catalogue) return
    // A linked gallery has no folder of its own: rescanning its root path
    // would replace the scan's photographs with whatever directory contents
    // happened to answer. Refresh belongs to the gallery it references.
    if (isReferencedRecord(record)) throw new Error('A linked gallery is refreshed from the gallery it references.')
    setNotice(`Refreshing “${record.title}”…`)
    // A remounted card needs its scope granted again — runtime scopes do
    // not survive eject + relaunch.
    await registerSavedGalleryRoots().catch(() => {})
    const status = await probeAvailability(record, pathExists)
    setAvailability((previous) => ({ ...previous, [record.id]: status }))
    if (status === 'unavailable') {
      // An ejected source drops its open views; the record itself stays.
      if (viewerState?.galleryId === record.id) setViewerState(null)
      throw new Error('The source is unavailable — reconnect it, then rescan.')
    }
    let updated: LocalGalleryRecord
    let next: LocalCatalogue
    try {
      const scan = await scanLocalDirectory(record.rootPath, readDirEntries)
      updated = {
        ...record,
        // The persisted order is user data — the scan folds into it:
        // arranged items hold position, new files append in scan order.
        items: mergeRescannedItems(scan.items, record.items),
        itemCount: scan.truncated ?? scan.items.length,
        lastSeenAt: new Date().toISOString(),
      }
      next = {
        ...catalogue,
        galleries: catalogue.galleries.map((g) => (g.id === record.id ? updated : g)),
      }
    } catch (reason) {
      // A genuine source read failure may mark the source unavailable.
      setAvailability((previous) => ({ ...previous, [record.id]: 'unavailable' }))
      throw reason instanceof Error ? reason : new Error('The source could not be read again')
    }
    // Persist through the shared queue, exactly like rename/remove: the
    // rescan merges into the catalogue as it stands when the write runs, so
    // a concurrent mirror lock on another gallery cannot invalidate the save.
    const saved = await persistCatalogue((latest) => {
      const scanned = latest.galleries.find((gallery) => gallery.id === record.id)
      if (!scanned) throw new Error('That gallery is no longer in the catalogue')
      const mergedRecord = { ...scanned, items: updated.items, itemCount: updated.itemCount, lastSeenAt: updated.lastSeenAt }
      return { ...latest, galleries: latest.galleries.map((gallery) => (gallery.id === record.id ? mergedRecord : gallery)) }
    })
    if (!saved) throw new Error('The catalogue could not be saved locally')
    updated = saved.galleries.find((gallery) => gallery.id === record.id) ?? updated
    setNotice(updated.items.length ? `“${record.title}” refreshed` : 'That source has no photos Manorama can display')
    void runSync(saved, session)
  }

  const refreshFromMenu = async (menu: Extract<CardMenu, { kind: 'account' | 'local' }>) => {
    if (busy || (menu.kind === 'account' && (!session || accountReadOnly(menu.gallery)))) return
    setCardMenu(null)
    setBusy(true)
    try {
      if (menu.kind === 'local') {
        await rescan(menu.record)
      } else if (session) {
        const gallery = menu.gallery
        setNotice(`Refreshing “${gallery.title || gallery.slug}”…`)
        await protectGalleryMutation(gallery.id)
        await refreshAccountGallery(base, session.token, gallery.slug, {
          ...(await refreshRequestInit({ id: gallery.id, sourceUrl: gallery.sourceUrl, keyStore: desktopKeyStore() })),
          signal: AbortSignal.timeout(120_000),
        })
        await refreshAccountGalleries(session.token)
        setNotice(`“${gallery.title || gallery.slug}” refreshed`)
      }
    } catch (error) {
      const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined
      setNotice(name === 'TimeoutError' || name === 'AbortError'
        ? 'That refresh is taking too long. The gallery may still be updating, so check your Library or try again.'
        : error instanceof Error ? error.message : 'That gallery could not be refreshed')
    } finally {
      setBusy(false)
    }
  }

  /** Forget the share sheet, its step, and any in-flight upload together. */
  const resetShare = () => {
    setShareOpen(false)
    setShareGalleryId(null)
    setShareStep('choose')
    setShareUploading(false)
    shareStepRef.current = 'choose'
    shareUploadingRef.current = false
  }

  const remove = async (record: LocalGalleryRecord) => {
    requireLocalEdit(record.id)
    if (!catalogue) return
    if (session) {
      await protectGalleryMutation(record.id)
      await removeDeviceGallery(base, session.token, record)
    }
    const next = { ...catalogue, galleries: catalogue.galleries.filter((g) => g.id !== record.id) }
    // Persist first: the Library entry only goes once the private store has
    // acknowledged the write — a failed save keeps the record and surfaces the
    // reason inside the confirmation sheet.
    assertCatalogueMutation(catalogueRef.current ?? catalogue!, next)
    await writeCatalogueFile(serializeLocalCatalogue(next))
    catalogueRef.current = next
    setCatalogue(next)
    if (viewerState?.galleryId === record.id) setViewerState(null)
    await desktopVault.clearGallery(libraryScope(localCoverGalleryId(record.id))).catch(() => {})
    // The catalogue entry goes; nothing on disk is touched, ever.

    // The acknowledgement is what returns to the Library.
    closeDetails()
  }

  const openDetails = (record: LocalGalleryRecord) => {
    const url = new URL(window.location.href)
    url.searchParams.set('details', record.id)
    window.history.pushState({ manoramaDetails: true }, '', url)
    setDetailsId(record.id)
    resetShare()
  }

  const closeDetails = () => {
    // An upload in flight owns the details surface — Back must not dismiss it
    // mid-transfer; it can leave once the upload settles.
    if (shareUploading) return
    resetShare()
    setDetailsId(null)
    if (window.history.state?.manoramaDetails) {
      window.history.back()
      return
    }
    const url = new URL(window.location.href)
    url.searchParams.delete('details')
    window.history.replaceState(null, '', url)
  }

  const dismissShare = () => {
    if (shareUploading) return
    // A dismissal mid-connect must settle the pending flow so the next attempt
    // starts clean — the same settle ShareFlow's own close performs.
    if (shareStep === 'connecting') cancelProviderConnect()
    resetShare()
  }

  const presentShare = (id: string) => {
    setShareGalleryId(id)
    setShareStep('choose')
    setShareUploading(false)
    setShareOpen(true)
    shareStepRef.current = 'choose'
    shareUploadingRef.current = false
  }

  const openShareForGallery = (id: string) => {
    if (localReadOnly(id)) { setNotice(GALLERY_READ_ONLY_MESSAGE); return }
    const record = catalogueRef.current?.galleries.find((gallery) => gallery.id === id)
      ?? catalogue?.galleries.find((gallery) => gallery.id === id)
    if (!record) return
    if (!isReferencedRecord(record)) {
      void checkCreation().then(() => presentShare(id)).catch((error) => setNotice(error.message))
      return
    }
    // Graduation is the product's own rule: publishing needs bytes the
    // user controls, so a linked gallery becomes a copy first — same
    // gallery, same id, new storage truth.
    void (async () => {
      try {
        await checkCreation()
        requireLocalEdit(id)
        const parentPath = await pickGalleryFolder()
        if (!parentPath) return
        const ids = visibleItemsFor(record).map((item) => item.id)
        const copy = await eventClusteringClient().copyAssets({
          ids, parentPath, folderName: galleryFolderNameForTitle(record.title),
        })
        const outcome = await graduateReferencedRecord(record, {
          parentPath, copy, readDir: readDirEntries,
        })
        if (outcome.kind !== 'graduated') {
          setNotice('None of those photographs could be copied — the gallery stays linked.')
          return
        }
        const saved = await persistCatalogue((latest) => ({
          ...latest,
          galleries: latest.galleries.map((gallery) => gallery.id === record.id ? outcome.record : gallery),
        }))
        if (!saved) throw new Error('The catalogue could not be saved locally')
        void runSync(saved, session)
        if (outcome.failed.length) {
          setNotice(`${outcome.failed.length} photographs could not be copied and will not publish.`)
        }
        presentShare(record.id)
      } catch (error) {
        setNotice(error instanceof Error ? error.message : 'The gallery could not be prepared for publishing.')
      }
    })()
  }

  /** The card menu's "Open folder" — reveals the gallery's root in Finder
      through the grant-scoped bridge command. */
  const revealFolder = async (record: LocalGalleryRecord) => {
    setCardMenu(null)
    setMenuRemove(false)
    try {
      await revealGalleryRoot(record.rootPath)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'That folder could not be opened')
    }
  }

  /** The card menu's "Copy link" for a cloud gallery — the address lands
   *  on the clipboard, ready to paste. Nothing else leaves the app. */
  const copyGalleryLink = async (gallery: GallerySummary) => {
    setCardMenu(null)
    setMenuRemove(false)
    const url = `${accountGalleryUrl(gallery)}${gallery.id ? galleryHashes[gallery.id] ?? '' : ''}`
    setNotice((await copyText(url)) ? 'Link copied — paste it anywhere' : url)
  }

  /** The card menu's "Post to X" for a cloud gallery. The manifest is
   *  fetched when the picker mounts; an encrypted source opens its
   *  decryption session from this device's custody — a Mac without the
   *  key hears why instead of watching every photograph fail. */
  const openPostToXAccount = async (gallery: GallerySummary) => {
    if (accountReadOnly(gallery)) { setNotice(GALLERY_READ_ONLY_MESSAGE); return }
    if (!session) return
    setCardMenu(null)
    setMenuRemove(false)
    const launch = ++postLaunchRef.current
    const owner = ownerSlug ?? session.ownerSlug
    const url = `${accountGalleryUrl(gallery)}${gallery.id ? galleryHashes[gallery.id] ?? '' : ''}`
    let encSession: EncryptedClientSession | null = null
    if (gallery.manifestVersion === 2 && gallery.id && gallery.sourceUrl && isEncryptedSourceUrl(gallery.sourceUrl)) {
      try {
        encSession = await openDesktopEncryptedSession({ owner, slug: gallery.slug, galleryId: gallery.id, sourceUrl: gallery.sourceUrl })
      } catch {
        if (postLaunchRef.current === launch) {
          setNotice('This device does not hold the key. Open the full gallery link before posting to X.')
        }
        return
      }
      // A later launch or a close superseded this open — the freshly
      // opened session belongs to nothing now, so it goes back.
      if (postLaunchRef.current !== launch) {
        encSession.dispose()
        return
      }
    }
    postSessionRef.current?.dispose()
    postSessionRef.current = encSession
    setPostToX({
      title: gallery.title || gallery.slug,
      url,
      loadPhotos: async () => postToXPhotos((await fetchAccountGallery(base, owner, gallery.slug, session.token)).manifest.images),
      read: cloudPhotoReader(base, session.token),
      session: encSession,
    })
  }

  /** The card menu's "Post to X" for a local gallery — the files are
   *  already on this Mac, so the post needs no publish first. */
  const openPostToXLocal = (record: LocalGalleryRecord) => {
    if (localReadOnly(record.id)) { setNotice(GALLERY_READ_ONLY_MESSAGE); return }
    setCardMenu(null)
    setMenuRemove(false)
    postLaunchRef.current++
    setPostToX({
      title: record.title,
      url: publishedUrlFor(record) ?? '',
      loadPhotos: async () => localPostPhotos(record, assetUrl),
      read: localPhotoReader(readFileBytes),
      session: null,
    })
  }

  const closePostToX = () => {
    postLaunchRef.current++
    postSessionRef.current?.dispose()
    postSessionRef.current = null
    setPostToX(null)
  }

  const handleShareStep = (step: ShareStep) => {
    // The link is already written server-side when the flow reaches done.
    // Routing the refresh through the normal sync keeps the session-change
    // guard of the account fetch (its abort drops stale results after a
    // sign-out or account switch) while an open Details gets Share link —
    // not a second publish — and the card collapses into its cloud gallery.
    // shareStepRef guards refires of onStepChange.
    const published = step === 'done' && shareStepRef.current !== 'done'
    setShareStep(step)
    setShareUploading(step === 'uploading')
    shareStepRef.current = step
    shareUploadingRef.current = step === 'uploading'
    if (published && session && catalogue) void runSync(catalogue, session)
  }

  const rename = async (record: LocalGalleryRecord, value: string) => {
    if (!catalogue) return
    const title = value.trim()
    if (!title) throw new Error('Give this gallery a name')
    if (title === record.title) return
    const next = await persistCatalogue((latest) => ({
      ...latest,
      galleries: latest.galleries.map(gallery => gallery.id === record.id ? { ...gallery, title } : gallery),
    }))
    if (!next) throw new Error('The name could not be saved')
    void runSync(next, session)
  }

  const updateCaption = async (record: LocalGalleryRecord, value: string) => {
    if (!catalogue) return
    const caption = value.trim()
    if (caption === (record.caption ?? '')) return
    // Persist first, exactly like rename — a failed private-store write
    // keeps the old caption on screen instead of pretending the save stuck.
    // The mutate lands on the latest catalogue inside the write queue, so
    // a concurrent edit cannot be overwritten by this save.
    const next = await persistCatalogue((latest) => ({
      ...latest,
      galleries: latest.galleries.map(gallery => gallery.id === record.id ? { ...gallery, caption: caption || undefined } : gallery),
    }))
    if (!next) throw new Error('The caption could not be saved')
    setCatalogue(next)
    void runSync(next, session)
  }

  const signIn = (provider: AuthProvider) => {
    setAuthError(null)
    void beginDesktopSignIn(provider, base).catch((reason: unknown) =>
      setAuthError(reason instanceof Error ? reason.message : 'Sign-in could not be completed. Please try again.'),
    )
  }

  const submitPastedLink = (event: Event) => {
    event.preventDefault()
    setAuthError(null)
    const url = pasteUrl.trim()
    if (!url) return
    void completeDesktopSignIn(url, base)
      .then((signedIn) => {
        setPasteUrl('')
        void verifyStoredSession(signedIn)
      })
      .catch((reason: unknown) =>
        setAuthError(reason instanceof Error ? reason.message : 'Sign-in could not be completed. Please try again.'),
      )
  }

  const retrySessionVerification = () => {
    if (!unverifiedSession || sessionVerification === 'checking') return
    void verifyStoredSession(unverifiedSession)
  }

  const lockLibrary = () => {
    if (!sessionRef.current || offlineMaterial?.state !== 'active' || offlineSnapshotInconsistent) return
    sessionRef.current = null
    sessionVerificationRun.current += 1
    inbox.queued.length = 0
    vaultOpenAbortRef.current?.abort()
    disposeOpenLease()
    onLockLibrary()
  }

  const signOut = () => {
    sessionRef.current = null
    inbox.queued.length = 0
    setHiddenOpen(false)
    setViewerState(null)
    setAccountViewer(null)
    setCameraRollOpen(false)
    setSavedGalleries([])
    setSavedGridGalleries([])
    for (const url of savedThumbsRef.current.values()) URL.revokeObjectURL(url)
    savedThumbsRef.current = new Map()
    setSavedThumbs(savedThumbsRef.current)
    setCatalogue(null)
    catalogueRef.current = null
    // The vault key unwraps one account's gallery keys; it leaves with it.
    void clearDesktopKeySync()
    void clearSession({ beforeDelete: revokeOfflineAccess }).catch(() => setRepair(true))
    // Sign-out releases leases and stops fills, but the vault itself stays:
    // custody is the device's Keychain, not the account — same as iOS,
    // where only "Forget everything" destroys saved copies.
    closePostToX()
    vaultOpenAbortRef.current?.abort()
    disposeOpenLease()
    // The account pane is session chrome: it dies with the session, or the
    // next sign-in — which never reloads the page — resurrects it open over
    // the Library exactly where the user left it.
    if (settingsCloseTimerRef.current) {
      clearTimeout(settingsCloseTimerRef.current)
      settingsCloseTimerRef.current = null
    }
    setSettingsOpen(false)
    setSettingsClosing(false)
    sessionVerificationRun.current += 1
    setUnverifiedSession(null)
    setSessionVerification('signed-out')
    setSession(null)
    setSyncState('idle')
  }

  const openSettings = () => {
    if (!session) return
    // Reopening mid-fade cancels the pending unmount — the pane stays up
    // and the entrance animation replays over the still-visible surface.
    if (settingsCloseTimerRef.current) {
      clearTimeout(settingsCloseTimerRef.current)
      settingsCloseTimerRef.current = null
    }
    setSettingsClosing(false)
    setOwnerSlugDraft(ownerSlug ?? session.ownerSlug)
    setSettingsNote(null)
    setIdentityNote(null)
    setDeleteOpen(false)
    setDeleteConfirm('')
    setSettingsOpen(true)
    // The migration row's count is a metadata-only inventory — never
    // names, never values — so refreshing it on every open is cheap and
    // keeps a resumed migration's remainder honest.
    if (hasMacosShell()) {
      void vaultMigrationStatus().then(
        ({ remaining }) => setMigrationRemaining(remaining),
        () => setMigrationRemaining(null),
      )
    }
  }

  // Carry only a destination across verification. Never queue a write,
  // picker, or upload; the user chooses again inside the authenticated UI.
  const initialRequest = useRef(request)
  useEffect(() => {
    if (visit.aborted || !session || !catalogue || session !== sessionRef.current) return
    const destination = initialRequest.current
    initialRequest.current = 'sync'
    if (destination === 'settings') openSettings()
    if (destination === 'add') setAddChooserOpen(true)
  }, [session, catalogue, visit])

  // One explicit step at a time, with the stop check between steps: macOS
  // may ask permission once for each older copy, so the owner must be able
  // to walk away mid-run without losing anything. A refusal — including
  // the owner declining one of those permission prompts — ends the run
  // immediately; the same action resumes the rest later because migration
  // copies rather than moves.
  // A run ends between items the moment the surface it belongs to goes
  // away: Settings closing, sign-out, an account change or the component
  // unmounting all flip the same flag, and the generation token keeps a
  // superseded run's late result from touching state it no longer owns.
  const stopKeychainMigration = useCallback(() => {
    migrationStopRef.current = true
  }, [])
  useEffect(() => stopKeychainMigration, [stopKeychainMigration])
  useEffect(() => {
    stopKeychainMigration()
  }, [session?.token, stopKeychainMigration])

  const runKeychainMigration = () => {
    if (migrationBusy) return
    migrationStopRef.current = false
    const run = migrationRunRef.current + 1
    migrationRunRef.current = run
    setMigrationBusy(true)
    void runVaultKeyMigration(
      () => !migrationStopRef.current,
      (remaining) => { if (migrationRunRef.current === run) setMigrationRemaining(remaining) },
    ).then((result) => {
      if (migrationRunRef.current !== run) return
      if (result.status === 'completed') {
        setMigrationRemaining(0)
        setNotice('Older saved copies are migrated. They now open without asking again.')
      } else if (result.status === 'stopped') {
        setNotice('Migration stopped — the rest can be migrated here later.')
      } else {
        // Refresh the honest remainder: a partial run may have migrated
        // items before the step that ended it.
        void vaultMigrationStatus().then(
          ({ remaining }) => { if (migrationRunRef.current === run) setMigrationRemaining(remaining) },
          () => undefined,
        )
        setNotice(result.status === 'refused'
          ? 'Migration paused — macOS needs permission for each older copy, and one was declined. The rest can be migrated here later.'
          : 'Migration could not continue — secure storage refused a step. Nothing was removed, and you can try again here later.')
      }
    }).finally(() => {
      if (migrationRunRef.current === run) setMigrationBusy(false)
    })
  }

  const requestCloseSettings = () => {
    stopKeychainMigration()
    if (settingsClosing) {
      // A second click during the fade means "now" — finish the exit
      // immediately instead of reopening or swallowing the press.
      if (settingsCloseTimerRef.current) {
        clearTimeout(settingsCloseTimerRef.current)
        settingsCloseTimerRef.current = null
      }
      setSettingsOpen(false)
      setSettingsClosing(false)
      return
    }
    if (!settingsOpen) return
    // On the split layout the library remounts beneath the fading pane —
    // the two share the galleries cell and the exit reads as a dissolve
    // instead of a blank column followed by a flash. On a stacked page
    // the surfaces cannot overlap, so the swap lands in one frame —
    // waiting out the fade would leave an empty column first.
    if (typeof window.matchMedia === 'function' &&
        !window.matchMedia('(min-width: 860px)').matches) {
      setSettingsOpen(false)
      return
    }
    setSettingsClosing(true)
    setSettingsOpen(false)
    settingsCloseTimerRef.current = setTimeout(() => {
      settingsCloseTimerRef.current = null
      setSettingsOpen(false)
      setSettingsClosing(false)
    }, 250)
  }
  useEffect(() => () => {
    if (settingsCloseTimerRef.current) clearTimeout(settingsCloseTimerRef.current)
  }, [])

  // The sign-in methods load with the surface, like the web — a failed
  // read just leaves the list hidden.
  useEffect(() => {
    if (!settingsOpen || !session) { setIdentities(null); return }
    let live = true
    void fetchAccountIdentities(base, session.token)
      .then((list) => { if (live) setIdentities(list) })
      .catch(() => { if (live) setIdentities([]) })
    return () => { live = false }
  }, [settingsOpen, session, base])

  // Every anchor inside Settings opens in the system browser — the webview
  // itself never navigates away from the app. Relative hrefs resolve
  // against the API origin (privacy page, auth link flows). A Connect row
  // is the exception: the browser holds no manorama cookie, so it opens
  // `?link={handoff}&native=desktop` — the one-minute handoff binds the
  // flow to this account, and the ?linked= result lands back on our
  // scheme rather than the iOS one.
  const interceptSettingsLink = (event: MouseEvent) => {
    const anchor = (event.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null
    const href = anchor?.getAttribute('href') ?? ''
    if (!href) return
    event.preventDefault()
    const connect = /^\/auth\/([a-z]+)\?link=1$/.exec(href)
    if (connect && session) {
      void mintLinkHandoff(base, session.token)
        .then((linkToken) => openExternal(`${base}/auth/${connect[1]}?link=${encodeURIComponent(linkToken)}&native=desktop`))
        .catch(() => setIdentityNote('That sign-in method could not be connected.'))
      return
    }
    openExternal(/^(https?:|mailto:|sms:)/.test(href) ? href : `${base}${href}`)
  }

  const saveOwnerSlug = async () => {
    if (!session) return
    const value = ownerSlugDraft.trim().toLowerCase()
    if (value.length < 3 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) {
      setSettingsNote('Use at least 3 lowercase letters, numbers, and single hyphens')
      return
    }
    if (value === (ownerSlug ?? session.ownerSlug)) return
    setBusy(true)
    setSettingsNote(null)
    try {
      const payload = await patchAccountOwnerSlug(base, session.token, value)
      setOwnerSlug(payload.ownerSlug)
      // The persisted session keeps the sign-in-time slug — every account
      // call already prefers the live ownerSlug state, and the next launch
      // re-resolves it anyway.
      setNotice(`Your address is now manorama.xyz/${payload.ownerSlug}`)
    } catch (error) {
      setSettingsNote(error instanceof Error ? error.message : 'That URL could not be saved')
    } finally {
      setBusy(false)
    }
  }

  const unlinkIdentity = async (provider: AuthProvider) => {
    if (!session) return
    const result = await unlinkAccountIdentity(base, session.token, provider).catch(() => ({ status: 0, error: undefined as string | undefined }))
    if (result.status < 200 || result.status >= 300) {
      setIdentityNote(result.error === 'last-identity' ? 'Keep at least one way to sign in.' : 'That sign-in method could not be removed.')
      return
    }
    setIdentityNote(null)
    setIdentities(await fetchAccountIdentities(base, session.token).catch(() => identities))
  }

  const removeAccount = async () => {
    if (!session) return
    setDeleteNote(null)
    setDeleteBusy(true)
    try {
      const result = await deleteAccount(base, session.token, deleteConfirm.trim())
      if (result.status < 200 || result.status >= 300) throw new Error(result.error || 'Your account could not be deleted right now')
      // The account is gone — the local session is dead weight.
      signOut()
    } catch (error) {
      setDeleteNote(error instanceof Error ? error.message : 'Your account could not be deleted right now')
      setDeleteBusy(false)
    }
  }

  const recordDims = (itemId: string, w: number, h: number) => {
    if (w > 0 && h > 0) dimsRef.current.set(itemId, { w, h })
  }

  // A fetched cloud manifest rides the same Viewer as local records — the
  // app hosts the viewing it advertises rather than handing it to a browser.
  const accountGalleryUrl = (gallery: GallerySummary) => `${base}/${ownerSlug ?? session?.ownerSlug ?? ''}/${gallery.slug}`

  /** A cloud gallery opens in the app's own Viewer — the viewing experience
   *  is the product, not a browser tab. The network-first store decides the
   *  source: a complete vault copy opens offline, otherwise the online
   *  manifest mounts while the encrypted fill runs underneath it, per the
   *  owner's load policy and the gallery's stream-only override. Encrypted
   *  sources open sessions with this device's custody — a desktop-held key
   *  yields a resolver for the plain Viewer, while a missing key still
   *  mounts the shared EncryptedGallery island and its honest unlock form.
   *  Declared above the early return: the mounted viewer's continuations
   *  call this, and a binding declared below it never initializes on a
   *  viewer render. */
  const openAccountGallery = async (gallery: GallerySummary, index: number, edit = false, photoId?: string) => {
    if (edit && accountGalleries?.find((item) => item.slug === gallery.slug)?.readOnly) { setNotice(GALLERY_READ_ONLY_MESSAGE); return }
    const url = accountGalleryUrl(gallery)
    if (!session) {
      openExternal(url)
      return
    }
    const owner = ownerSlug ?? session.ownerSlug
    // A second open supersedes the first: aborting the earlier fill stops
    // new writes, and its lease is released before the next one mounts.
    vaultOpenAbortRef.current?.abort()
    const abort = new AbortController()
    vaultOpenAbortRef.current = abort
    const galleryLoadOverride = streamOnlyPolicies[galleryPolicyKey(owner, gallery.slug)] ?? vaultLoadPolicy ?? 'stream'
    const streamOnly = galleryLoadOverride === 'stream'
    try {
      // A complete saved copy is the point of saving it: open straight
      // from the vault — no manifest fetch, no background fill, zero
      // bytes over the wire. `open` verifies completeness itself, so a
      // stale badge falls through to the online path rather than error.
      if (savedGalleryFor(gallery)) {
        const lease = await desktopOfflineStore.open({
          owner, slug: gallery.slug, galleryId: gallery.id, sourceUrl: gallery.sourceUrl ?? undefined,
        })
        if (lease) {
          if (abort.signal.aborted) { lease.dispose?.(); return }
          disposeOpenLease()
          openLeaseRef.current = lease
          setNotice('Opened from your encrypted vault — no network used.')
          setAccountViewer({
            manifest: lease.manifest,
            settings: lease.settings,
            index: photoId ? Math.max(0, lease.manifest.images.findIndex((image) => image.id === photoId)) : index,
            gallery,
            galleryId: gallery.id,
            edit,
            ...(lease.encryptedResolver ? { encryptedResolver: lease.encryptedResolver } : {}),
          })
          return
        }
      }
      const result = await openGalleryNetworkFirst({
        selection: { owner, slug: gallery.slug, galleryId: gallery.id, sourceUrl: gallery.sourceUrl ?? undefined },
        fetchOnline: (signal) => fetchAccountGallery(base, owner, gallery.slug, session.token, fetch, signal),
        store: desktopOfflineStore,
        cachePolicy: galleryLoadOverride,
        onProgress: (progress) => { if (progress.total > 0) setProgressNotice(`Saving ${progress.completed} of ${progress.total} photos to your encrypted vault…`) },
        signal: abort.signal,
        openEncryptedSession: openDesktopEncryptedSession,
      })
      if (abort.signal.aborted) {
        result.dispose?.()
        return
      }
      disposeOpenLease()
      openLeaseRef.current = result
      const fill = result.cacheFill
      if (fill) {
        // The open-driven fill rides the open's abort signal rather than
        // its own — registering that controller lets the Keep-off path
        // cancel it like any other vault fill before the purge runs.
        const fillKey = `${owner}/${gallery.slug}`
        vaultFillRef.current.set(fillKey, abort)
        void fill.finally(() => { if (vaultFillRef.current.get(fillKey) === abort) vaultFillRef.current.delete(fillKey) })
        void fill.then((fillResult) => {
          if (abort.signal.aborted) return
          if (fillResult?.status === 'over-cap') setNotice('This gallery is larger than the encrypted vault can hold — viewing stays online.')
          else if (fillResult?.status === 'complete') {
            setNotice('Offline copy saved in your encrypted vault.')
            void refreshSavedGalleries()
          }
        }).catch((error) => {
          const reason = error instanceof Error && error.message ? ` (${error.message})` : ''
          if (!abort.signal.aborted) setNotice(`Offline saving was interrupted${reason} — you can keep viewing online.`)
        })
      }
      if (result.source === 'offline') setNotice('Opened from your encrypted vault.')
      setAccountViewer({
        manifest: result.manifest,
        settings: result.settings,
        // A photoId resolves against the fresh manifest — it survives a
        // reorder where a saved index would land on the wrong frame.
        index: photoId ? Math.max(0, result.manifest.images.findIndex((image) => image.id === photoId)) : index,
        gallery,
        galleryId: gallery.id,
        edit,
        ...(result.encryptedResolver
          ? { encryptedResolver: result.encryptedResolver }
          : result.source === 'online' && gallery.sourceUrl && isEncryptedSourceUrl(gallery.sourceUrl)
            ? { encryptedSourceUrl: keylessSourceUrl(gallery.sourceUrl) }
            : {}),
      })
    } catch (error) {
      if (abort.signal.aborted) return
      const sourceProvider = gallery.sourceUrl ? encryptedProviderForUrl(gallery.sourceUrl) : null
      // A failed open for an encrypted source has two honest surfaces:
      // the island's unlock form in place, or the browser fallback
      // carrying the custody fragment so the key rides the link. A Proton
      // gallery can never render in a browser, so for it the island — or
      // a plain notice when even the manifest is unreachable — is all
      // there is to offer.
      const mountEncryptedIsland = async (): Promise<boolean> => {
        try {
          const { manifest, settings } = await fetchAccountGallery(base, owner, gallery.slug, session.token)
          if (abort.signal.aborted) return true
          setAccountViewer({
            manifest,
            settings,
            index: photoId ? Math.max(0, manifest.images.findIndex((image) => image.id === photoId)) : index,
            gallery,
            galleryId: gallery.id,
            edit,
            encryptedSourceUrl: gallery.sourceUrl && sourceProvider ? keylessSourceUrl(gallery.sourceUrl) : undefined,
          })
          return true
        } catch {
          return false
        }
      }
      const externalUrl = sourceProvider && gallery.id ? `${url}${galleryHashes[gallery.id] ?? ''}` : url
      if (error instanceof OfflineGalleryUnavailableError) {
        // Nothing saved on this Mac and the fetch failed — say why, then
        // hand the URL to the browser as the last resort it has always been.
        setNotice('This gallery is not saved on this Mac — connect to open it here.')
        if (sourceProvider === 'proton') { await mountEncryptedIsland(); return }
        openExternal(externalUrl)
        return
      }
      if (error instanceof EncryptedSourceLockedError || error instanceof EncryptedSourceMismatchError || sourceProvider === 'proton') {
        // The device holds no usable key — or a Proton gallery failed some
        // other way. The island's unlock form opens the gallery in place
        // rather than a browser tab that misreports the app as a stranger
        // (for Proton, a tab that could never open the source at all).
        const mounted = await mountEncryptedIsland()
        if (!mounted) {
          if (sourceProvider === 'proton') setNotice('This gallery is not saved on this Mac — connect to open it here.')
          else openExternal(externalUrl)
        }
        return
      }
      openExternal(externalUrl)
    }
  }

  const refreshSavedGalleries = async () => {
    const run = sessionVerificationRun.current
    if (!sessionRef.current) return
    const [summaries, grid] = await Promise.all([
      desktopOfflineStore.listGalleries().catch(() => [] as OfflineGallerySummary[]),
      desktopOfflineStore.listGridGalleries().catch(() => [] as OfflineGridGallery[]),
    ])
    if (run !== sessionVerificationRun.current) return
    setSavedGalleries(summaries)
    setSavedGridGalleries(grid)
    const thumbs = new Map<string, string>()
    for (const saved of grid) {
      const frame = saved.frames.find((item) => !item.video) ?? saved.frames[0]
      if (!frame) continue
      const bytes = await desktopOfflineStore.readThumbnail(saved.galleryId, frame.entryId).catch(() => undefined)
      if (run !== sessionVerificationRun.current) {
        for (const url of thumbs.values()) URL.revokeObjectURL(url)
        return
      }
      if (bytes) thumbs.set(saved.galleryId, URL.createObjectURL(new Blob([bytes.slice().buffer], { type: frame.mimeType })))
    }
    for (const url of savedThumbsRef.current.values()) URL.revokeObjectURL(url)
    savedThumbsRef.current = thumbs
    setSavedThumbs(thumbs)
    return summaries
  }

  /** The saved-copy record for a card, when a complete vault entry exists —
   *  partial or corrupt entries are not "saved" and never claim the badge. */
  const savedGalleryFor = (gallery: GallerySummary): OfflineGallerySummary | null => {
    const owner = ownerSlug ?? session?.ownerSlug
    if (!owner) return null
    return savedGalleries.find((saved) => saved.status === 'cached' && saved.owner === owner && saved.slug === gallery.slug) ?? null
  }

  /** A saved copy opens straight from the vault — no network, no account
   *  row required. The lease's materialized object URLs stay leased to the
   *  viewer until the next open or close releases them. */
  const openSavedGallery = async (saved: OfflineGridGallery) => {
    vaultOpenAbortRef.current?.abort()
    const abort = new AbortController()
    vaultOpenAbortRef.current = abort
    try {
      const lease = await desktopOfflineStore.open({ owner: saved.owner, slug: saved.slug, galleryId: saved.galleryId })
      if (abort.signal.aborted) { lease?.dispose(); return }
      if (!lease) throw new Error('missing lease')
      disposeOpenLease()
      openLeaseRef.current = lease
      setNotice('Opened from your encrypted vault.')
      setAccountViewer({
        manifest: lease.manifest,
        settings: lease.settings,
        index: 0,
        ...(lease.encryptedResolver ? { encryptedResolver: lease.encryptedResolver } : {}),
      })
    } catch {
      if (!abort.signal.aborted) setNotice('That saved copy could not be opened — remove it from Settings')
    }
  }

  /** The Keep-a-copy fill — downloads the gallery into the encrypted vault
   *  without mounting the Viewer. The same 'vault' load-policy twin an open
   *  performs; the Keep switch starts it. */
  const saveToVault = async (gallery: GallerySummary) => {
    if (!session) return
    const owner = ownerSlug ?? session.ownerSlug
    const fillKey = `${owner}/${gallery.slug}`
    // A new fill supersedes an in-flight one for the same gallery; Keep-off
    // aborts the entry, so a stale fill can never report completion.
    vaultFillRef.current.get(fillKey)?.abort()
    const controller = new AbortController()
    vaultFillRef.current.set(fillKey, controller)
    setNotice('Saving to your encrypted vault…')
    try {
      const fetched = await fetchAccountGallery(base, owner, gallery.slug, session.token, fetch, controller.signal)
      if (controller.signal.aborted) return
      const result = await desktopOfflineStore.cache(
        { owner, slug: gallery.slug, galleryId: gallery.id, sourceUrl: gallery.sourceUrl ?? undefined },
        fetched,
        controller.signal,
        (progress) => setProgressNotice(`Saving ${progress.completed} of ${progress.total} photos to your encrypted vault…`),
      )
      if (result.status === 'skipped-encrypted') setNotice('This gallery cannot be saved on this Mac yet — its encrypted form predates the vault.')
      else if (result.status === 'over-cap') setNotice('This gallery is larger than the encrypted vault can hold — raise the limit in Settings.')
      else {
        const success = 'Saved on this Mac — encrypted, viewable only in manorama.'
        setNotice(success)
        if (offlineMaterial?.state === 'active') {
          // The offer is bound to this exact toast — a later unrelated
          // notice must not inherit the update action.
          setOfflineUpdateOffer(success)
          // A complete new Keep is exactly what pendingKeeps counts.
          setReconcileTick((tick) => tick + 1)
        }
      }
      await refreshSavedGalleries()
    } catch (error) {
      if (controller.signal.aborted) return
      // The failure reason rides the toast — a vault failure needs its real
      // name (locked custody, too-large entry, transport) visible, not a shrug.
      const reason = error instanceof Error && error.message ? `: ${error.message}` : ''
      setNotice(`That gallery could not be saved on this Mac${reason}`)
    } finally {
      if (vaultFillRef.current.get(fillKey) === controller) vaultFillRef.current.delete(fillKey)
    }
  }

  /** Crypto-erasure on demand: the record and ciphertext go, and the key is
   *  destroyed — a removed copy cannot be resurrected from leftover bytes. */
  const removeSavedCopy = async (galleryId: string) => {
    // A Keep toggle landing mid-purge must judge saved state from what the
    // purge leaves, not the render's snapshot — the pending list is
    // registered so the toggle can await it.
    const pending = (async () => {
      try {
        await desktopOfflineStore.purgeGallery(galleryId)
        libraryLoader.invalidate(galleryId)
        const fresh = await refreshSavedGalleries()
        setNotice('Saved copy removed from this Mac')
        return fresh
      } catch {
        setNotice('The saved copy could not be removed')
        return undefined
      }
    })()
    pendingPurgesRef.current.set(galleryId, pending)
    try {
      await pending
    } finally {
      if (pendingPurgesRef.current.get(galleryId) === pending) pendingPurgesRef.current.delete(galleryId)
    }
  }

  /** Releases the mounted viewer's open lease — offline object URLs are
   *  revoked and an online resolver's session disposed, so nothing holds
   *  decrypted references after the gallery closes or is replaced. A fill
   *  shares the resolver's session, so while one is in flight disposal
   *  waits for it to settle — killing the session mid-fill would read back
   *  as corrupted entries rather than a clean interrupt. */
  const disposeOpenLease = () => {
    const lease = openLeaseRef.current
    openLeaseRef.current = null
    if (!lease) return
    const fill = lease.cacheFill
    if (fill) void fill.catch(() => {}).finally(() => lease.dispose?.())
    else lease.dispose?.()
  }

  /** A stream-only flag belongs to this gallery on this Mac. Choosing it is
   *  a deletion choice as well as a future-downloads one — the copy the
   *  vault was keeping goes with the policy, as the switch's text states. */
  const setGalleryStreamOnly = async (gallery: GallerySummary, streamOnly: boolean) => {
    const owner = ownerSlug ?? session?.ownerSlug
    if (!owner) return
    const next = { ...streamOnlyPolicies, [galleryPolicyKey(owner, gallery.slug)]: (streamOnly ? 'stream' : 'vault') as GalleryLoadOverride }
    setStreamOnlyPolicies(next)
    await saveGalleryStreamOnly(next, desktopVaultPersistence).catch(() => {})
    if (streamOnly) {
      // Kill an in-flight Keep fill first: its superseded fetch must not
      // start a cache now the policy is stream-only. The purge that follows
      // removes whatever it already wrote, and the epoch bump inside it
      // drops anything still queued to land.
      const fill = vaultFillRef.current.get(`${owner}/${gallery.slug}`)
      fill?.abort()
      const saved = savedGalleryFor(gallery)
      if (saved) await removeSavedCopy(saved.galleryId)
      else if (fill) {
        // No saved record yet — the aborted fill may still have committed
        // partial ciphertext, so the purge runs anyway. The vault keys by
        // the owner+slug digest, not the row id.
        const vaultId = await offlineGalleryId({ owner, slug: gallery.slug })
        await desktopOfflineStore.purgeGallery(vaultId).catch(() => {})
        libraryLoader.invalidate(vaultId)
        await refreshSavedGalleries()
      }
    } else {
      // A Keep-off purge for this gallery may still be in flight — judge
      // from the saved list it leaves behind, not the render's snapshot.
      const pending = gallery.id ? pendingPurgesRef.current.get(gallery.id) : undefined
      const fresh = pending ? await pending.catch(() => undefined) : undefined
      const stillSaved = fresh
        ? fresh.some((saved) => saved.status === 'cached' && saved.owner === owner && saved.slug === gallery.slug)
        : Boolean(savedGalleryFor(gallery))
      // Keep is a save choice, not only a future-opens one — the fill
      // starts now, with progress riding the same notices as Save to Mac.
      if (!stillSaved) void saveToVault(gallery)
    }
  }

  // The local viewer's manifest/settings/edit store must keep stable
  // identities across island renders: the shared Viewer re-reads
  // defaultMode whenever `settings` changes identity, so an inline rebuild
  // would snap every mode choice back to strip on the next unrelated
  // render. Rebuild only when the catalogue or the open target moves.
  const localViewerBundle = useMemo(() => {
    if (!viewerState || !catalogue) return null
    const record = catalogue.galleries.find((gallery) => gallery.id === viewerState.galleryId) ?? null
    if (!record) return null
    const withDims = (item: LocalGalleryItem): LocalGalleryItem => {
      const dims = dimsRef.current.get(item.id)
      return dims ? { ...item, width: dims.w, height: dims.h } : item
    }
    // A linked gallery serves through the same channel a folder-backed
    // one does: the dump is a granted root, the member id is the relative
    // path within it, and the join is all the serving view ever needed.
    const servingItems = isReferencedRecord(record) ? referencedServingItems(record) : record.items
    const servingVisible = isReferencedRecord(record)
      ? servingItems.filter((item) => !(record.hidden ?? []).includes(item.id))
      : visibleItemsFor(record)
    const manifest: GalleryManifest = {
      slug: record.id,
      title: record.title,
      caption: record.caption ?? '',
      date: '',
      images: servingVisible.map((item) => toGalleryMediaItem(withDims(item), assetUrl)),
    }
    // The picker's Edit mode for locals: same draft the API editor builds
    // (every item's orderKey, the hidden keys), persisted into the
    // catalogue instead of PATCHed to the Worker. orderKey is the item id —
    // the relative path, stable across rescans.
    const localEditStore = {
      load: async (): Promise<PickerEditItem[]> => {
        const hidden = new Set(record.hidden ?? [])
        return servingItems.map((raw) => {
          const item = withDims(raw)
          return {
            id: item.id,
            orderKey: item.id,
            width: item.width && item.width > 0 ? item.width : 1200,
            height: item.height && item.height > 0 ? item.height : 800,
            src: assetUrl(item.path),
            preview: assetUrl(item.path),
            filename: item.name,
            label: item.name,
            hidden: hidden.has(item.id),
          }
        })
      },
      save: async (order: string[], hidden: string[]) => {
        requireLocalEdit(record.id)
        const next = await persistCatalogue((latest) => {
          const currentRecord = latest.galleries.find((gallery) => gallery.id === record.id)
          if (!currentRecord) throw new Error('That gallery is no longer in the catalogue')
          const byId = new Map(currentRecord.items.map((item) => [item.id, item]))
          const ordered = order.map((id) => byId.get(id)).filter((item): item is LocalGalleryItem => Boolean(item))
          const inOrder = new Set(order)
          const items = [...ordered, ...currentRecord.items.filter((item) => !inOrder.has(item.id))]
          return {
            ...latest,
            galleries: latest.galleries.map((gallery) =>
              gallery.id === record.id ? { ...gallery, items, hidden: hidden.length ? hidden : undefined } : gallery
            ),
          }
        })
        if (!next) throw new Error('The photograph order could not be saved')
      },
    }
    return { record, manifest, settings: defaultGallerySettings(manifest), localEditStore }
  }, [catalogue, viewerState?.galleryId, accountTier])

  if (repair) return <main class="desktop-shell"><p role="alert">Library needs repair. Your files have not been replaced.</p></main>
  if (accountViewer) {
    const summary = accountGalleries?.find((gallery) => gallery.slug === accountViewer.gallery?.slug) ?? accountViewer.gallery
    const viewerProps = {
      slug: accountViewer.manifest.slug,
      galleryTitle: accountViewer.manifest.title,
      images: accountViewer.manifest.images,
      settings: accountViewer.settings,
      initialIndex: accountViewer.index,
      navigationRef,
      ...chromeProps,
      onPositionChange: (position: { index: number }) => {
        shellPost({ type: 'position', index: position.index, total: accountViewer.manifest.images.length })
      },
      apiBase: base,
      authToken: session?.token,
      initialEdit: accountViewer.edit ?? false,
      allowFullscreen: false,
      onReturnToGalleries: () => { disposeOpenLease(); setAccountViewer(null) },
      // The owner context the web route fills — the picker's Reorder
      // switch and the Settings popover's management panel both gate on
      // it. The panel's API calls need the shell's base + bearer, and its
      // continuations land here because location navigation is impossible.
      viewerRole: 'owner' as const,
      galleryOwner: ownerSlug ?? session?.ownerSlug,
      keyStore: desktopKeyStore(),
      ownerGallery: summary ? {
        title: summary.title,
        caption: summary.caption,
        sourceLabel: sourceLabelFor(summary.sourceUrl),
        sourceUrl: summary.sourceUrl,
        readOnly: isLocked(summary),
        mediaCount: summaryMediaCount(summary),
      } : undefined,
      shareHref: summary ? `${accountGalleryUrl(summary)}${summary.id ? galleryHashes[summary.id] ?? '' : ''}` : undefined,
      beforeGalleryMutation: () => protectGalleryMutation(summary?.id),
      onEditSaved: (photoId: string | null) => {
        if (session) void refreshAccountGalleries(session.token)
        // Entered from the card menu, Save lands back on the Library like
        // the web's doneHref; entered from the picker it reopens at the
        // same photograph like the web's ?photo= reload.
        if (!summary || accountViewer.edit) { disposeOpenLease(); setAccountViewer(null); return }
        void openAccountGallery(summary, 0, false, photoId ?? undefined)
      },
      onGalleryRenamed: () => {
        disposeOpenLease()
        setAccountViewer(null)
        if (session) void refreshAccountGalleries(session.token)
      },
      onGalleryRefreshed: () => {
        if (session) void refreshAccountGalleries(session.token)
        if (summary) void openAccountGallery(summary, 0, false, accountViewer.manifest.images[accountViewer.index]?.id)
      },
      onGalleryRemoved: () => {
        if (summary && galleryIds[summary.slug]) void desktopVault.clearGallery(libraryScope(galleryIds[summary.slug])).catch(() => {})
        if (summary?.id) void desktopKeyStore().remove(summary.id).catch(() => {})
        disposeOpenLease()
        setAccountViewer(null)
        if (session) void refreshAccountGalleries(session.token)
        setNotice('Gallery removed')
      },
    }
    return (
      <>
        <div class="desktop-titlebar" data-tauri-drag-region />
        <GalleryShell settings={accountViewer.settings}>
          {accountViewer.encryptedSourceUrl ? (
            // The same island the web route mounts: it resolves the key
            // from this device's custody, and when the device truly has
            // none it shows its own unlock form in place — never a
            // browser round-trip that misreports the app as a stranger.
            <EncryptedGallery
              key={`${accountViewer.manifest.slug}:${accountViewer.index}`}
              {...viewerProps}
              galleryId={accountViewer.galleryId ?? ''}
              sourceUrl={accountViewer.encryptedSourceUrl}
            />
          ) : (
            <Viewer
              key={`${accountViewer.manifest.slug}:${accountViewer.index}`}
              {...viewerProps}
              galleryId={accountViewer.galleryId}
              encryptedResolver={accountViewer.encryptedResolver}
            />
          )}
        </GalleryShell>
      </>
    )
  }

  // Referenced viewing: same stage, different serving. The record owns no
  // bytes, so originals arrive through the lease window the scan already
  // authorizes, and a frame the scan can no longer serve wears its honest
  // state in place rather than dropping out of the user's arrangement.
  if (localViewerBundle && isReferencedRecord(localViewerBundle.record)
    && (!localViewerBundle.record.rootPath || !hasMacosShell())
    && availability[localViewerBundle.record.id] !== 'unavailable') {
    const { record } = localViewerBundle
    return (
      <>
        <div class="desktop-titlebar" data-tauri-drag-region />
        <ReferencedGalleryViewer
          key={`${record.id}:${viewerState?.index ?? 0}`}
          record={record}
          client={eventClusteringClient()}
          initialIndex={viewerState?.index ?? 0}
          navigationRef={navigationRef}
          readMetadata={async (image, assetUrl) => {
            if (!assetUrl) return undefined
            const { readEmbeddedMetadata } = await import('../../packages/core/embedded-metadata')
            const { readEventAssetRange } = await import('../lib/event-clustering')
            return readEmbeddedMetadata((start, length) => readEventAssetRange(assetUrl, start, length)).catch(() => undefined)
          }}
          {...chromeProps}
          onPositionChange={(position) => shellPost({ type: 'position', index: position.index, total: position.total })}
          onClose={() => setViewerState(null)}
        />
      </>
    )
  }

  // Full-screen viewing: the shared Viewer, fed by manifest items pointing
  // at convertFileSrc URLs. The viewer heals guessed dims to the real
  // natural size on load — nothing is upscaled or re-encoded.
  if (localViewerBundle && availability[localViewerBundle.record.id] !== 'unavailable') {
    const { record, manifest, settings, localEditStore } = localViewerBundle
    // Embedded IPTC/XMP is read lazily when a still's Info sheet opens —
    // image.id is the catalogue item's relative path key, `path` the file.
    const itemPathById = new Map(
      (isReferencedRecord(record) ? referencedServingItems(record) : record.items).map((item) => [item.id, item.path]),
    )
    return (
      <>
        <div class="desktop-titlebar" data-tauri-drag-region />
        <GalleryShell settings={settings}>
          <Viewer
            key={`${record.id}:${viewerState?.index ?? 0}`}
            slug={record.id}
            galleryTitle={record.title}
            images={manifest.images}
            settings={settings}
            initialIndex={viewerState?.index ?? 0}
            initialEdit={!record.readOnly && (viewerState?.edit ?? false)}
            editStore={record.readOnly ? undefined : localEditStore ?? undefined}
            allowFullscreen={false}
            navigationRef={navigationRef}
            readMetadata={async (image) => {
              const path = itemPathById.get(image.id)
              if (!path) return undefined
              return readEmbeddedMetadata((start, length) => readFileRange(path, start, length))
            }}
            {...chromeProps}
            onPositionChange={(position: { index: number }) => {
              shellPost({ type: 'position', index: position.index, total: manifest.images.length })
            }}
            onReturnToGalleries={() => setViewerState(null)}
            onEditSaved={(photoId: string | null) => {
              // Entered from the settings sheet — Save lands back on the
              // Library like the account flow's doneHref. Entered from the
              // picker it reopens at the saved photograph.
              if (viewerState?.edit) { setViewerState(null); return }
              const items = catalogue?.galleries.find((gallery) => gallery.id === record.id)
                ? visibleItemsFor(catalogue.galleries.find((gallery) => gallery.id === record.id)!)
                : []
              const index = photoId ? Math.max(0, items.findIndex((item) => item.id === photoId)) : 0
              setViewerState({ galleryId: record.id, index })
            }}
          />
        </GalleryShell>
      </>
    )
  }

  // Dev builds cannot receive the sign-in deep link, so only they get the
  // paste-the-link fallback — bundled builds never render it.
  const pasteFallback = showPasteFallback(import.meta.env.DEV, !!session)

  const pasteForm = pasteFallback ? (
    <form class="desktop-paste" onSubmit={submitPastedLink}>
      <label>
        Sign-in link
        <input
          value={pasteUrl}
          onInput={(event) => setPasteUrl((event.currentTarget as HTMLInputElement).value)}
          placeholder="in.thecontrarian.manorama.desktop://auth/callback?handoff=…"
          autoCapitalize="none"
          autoCorrect="off"
        />
      </label>
      <button type="submit">Complete sign-in</button>
      <p class="desktop-paste-hint">
        The dev build cannot receive deep links until it is bundled — after the browser
        finishes sign-in, paste the link it was sent to here.
      </p>
    </form>
  ) : null

  // Until the catalogue file is read the screen is undecided — greeting a
  // returning owner with the welcome surface would be a flash of the wrong
  // thing. A bare shell keeps the window draggable while the probe runs.
  if (!catalogue && (!sessionResolved || session)) {
    return (
      <main class="desktop-shell" aria-busy="true">
        <div class="desktop-titlebar" data-tauri-drag-region />
        <p class="desktop-notice" role="status">{sessionVerification === 'checking' ? 'Checking your sign-in…' : 'Loading your catalogue…'}</p>
      </main>
    )
  }

  if (!catalogue || desktopScreen({ signedIn: !!session }) === 'welcome') {
    return (
      <>
        <div class="desktop-titlebar" data-tauri-drag-region />
        <main class="landing-page desktop-welcome">
          <div class="desktop-welcome-inner">
            <header class="desktop-welcome-header">
              <span class="brand-mark-wrap">
                <img src="/manorama-merged-logo.png" alt="manorama" class="landing-brand-mark" />
              </span>
            </header>
            <h1><span class="desktop-welcome-h1-line">Your <em>photographic</em> life.</span> <span class="desktop-welcome-h1-line">One beautiful <em>Library</em>.</span></h1>
            {/* SwiftUI uses labelled buttons; Tauri keeps the icon chooser. */}
            {hasMacosShell() ? (
              <div class="desktop-signin">
                {[...SIGN_IN_PROVIDERS]
                  .sort((a, b) => (a.id === 'apple' ? -1 : b.id === 'apple' ? 1 : 0))
                  .map(({ id, label, Glyph }) => (
                    <button type="button" class={`desktop-signin-button desktop-signin-button--${id}`} key={id} onClick={() => signIn(id)}>
                      <Glyph />
                      <span>Continue with {label}</span>
                    </button>
                  ))}
              </div>
            ) : (
              <div class="desktop-signin">
                <span class="desktop-signin-lead">Continue with</span>
                <div class="desktop-signin-icons">
                  {[...SIGN_IN_PROVIDERS]
                    .sort((a, b) => (a.id === 'apple' ? -1 : b.id === 'apple' ? 1 : 0))
                    .map(({ id, label, Glyph }) => (
                      <button type="button" class="desktop-signin-icon" key={id} aria-label={`Continue with ${label}`} onClick={() => signIn(id)}>
                        <Glyph />
                        <span class="desktop-signin-label">{label}</span>
                      </button>
                    ))}
                </div>
              </div>
            )}
            {authError ? <p class="landing-note" role="alert">{authError}</p> : null}
            {unverifiedSession ? (
              <div class="desktop-verify-actions">
                <button type="button" class="desktop-verify-retry" onClick={retrySessionVerification} disabled={sessionVerification === 'checking'}>
                  {sessionVerification === 'checking' ? 'Checking…' : 'Try again'}
                </button>
              </div>
            ) : null}
            {offlineResume ? (
              // The way back must not depend on a stored session existing:
              // the no-session signed-out screen is exactly where resuming
              // the unlocked scope without a password re-entry matters.
              <div class="desktop-verify-actions">
                <button type="button" class="desktop-verify-retry" onClick={offlineResume.onReturn}>
                  Back to Library
                </button>
              </div>
            ) : null}
            {offlineReturnAvailable && !unverifiedSession ? (
              <div class="desktop-verify-actions">
                <button type="button" class="desktop-verify-retry" onClick={onReturnToOffline}>
                  Return to saved photographs
                </button>
              </div>
            ) : null}
            {notice ? <p class="landing-note">{notice}</p> : null}
            {pasteForm}
          </div>
          <footer class="site-footer">
            <a class="site-footer-link" {...externalAnchor(PRIVACY_URL)}>Privacy Policy</a>
            <p class="site-footer-copy">© 2026 Mahesh Shantaram / <a {...externalAnchor(AUTHOR_URL)}>thecontrarian.in</a><br />Photographs in galleries belong to their respective owners.</p>
          </footer>
        </main>
      </>
    )
  }

  const detailsRecord = detailsId && catalogue ? catalogue.galleries.find((g) => g.id === detailsId) ?? null : null
  const shareRecord = shareGalleryId && catalogue ? catalogue.galleries.find((g) => g.id === shareGalleryId) ?? null : null
  // A published link exists only when this Mac's own synced row carries the
  // public slug; the local record id is the device-gallery row id.
  const publishedUrlFor = (record: LocalGalleryRecord | null): string | null => {
    if (!record) return null
    const slug = deviceRows.find((row) => row.id === record.id)?.publicGallerySlug
    const owner = ownerSlug ?? session?.ownerSlug
    return slug && owner ? `${base}/${owner}/${slug}` : null
  }
  const menuPublishedUrl = cardMenu?.kind === 'local' ? publishedUrlFor(cardMenu.record) : null
  const shareHost = shareOpen && shareRecord ? (
    <Sheet open={shareOpen} onClose={dismissShare} title={`Publish “${shareRecord.title}”`} dismissible={!shareUploading} returnFocus={cardMenuTrigger.current}>
      <ShareFlow
        record={shareRecord}
        catalogue={catalogue}
        apiBase={base}
        session={session}
        presentation="sheet"
        onClose={resetShare}
        onStepChange={handleShareStep}
      />
    </Sheet>
  ) : null

  const galleries = catalogue.galleries
  // Dedupe at render so whichever feed lands last re-derives the list — a
  // device row published as a cloud gallery collapses the moment the account
  // read arrives, without waiting on the slower call.
  const localRecordIds = new Set(galleries.map((record) => record.id))
  const remoteDeviceGalleries = standaloneDeviceGalleries(deviceRows, accountGalleries ?? [], catalogue.deviceId, localRecordIds)
  // Partition the account galleries into pinned strips and home cards,
  // mirroring the web Library's shared layout rule. Pinned rows lead by
  // pinnedAt; every gallery — pinned ones included — also keeps a compact
  // card back in its own section.
  const liveAccountGalleries = accountGalleries ?? []
  // Locals join the same pinned/compact rule as account galleries — a pin
  // is a display choice on both kinds. Namespaced slugs keep the two
  // identity spaces distinct inside the shared layout.
  const accountLayout = libraryLayout(
    [
      ...liveAccountGalleries.filter((gallery) => !gallery.hiddenAt).map((gallery) => ({ slug: `account:${gallery.slug}`, pinnedAt: gallery.pinnedAt, position: gallery.position ?? null })),
      // Free sees no locals anywhere — an ungated pinned local would still
      // surface in "Pinned galleries" after a downgrade even though the
      // Local section is hidden (invariant 12).
      ...galleries.filter((record) => !record.hiddenAt).map((record) => ({ slug: `local:${record.id}`, pinnedAt: record.pinnedAt, position: record.position ?? null })),
    ],
    accountTier,
  )
  const accountBySlug = new Map(liveAccountGalleries.map((gallery) => [`account:${gallery.slug}`, gallery]))
  const localByCardId = new Map(galleries.map((record) => [`local:${record.id}`, record]))
  const pinnedStrips = accountLayout.strips
    .map((key) => {
      const gallery = accountBySlug.get(key)
      if (gallery) return { kind: 'account' as const, gallery }
      const record = localByCardId.get(key)
      return record ? { kind: 'local' as const, record } : null
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
  const compactAccountGalleries = accountLayout.compact
    .map((key) => accountBySlug.get(key))
    .filter((gallery): gallery is GallerySummary => Boolean(gallery))
  const compactLocalGalleries = accountLayout.compact
    .map((key) => localByCardId.get(key))
    .filter((record): record is LocalGalleryRecord => Boolean(record))

  // --- Library card drag reorder -------------------------------------
  // Pointer-driven reorder inside each draggable section — pinned strips,
  // the local compact grid, the cloud compact grid. The DOM stays put
  // during the gesture (a ghost chip and a drop line carry the feedback)
  // and the drop rewrites the section's ranks: account cards through
  // PUT /api/library/order, local records through the catalogue file.
  // A card can only land inside its own section — the drop index is
  // computed against that section's list alone, so nothing ever drifts
  // into another section's rank space.
  const sectionListFor = (section: LibraryCardDrag['section']): HTMLUListElement | null =>
    section === 'pinned' ? pinnedListRef.current
      : section === 'local' ? localGridRef.current
      : accountGridRef.current

  // The pinned section mixes both identity spaces under bare data attrs
  // (account slug vs local record id) — resolve through the layout keys,
  // which are already namespaced.
  const pinnedKeyByIdent = new Map<string, string>()
  for (const entry of pinnedStrips) {
    pinnedKeyByIdent.set(
      entry.kind === 'local' ? entry.record.id : entry.gallery.slug,
      entry.kind === 'local' ? `local:${entry.record.id}` : `account:${entry.gallery.slug}`,
    )
  }
  const keyForIdent = (section: LibraryCardDrag['section'], ident: string): string | null =>
    section === 'pinned' ? pinnedKeyByIdent.get(ident) ?? null
      : section === 'local' ? `local:${ident}`
      : `account:${ident}`

  const sectionKeys = (section: LibraryCardDrag['section'], list: HTMLUListElement): string[] =>
    Array.from(list.children)
      .map((item) => keyForIdent(section, cardIdentOf(item) ?? ''))
      .filter((key): key is string => Boolean(key))

  // A pinned card sits in two sections at once, and `position` is a
  // single rank field — so each section owns its own rank space: the
  // pinned section reads and writes it for strip cards, while home
  // sections never read it for pinned cards (libraryLayout ranks them
  // unpositioned there) and never write it for them either. Without the
  // split, a strip reorder would leak into the home grid and a home
  // reorder would shuffle the strips.
  const isPinnedLayoutKey = (key: string): boolean =>
    key.startsWith('account:') ? Boolean(accountBySlug.get(key)?.pinnedAt)
      : key.startsWith('local:') ? Boolean(localByCardId.get(key)?.pinnedAt)
      : false

  const applySectionOrder = async (section: LibraryCardDrag['section'], keys: string[]) => {
    const readOnlyKey = (key: string) => key.startsWith('local:')
      ? localReadOnly(key.slice(6))
      : accountGalleries?.find((gallery) => gallery.slug === key.slice(8))?.readOnly === true
    const accountPositions: Record<string, number> = {}
    const localPositions = new Map<string, number>()
    let rank = 0
    for (const key of keys) {
      // Pinned cards keep their arrival slot at home — only their strip
      // section carries a manual rank, so they take no position here.
      if (section !== 'pinned' && isPinnedLayoutKey(key)) continue
      // Locked cards occupy their rank slot but are not written. Keeping
      // the gap lets a fixed card retain its place between live neighbours.
      if (!readOnlyKey(key)) {
        if (key.startsWith('account:')) accountPositions[key.slice(8)] = rank
        else if (key.startsWith('local:')) localPositions.set(key.slice(6), rank)
      }
      rank += 1
    }
    const previousGalleries = accountGalleries
    const previousCatalogue = catalogue
    // Optimistic — the layout re-derives on the next render, and a failed
    // write restores the snapshot below.
    if (accountGalleries && Object.keys(accountPositions).length) {
      setAccountGalleries(accountGalleries.map((gallery) =>
        accountPositions[gallery.slug] !== undefined ? { ...gallery, position: accountPositions[gallery.slug] } : gallery))
    }
    let localSaved = true
    if (catalogue && localPositions.size) {
      // persistCatalogue surfaces write failures as a rejection, not just a
      // null — either way the order was never saved, so route both through
      // the same rollback-and-notice path.
      const saved = await persistCatalogue((latest) => ({
        ...latest,
        galleries: latest.galleries.map((record) =>
          localPositions.has(record.id) ? { ...record, position: localPositions.get(record.id)! } : record),
      })).catch(() => null)
      if (saved) setCatalogue(saved)
      else localSaved = false
    }
    let accountSaved = true
    if (session?.token && Object.keys(accountPositions).length) {
      accountSaved = await setAccountGalleryPositions(base, session.token, accountPositions).catch(() => false)
      if (accountSaved) void refreshAccountGalleries(session.token)
    }
    if (!localSaved || !accountSaved) {
      if (!accountSaved && previousGalleries) setAccountGalleries(previousGalleries)
      if (!localSaved && previousCatalogue) setCatalogue(previousCatalogue)
      setNotice('That order could not be saved')
    }
  }

  dragContextRef.current = {
    listFor: sectionListFor,
    sectionKeys,
    applyOrder: (section, keys) => { void applySectionOrder(section, keys) },
  }

  const beginCardDrag = (section: LibraryCardDrag['section']) => (event: PointerEvent) => {
    if (event.button !== 0 || event.pointerType === 'touch') return
    const target = event.target as HTMLElement | null
    if (!target?.closest) return
    // The card menu and inline actions keep their own gestures.
    if (target.closest('.lib-card-menu, .lib-card-action, input, select, textarea, [contenteditable="true"]')) return
    // The card is the li that is a direct child of the section list —
    // strip thumbnails nest their own li's inside it, so walk up until
    // the parent is the list itself.
    let item: HTMLElement | null = target.closest('li')
    while (item && item.parentElement !== event.currentTarget) {
      item = item.parentElement?.closest('li') ?? null
    }
    const ident = item ? cardIdentOf(item) : null
    if (!item || !ident) return
    const key = keyForIdent(section, ident)
    if (!key || item.matches('[data-read-only="true"]') || item.querySelector('[data-read-only="true"]')) return
    // A pinned card keeps its arrival slot at home — there is no manual
    // order to write there, so it does not drag outside the Pinned section.
    if (section !== 'pinned' && isPinnedLayoutKey(key)) return
    dragCandidate.current = {
      key, section, ident,
      label: item.querySelector('.lib-card-title')?.textContent?.trim() || ident,
      startX: event.clientX, startY: event.clientY,
      x: event.clientX, y: event.clientY,
      active: false, line: null,
    }
  }
  const galSettingsGallery = galSettingsSlug ? liveAccountGalleries.find((gallery) => gallery.slug === galSettingsSlug) ?? null : null
  const galSettingsLoadOverride = galSettingsGallery
    ? streamOnlyPolicies[galleryPolicyKey(ownerSlug ?? session?.ownerSlug ?? '', galSettingsGallery.slug)] ?? vaultLoadPolicy ?? 'stream'
    : 'stream'
  const galSettingsStreamOnly = galSettingsLoadOverride === 'stream'
  const galSettingsSaved = galSettingsGallery ? savedGalleryFor(galSettingsGallery) : null

  // Hidden galleries gather below — the flag is a field on each kind's
  // record (server row, synced mirror row, catalogue record), not a list
  // kept on this device.
  const hiddenAccountGalleries = liveAccountGalleries.filter((g) => g.hiddenAt)
  const hiddenLocalGalleries = galleries.filter((r) => r.hiddenAt)
  const hiddenGhostGalleries = remoteDeviceGalleries.filter((entry) => entry.gallery.hidden && entry.ghost)
  const hiddenForeignGalleries = remoteDeviceGalleries.filter((entry) => entry.gallery.hidden && !entry.ghost).map((entry) => entry.gallery)
  const visibleDeviceGalleries = remoteDeviceGalleries.filter((entry) => !entry.gallery.hidden)
  // A visible row splits by whose device it is: this Mac's own unlinked row
  // keeps its "Link folder…" card and its menu, every other device's row is a
  // name in the index (it has no paths and no bytes to render a cover from).
  const ghostDeviceGalleries = visibleDeviceGalleries.filter((entry) => entry.ghost)
  const foreignDeviceGalleries = visibleDeviceGalleries.filter((entry) => !entry.ghost).map((entry) => entry.gallery)
  // Local names what this Mac holds; other devices have their own section.
  const localShownCount = ghostDeviceGalleries.length + compactLocalGalleries.length
  const localHiddenCount = hiddenGhostGalleries.length + hiddenLocalGalleries.length
  const hiddenCount = hiddenAccountGalleries.length + localHiddenCount + hiddenForeignGalleries.length

  // Saved copies are a device fact, not an account fact — a gallery whose
  // account row is gone (removed upstream, or the list never landed) still
  // owns its vault copy and still opens from it. While the account list is
  // still in flight a saved copy's hidden state is unknowable, though —
  // it stays out of the visible Library until the row lands. A failed
  // fetch keeps the vault card: offline ownership wins.
  const savedOnlyGalleries = savedGridGalleries.filter((saved) => {
    if (saved.owner !== (ownerSlug ?? session?.ownerSlug)) return true
    if (accountGalleries === null && !galleriesFailed) return false
    return !(accountGalleries ?? []).some((gallery) => gallery.slug === saved.slug)
  })
  const galleryCount = accountProfile?.galleryCount ?? ((accountGalleries?.length ?? 0) + deviceRows.length)

  const localStripCard = (record: LocalGalleryRecord) => {
    const state = availability[record.id] ?? 'available'
    const unavailable = state === 'unavailable'
    return <li key={`local-${record.id}`}><article class="lib-card" data-gallery-card={record.id} data-read-only={record.readOnly ? 'true' : undefined} data-availability={state}>
      <div class="admin-gallery-strip-frame" onWheel={stripWheel}>
        <ul class="admin-gallery-strip" aria-label={`${record.title} photographs`}>
          {visibleItemsFor(record).map((item, index) => (
            <li class="admin-gallery-strip-item" key={item.id} data-image-id={item.id}>
              <button
                type="button"
                disabled={unavailable}
                aria-label={`Open ${item.name} — photograph ${index + 1} of ${visibleItemsFor(record).length} in ${record.title}`}
                onClick={() => openViewer(record.id, index)}
              >
                <img
                  src={assetUrl(isReferencedRecord(record) ? referencedLocalPath(record, item) : item.path)}
                  alt=""
                  loading="lazy"
                  draggable={false}
                  onLoad={(event: Event) => {
                    const img = event.currentTarget as HTMLImageElement
                    img.classList.add('is-loaded')
                    recordDims(item.id, img.naturalWidth, img.naturalHeight)
                  }}
                />
              </button>
            </li>
          ))}
        </ul>
        {record.items.length === 0 ? <p class="desktop-empty">No photos found — rescan after adding files.</p> : null}
      </div>
      <div class="lib-card-head">
        <button
          type="button"
          class="lib-card-title"
          onClick={() => unavailable ? openDetails(record) : openViewer(record.id, 0)}
        >{record.title}</button>
        <button type="button" class="lib-card-menu" aria-label={`${record.title} actions`} aria-haspopup="dialog" onClick={(event) => { cardMenuTrigger.current = event.currentTarget as HTMLButtonElement; setCardMenu({ kind: 'local', record }) }}>···</button>
      </div>
      <p class="lib-card-sub">
        {record.itemCount} {record.itemCount === 1 ? 'photograph' : 'photographs'}
        {record.readOnly ? ' · Read-only' : ''}{record.sourceKind === 'card' ? ' · Memory card' : ''} · <DeviceIndicator id={catalogue?.deviceId} devices={devices} selfId={catalogue?.deviceId} selfKind={deviceKind} />
      </p>
      {unavailable ? <p class="desktop-badge-unavailable">Unavailable — reconnect the source, then rescan.</p> : null}
    </article></li>
  }

  /** The compact form every local gallery keeps in the Local section's
   *  grid — a cover card, the same shape account galleries take in
   *  "Cloud galleries". A pin adds a strip in "Pinned galleries" on top
   *  of this card; it never replaces it. */
  const localCompactCard = (record: LocalGalleryRecord) => {
    const state = availability[record.id] ?? 'available'
    const unavailable = state === 'unavailable'
    const cover = coverItemFor(record)
    return <li key={record.id} class="lib-compact-card" data-gallery-card={record.id} data-read-only={record.readOnly ? 'true' : undefined} data-availability={state}>
      <a
        class="lib-compact-cover"
        href={`#local-${record.id}`}
        onClick={(event: MouseEvent) => { event.preventDefault(); if (!unavailable) openViewer(record.id, 0) }}
        draggable={false}
        aria-label={`${record.title} cover`}
        aria-disabled={unavailable ? true : undefined}
      >
        {cover ? (
          <LocalCoverImg
            record={record}
            cover={cover}
            path={isReferencedRecord(record) ? referencedLocalPath(record, cover) : cover.path}
            unavailable={unavailable}
            onNaturalSize={(width, height) => recordDims(cover.id, width, height)}
          />
        ) : null}
      </a>
      <div class="lib-compact-body">
        <div class="lib-compact-main">
          <button
            type="button"
            class="lib-card-title"
            onClick={() => unavailable ? openDetails(record) : openViewer(record.id, 0)}
          >{record.title}</button>
          <p class="lib-card-sub">
            {record.itemCount} {record.itemCount === 1 ? 'photograph' : 'photographs'}
            {record.readOnly ? ' · Read-only' : ''}{record.sourceKind === 'card' ? ' · Memory card' : ''} · <DeviceIndicator id={catalogue?.deviceId} devices={devices} selfId={catalogue?.deviceId} selfKind={deviceKind} />
          </p>
          {unavailable ? <p class="desktop-badge-unavailable">Unavailable — reconnect the source, then rescan.</p> : null}
        </div>
        <button type="button" class="lib-card-menu" aria-label={`${record.title} actions`} aria-haspopup="dialog" onClick={(event) => { cardMenuTrigger.current = event.currentTarget as HTMLButtonElement; setCardMenu({ kind: 'local', record }) }}>···</button>
      </div>
    </li>
  }

  /** A synced row this Mac owns but no longer has a local record for — its
   *  catalogue reset, or an earlier install changed the deviceId. It gets a
   *  full card rather than a tile because it belongs to this device: the
   *  card offers to link the folder back. Rows from other devices carry no
   *  paths and no thumbnails, so they are names in the index. */
  const deviceGhostCard = (entry: StandaloneDeviceGallery) => {
    const { gallery } = entry
    return <li key={`device-${gallery.id}`}><article class="lib-card" data-gallery-card={`device:${gallery.id}`}>
      <div class="lib-card-head">
        <span class="lib-card-title">{gallery.title}</span>
        <button type="button" class="lib-card-menu" aria-label={`${gallery.title} actions`} aria-haspopup="dialog" onClick={(event) => { cardMenuTrigger.current = event.currentTarget as HTMLButtonElement; setCardMenu({ kind: 'device', gallery }) }}>···</button>
      </div>
      <p class="lib-card-sub">
        {gallery.itemCount} {gallery.itemCount === 1 ? 'photograph' : 'photographs'} ·{' '}
        <DeviceIndicator id={gallery.deviceId} devices={devices} selfId={catalogue?.deviceId} selfKind={deviceKind} />
        {' · on this Mac — the folder isn’t linked'}
      </p>
      <button type="button" class="lib-card-action" disabled={busy} onClick={() => void linkGhostFolder(gallery)}>Link folder…</button>
    </article></li>
  }
  const accountCompactCard = (gallery: GallerySummary) => {
    const title = gallery.title || gallery.slug
    const galleryUrl = accountGalleryUrl(gallery)
    const openCard = (event: MouseEvent) => {
      event.preventDefault()
      if (event.metaKey || event.ctrlKey) { openExternal(galleryUrl); return }
      void openAccountGallery(gallery, 0)
    }
    // The cover is the first VISIBLE item — falling back to images[0]
    // would leak a concealed photograph.
    const cover = gallery.images.find((image) => !image.hidden)
    return <li key={`account-${gallery.slug}`} class="lib-compact-card" data-gallery-card={gallery.slug} data-read-only={gallery.readOnly ? 'true' : undefined}>
      <a class="lib-compact-cover" href={galleryUrl} onClick={openCard} draggable={false} aria-label={`${title} cover`}>
        {cover ? <AccountCellImg compact loader={libraryLoader} vaultGalleryId={galleryIds[gallery.slug]} image={cover} remote={carriesEncryptedRefs(cover) ? '' : gridPreviewSrcFor(cover)} render={(vaulted, isVaulted) => {
          const useVault = isVaulted && RENDERABLE_VAULT_NAME.test(cover.filename ?? '')
          return <CompactCoverImg src={useVault ? vaulted! : (cover.src || gridPreviewSrcFor(cover))} preview={useVault ? vaulted : gridPreviewSrcFor(cover)} media={useVault ? undefined : cover.media} previewMedia={useVault ? undefined : cover.variants?.[0]?.media} galleryId={gallery.id} filename={cover.filename} storedWidth={cover.width} storedHeight={cover.height} onError={stripImgRetry} onResolvedUrl={(url, isPreview) => {
            const vaultGalleryId = galleryIds[gallery.slug]
            if (isPreview && vaultGalleryId) vaultCoverFromResolved(vaultGalleryId, cover, url)
          }} />
        }} /> : null}
      </a>
      <div class="lib-compact-body">
        <div class="lib-compact-main">
          <a class="lib-card-title" href={galleryUrl} onClick={openCard} draggable={false}>{title}</a>
          {isLocked(gallery) ? readOnlyFlag() : null}
          {savedGalleryFor(gallery) ? <p class="desktop-badge-saved">Saved on this Mac</p> : null}
          {gallery.id && keyChecked.has(gallery.id) && !galleryHashes[gallery.id] && gallery.manifestVersion === 2
            ? <p class="desktop-badge-keyless">Locked — the key is not on this Mac</p>
            : null}
          <p class="lib-card-sub">
            {cardCountSource(formatMediaCount(summaryMediaCount(gallery)), sourceLabelFor(gallery.sourceUrl))}
            {readOnlyWording(gallery)}
          </p>
        </div>
        <button type="button" class="lib-card-menu lib-compact-menu" aria-label={`${title} actions`} aria-haspopup="dialog" onClick={(event) => { cardMenuTrigger.current = event.currentTarget as HTMLButtonElement; setCardMenu({ kind: 'account', gallery }) }}>···</button>
      </div>
    </li>
  }

  return (
    // `data-admin-ready` is the shell's own "catalogue restored" signal: the
    // island renders nothing above until the private files have been read, so
    // anything measuring the surface can wait for it instead of guessing.
    <main class="admin-page admin-page--selector desktop-catalogue" data-admin-ready="true">
      <RefreshRing ringRef={refreshRingRef} />
      <div class="desktop-titlebar" data-tauri-drag-region />

      {exploring && session ? <ExploreVisionary key={session.ownerSlug} onClose={() => setExploring(false)}
        start={accountProfile?.cameraRollTrialAvailable ? current => tryCameraRoll(eventClusteringClient(),
          () => confirmIndex(base, session.token), () => current() && sessionRef.current?.token === session.token) : undefined}
        onStarted={trialEndsAt => {
          if (sessionRef.current?.token !== session.token) return
          activationGeneration.current += 1
          setAccountRevision(n => n + 1)
          setAccountProfile(profile => profile && ({ ...profile, cameraRollTrialAvailable: false, trialEndsAt }))
          setExploring(false)
          setCameraRollOpen(true)
        }}>
        <div onClick={interceptSettingsLink}>
          <UpgradeLink apiBase={base} sessionToken={session.token} className="admin-upgrade-link" onUpgraded={() => { setExploring(false); setAccountRevision(n => n + 1) }} />
        </div>
      </ExploreVisionary> : null}

      <div class="admin-content">
        {/* The same two-column anatomy as the web Library: the rail carries
            mark + build tag, the heading's actions (Add, Sync, Settings —
            the gear that opens the account drawer), the device line and
            copyright; the cards scroll beside it. */}
        {/* Anchors in the rail (the Free tier's upgrade mailto) open in the
            system browser — the same interception the Settings surface uses. */}
        <LibraryRail quiet={quietActive} onClick={interceptSettingsLink}>
          <div class="admin-library-heading">
            {/* Library and Camera Roll are two places, not two modes of one:
                the current place's name is the title, and the row below
                carries that place's own actions. */}
            <LibraryPlaces cameraRollAllowed={cameraRollAllowed || !!session} place={cameraRollOpen ? 'camera-roll' : 'library'} onPlace={(next, trigger) => {
              cameraRollTriggerRef.current = trigger
              if (next === 'camera-roll' && !cameraRollAllowed) { setExploring(true); return }
              if (next === 'camera-roll' && cameraRollAllowed) setCameraRollOpen(true)
              else closeCameraRoll()
            }} />
            <div class="admin-heading-actions">
              {/* Settings leads either mode's row — the one action both
                  modes share — and the mode's own actions follow it. */}
              <LibrarySettingsButton open={settingsOpen} onClick={() => { (settingsOpen || settingsClosing) ? requestCloseSettings() : openSettings() }} />
              {cameraRollOpen ? <>
                {/* The Camera Roll's row: the folder the mode reads, then a
                    fresh scan on demand — new photographs land in the folder
                    faster than the change listener is asked to care about. */}
                <button
                  type="button"
                  class="admin-button admin-settings-pill"
                  aria-label="Camera Roll folders"
                  title="Camera Roll folders"
                  disabled={folderBusy}
                  onClick={() => {
                    if (!cameraRollActions.current || folderBusy) return
                    setFolderBusy(true)
                    void cameraRollActions.current.chooseFolder().finally(() => setFolderBusy(false))
                  }}
                >
                  <FolderIcon />
                </button>
                <button type="button" class="admin-button admin-button--solid admin-add-pill" disabled={rescanBusy}
                  title="Check Camera Roll for new and changed photographs"
                  onClick={() => {
                    if (!cameraRollActions.current || rescanBusy) return
                    setRescanBusy(true)
                    void cameraRollActions.current.rescan().finally(() => setRescanBusy(false))
                  }}><RefreshIcon /> {rescanBusy ? 'Scanning…' : 'Re-scan'}</button>
              </> : <>
                <LibraryActions quiet={quiet} onQuiet={onQuiet} onAdd={() => setAddChooserOpen(true)} busy={busy} />
              </>}
            </div>
          </div>
          {cameraRollOpen && !settingsOpen ? <>
            <div id="roll-destinations"/>
            <div id="roll-basket"/>
          </> : null}
          {session && !cameraRollOpen ? (
            <p class="admin-library-sub">
              You are a manorama <strong>{accountTier === 'pro' ? 'Visionary' : 'Free User'}</strong> hosting{' '}
              <strong>{galleryCount}</strong> {galleryCount === 1 ? 'gallery' : 'galleries'}.
              {accountTier === 'free' ? <> <button type="button" class="admin-upgrade-link" onClick={() => setExploring(true)}>Explore Visionary</button></> : null}
            </p>
          ) : null}
          {offlineMaterial?.state === 'active' && !offlineSnapshotInconsistent && !cameraRollOpen ?
            <div class="library-device-actions">
              <button type="button" class="admin-button" disabled={busy || offlineActionBusy} onClick={lockLibrary}>Lock Library</button>
            </div> : null}
          {vaultSpace ? (() => {
            const figures = vaultSpace.cap === null
              ? `${formatBytes(vaultSpace.measuredBytes)} of Unlimited`
              : `${formatBytes(vaultSpace.measuredBytes)} of ${formatBytes(vaultSpace.cap)}`
            return (
              <div class="lib-vault-tracker">
                <p class="lib-vault-tracker-label">Vault on this Mac</p>
                <Meter
                  label={`Vault storage — ${figures}`}
                  value={vaultSpace.measuredBytes}
                  max={vaultSpace.cap ?? 0}
                  valueText={figures}
                />
                <p class="lib-vault-tracker-figures">{figures}</p>
              </div>
            )
          })() : null}
          <DeviceLegend
            devices={devices}
            selfId={catalogue?.deviceId}
            onForget={(device) => void forgetDeviceConfirmed(device)}
            onForgetPending={busy}
          />
          <p class="admin-copyright">© 2026 Mahesh Shantaram / <a {...externalAnchor(AUTHOR_URL)}>thecontrarian.in</a><br />Photographs in galleries belong to their respective owners.</p>
        </LibraryRail>
        <section class={quietActive ? 'gallery-list lib-quiet' : 'gallery-list'} aria-labelledby="galleries-heading" hidden={settingsOpen || undefined}>
          {cameraRollOpen && cameraRollAllowed && !settingsOpen && !settingsClosing ? (
            <CameraRoll
              owner={verifiedOfflineAccount ?? undefined}
              legacyOwner={accountProfile?.ownerSlug}
              beforeCreate={() => checkCreation(true)}
              actionsRef={cameraRollActions}
              navigationRef={navigationRef}
              {...chromeProps}
              onPositionChange={(position) => shellPost({ type: 'position', index: position.index, total: position.total })}
              onViewerOpenChange={handleEventViewerOpenChange}
              onRegisterCreatedGallery={registerCreatedEventGallery}
              onRegisterReferencedGallery={registerReferencedEventGallery}
              onStatusChange={refreshReferencedRoots}
              onPublishCreatedGallery={(rootPath) => {
                // The record was just registered — find it by its copy root
                // and open the publish flow against it.
                const record = (catalogueRef.current ?? catalogue)?.galleries
                  .find((gallery) => gallery.rootPath === rootPath)
                if (record) openShareForGallery(record.id)
              }}
            />
          ) : <>
          {pendingUpdate ? (
            <div class="app-update-banner" role="status">
              <span class="app-update-text">manorama <strong>v{pendingUpdate.version}</strong> is available.</span>
              <button type="button" class="admin-button admin-button--solid" onClick={() => openExternal(pendingUpdate.url)}>Download</button>
              <button type="button" class="app-update-dismiss" aria-label="Dismiss this update notice" onClick={dismissUpdate}>×</button>
            </div>
          ) : null}
          {pinnedStrips.length ? (
            <section aria-labelledby="pinned-galleries-title">
              <button
                type="button"
                id="pinned-galleries-title"
                class="lib-section-title lib-compact-title lib-hidden-toggle"
                aria-expanded={pinnedOpen}
                onClick={() => setPinnedOpen((open) => !open)}
              >
                <SectionChevron open={pinnedOpen} />
                Pinned galleries <span class="lib-hidden-count">({pinnedStrips.length})</span>
              </button>
              {pinnedOpen ? (
              <ul class="lib-list" ref={pinnedListRef} onPointerDown={beginCardDrag('pinned')}>
                {pinnedStrips.map((entry) => {
                  if (entry.kind === 'local') return localStripCard(entry.record)
                  const gallery = entry.gallery
                  const title = gallery.title || gallery.slug
                  const galleryUrl = accountGalleryUrl(gallery)
                  const openCard = (index: number) => (event: MouseEvent) => {
                    event.preventDefault()
                    // A modified click explicitly asks for the browser;
                    // encrypted cards open in-app like every other source.
                    if (event.metaKey || event.ctrlKey) { openExternal(galleryUrl); return }
                    void openAccountGallery(gallery, index)
                  }
                  return <li key={`account-${gallery.slug}`} data-gallery-card={gallery.slug}><article class="lib-card" data-read-only={gallery.readOnly ? 'true' : undefined}>
                    {gallery.images.length ? (
                      <div class="admin-gallery-strip-frame" aria-label={`${title} images`} onWheel={stripWheel}>
                        <ul class="admin-gallery-strip" aria-label={`${title} photographs`}>
                          {gallery.images.map((image, index) => (
                            <li class={`admin-gallery-strip-item${image.hidden ? ' is-hidden' : ''}`} key={image.id} data-image-id={image.id}>
                              <a
                                href={galleryUrl}
                                onClick={openCard(index)}
                                draggable={false}
                                aria-label={`${title}, ${image.hidden ? 'hidden ' : ''}${itemKind(image)} ${index + 1} of ${gallery.imageCount}`}
                              >
                                <AccountCellImg loader={libraryLoader} vaultGalleryId={galleryIds[gallery.slug]} image={image} remote={carriesEncryptedRefs(image) ? '' : previewSrcFor(image)} render={(vaulted, isVaulted) => {
                                  const useVault = isVaulted && RENDERABLE_VAULT_NAME.test(image.filename ?? '')
                                  return <HeicImg
                                    src={useVault ? vaulted! : (image.src || previewSrcFor(image))}
                                    preview={useVault ? vaulted : previewSrcFor(image)}
                                    media={useVault ? undefined : image.media}
                                    previewMedia={useVault ? undefined : image.variants?.[0]?.media}
                                    galleryId={gallery.id}
                                    filename={image.filename}
                                    alt=""
                                    loading="lazy"
                                    draggable={false}
                                    style={{ aspectRatio: `${Math.max(1, image.width)} / ${Math.max(1, image.height)}` }}
                                    onLoad={(event: Event) => {
                                      const img = event.currentTarget as HTMLImageElement
                                      // Stored dims are the placeholder's shape — the
                                      // decoded frame owns the real ratio once it lands.
                                      if (img.naturalWidth && img.naturalHeight) img.style.aspectRatio = `${img.naturalWidth} / ${img.naturalHeight}`
                                      img.classList.add('is-loaded')
                                    }}
                                    onError={stripImgRetry}
                                  />
                                }} />
                                {isVideoPreview(image) ? <span class="admin-strip-badge" aria-hidden="true">{videoBadge(image)}</span> : null}
                                {image.hidden
                                  ? <span class="admin-strip-badge admin-strip-badge--hidden" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/><path d="m4 4 16 16"/></svg></span>
                                  : null}
                              </a>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    <div class="lib-card-head">
                      <a class="lib-card-title" href={galleryUrl} onClick={openCard(0)} draggable={false}>{title}</a>
                      {isLocked(gallery) ? readOnlyFlag() : null}
                      {savedGalleryFor(gallery) ? <span class="desktop-badge-saved">Saved on this Mac</span> : null}
                      <button type="button" class="lib-card-menu" aria-label={`${title} actions`} aria-haspopup="dialog" onClick={(event) => { cardMenuTrigger.current = event.currentTarget as HTMLButtonElement; setCardMenu({ kind: 'account', gallery }) }}>···</button>
                    </div>
                    {gallery.id && keyChecked.has(gallery.id) && !galleryHashes[gallery.id] && gallery.manifestVersion === 2
                      ? <p class="desktop-badge-keyless">Locked — the key is not on this Mac</p>
                      : null}
                    <p class="lib-card-sub">
                      {cardCountSource(formatMediaCount(summaryMediaCount(gallery)), sourceLabelFor(gallery.sourceUrl))}
                      {readOnlyWording(gallery)}
                    </p>
                    {gallery.caption?.trim() ? <p class="lib-card-caption">{gallery.caption}</p> : null}
                  </article></li>
                })}
              </ul>
              ) : null}
            </section>
          ) : null}
          {localShownCount ? (
            <section aria-labelledby="local-galleries-title">
              <button
                type="button"
                id="local-galleries-title"
                class="lib-section-title lib-hidden-toggle"
                aria-expanded={localOpen ? 'true' : 'false'}
                onClick={() => setLocalOpen((open) => !open)}
              >
                <SectionChevron open={localOpen} />
                {/* The count reads everything this Mac holds, hidden rows
                    included, instead of naming only what this grid shows. */}
                Local galleries <span class="lib-hidden-count">({localShownCount + localHiddenCount})</span>
              </button>
              {localOpen ? (
                <>
                  <p class="lib-section-sub">
                    {localHiddenCount > 0
                      ? `${localShownCount} shown here · ${localHiddenCount} in Hidden galleries. `
                      : null}
                    Originals stay in their folders.
                  </p>
                  {ghostDeviceGalleries.length ? (
                    <ul class="lib-list">
                      {ghostDeviceGalleries.map(deviceGhostCard)}
                    </ul>
                  ) : null}
                  {compactLocalGalleries.length ? (
                    <ul class="lib-compact-grid" ref={localGridRef} onPointerDown={beginCardDrag('local')}>
                      {compactLocalGalleries.map(localCompactCard)}
                    </ul>
                  ) : null}
                </>
              ) : null}
            </section>
          ) : null}
          {compactAccountGalleries.length ? (
            <section aria-labelledby="lib-compact-title">
              <button
                type="button"
                id="lib-compact-title"
                class="lib-section-title lib-compact-title lib-hidden-toggle"
                aria-expanded={cloudOpen ? 'true' : 'false'}
                onClick={() => setCloudOpen((open) => !open)}
              >
                <SectionChevron open={cloudOpen} />
                Cloud galleries <span class="lib-hidden-count">({compactAccountGalleries.length + hiddenAccountGalleries.length})</span>
              </button>
              {cloudOpen ? (
                <>
                  {hiddenAccountGalleries.length ? <p class="lib-section-sub">
                    {compactAccountGalleries.length} shown here · {hiddenAccountGalleries.length} in Hidden galleries.
                  </p> : null}
                  <ul class="lib-compact-grid" ref={accountGridRef} onPointerDown={beginCardDrag('cloud')}>
                    {compactAccountGalleries.map(accountCompactCard)}
                  </ul>
                </>
              ) : null}
            </section>
          ) : null}
          <OtherDevicesSection idPrefix="lib-elsewhere" open={elsewhereOpen} onToggle={() => setElsewhereOpen((open) => !open)}
            galleries={foreignDeviceGalleries} devices={devices} onForget={setForgetDeviceId} />
          {savedOnlyGalleries.length ? (
            <section aria-labelledby="lib-saved-title">
              <h2 id="lib-saved-title" class="lib-section-title lib-compact-title">Saved on this Mac <span class="lib-section-count">({savedOnlyGalleries.length})</span></h2>
              <ul class="lib-compact-grid" ref={savedGridRef}>
                {savedOnlyGalleries.map((saved) => (
                  <li key={`saved-${saved.galleryId}`} class="lib-compact-card" data-gallery-card={`saved:${saved.galleryId}`}>
                    <a
                      class="lib-compact-cover"
                      href={`#saved-${saved.slug}`}
                      onClick={(event) => { event.preventDefault(); void openSavedGallery(saved) }}
                      draggable={false}
                      aria-label={`${saved.title || saved.slug} cover`}
                    >
                      {savedThumbs.get(saved.galleryId)
                        ? <CompactCoverImg src={savedThumbs.get(saved.galleryId)!} />
                        : null}
                    </a>
                    <div class="lib-compact-body">
                      <div class="lib-compact-main">
                        <a
                          class="lib-card-title"
                          href={`#saved-${saved.slug}`}
                          onClick={(event) => { event.preventDefault(); void openSavedGallery(saved) }}
                          draggable={false}
                        >{saved.title || saved.slug}</a>
                        <p class="desktop-badge-saved">Saved on this Mac</p>
                        <p class="lib-card-sub">
                          {saved.frames.length} {saved.frames.length === 1 ? 'photograph' : 'photographs'}
                        </p>
                        <button type="button" class="lib-menu-danger" disabled={busy} onClick={() => void removeSavedCopy(saved.galleryId)}>Remove saved copy</button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {/* Existing hides stay recoverable on any tier — a downgrade
              must not strand galleries behind a Pro gate that no longer
              applies. */}
          {hiddenCount ? (
            <section aria-labelledby="lib-hidden-title" class="lib-hidden-section">
              <button
                type="button"
                id="lib-hidden-title"
                class="lib-section-title lib-compact-title lib-hidden-toggle"
                aria-expanded={hiddenOpen}
                onClick={toggleHiddenSection}
              >
                <SectionChevron open={hiddenOpen} />
                Hidden galleries
                <span class="lib-hidden-count">({hiddenCount})</span>
              </button>
              {hiddenOpen ? (
                <>
                  {hiddenAccountGalleries.length + hiddenLocalGalleries.length ? <ul class="lib-compact-grid" ref={hiddenGridRef}>
                    {hiddenAccountGalleries.map(accountCompactCard)}
                    {hiddenLocalGalleries.map(localCompactCard)}
                  </ul> : null}
                  {hiddenGhostGalleries.length ? <ul class="lib-list">{hiddenGhostGalleries.map(deviceGhostCard)}</ul> : null}
                  {hiddenForeignGalleries.length ? <DeviceIndex galleries={hiddenForeignGalleries} devices={devices} onForget={setForgetDeviceId} /> : null}
                </>
              ) : null}
            </section>
          ) : null}
          {!galleries.length && !accountGalleries?.length && !remoteDeviceGalleries.length ? (
            <p class="desktop-empty">Choose a folder or a mounted memory card. Manorama references the originals in place — nothing is copied, uploaded, or moved.</p>
          ) : null}
          </>}
        </section>
        {/* Settings takes over the galleries column itself — the rail stays
            mounted beside it and the gear becomes the way back. Anchors in it
            open in the system browser, same as the rail's. */}
        {(settingsOpen || settingsClosing) && session ? (
          <div onClick={interceptSettingsLink} style="display: contents">
            <WebSettings
              presentation="pane"
              closing={settingsClosing}
              ownerSlug={ownerSlug ?? session.ownerSlug}
              ownerSlugDraft={ownerSlugDraft}
              onOwnerSlugDraft={(value) => { setOwnerSlugDraft(value); setSettingsNote(null) }}
              onSaveOwnerSlug={() => void saveOwnerSlug()}
              ownerSlugBusy={busy}
              ownerSlugNote={settingsNote}
              identities={identities}
              identityNote={identityNote}
              onUnlinkIdentity={(provider) => void unlinkIdentity(provider)}
              tier={accountTier}
              galleryCount={galleryCount}
              localCount={galleries.length + remoteDeviceGalleries.length}
              hiddenCount={hiddenCount}
              upgradeHref="mailto:mahesh@thecontrarian.in?subject=Manorama%20upgrade"
              theme={theme}
              onTheme={setTheme}
              deleteConfirm={deleteConfirm}
              onDeleteConfirmChange={setDeleteConfirm}
              deleteOpen={deleteOpen}
              onRequestDelete={() => { setDeleteOpen(true); setDeleteNote(null) }}
              onCancelDelete={() => { setDeleteOpen(false); setDeleteConfirm(''); setDeleteNote(null) }}
              deleteBusy={deleteBusy}
              deleteNote={deleteNote}
              onDeleteAccount={() => void removeAccount()}
              onBack={requestCloseSettings}
              onSignOut={signOut}
              appUpdate={appUpdate}
              deviceSection={(
                <>
                  <ActionGroup label="This Mac">
                    <ActionRow label="Device" value={catalogue?.deviceLabel} chevron={false} />
                    {session ? (
                      <>
                        <ActionRow
                          label="Catalogue sync"
                          value={syncState === 'synced' ? 'Up to date'
                            : syncState === 'partial' ? 'Partly synced'
                            : syncState === 'failed' ? 'Sync failed' : undefined}
                          control={(
                            <Button
                              variant="quiet"
                              disabled={syncState === 'syncing' || !catalogue}
                              onClick={() => catalogue && void runSync(catalogue, session)}
                            >
                              {syncState === 'syncing' ? 'Syncing…' : 'Sync now'}
                            </Button>
                          )}
                        />
                        {syncState === 'syncing' ? (
                          <div class="desktop-sync-progress" role="progressbar" aria-label="Syncing this Mac's catalogue" />
                        ) : null}
                        <p class="m-note m-panel-note">
                          Sends each local gallery's title and photograph count — never the photographs — so
                          your other devices can list this Mac's folders.
                        </p>
                        {hasEncryptedGalleries || keySyncEnrolled ? (
                          <>
                            <ActionRow
                              label="Sync passphrase"
                              value={keySyncEnrolled ? 'On' : undefined}
                              chevron={false}
                              control={(
                                <Button variant="quiet" onClick={() => void openKeySync()}>{keySyncEnrolled ? 'Change…' : 'Turn on…'}</Button>
                              )}
                            />
                            <p class="m-note m-panel-note">
                              Unlocks your encrypted galleries on your other devices, so they never need the gallery’s link.
                            </p>
                          </>
                        ) : null}
                        <div ref={offlineRowFocusRef} tabIndex={-1} class="offline-settings-row-focus" role="group" aria-label="Offline viewing settings">
                          <ActionRow
                            label="Offline viewing"
                            value={offlineMaterial
                              ? offlineSnapshotInconsistent ? 'Needs repair'
                                : offlineMaterial.state === 'revoked' ? 'Disabled'
                                : offlineMaterial.exp <= Math.floor(Date.now() / 1000) ? 'Expired' : 'Enabled'
                              : offlineInspection?.kind === 'unenrolled' ? 'Not configured'
                              : offlineInspection?.kind === 'unavailable' ? 'Unavailable'
                              : offlineInspection?.kind === 'repair' && offlineInspection.enrollmentOffered ? 'Setup incomplete'
                              : offlineInspection ? 'Needs repair' : 'Checking…'}
                            control={offlineInspection?.kind === 'unenrolled' ||
                                     (offlineInspection?.kind === 'repair' && offlineInspection.enrollmentOffered) ? (
                              <Button
                                variant="quiet"
                                onClick={() => void openOfflineEnrollment()}
                              >
                                Set up
                              </Button>
                            ) : offlineMaterial?.state === 'active' ? (
                              offlineSnapshotInconsistent ? (
                                <>
                                  <Button
                                    variant="quiet"
                                    disabled={offlineActionBusy}
                                    onClick={() => setOfflineSecurityOpen(true)}
                                  >
                                    Rebuild offline Library…
                                  </Button>
                                  <Button
                                    variant="quiet"
                                    disabled={offlineActionBusy}
                                    onClick={() => setOfflineDisableOpen(true)}
                                  >
                                    Turn off…
                                  </Button>
                                </>
                              ) : (
                                <>
                                  <Button
                                    variant="quiet"
                                    disabled={offlineActionBusy}
                                    onClick={() => void openOfflineEnrollment('refresh')}
                                  >
                                    Update offline Library
                                  </Button>
                                  <Button
                                    variant="quiet"
                                    disabled={offlineActionBusy}
                                    onClick={() => setOfflineDisableOpen(true)}
                                  >
                                    Turn off…
                                  </Button>
                                </>
                              )
                            ) : offlineMaterial?.state === 'revoked' ? (
                              offlineSnapshotInconsistent ? (
                                <Button
                                  variant="quiet"
                                  disabled={offlineActionBusy}
                                  onClick={() => setOfflineSecurityOpen(true)}
                                >
                                  Rebuild offline Library…
                                </Button>
                              ) : (
                                <Button
                                  variant="quiet"
                                  disabled={offlineActionBusy}
                                  onClick={() => void reactivateOfflineViewing()}
                                >
                                  {offlineActionBusy ? 'Turning on…' : 'Turn on'}
                                </Button>
                              )
                            ) : undefined}
                          />
                          {/* Password change needs the pinned snapshot because it
                              reseals the existing rows. When that file is inconsistent
                              the offline row's reset-and-rebuild action is the only
                              honest password-management route. */}
                          {offlineMaterial && !offlineSnapshotInconsistent ? (
                            <ActionRow
                              label="Library password"
                              control={(
                                <Button
                                  variant="quiet"
                                  onClick={() => setOfflineSecurityOpen(true)}
                                >
                                  Change…
                                </Button>
                              )}
                            />
                          ) : null}
                          {hasMacosShell() && migrationRemaining !== null && (migrationRemaining > 0 || migrationBusy) ? (
                            <>
                              <ActionRow
                                label="Older saved copies"
                                value={migrationBusy
                                  ? migrationRemaining === null ? 'Migrating…'
                                    : migrationRemaining === 1 ? 'Migrating — one copy left'
                                    : `Migrating — ${migrationRemaining} copies left`
                                  : migrationRemaining === 1 ? 'One needs migration' : `${migrationRemaining} need migration`}
                                control={migrationBusy ? (
                                  <Button variant="quiet" onClick={() => { migrationStopRef.current = true }}>
                                    Stop
                                  </Button>
                                ) : (
                                  <Button variant="quiet" onClick={runKeychainMigration}>
                                    Migrate…
                                  </Button>
                                )}
                              />
                              <p class="m-note m-panel-note">
                                Copies saved by an older manorama live in a part of the keychain this Mac asks
                                permission for. Migrating moves them next to the others — macOS may ask once
                                for each copy, and you can stop between copies and continue here later.
                              </p>
                            </>
                          ) : null}
                          <p class="m-note m-panel-note">
                            {offlineMaterial && offlineSnapshotInconsistent
                              ? `manorama cannot open the offline gallery list on this device. It may be missing or changed. Your online Library is unaffected. Rebuilding uses a new Library password and the galleries your account currently holds; Vault photographs and Hidden protection stay in place.${offlineMaterial.state === 'revoked' ? ' Rebuilding does not turn offline viewing on; choose Turn on afterwards.' : ''}`
                              : offlineMaterial?.state === 'active'
                              ? `Saved galleries stay read-only offline. ${Date.now() / 1000 >= offlineMaterial.exp
                                ? `Offline viewing ended on ${offlineEndDate(offlineMaterial.exp)} — sign in again to renew it.`
                                : `Offline viewing ends on ${offlineEndDate(offlineMaterial.exp)}.`}`
                              : offlineMaterial?.state === 'revoked'
                                ? 'Offline viewing is turned off on this device. Saved photographs stay in the Vault, and hidden galleries stay protected.'
                                : offlineInspection?.kind === 'unenrolled'
                                  ? 'Saved galleries can open without a network connection after setup. Offline access lasts 30 days from the last successful online check on this device, and verifying online again renews it.'
                                  : offlineInspection?.kind === 'repair' && offlineInspection.enrollmentOffered
                                    ? 'An earlier setup did not finish before it could protect anything — nothing is enrolled yet. Setting up again starts clean.'
                                    : 'Offline viewing stays locked while secure storage needs attention.'}
                          </p>
                          {offlineMaterial?.state === 'active' && !offlineSnapshotInconsistent && offlineUpdateNotice &&
                           (offlineUpdateNotice.pendingKeeps > 0 || offlineUpdateNotice.activeBlocks > 0 || offlineUpdateNotice.updateNeeded) ? (
                            <p class="m-note m-panel-note" role="status">
                              {typeof offlineUpdateNotice.rowCount === 'number'
                                ? `${offlineUpdateNotice.rowCount === 1 ? 'One gallery is' : `${offlineUpdateNotice.rowCount} galleries are`} in your last update. `
                                : ''}
                              {offlineUpdateNotice.pendingKeeps > 0 ? `${offlineUpdateNotice.pendingKeeps === 1 ? 'One saved copy is' : `${offlineUpdateNotice.pendingKeeps} saved copies are`} ready to add to the offline Library. ` : ''}
                              {offlineUpdateNotice.activeBlocks > 0
                                ? offlineUpdateNotice.denyAll
                                  ? 'Every offline gallery is protected after changes and unavailable until the next update. '
                                  : `${offlineUpdateNotice.activeBlocks === 1 ? 'One gallery is' : `${offlineUpdateNotice.activeBlocks} galleries are`} protected after a change and unavailable offline until the next update. `
                                : ''}
                              {offlineUpdateNotice.updateNeeded ? 'This offline Library needs an update before sync changes can be checked fully.' : ''}
                            </p>
                          ) : null}
                        </div>
                        <p class="m-note m-panel-note">
                          Any gallery's ··· menu can hide it out of the Library. Hidden galleries gather in a collapsed section at its foot — the collapse is the screen privacy, and the Library's single user is never asked for a second proof.
                        </p>
                      </>
                    ) : null}
                  </ActionGroup>
                  {cameraRollAllowed ? <CameraRollFolderAction /> : <p class="m-note">Explore Visionary to try Camera Roll with sample photographs.</p>}
                  <VaultSettings
                    controller={createDesktopVaultSettings(libraryLoader)}
                    embedded
                    usageBreakdown={false}
                  />
                </>
              )}
            />
          </div>
        ) : null}
      </div>

      {/* "+ Add Gallery" is a fork, not a picker: a folder on this Mac goes
          through the local scan flow; a shared cloud link goes through the
          same sheet and verify-then-create contract as the web Library. */}
      <Sheet open={addChooserOpen} onClose={() => setAddChooserOpen(false)} title="Add a gallery">
        <ActionGroup note="Local folders stay on this Mac. Cloud links join your account galleries.">
          <ActionRow
            icon={<SourceIcon />}
            label="A folder on this Mac"
            value={undefined}
            onClick={() => { setAddChooserOpen(false); void addFolder() }}
            disabled={busy}
          />
          <ActionRow
            icon={<LinkIcon />}
            label="A shared cloud link"
            value={session ? undefined : 'Sign in first'}
            onClick={() => {
              if (!session) return
              setAddChooserOpen(false)
              setAddUrl('')
              setAddName('')
              setAddCaption('')
              setAddError(null)
              resetAddVerification()
              setAddOpen(true)
            }}
            disabled={!session}
          />
        </ActionGroup>
      </Sheet>
      <AddGallerySheet
        open={addOpen}
        url={addUrl}
        name={addName}
        caption={addCaption}
        checking={addChecking}
        verifiedTitle={addVerifiedTitle}
        busy={busy}
        error={addError}
        onUrlChange={onAddUrlChange}
        onVerify={onAddUrlCommit}
        onNameChange={setAddName}
        onCaptionChange={setAddCaption}
        onClose={closeAddSheet}
        onSubmit={addGallerySubmit}
      />
      {detailsRecord ? (
        <Sheet key="local-gallery-settings" open onClose={closeDetails} title="Gallery Settings" returnFocus={cardMenuTrigger.current}>
          {/* The same composition an account gallery's settings sheet
              carries — frost backdrop, thumbnail rail, then the owner
              panel — so More settings reads identically whichever card
              opened it. */}
          <div class="m-dark" onClick={interceptSettingsLink}>
            {visibleItemsFor(detailsRecord).length ? (
              <div class="d-rail">
                <DetailsPreviewStrip
                  gallery={detailsStripGallery(detailsRecord)}
                  galleryUrl={publishedUrlFor(detailsRecord) ?? '#'}
                  onOpen={(_imageId, index) => { const id = detailsRecord.id; closeDetails(); openViewer(id, index) }}
                />
              </div>
            ) : null}
            <LocalGalleryDetails
              record={detailsRecord}
              availability={availability[detailsRecord.id] ?? 'available'}
              onOpen={() => {
                closeDetails()
                openViewer(detailsRecord.id, 0)
              }}
              onRename={(title) => rename(detailsRecord, title)}
              onCaption={(caption) => updateCaption(detailsRecord, caption)}
              publishedUrl={publishedUrlFor(detailsRecord)}
              onPublish={() => { if (window.history.state?.manoramaDetails) shareResetSkipRef.current = true; closeDetails(); openShareForGallery(detailsRecord.id) }}
              onReorder={isReferencedRecord(detailsRecord) ? undefined : () => { closeDetails(); openViewer(detailsRecord.id, 0, true) }}
              onRefresh={isReferencedRecord(detailsRecord) ? undefined : () => rescan(detailsRecord)}
              onRemove={() => remove(detailsRecord)}
              onRevealFolder={isReferencedRecord(detailsRecord) ? undefined : () => { void revealFolder(detailsRecord) }}
            />
          </div>
        </Sheet>
      ) : null}
      {shareHost}
      {forgetDeviceId ? (
        <ForgetDeviceSheet deviceId={forgetDeviceId} galleries={deviceRows} devices={devices} busy={busy}
          onForget={() => void forgetUnlistedDevice(forgetDeviceId)} onClose={() => setForgetDeviceId(null)} />
      ) : null}
      {cardMenu ? (
        <Sheet key="gallery-actions" open returnFocus={cardMenuTrigger.current} onClose={() => { setCardMenu(null); setMenuRemove(false) }} title={cardMenu.kind === 'account' ? cardMenu.gallery.title || cardMenu.gallery.slug : cardMenu.kind === 'local' ? cardMenu.record.title : cardMenu.gallery.title}>
          {/* Only this Mac's own unlinked cards still confirm removal inline —
              account and local removes live inside Gallery settings. */}
          {menuRemove && cardMenu.kind === 'device' ? (
            <div class="lib-menu">
              <p>Remove “{cardMenu.gallery.title}” from manorama? The folder on that device is untouched.</p>
              <button type="button" class="lib-menu-danger" disabled={busy} onClick={() => void removeDeviceGalleryConfirmed(cardMenu.gallery)}>Remove gallery</button>
              <button type="button" disabled={busy} onClick={() => setMenuRemove(false)}>Cancel</button>
            </div>
          ) : (
          /* Native buttons and links, not menu/menuitem roles: there is no
             arrow-key roving focus here, so the menu role would overpromise. */
          <div class="lib-menu">
            {cardMenu.kind === 'account' ? (<>
              {/* The pin adds a strip view in "Pinned galleries" — the
                  card stays in its own section. A display choice, never
                  permanence. */}
              <button type="button" disabled={busy} onClick={() => { void togglePin(cardMenu.gallery) }}>{cardMenu.gallery.pinnedAt ? 'Unpin gallery' : 'Pin gallery'}</button>
              {session ? (
                <button type="button" disabled={busy || cardMenu.gallery.readOnly} onClick={() => { void setGalleryHidden(cardMenu, !cardMenu.gallery.hiddenAt) }}>
                  {cardMenu.gallery.hiddenAt ? 'Unhide gallery' : 'Hide this gallery'}
                </button>
              ) : null}
              {/* Copy link puts the gallery's own address on the clipboard —
                  no sheet, no system share. A keyless encrypted card keeps
                  the row but says why the link would open locked. */}
              <button
                type="button"
                disabled={busy || Boolean(cardMenu.gallery.manifestVersion === 2 && cardMenu.gallery.id && !galleryHashes[cardMenu.gallery.id])}
                title={cardMenu.gallery.manifestVersion === 2 && cardMenu.gallery.id && !galleryHashes[cardMenu.gallery.id] ? 'This device does not hold the key; a copied link would open locked' : undefined}
                onClick={() => { void copyGalleryLink(cardMenu.gallery) }}
              >Copy link</button>
              <button type="button" disabled={busy || isLocked(cardMenu.gallery)} onClick={() => { const gallery = cardMenu.gallery; setCardMenu(null); void openAccountGallery(gallery, 0, true) }}>Reorder photos</button>
              <button type="button" disabled={busy || isLocked(cardMenu.gallery)} onClick={() => { void refreshFromMenu(cardMenu) }}>Refresh gallery</button>
              <button type="button" disabled={busy || accountReadOnly(cardMenu.gallery)} onClick={() => { void openPostToXAccount(cardMenu.gallery) }}>Post to X</button>
              <button type="button" disabled={busy} onClick={() => { setGalSettingsSlug(cardMenu.gallery.slug); setCardMenu(null) }}>More settings…</button>
            </>) : cardMenu.kind === 'device' ? (<>
              {cardMenu.gallery.readOnly ? (
                <p>{GALLERY_READ_ONLY_MESSAGE}</p>
              ) : null}
              {session ? (
                <button type="button" disabled={busy || cardMenu.gallery.readOnly} onClick={() => { void setGalleryHidden(cardMenu, !cardMenu.gallery.hidden) }}>
                  {cardMenu.gallery.hidden ? 'Unhide gallery' : 'Hide this gallery'}
                </button>
              ) : null}
              <button type="button" class="lib-menu-danger" disabled={busy || cardMenu.gallery.readOnly} onClick={() => setMenuRemove(true)}>Remove gallery</button>
            </>) : (<>
              <button type="button" disabled={busy} onClick={() => { void toggleLocalPin(cardMenu.record) }}>{cardMenu.record.pinnedAt ? 'Unpin gallery' : 'Pin gallery'}</button>
              {session ? (
                <button type="button" disabled={busy || localReadOnly(cardMenu.record.id)} onClick={() => { void setGalleryHidden(cardMenu, !cardMenu.record.hiddenAt) }}>
                  {cardMenu.record.hiddenAt ? 'Unhide gallery' : 'Hide this gallery'}
                </button>
              ) : null}
              {menuPublishedUrl ? (
                <button type="button" disabled={busy} onClick={async () => {
                  setCardMenu(null)
                  setNotice((await copyText(menuPublishedUrl)) ? 'Link copied — paste it anywhere' : menuPublishedUrl)
                }}>Copy link</button>
              ) : (
                <button
                  type="button"
                  disabled={busy || localReadOnly(cardMenu.record.id) || availability[cardMenu.record.id] === 'unavailable'}
                  onClick={() => { const record = cardMenu.record; setCardMenu(null); openShareForGallery(record.id) }}
                >Publish this gallery</button>
              )}
              <button type="button" disabled={busy || localReadOnly(cardMenu.record.id) || availability[cardMenu.record.id] === 'unavailable'} onClick={() => { const record = cardMenu.record; setCardMenu(null); openViewer(record.id, 0, true) }}>Reorder photos</button>
              <button type="button" disabled={busy || localReadOnly(cardMenu.record.id)} onClick={() => { void refreshFromMenu(cardMenu) }}>Refresh gallery</button>
              <button type="button" disabled={busy || localReadOnly(cardMenu.record.id) || availability[cardMenu.record.id] === 'unavailable'} onClick={() => openPostToXLocal(cardMenu.record)}>Post to X</button>
              <button type="button" disabled={busy} onClick={() => { const record = cardMenu.record; setCardMenu(null); openDetails(record) }}>More settings…</button>
            </>)}
          </div>
          )}
        </Sheet>
      ) : null}
      {offlineEnrollmentOpen && session ? (
        <OfflineEnrollmentSheet
          apiBase={base}
          session={session}
          deviceKind={deviceKind}
          authorized={() => sessionRef.current?.token === session.token}
          onClose={() => setOfflineEnrollmentOpen(false)}
          onEnrolled={completeOfflineEnrollment}
          mode={offlineEnrollmentMode}
          expectedSlot={offlineMaterial?.slot}
          migrationPending={hasMacosShell() ? migrationRemaining : null}
        />
      ) : null}
      {keySyncSheet && session ? (
        <UnlockGallerySheet
          galleries={accountGalleries ?? []}
          hints={{ ...keySyncSheet, synced: new Set() }}
          enrolled={keySyncEnrolled}
          onReset={(result) => {
            setKeySyncSheet(null)
            setKeySyncEnrolled(!result.notKept)
            setNotice(keySyncResetNotice(result))
          }}
          onClose={() => setKeySyncSheet(null)}
          onUnlocked={(count, kept) => {
            setKeySyncSheet(null)
            setKeySyncEnrolled(kept)
            setNotice(!kept
              ? 'This computer could not keep your sync passphrase. You will be asked for it again.'
              : count > 0
              ? `Sync passphrase is on. ${count} ${count === 1 ? 'gallery' : 'galleries'} unlocked here.`
              : 'Sync passphrase is on.')
          }}
        />
      ) : null}
      {offlineSecurityOpen && session && offlineMaterial ? (
        <OfflineLibrarySecurity
          apiBase={base}
          session={session}
          expectedAccount={offlineMaterial.account}
          expectedSlot={offlineMaterial.slot}
          initialMode={offlineSnapshotInconsistent ? 'reset' : 'change'}
          resetContext={offlineSnapshotInconsistent ? 'snapshot-repair' : 'forgotten'}
          grantState={offlineMaterial.state}
          authorized={() => sessionRef.current?.token === session.token}
          onClose={() => setOfflineSecurityOpen(false)}
          onChanged={completeOfflineSecurityChange}
        />
      ) : null}
      {offlineDisableOpen ? (
        <Sheet
          open
          onClose={() => { if (!offlineActionBusy) setOfflineDisableOpen(false) }}
          title="Turn off offline viewing?"
        >
          <div class="offline-enrollment-form">
            <p class="m-note">
              Offline viewing ends on this device. Saved photographs stay in the Vault,
              and hidden galleries stay protected by the Library password. You can turn
              it back on here while signed in.
            </p>
            <div class="offline-enrollment-actions">
              <Button variant="primary" disabled={offlineActionBusy} onClick={() => void turnOffOfflineViewing()}>
                {offlineActionBusy ? 'Turning off…' : 'Turn off'}
              </Button>
              <Button variant="secondary" disabled={offlineActionBusy} onClick={() => setOfflineDisableOpen(false)}>
                Cancel
              </Button>
            </div>
          </div>
        </Sheet>
      ) : null}
      {postToX ? (
        <PostToX
          title={postToX.title}
          galleryUrl={postToX.url}
          loadPhotos={postToX.loadPhotos}
          read={postToX.read}
          session={postToX.session}
          share={sharePost}
          onClose={closePostToX}
          onPosted={(note) => setNotice(note)}
        />
      ) : null}
      {galSettingsGallery ? (
        <Sheet key="cloud-gallery-settings" open onClose={() => setGalSettingsSlug(null)} title="Gallery Settings" returnFocus={cardMenuTrigger.current}>
          <div class="m-dark" onClick={interceptSettingsLink}>
            {galSettingsGallery.images.length ? (
              <div class="d-rail">
                <DetailsPreviewStrip
                  gallery={galSettingsGallery}
                  galleryUrl={accountGalleryUrl(galSettingsGallery)}
                  onOpen={(imageId, index) => {
                    const g = galSettingsGallery
                    setGalSettingsSlug(null)
                    // A hidden preview has no frame in the Viewer manifest —
                    // it lives in the picker's Edit mode, not navigation.
                    if (g.images[index]?.hidden) { void openAccountGallery(g, 0, true); return }
                    void openAccountGallery(g, index, false, imageId)
                  }}
                />
              </div>
            ) : null}
            <OwnerGalleryPanel
              layer="rest"
              management
              owner={ownerSlug ?? session?.ownerSlug ?? ''}
              slug={galSettingsGallery.slug}
              title={galSettingsGallery.title}
              caption={galSettingsGallery.caption}
              sourceLabel={sourceLabelFor(galSettingsGallery.sourceUrl)}
              galleryId={galSettingsGallery.id}
              sourceUrl={galSettingsGallery.sourceUrl}
              readOnly={isLocked(galSettingsGallery)}
              mediaCount={summaryMediaCount(galSettingsGallery)}
              onOpen={() => { const g = galSettingsGallery; setGalSettingsSlug(null); void openAccountGallery(g, 0) }}
              onReorder={() => { const g = galSettingsGallery; setGalSettingsSlug(null); void openAccountGallery(g, 0, true) }}
              currentPhotoId={() => ''}
              onTitleSaved={(next) => setAccountGalleries((previous) => previous?.map((item) => item.slug === galSettingsGallery.slug ? { ...item, title: next } : item) ?? previous)}
              onCaptionSaved={(next) => setAccountGalleries((previous) => previous?.map((item) => item.slug === galSettingsGallery.slug ? { ...item, caption: next } : item) ?? previous)}
              apiBase={base}
              authToken={session?.token}
              beforeGalleryMutation={() => protectGalleryMutation(galSettingsGallery.id)}
              keyStore={desktopKeyStore()}
              onRenamed={() => { setGalSettingsSlug(null); if (session) void refreshAccountGalleries(session.token) }}
              onRemoved={() => {
                setGalSettingsSlug(null)
                // The D1 row is gone; this device's custody copy of the key
                // goes with it — same cleanup the retired card-menu Remove ran.
                if (galSettingsGallery.id) void desktopKeyStore().remove(galSettingsGallery.id).catch(() => {})
                if (galleryIds[galSettingsGallery.slug]) void desktopVault.clearGallery(libraryScope(galleryIds[galSettingsGallery.slug])).catch(() => {})
                if (session) void refreshAccountGalleries(session.token)
                setNotice('Gallery removed')
              }}
              onOpenSource={galSettingsGallery.sourceUrl ? () => {
                // The menu's old View source row: an encrypted sourceUrl is
                // stored keyless — rebuild the provider link from this
                // device's custody; anything else opens as stored.
                const g = galSettingsGallery
                if (g.manifestVersion === 2 && g.id && isEncryptedSourceUrl(g.sourceUrl!)) void openSourceResolved(g)
                else openExternal(g.sourceUrl!)
              } : undefined}
              deviceGroup={(
                /* Device-local policy, deliberately outside the owner panel:
                   it governs this Mac's encrypted vault, not the gallery the
                   account publishes. */
                <ActionGroup label="On this Mac">
                  {/* The value span must exist from the first render: when the
                      flip adds "Streams" it would otherwise shift the control
                      span's index and swap the switch node mid-gesture. */}
                  <ActionRow
                    label="Keep a copy on this Mac"
                    icon={GALLERY_ROWS.keepCopy.icon()}
                    value={galSettingsStreamOnly ? 'Streams' : galSettingsSaved ? 'On this Mac' : ''}
                    control={(
                      <Switch
                        checked={!galSettingsStreamOnly}
                        label="Keep a copy on this Mac"
                        onChange={(keep) => void setGalleryStreamOnly(galSettingsGallery, !keep)}
                      />
                    )}
                  />
                  <p class="m-note m-panel-note">Turning this off deletes copies saved to this Mac's Vault.</p>
                </ActionGroup>
              )}
            />
          </div>
        </Sheet>
      ) : null}
      {/* Folder drag-and-drop: the veil is the hover affordance, the sheet
          the multi-folder review. Both live on the Library surface only —
          drops over an open viewer never reach this far. */}
      {dropVeil !== null ? <DropVeil folders={dropVeil} /> : null}
      <DropFoldersSheet
        open={dropSheet !== null}
        paths={dropSheet?.paths ?? []}
        candidates={dropCandidates}
        selected={dropSelected}
        committing={dropCommitting}
        assetUrl={assetUrl}
        onToggle={toggleDropCandidate}
        onSelectAll={selectAllDropCandidates}
        onCancel={closeDropSheet}
        onAdd={() => void commitDropSheet()}
      />
      {/* Status notes toast over the surface like the web dashboard's —
          the rail stays clean of transient text. */}
      {notice || accountNote || slugNote ? (
        <div class="desktop-toast-stack">
          {notice ? (
            <div class="admin-toast">
              {notice}
              {offlineUpdateOffer !== null && offlineUpdateOffer === notice && offlineMaterial?.state === 'active' ? (
                <button type="button" class="desktop-toast-action" onClick={() => void openOfflineEnrollment('refresh')}>Update offline Library now</button>
              ) : null}
            </div>
          ) : null}
          {accountNote ? <div class="admin-toast">{accountNote}</div> : null}
          {slugNote ? <div class="admin-toast">{slugNote}</div> : null}
        </div>
      ) : null}
      {cardDrag ? (
        <div ref={dragGhostRef} class="lib-drag-ghost" style={{ left: `${cardDrag.x}px`, top: `${cardDrag.y}px` }}>{cardDrag.label}</div>
      ) : null}
      {cardDrag ? (
        <div ref={dropLineRef} class="lib-drop-line" style={{ display: 'none' }} />
      ) : null}
    </main>
  )
}
