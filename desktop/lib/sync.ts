import { deviceGalleryRequest, type LocalCatalogue, type LocalGalleryRecord } from './catalogue'
import { GALLERY_READ_ONLY_MESSAGE } from '../../packages/core/account'

type MirrorState = { id: string; hidden?: boolean; readOnly?: boolean; createdAt?: string }
export type CatalogueSyncResult = {
  observed: boolean
  synced: number
  failed: number
  adoptedHidden: string[]
  /** Explicit false matters: an upgrade revives the same local record. */
  states: Record<string, { readOnly: boolean; createdAt?: string; observedAt: number }>
  /** The catalogue generation this network pass started from. */
  syncGeneration?: number
}

export const applyCatalogueSync = (catalogue: LocalCatalogue, result: CatalogueSyncResult): LocalCatalogue => {
  // A pass that started before a local edit belongs to the old catalogue.
  // Dropping it whole is deliberate: even a partial hidden/read-only adoption
  // would re-impose the state the owner has just changed.
  if (result.observed && result.syncGeneration !== undefined && result.syncGeneration < (catalogue.syncGeneration ?? 0)) return catalogue
  const generation = (catalogue.syncGeneration ?? 0) + (result.observed ? 1 : 0)
  return {
    ...catalogue,
    syncGeneration: generation,
    galleries: catalogue.galleries.map((record) => {
      const state = result.states[record.id]
      // Real mirror observations are ordered by the persisted generation,
      // which cannot retreat when the clock does. Records written before
      // that field existed have no generation and accept their first new
      // observation; pre-generation synthetic results keep wall-clock order.
      const useGeneration = result.observed
      const accept = state && (useGeneration
        ? generation >= (record.readOnlyObservedGeneration ?? 0)
        : state.observedAt >= (record.readOnlyObservedAt ?? 0))
      return {
        ...record,
        ...(accept
          ? { ...state, readOnlyObservedAt: state.observedAt, ...(useGeneration ? { readOnlyObservedGeneration: generation } : {}) }
          : {}),
        ...(result.adoptedHidden.includes(record.id) && !record.hiddenAt ? { hiddenAt: new Date().toISOString() } : {}),
      }
    }),
  }
}

/** Metadata only. Failed reads abort writes; neither demotion nor failed sync
 * removes a local catalogue. Server flags win over any stale editor snapshot. */
export const syncDeviceGalleries = async (
  apiBase: string,
  token: string,
  catalogue: LocalCatalogue,
  fetcher: typeof fetch = fetch,
): Promise<CatalogueSyncResult> => {
  const result: CatalogueSyncResult = { observed: false, synced: 0, failed: 0, adoptedHidden: [], states: {}, syncGeneration: catalogue.syncGeneration ?? 0 }
  const remote = await fetcher(`${apiBase.replace(/\/+$/, '')}/api/device-galleries`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then(async (response) => {
    if (!response.ok) return null
    const body = await response.json().catch(() => null) as { galleries?: MirrorState[] } | null
    return body && Array.isArray(body.galleries) ? body.galleries : null
  }).catch(() => null)
  if (!remote) {
    result.failed = catalogue.galleries.length
    return result
  }
  result.observed = true
  const adopt = (row: MirrorState) => {
    result.states[row.id] = { readOnly: row.readOnly === true, ...(row.createdAt ? { createdAt: row.createdAt } : {}), observedAt: Date.now() }
    if (row.hidden && !result.adoptedHidden.includes(row.id)) result.adoptedHidden.push(row.id)
  }
  remote.forEach(adopt)
  for (const record of catalogue.galleries) {
    const request = deviceGalleryRequest(apiBase, record, catalogue)
    if (result.adoptedHidden.includes(record.id) && !record.hiddenAt) request.body = { ...request.body, hidden: true }
    try {
      const response = await fetcher(request.url, {
        method: request.method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(request.body),
      })
      if (response.ok) {
        result.synced += 1
        const body = await response.json().catch(() => null) as { gallery?: MirrorState } | null
        if (body?.gallery?.id === record.id) adopt(body.gallery)
      } else result.failed += 1
    } catch { result.failed += 1 }
  }
  return result
}

/** Refuse before local deletion too: swallowing a 403 would lose the local
 * gallery while leaving a read-only mirror that cannot be managed. */
export const removeDeviceGallery = async (
  apiBase: string, token: string, record: LocalGalleryRecord, fetcher: typeof fetch = fetch,
): Promise<void> => {
  if (record.readOnly) throw new Error(GALLERY_READ_ONLY_MESSAGE)
  const response = await fetcher(`${apiBase.replace(/\/+$/, '')}/api/device-galleries/${record.id}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
  })
  if (response.status === 404) return
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string }
    throw new Error(body.error || 'The gallery could not be removed')
  }
}
