import { MAX_GALLERY_ITEMS } from './imagesource'

export type DeviceGalleryInput = {
  title: string
  sourceKind: 'folder' | 'card'
  itemCount: number
  deviceId: string
  publicGallerySlug?: string
  /** The source device's own hidden flag — a mirror hides wherever the
   *  account lists it, matching the account-wide hide on cloud galleries. */
  hidden?: boolean
  /** Camera Roll graduation must pass the account's server-side trial gate.
   *  Honest-flag contract: the gate is enforced only for clients that declare
   *  the source — a build that omits it creates inside the plain allowance.
   *  That is deliberate (PLAN-tier-system §Honest flags): the flag exists to
   *  keep honest clients honest, not to wall off a determined one. */
  creationSource?: 'camera-roll'
}

export type DeviceGallery = Omit<DeviceGalleryInput, 'creationSource'> & {
  id: string
  updatedAt: string
  createdAt?: string
  readOnly?: boolean
}

export const DEVICE_GALLERY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const MAX_GALLERY_TITLE_LENGTH = 120

export const parseDeviceGalleryInput = (value: unknown): DeviceGalleryInput | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  // `deviceLabel` is accepted and discarded: builds that shipped before the
  // device list existed still send the machine's name, and the server must
  // never store it.
  const allowed = new Set(['title', 'sourceKind', 'itemCount', 'deviceId', 'deviceLabel', 'publicGallerySlug', 'hidden', 'creationSource'])
  if (Object.keys(body).some((key) => !allowed.has(key))) return null
  if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > MAX_GALLERY_TITLE_LENGTH) return null
  if (body.sourceKind !== 'folder' && body.sourceKind !== 'card') return null
  if (typeof body.itemCount !== 'number' || !Number.isInteger(body.itemCount) || body.itemCount < 0 || body.itemCount > MAX_GALLERY_ITEMS) return null
  if (typeof body.deviceId !== 'string' || !DEVICE_GALLERY_ID_PATTERN.test(body.deviceId)) return null
  if (body.deviceLabel !== undefined && (typeof body.deviceLabel !== 'string' || !body.deviceLabel.trim() || body.deviceLabel.trim().length > 80)) return null
  if (body.publicGallerySlug !== undefined && (typeof body.publicGallerySlug !== 'string' || body.publicGallerySlug.length > 48 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(body.publicGallerySlug))) return null
  if (body.hidden !== undefined && typeof body.hidden !== 'boolean') return null
  if (body.creationSource !== undefined && body.creationSource !== 'camera-roll') return null
  return { title: body.title.trim(), sourceKind: body.sourceKind, itemCount: body.itemCount, deviceId: body.deviceId, ...(typeof body.publicGallerySlug === 'string' ? { publicGallerySlug: body.publicGallerySlug } : {}), ...(typeof body.hidden === 'boolean' ? { hidden: body.hidden } : {}), ...(body.creationSource === 'camera-roll' ? { creationSource: 'camera-roll' as const } : {}) }
}
