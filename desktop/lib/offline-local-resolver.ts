import { defaultGallerySettings } from '../../packages/core/gallery-settings'
import type { GalleryManifest } from '../../packages/core/imagesource'
import type { OfflineGalleryLease } from '../../native/lib/offline-gallery'
import { visibleItemsFor } from './catalogue'
import { toGalleryMediaItem } from './local-scan'
import {
  verifyLocalSavedRow,
  type LocalOwnershipProbe,
} from './offline-local-ownership'
import type { SavedLocalRow, SavedMirrorRow } from './offline-library'

export type OpenLocalSavedRowInput = {
  /** Untrusted current catalogue state, re-read by the caller for this open. */
  catalogue: unknown
  /** Device identity already authenticated inside the offline grant. The
   *  resolver never mints or guesses one. */
  nativeDeviceId: string
  probe: LocalOwnershipProbe
  /** Platform file-URL seam. Production is the shell asset protocol; tests
   *  can pass an identity function. */
  srcFor(path: string): string
}

/** Open one authenticated folder row after re-proving the live folder.
 *
 *  The row never carries a path, so the catalogue is only a lookup key whose
 *  facts must reproduce the row digest exactly: same device, record, root,
 *  root identity, ordered direct members, member identities and concealed
 *  set. Only then are file URLs constructed. The authenticated row supplies
 *  the title; catalogue captions and other mutable display metadata stay out
 *  of the scoped offline copy. Hidden gallery rows are still gated before
 *  they ever reach this resolver, while per-item concealed members stay out
 *  of the read-only viewing manifest just as they do online.
 *
 *  The lease holds no bytes and no resolver session. Its frames reference
 *  the originals through the platform asset channel, so disposal needs no
 *  object-URL revocation; the scope's lease bookkeeping still treats it like
 *  every other offline lease. */
export const openLocalSavedRow = async (
  row: SavedMirrorRow | SavedLocalRow,
  input: OpenLocalSavedRowInput,
): Promise<OfflineGalleryLease | undefined> => {
  if (!input || typeof input !== 'object' || typeof input.srcFor !== 'function') {
    throw Error('Invalid local gallery resolver')
  }
  const verified = await verifyLocalSavedRow(row, input)
  if (!verified) return undefined
  const visible = visibleItemsFor(verified.record)
  if (visible.length === 0) return undefined

  const manifest: GalleryManifest = {
    id: row.id,
    slug: row.id,
    title: row.title,
    caption: '',
    date: '',
    images: visible.map((item) => toGalleryMediaItem(item, input.srcFor)),
  }
  const settings = defaultGallerySettings(manifest)
  return {
    source: 'offline',
    manifest,
    committedManifest: manifest,
    settings,
    dispose: () => undefined,
  }
}
