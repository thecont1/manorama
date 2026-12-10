import { beforeAll, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import type { Context, Handler, Next } from 'hono'
import { contextStorage } from 'honox/server/context-storage'
import { createManoramaApi } from './api'
import type { HonoSessionEnv } from './lib/session'
import renderer from './routes/_renderer'
import ownerPage from './routes/[owner]'
import viewerPage from './routes/[owner]/[slug]'
import indexPage from './routes/index'
import opmanPage from './routes/opman'
import { resetUserStore } from './lib/user-repository'
import { createGallery, resetGalleryStore } from './lib/gallery-repository'
import { seedTestUser, sessionCookieFor, TEST_OWNER, TEST_SESSION_SECRET } from './lib/test-fixtures'

/** honox's createApp runs every request inside this context store; route
 *  modules (HasIslands) rely on it. Replicated here for plain-Hono tests. */
const honoxContext = async (c: Context, next: Next) => {
  await contextStorage.run(c, () => next())
}

const env = { HOST_API_JWT_SECRET: TEST_SESSION_SECRET }

let cookie: string

beforeAll(async () => {
  resetUserStore()
  resetGalleryStore()
  await seedTestUser()
  cookie = await sessionCookieFor(TEST_OWNER.accountId)
  await createGallery(TEST_OWNER.accountId, {
    slug: 'test-gallery',
    title: 'Test Gallery',
    caption: '',
    date: '',
    images: [{ id: 'test-1', filename: 'test-1.jpg', src: '/images/test-1.jpg', width: 1200, height: 800, alt: 'test image', c2pa: false, placeholder: '' }],
  })
})

const authed = (init: RequestInit = {}): RequestInit => ({
  ...init,
  headers: { ...(init.headers ?? {}), Cookie: cookie },
})

/** Mounts a honox route module's default export (a handler or handler array,
 *  exactly the two shapes honox's server accepts). */
const mountRoute = (app: Hono, path: string, route: unknown) => {
  // hono's app.get overloads are fixed-arity per handler count, so a spread
  // of an unknown-length array can't satisfy them. Bind and cast to a
  // variadic signature so the runtime registers the route as-is.
  const get = app.get.bind(app) as (p: string, ...h: Handler[]) => void
  if (Array.isArray(route)) get(path, ...(route as Handler[]))
  else get(path, route as Handler)
}

describe('gallery management API authentication', () => {
  const api = () => createManoramaApi()
  const request = (app: Hono<HonoSessionEnv>, path: string, init: RequestInit = {}) => app.request(path, init, env)

  const managementEndpoints: readonly (readonly [method: string, path: string, init?: RequestInit])[] = [
    ['GET', '/api/galleries'],
    ['POST', '/api/galleries', { method: 'POST', body: '{}' }],
    ['POST', '/api/galleries/scan', { method: 'POST', body: '{}' }],
    ['PATCH', '/api/galleries/italy-2018', { method: 'PATCH', body: '{}' }],
    ['DELETE', '/api/galleries/italy-2018', { method: 'DELETE' }],
    ['POST', '/api/galleries/italy-2018/refresh', { method: 'POST' }],
    ['PATCH', '/api/account', { method: 'PATCH', body: '{}' }],
  ]

  for (const [method, path, init] of managementEndpoints) {
    test(`anonymous ${method} ${path} returns 401 JSON`, async () => {
      const response = await request(api(), path, init)
      expect(response.status).toBe(401)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect(await response.json()).toEqual({ error: 'Authentication required' })
    })

    test(`an invalid session ${method} ${path} returns 401`, async () => {
      const response = await request(api(), path, {
        ...init,
        headers: { Cookie: 'manorama_session=not-a-jwt' },
      })
      expect(response.status).toBe(401)
    })
  }

  test('a valid session reaches the gallery list handler', async () => {
    const response = await request(api(), '/api/galleries', authed())
    expect(response.status).toBe(200)
    const payload = await response.json() as { galleries?: { slug: string }[] }
    expect(payload.galleries?.some((gallery) => gallery.slug === 'test-gallery')).toBe(true)
  })

  test('a valid session reaches the scan validation handler', async () => {
    const response = await request(api(), '/api/galleries/scan', authed({ method: 'POST', body: '{}' }))
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Paste a public Dropbox folder, Google Drive folder, iCloud shared album, Google Photos shared album, MEGA folder/collection, Ente album, or Proton Drive link' })
  })

  test('a valid session reaches the update validation handler', async () => {
    const response = await request(api(), '/api/galleries/italy-2018', authed({ method: 'PATCH', body: '{}' }))
    expect(response.status).toBe(400)
  })

  test('a valid session reaches the delete handler for a missing gallery', async () => {
    const response = await request(api(), '/api/galleries/never-created', authed({ method: 'DELETE' }))
    expect(response.status).toBe(404)
  })

  test('the Dropbox image proxy stays public for gallery pages', async () => {
    const app = api()
    const thumbnail = await request(app, '/api/dropbox/thumbnail')
    expect(thumbnail.status).toBe(400)
    expect(await thumbnail.json()).toEqual({ error: 'Missing Dropbox image reference' })
    const file = await request(app, '/api/dropbox/file')
    expect(file.status).toBe(400)
    expect(await file.json()).toEqual({ error: 'Missing Dropbox image reference' })
  })
})

describe('owner dashboard authentication', () => {
  const page = () => {
    const app = new Hono()
    app.use(honoxContext)
    app.use(renderer)
    mountRoute(app, '/:owner', ownerPage)
    return app
  }

  test('an unknown owner slug is a 404, no session required', async () => {
    const response = await page().request('/nobody-here', undefined, env)
    expect(response.status).toBe(404)
  })

  test('an anonymous request is redirected to the landing page', async () => {
    const response = await page().request('/test-owner', undefined, env)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/')
  })

  test('a valid owner session renders the dashboard', async () => {
    const response = await page().request('/test-owner', authed(), env)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    const html = await response.text()
    expect(html).toContain('>Library<')
    expect(html).toContain('aria-label="Settings"')
  })

  test('a signed-in owner cannot open another owner\'s dashboard', async () => {
    await seedTestUser({ accountId: 'dbid:AAATOTHERuser', displayName: 'Other Owner' })
    const response = await page().request('/other-owner', authed(), env)
    expect(response.status).toBe(404)
  })

  test('the page itself fails closed when no session can be verified', async () => {
    const app = new Hono()
    app.use(honoxContext)
    app.use(renderer)
    mountRoute(app, '/:owner', ownerPage)
    const response = await app.request('/test-owner', { headers: { Cookie: 'manorama_session=garbage' } }, env)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/')
  })
})

describe('the homepage is the marketing page', () => {
  const page = () => {
    const app = new Hono()
    app.use(honoxContext)
    app.use(renderer)
    mountRoute(app, '/', indexPage)
    return app
  }

  test('anonymous visitors get the homepage provider chooser', async () => {
    const response = await page().request('/', undefined, env)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    const html = await response.text()
    expect(html).toContain('Continue with')
    expect(html).toContain('aria-label="Continue with Dropbox"')
    expect(html).toContain('aria-label="Continue with Google"')
    expect(html).toContain('aria-label="Continue with Apple"')
    expect(html).toContain('href="/auth/dropbox"')
    expect(html).toContain('href="/auth/google"')
    expect(html).toContain('href="/auth/apple"')
    // Apple leads the row — App Review 4.8 ordering, same as every door.
    expect(html.indexOf('/auth/apple')).toBeLessThan(html.indexOf('/auth/dropbox'))
  })

  test('the homepage is the one page the world may find', async () => {
    const response = await page().request('/', undefined, env)
    const html = await response.text()
    expect(html).not.toContain('name="robots"')
    expect(html).toContain('rel="canonical" href="https://manorama.xyz/"')
  })

  test('a browser that signed in before gets the shorter sign-in label', async () => {
    const response = await page().request('/', { headers: { Cookie: 'manorama_returning=1' } }, env)
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain('Sign in with')
    expect(html).toContain('aria-label="Sign in with Dropbox"')
    expect(html).toContain('aria-label="Sign in with Google"')
    expect(html).toContain('aria-label="Sign in with Apple"')
    expect(html).not.toContain('aria-label="Continue with')
  })

  test('a failed sign-in shows the quiet retry note', async () => {
    const response = await page().request('/?error=1', undefined, env)
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain('Sign-in didn')
    expect(html).toContain('try again')
  })

  test('the next parameter is sanitised exactly as before', async () => {
    const kept = await (await page().request('/?next=%2Fthecontrarian%2Fitaly', undefined, env)).text()
    expect(kept).toContain('/auth/apple?next=%2Fthecontrarian%2Fitaly')
    const dropped = await (await page().request('/?next=https://evil.example', undefined, env)).text()
    expect(dropped).not.toContain('evil.example')
  })

  test('a signed-in editor still gets the homepage — sign-in lives on its own host', async () => {
    const response = await page().request('/', authed(), env)
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain('class="home"')
    expect(html).toContain('aria-label="Continue with Dropbox"')
  })

  test('the home parameter is accepted and ignored', async () => {
    const response = await page().request('/?home=1', authed(), env)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('manorama')
  })

  test('every other page stays noindex', async () => {
    const app = new Hono()
    app.use(honoxContext)
    app.use(renderer)
    mountRoute(app, '/:owner', ownerPage)
    mountRoute(app, '/:owner/:slug', viewerPage)
    const dashboard = await app.request('/test-owner', authed(), env)
    expect(dashboard.status).toBe(200)
    expect(await dashboard.text()).toContain('name="robots" content="noindex, nofollow, noarchive"')
  })
})

describe('the operations console at /opman', () => {
  const opmanEnv = { ...env, MASTER_ACCOUNT_ID: TEST_OWNER.accountId }
  const page = () => {
    const app = new Hono()
    app.use(honoxContext)
    app.use(renderer)
    mountRoute(app, '/opman', opmanPage)
    return app
  }

  test('anonymous visitors get provider buttons bound to /opman', async () => {
    const response = await page().request('/opman', undefined, opmanEnv)
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain('Janitors check-in')
    expect(html).toContain('ops-provider')
    expect(html).toContain('>Continue with Apple<')
    expect(html).toContain('>Continue with Dropbox<')
    expect(html).toContain('>Continue with Google<')
    expect(html).toContain('href="/auth/apple?next=%2Fopman"')
    expect(html).toContain('href="/auth/dropbox?next=%2Fopman"')
    expect(html).toContain('href="/auth/google?next=%2Fopman"')
    // Apple leads the row — App Review 4.8 ordering, same as every door.
    expect(html.indexOf('/auth/apple')).toBeLessThan(html.indexOf('/auth/dropbox'))
    expect(html.indexOf('/auth/dropbox')).toBeLessThan(html.indexOf('/auth/google'))
    // The brand mark opens .ops-page on both the door and the console, so it
    // lands at the same pixel either way.
    expect(html).toContain('class="ops-logo"')
    expect(html).toContain('manorama-merged-logo.png')
  })

  test('a signed-in non-master is offered another way to identify', async () => {
    const other = await seedTestUser({ accountId: 'acct_no_ops', displayName: 'No Ops' })
    const response = await page().request('/opman', {
      headers: { Cookie: await sessionCookieFor(other.accountId) },
    }, opmanEnv)
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain('does not hold operations access')
    expect(html).toContain('>Sign in with Dropbox<')
    expect(html).toContain('href="/auth/dropbox?next=%2Fopman"')
  })

  test('the configured master reaches the console', async () => {
    const response = await page().request('/opman', authed(), opmanEnv)
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain('>operations<')
    expect(html).toContain('ops-range-tabs')
    expect(html).toContain('Include operators')
    expect(html).toContain('class="ops-logo"')
    expect(html).toContain('manorama-merged-logo.png')
  })
})

describe('public gallery pages stay public', () => {
  test('the viewer page renders without a session', async () => {
    const app = new Hono()
    app.use(honoxContext)
    app.use(renderer)
    mountRoute(app, '/:owner/:slug', viewerPage)
    const response = await app.request('/test-owner/test-gallery', undefined, env)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    const html = await response.text()
    expect(html).toContain('curtain')
  })

  test('a gallery under an unknown owner is a 404', async () => {
    const app = new Hono()
    app.use(honoxContext)
    app.use(renderer)
    mountRoute(app, '/:owner/:slug', viewerPage)
    const response = await app.request('/nobody-here/italy-2018', undefined, env)
    expect(response.status).toBe(404)
  })
})
