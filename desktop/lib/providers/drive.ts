import {
  accessTokenFor,
  clearProviderTokens,
  completeProviderConnect,
  connectProvider,
  loadProviderTokens,
  providerConfigured,
} from './oauth'
import type {
  ReadFileBytes,
  UploadAlbum,
  UploadProgress,
  UploadProvider,
} from './types'

/**
 * Google Drive upload lane. Uploads go to a `manorama/<album>` folder tree
 * the app creates inside the user's Drive — `drive.file` scope can only see
 * files and folders this app created, which is exactly the least-privilege
 * grant an upload lane needs.
 *
 * Upload protocol: resumable sessions (uploadType=resumable → session URI
 * → PUT the original bytes). Files land under their sanitized basenames —
 * Drive permits same-name siblings, so retries never need renames; the
 * in-album dedupe in share.ts still keeps names deterministic.
 *
 * The public link is the folder's webViewLink after `permissions.create`
 * marks it anyone-with-link reader — the shape the Worker's Drive scanner
 * already understands. `webViewLink` is constructed from the folder id
 * rather than read back, since the API returns it verbatim on create.
 */

const API_BASE = 'https://www.googleapis.com/drive/v3'
const UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3/files'
const FOLDER_MIME = 'application/vnd.google-apps.folder'
const MANORAMA_FOLDER = 'manorama'

export const driveFolderLink = (folderId: string): string =>
  `https://drive.google.com/drive/folders/${folderId}`

// --- Pure request shapes (asserted directly by tests) ----------------------

/** `files.list` query for a folder by name. Only ever asked for names this
 *  app created (drive.file scope), so the query is bounded by design. */
export const driveFindFolderRequest = (
  token: string,
  name: string,
  parentId?: string,
): { url: string; init: RequestInit } => {
  const query = [
    `name = '${name.replace(/'/g, "\\'")}'`,
    `mimeType = '${FOLDER_MIME}'`,
    'trashed = false',
    ...(parentId ? [`'${parentId}' in parents`] : []),
  ].join(' and ')
  const url = new URL(`${API_BASE}/files`)
  url.searchParams.set('q', query)
  url.searchParams.set('fields', 'files(id,name)')
  return { url: url.toString(), init: { headers: { Authorization: `Bearer ${token}` } } }
}

export const driveCreateFolderRequest = (
  token: string,
  name: string,
  parentId?: string,
  properties?: Record<string, string>,
): { url: string; init: RequestInit } => ({
  url: `${API_BASE}/files`,
  init: {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      mimeType: FOLDER_MIME,
      ...(parentId ? { parents: [parentId] } : {}),
      ...(properties ? { properties } : {}),
    }),
  },
})

/** `files.list` query for album folders tagged with the local gallery's id.
 *  Names cannot carry the lookup — two galleries may share a title, and every
 *  upload creates a fresh folder — so the id rides in custom properties,
 *  which `properties has` can search inside the drive.file scope. */
export const driveFindAlbumByGalleryIdRequest = (
  token: string,
  galleryId: string,
): { url: string; init: RequestInit } => {
  const query = [
    `properties has { key = 'manoramaGalleryId' and value = '${galleryId.replace(/'/g, "\'")}' }`,
    `mimeType = '${FOLDER_MIME}'`,
    'trashed = false',
  ].join(' and ')
  const url = new URL(`${API_BASE}/files`)
  url.searchParams.set('q', query)
  url.searchParams.set('fields', 'files(id,name)')
  return { url: url.toString(), init: { headers: { Authorization: `Bearer ${token}` } } }
}

/** `files.list` for the direct children of a folder — repair uploads into a
 *  reused folder diff against these names so a rerun uploads only what the
 *  first attempt never finished. */
export const driveListFolderFilesRequest = (
  token: string,
  folderId: string,
): { url: string; init: RequestInit } => {
  const url = new URL(`${API_BASE}/files`)
  url.searchParams.set('q', `'${folderId}' in parents and trashed = false`)
  url.searchParams.set('fields', 'files(id,name,properties)')
  url.searchParams.set('pageSize', '1000')
  return { url: url.toString(), init: { headers: { Authorization: `Bearer ${token}` } } }
}

/** `files.get` reading a folder's permissions — the anyone-with-link grant
 *  is what marks a completed share, since the permission lands last in the
 *  upload flow. */
export const driveFolderPermissionsRequest = (
  token: string,
  folderId: string,
): { url: string; init: RequestInit } => {
  const url = new URL(`${API_BASE}/files/${encodeURIComponent(folderId)}`)
  url.searchParams.set('fields', 'id,permissions(type,role)')
  return { url: url.toString(), init: { headers: { Authorization: `Bearer ${token}` } } }
}

export const driveResumableInitRequest = (
  token: string,
  file: { name: string; parents: string[]; sourceId?: string },
): { url: string; init: RequestInit } => ({
  url: `${UPLOAD_BASE}?uploadType=resumable`,
  init: {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    // The item identity rides in custom properties — it survives the
    // collision suffixes and renames the display name cannot.
    body: JSON.stringify({
      name: file.name,
      parents: file.parents,
      ...(file.sourceId ? { properties: { manoramaSourceId: file.sourceId } } : {}),
    }),
  },
})

export const driveSessionUploadRequest = (
  sessionUri: string,
  bytes: Uint8Array,
): { url: string; init: RequestInit } => ({
  url: sessionUri,
  init: {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    // Byte-for-byte: the resumable PUT body is the untouched original.
    body: bytes as unknown as BodyInit,
  },
})

export const drivePermissionRequest = (
  token: string,
  folderId: string,
): { url: string; init: RequestInit } => ({
  url: `${API_BASE}/files/${encodeURIComponent(folderId)}/permissions`,
  init: {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'reader', type: 'anyone' }),
  },
})

// --- The provider ------------------------------------------------------------

type DriveFileResponse = { id?: string }
type DriveListResponse = { files?: { id?: string }[] }

const driveError = async (response: Response, fallback: string): Promise<Error> => {
  const payload = (await response.json().catch(() => ({}))) as { error?: { message?: string } }
  const message = payload.error?.message?.trim()
  return new Error(message ? `Google Drive: ${message}` : fallback)
}

export const createDriveUploadProvider = (deps?: {
  fetcher?: typeof fetch
  /** Token seam — production omits it and accessTokenFor refreshes the
   *  stored grant; tests inject a fixed token. */
  getToken?: () => Promise<string>
}): UploadProvider => {
  const fetcher = deps?.fetcher ?? fetch

  const createFolder = async (token: string, name: string, parentId?: string, properties?: Record<string, string>): Promise<string> => {
    const create = driveCreateFolderRequest(token, name, parentId, properties)
    const created = await fetcher(create.url, create.init)
    const payload = (await created.json().catch(() => ({}))) as DriveFileResponse
    if (!created.ok || !payload.id) throw await driveError(created, `The ${name} folder could not be created.`)
    return payload.id
  }

  const ensureFolder = async (token: string, name: string, parentId?: string): Promise<string> => {
    const find = driveFindFolderRequest(token, name, parentId)
    const found = await fetcher(find.url, find.init)
    if (found.ok) {
      const payload = (await found.json().catch(() => ({}))) as DriveListResponse
      const id = payload.files?.[0]?.id
      if (id) return id
    }
    return createFolder(token, name, parentId)
  }

  const findSharedAlbum = async (token: string, album: UploadAlbum): Promise<string | null> => {
    if (!album.id) return null
    const find = driveFindAlbumByGalleryIdRequest(token, album.id)
    const found = await fetcher(find.url, find.init)
    if (!found.ok) throw await driveError(found, 'The existing Drive share folders could not be listed.')
    const payload = (await found.json().catch(() => ({}))) as DriveListResponse
    const candidates = (payload.files ?? []).flatMap((file) => file.id ? [file.id] : [])
    const permissioned: string[] = []
    for (const folderId of candidates) {
      const permissions = driveFolderPermissionsRequest(token, folderId)
      const answer = await fetcher(permissions.url, permissions.init)
      // A folder this app created must answer its own permission read; when it
      // cannot, the safe answer is a retryable failure — skipping the candidate
      // would misreport a live share as absent and spawn a duplicate folder.
      if (!answer.ok) throw await driveError(answer, 'A Drive share folder could not be inspected.')
      const body = (await answer.json().catch(() => ({}))) as { permissions?: { type?: string; role?: string }[] }
      if ((body.permissions ?? []).some((grant) => grant.type === 'anyone' && grant.role === 'reader')) permissioned.push(folderId)
    }
    return permissioned.length === 1 ? driveFolderLink(permissioned[0]!) : null
  }

  const uploadAlbum = async (
    album: UploadAlbum,
    readFile: ReadFileBytes,
    onProgress?: (progress: UploadProgress) => void,
    repairShareUrl?: string,
  ): Promise<{ shareUrl: string }> => {
    const token = await (deps?.getToken?.() ?? accessTokenFor('drive', fetcher))
    const manoramaId = await ensureFolder(token, MANORAMA_FOLDER)
    // A fresh folder per new gallery, but a repair reuses the same completed
    // album so its existing gallery sees the added files on refresh.
    const sharedAlbum = repairShareUrl ?? await findSharedAlbum(token, album)
    const albumId = sharedAlbum
      ? sharedAlbum.slice(sharedAlbum.lastIndexOf('/') + 1)
      : await createFolder(token, album.name, manoramaId, album.id ? { manoramaGalleryId: album.id } : undefined)
    // A reused folder may already hold files from the attempt being repaired;
    // names are the match rule because every upload lands under its sanitized
    // basename, so whatever is already there is byte-identical intent.
    const present = new Set<string>()
    const presentIds = new Map<string, string>()
    if (sharedAlbum) {
      const list = driveListFolderFilesRequest(token, albumId)
      const listed = await fetcher(list.url, list.init)
      if (!listed.ok) throw await driveError(listed, 'The existing files in the Drive folder could not be listed.')
      const listing = (await listed.json().catch(() => ({}))) as { files?: { name?: string; properties?: { manoramaSourceId?: string } }[] }
      for (const entry of listing.files ?? []) {
        if (!entry.name) continue
        present.add(entry.name)
        if (entry.properties?.manoramaSourceId) presentIds.set(entry.name, entry.properties.manoramaSourceId)
      }
    }
    for (let index = 0; index < album.files.length; index += 1) {
      const file = album.files[index]!
      // A same-name file stands in for the item only when it IS the item:
      // where the upload recorded an identity, a mismatch means a different
      // photograph later took the name — its bytes must upload, not skip.
      // Files from before identity recording keep the name-only rule.
      const recorded = presentIds.get(file.name)
      const standsIn = present.has(file.name) && (recorded === undefined || !file.sourceId || recorded === file.sourceId)
      if (standsIn) {
        onProgress?.({ index: index + 1, total: album.files.length, fileName: file.name, bytesSent: 1, bytesTotal: 1 })
        continue
      }
      const bytes = await readFile(file.path)
      onProgress?.({ index: index + 1, total: album.files.length, fileName: file.name, bytesSent: 0, bytesTotal: bytes.byteLength })
      const init = driveResumableInitRequest(token, { name: file.name, parents: [albumId], ...(file.sourceId ? { sourceId: file.sourceId } : {}) })
      const session = await fetcher(init.url, init.init)
      const sessionUri = session.headers.get('Location') ?? session.headers.get('location')
      if (!session.ok || !sessionUri) throw await driveError(session, `The upload session for ${file.name} could not be started.`)
      const upload = driveSessionUploadRequest(sessionUri, bytes)
      const done = await fetcher(upload.url, upload.init)
      if (!done.ok) throw await driveError(done, `Google Drive upload failed for ${file.name}.`)
      onProgress?.({ index: index + 1, total: album.files.length, fileName: file.name, bytesSent: bytes.byteLength, bytesTotal: bytes.byteLength })
    }
    const permission = drivePermissionRequest(token, albumId)
    const granted = await fetcher(permission.url, permission.init)
    if (!granted.ok) throw await driveError(granted, 'The folder could not be made linkable.')
    return { shareUrl: driveFolderLink(albumId) }
  }

  const existingShareUrl = async (album: UploadAlbum): Promise<string | null> => {
    if (!album.id) return null
    return findSharedAlbum(await (deps?.getToken?.() ?? accessTokenFor('drive', fetcher)), album)
  }

  return {
    id: 'drive',
    label: 'Google Drive',
    configured: () => providerConfigured('drive'),
    isConnected: async () => (await loadProviderTokens('drive')) !== null,
    connect: () => connectProvider('drive'),
    completeConnect: (url) => completeProviderConnect(url),
    uploadAlbum,
    existingShareUrl,
    disconnect: () => clearProviderTokens('drive'),
  }
}
