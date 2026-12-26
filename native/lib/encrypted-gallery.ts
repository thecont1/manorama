import { createGalleryFromManifest, refreshGalleryWithManifest, type KeylessManifest } from './api'
import type { GallerySummary } from '../../app/lib/gallery-repository'
import { nativeGalleryKeyStore } from './gallery-key-store'
import type { EncryptedClientSession } from '../../app/lib/encrypted-resolver'

/**
 * Native orchestration for encrypted sources (MEGA now; Ente later). The
 * client scans and decrypts on-device using the pure client modules
 * (`openEncryptedSource`), the keyed source URL is persisted only in the
 * platform key store, and server requests carry only keyless manifests.
 *
 * The key store is keyed by the immutable server gallery id. Deleting a
 * gallery removes its key, so a reused slug can never inherit a previous key.
 */

/** What a locked gallery is, as its published manifest states it: enough
 *  for the app to ask for the key and check it against the right album.
 *  Never a key. */
export type LockedGalleryIdentity = { id: string; sourceUrl: string; title: string }

export class EncryptedSourceLockedError extends Error {
  constructor(readonly gallery?: LockedGalleryIdentity) {
    super('This gallery is encrypted and this device has no key for it. Open it from the shared link again.')
    this.name = 'EncryptedSourceLockedError'
  }
}

export class EncryptedSourceMismatchError extends Error {
  constructor(readonly gallery?: LockedGalleryIdentity) {
    super('That link opens a different encrypted source than this gallery expects.')
    this.name = 'EncryptedSourceMismatchError'
  }
}

const keyStore = () => nativeGalleryKeyStore()

export const persistEncryptedSourceForSelection = async (galleryId: string, sourceUrl: string): Promise<void> => {
  await keyStore().put(galleryId, sourceUrl)
}

export const resolveEncryptedSourceForSelection = async (galleryId: string): Promise<string | null> => {
  return keyStore().get(galleryId)
}

export const removeEncryptedSourceForSelection = async (galleryId: string): Promise<void> => {
  await keyStore().remove(galleryId)
}

export const clearAllEncryptedSources = async (): Promise<void> => {
  await keyStore().purgeAll()
}

const manifestOf = async (session: EncryptedClientSession): Promise<KeylessManifest> => {
  const listing = await session.listing
  return {
    provider: session.provider,
    sourceUrl: session.sourceUrl,
    ...listing,
  }
}

/** Client scan + keyless create. The key is persisted only after the server
 * returns the gallery address, under that gallery's immutable offline id. */
export const createEncryptedGallery = async (
  apiBase: string,
  sourceUrl: string,
  options: { quick?: boolean; title?: string; caption?: string } = {},
): Promise<{ owner: string; slug: string; galleryId: string }> => {
  const { openEncryptedSource } = await import('../../app/lib/encrypted-client')
  const session = await openEncryptedSource(sourceUrl)
  try {
    const next = await createGalleryFromManifest(apiBase, await manifestOf(session), options)
    await persistEncryptedSourceForSelection(next.galleryId, sourceUrl)
    return next
  } finally {
    session.dispose()
  }
}

/** Client-driven refresh (D3): re-scan from the stored key, submit the
 * keyless manifest. Without a stored key this raises a locked error — the
 * server can never refresh an encrypted gallery on its own. */
export const refreshEncryptedGallery = async (apiBase: string, slug: string, galleryId: string): Promise<GallerySummary> => {
  const sourceUrl = await resolveEncryptedSourceForSelection(galleryId)
  if (!sourceUrl) throw new EncryptedSourceLockedError()
  const { openEncryptedSource } = await import('../../app/lib/encrypted-client')
  const session = await openEncryptedSource(sourceUrl)
  try {
    return await refreshGalleryWithManifest(apiBase, slug, await manifestOf(session))
  } finally {
    session.dispose()
  }
}
