import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { DEVICE_GALLERY_ID_PATTERN, parseDeviceGalleryInput } from '../packages/core/device-gallery'
import { deleteDeviceGallery, listDeviceGalleries, putDeviceGallery, setDeviceGalleryHidden, storedDeviceGallery, type DeviceGalleryEnv } from './lib/device-gallery-repository'
import { getStoredGallery } from './lib/gallery-repository'
import { assertGalleryEditable, GalleryPolicyError } from './lib/gallery-policy'
import { privateNoStore, requireBearerSession, requireSession, type HonoSessionEnv } from './lib/session'

const dbEnv = (c: { env: unknown }) => c.env as DeviceGalleryEnv

export const createDeviceGalleryApi = () => {
  const api = new Hono<HonoSessionEnv>()

  api.use('/api/device-galleries', privateNoStore)
  api.use('/api/device-galleries/*', privateNoStore)
  // The collection read answers any account session — the web Library lists
  // the same metadata-only mirrors the desktops do, and the feed carries no
  // paths by design. Writes stay bound to a device token: the catalogue on
  // the device is the only thing allowed to say what it holds. (The auth
  // lives on the routes, not `use` — a `/*` wildcard middleware matches the
  // bare collection path too, which would bearer-gate the read.)
  api.get('/api/device-galleries', requireSession(), async (c) => {
    const session = c.get('manoramaSession')
    if (!dbEnv(c).DB) return c.json({ error: 'The device gallery list is temporarily unavailable' }, 503)
    try {
      const galleries = await listDeviceGalleries(session.accountId, dbEnv(c))
      return c.json({ galleries })
    } catch {
      return c.json({ error: 'The device gallery list is temporarily unavailable' }, 503)
    }
  })

  api.put('/api/device-galleries/:id', requireBearerSession(), bodyLimit({ maxSize: 8192 }), async (c) => {
    const session = c.get('manoramaSession')
    if (!dbEnv(c).DB) return c.json({ error: 'The device gallery list is temporarily unavailable' }, 503)
    const id = c.req.param('id')
    if (!DEVICE_GALLERY_ID_PATTERN.test(id)) return c.json({ error: 'That device gallery is invalid' }, 400)
    const contentType = c.req.header('Content-Type') ?? ''
    if (contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return c.json({ error: 'Expected an application/json body' }, 415)
    }
    const input = parseDeviceGalleryInput(await c.req.json().catch(() => undefined))
    if (!input) return c.json({ error: 'That device gallery is invalid' }, 400)
    if (input.publicGallerySlug !== undefined) {
      let linked = null as Awaited<ReturnType<typeof getStoredGallery>>
      try {
        linked = await getStoredGallery(session.accountId, input.publicGallerySlug, dbEnv(c))
        // A re-sent link is a sync echo, not a publish: editability is only
        // asserted when the link would actually change, matching the
        // repository's own guards.
        const stored = await storedDeviceGallery(session.accountId, id, dbEnv(c))
        if (linked && input.publicGallerySlug !== stored?.publicGallerySlug) assertGalleryEditable(linked)
      } catch (error) {
        if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
        return c.json({ error: 'The device gallery list is temporarily unavailable' }, 503)
      }
      if (!linked) return c.json({ error: 'That device gallery is invalid' }, 400)
    }
    try {
      const gallery = await putDeviceGallery(session.accountId, id, input, dbEnv(c))
      return c.json({ gallery })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ error: 'That device gallery could not be saved' }, 503)
    }
  })


  api.patch('/api/device-galleries/:id', requireBearerSession(), bodyLimit({ maxSize: 2048 }), async (c) => {
    const session = c.get('manoramaSession')
    if (!dbEnv(c).DB) return c.json({ error: 'The device gallery list is temporarily unavailable' }, 503)
    const id = c.req.param('id')
    if (!DEVICE_GALLERY_ID_PATTERN.test(id)) return c.json({ error: 'That device gallery was not found' }, 404)
    const payload = await c.req.json<{ hidden?: boolean }>().catch((): { hidden?: boolean } => ({}))
    if (typeof payload.hidden !== 'boolean') return c.json({ error: 'Provide a hidden state to update' }, 400)
    try {
      const updated = await setDeviceGalleryHidden(session.accountId, id, payload.hidden, dbEnv(c))
      if (!updated) return c.json({ error: 'That device gallery was not found' }, 404)
      return c.json({ ok: true })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ error: 'That device gallery could not be updated' }, 503)
    }
  })

  api.delete('/api/device-galleries/:id', requireBearerSession(), async (c) => {
    const session = c.get('manoramaSession')
    if (!dbEnv(c).DB) return c.json({ error: 'The device gallery list is temporarily unavailable' }, 503)
    const id = c.req.param('id')
    if (!DEVICE_GALLERY_ID_PATTERN.test(id)) return c.json({ error: 'That device gallery was not found' }, 404)
    try {
      const deleted = await deleteDeviceGallery(session.accountId, id, dbEnv(c))
      if (!deleted) return c.json({ error: 'That device gallery was not found' }, 404)
      return c.json({ ok: true })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ error: 'That device gallery could not be deleted' }, 503)
    }
  })

  return api
}
