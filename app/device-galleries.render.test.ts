import { describe, expect, test } from 'bun:test'
import { OtherDevicesSection } from './components/library/OtherDevices'
import type { DeviceGallery } from '../packages/core/device-gallery'
import type { Device } from '../packages/core/devices'

/**
 * The web Library's Local section is metadata readout, never imagery: the
 * synced rows carry no paths by design, so the markup must never produce
 * an <img> or echo a filesystem path — there is nothing to fetch one with.
 * The device itself is a coloured pill, never the machine's name.
 */

const DEVICE_ID = '99999999-1111-4222-8333-444444444444'

const device = (overrides: Partial<Device> = {}): Device => ({
  id: DEVICE_ID,
  kind: 'mac',
  ordinal: 1,
  colour: 0,
  firstSeenAt: '2026-11-01T10:00:00.000Z',
  lastSeenAt: '2026-11-14T13:50:00.000Z',
  ...overrides,
})

const gallery = (overrides: Partial<DeviceGallery> = {}): DeviceGallery => ({
  id: 'eeeeeeee-1111-4222-8333-555555555555',
  title: 'UGANDA',
  sourceKind: 'folder',
  itemCount: 28,
  deviceId: DEVICE_ID,
  updatedAt: '2026-11-14T13:50:00.000Z',
  ...overrides,
})

const render = (galleries: DeviceGallery[], devices: Device[] = [], open = true) => String(OtherDevicesSection({
  idPrefix: 'lib-elsewhere', open, onToggle: () => {}, onForget: () => {}, galleries, devices,
}))

describe('the galleries on other devices', () => {
  test('folded, it is a heading and a count', () => {
    const html = render([gallery()], [device()], false)
    expect(html).toContain('On other devices')
    expect(html).toContain('(1)')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('UGANDA')
  })

  test('is an index: names in order, each with its count, under one device', () => {
    const html = render([gallery(), gallery({ id: 'ffffffff-1111-4222-8333-555555555555', title: 'BRUXELLES', itemCount: 1 })], [device()])
    expect(html.indexOf('BRUXELLES')).toBeLessThan(html.indexOf('UGANDA'))
    expect(html).toContain('>28<span class="sr-only"> photographs</span>')
    expect(html).toContain('>1<span class="sr-only"> photograph</span>')
    expect(html.match(/device-pill/g)).toHaveLength(1)
    // Nothing here acts on the other device's galleries.
    expect(html.match(/<button/g)).toHaveLength(1)
    expect(html).not.toContain('actions')
    // One device: the heading already counted its galleries.
    expect(html).not.toContain('lib-elsewhere-count')
    // No machine name can appear — the server never receives one.
    expect(html).not.toContain('MacBook')
  })

  test('two Macs are two groups with their own pills and counts', () => {
    const secondId = 'aaaaaaaa-2222-4333-8444-555555555555'
    const html = render([gallery(), gallery({ id: 'bbbbbbbb-2222-4333-8444-555555555555', deviceId: secondId })],
      [device(), device({ id: secondId, ordinal: 2, colour: 1 })])
    expect(html).toContain('>Mac 1<')
    expect(html).toContain('>Mac 2<')
    expect(html.match(/data-device-group/g)).toHaveLength(2)
    expect(html).toContain('1 gallery')
  })

  test('only a device off the account can be forgotten from its heading', () => {
    const html = render([gallery({ deviceId: 'cccccccc-2222-4333-8444-555555555555' })], [device()])
    expect(html).toContain('Another device')
    expect(html).toContain('Forget this device…')
    expect(render([gallery()], [device()])).not.toContain('Forget')
  })

  test('never emits an image, a link, or a filesystem path', () => {
    const html = render([gallery()], [device()])
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('/Users/')
    expect(html).not.toContain('manorama://')
    expect(html).not.toContain('asset:')
  })

  test('an empty feed renders no section', () => {
    expect(render([])).not.toContain('On other devices')
  })
})
