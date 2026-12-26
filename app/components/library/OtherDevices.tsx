import type { DeviceGallery } from '../../../packages/core/device-gallery'
import { deviceShortName, findDevice, sortDevices, UNKNOWN_DEVICE_LABEL, type Device } from '../../../packages/core/devices'
import { Sheet } from '../ui/Sheet'
import { DevicePill } from './DevicePill'
import { SectionChevron } from './SectionChevron'

type DeviceGroup = { deviceId: string; device: Device | null; galleries: DeviceGallery[] }

/** Grouped under the device that holds them, in the order the device legend
 *  uses; rows whose device the account no longer lists come last. An index
 *  is read by name, so each device's galleries run alphabetically. */
const groupByDevice = (galleries: readonly DeviceGallery[], devices: readonly Device[]): DeviceGroup[] => {
  const groups = new Map<string, DeviceGroup>()
  for (const gallery of galleries) {
    const group = groups.get(gallery.deviceId) ?? { deviceId: gallery.deviceId, device: findDevice(devices, gallery.deviceId), galleries: [] }
    group.galleries.push(gallery)
    groups.set(gallery.deviceId, group)
  }
  const order = sortDevices(devices).map((device) => device.id)
  for (const group of groups.values()) {
    group.galleries.sort((left, right) => left.title.localeCompare(right.title, undefined, { sensitivity: 'base', numeric: true }))
  }
  return [...groups.values()].sort((left, right) =>
    (left.device ? order.indexOf(left.deviceId) : order.length) - (right.device ? order.indexOf(right.deviceId) : order.length))
}

type IndexProps = {
  galleries: readonly DeviceGallery[]
  devices: readonly Device[]
  /** Only a published gallery opens; the others have nothing to open here. */
  onOpen?: (gallery: DeviceGallery, slug: string) => void
  onForget: (deviceId: string) => void
}

/** A gallery that lives on another device has no photograph here: all this
 *  device knows is its name and how much work it holds. So it is set as an
 *  index, the way the back of a photobook lists its plates: names run across
 *  the full width under the device that holds them, each followed by its
 *  count. Nothing here manages that device's galleries from afar. Forgetting
 *  a device is a device-level decision and lives with the device list; only a
 *  device the account no longer lists, which that list cannot reach, carries
 *  the action on its own heading. */
export const DeviceIndex = ({ id, galleries, devices, onOpen, onForget }: IndexProps & { id?: string }) => {
  const groups = groupByDevice(galleries, devices)
  return (
    <div id={id} class="lib-elsewhere">
      {groups.map((group) => (
        <section key={group.deviceId} class="lib-elsewhere-device" data-device-group={group.deviceId} aria-label={group.device ? deviceShortName(group.device, devices) : UNKNOWN_DEVICE_LABEL}>
          <h3 class="lib-elsewhere-head">
            <DevicePill device={group.device} devices={devices} />
            {/* One device: the section heading already counts them. */}
            {groups.length > 1 ? (
              <span class="lib-elsewhere-count">{group.galleries.length} {group.galleries.length === 1 ? 'gallery' : 'galleries'}</span>
            ) : null}
            {group.device ? null : (
              <button type="button" class="lib-elsewhere-forget" onClick={() => onForget(group.deviceId)}>Forget this device…</button>
            )}
          </h3>
          <ul class="lib-elsewhere-list">
            {group.galleries.map((gallery) => {
              const slug = gallery.publicGallerySlug
              return <li key={gallery.id} class="lib-elsewhere-row" data-gallery-card={`device:${gallery.id}`} data-read-only={gallery.readOnly ? 'true' : undefined}>
                {slug && onOpen ? (
                  <button type="button" class="lib-device-title lib-device-open" onClick={() => onOpen(gallery, slug)}>{gallery.title}</button>
                ) : (
                  <span class="lib-device-title">{gallery.title}</span>
                )}
                {/* The figure alone is set; the unit is there for a screen reader. */}
                <span class="lib-elsewhere-meta">{gallery.itemCount}<span class="sr-only">{gallery.itemCount === 1 ? ' photograph' : ' photographs'}</span></span>
                {gallery.readOnly ? <span class="lib-elsewhere-state">Read-only</span> : null}
              </li>
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}

/** The folded section every Library ends its visible galleries with. The host
 *  owns `open`. */
export const OtherDevicesSection = ({ idPrefix, class: className, open, onToggle, galleries, ...index }: IndexProps & {
  idPrefix: string
  class?: string
  open: boolean
  onToggle: () => void
}) => galleries.length ? (
  <section aria-labelledby={`${idPrefix}-title`} class={className} data-other-devices>
    <h2 class="lib-section-heading"><button type="button" id={`${idPrefix}-title`} class="lib-section-title lib-hidden-toggle" aria-expanded={open ? 'true' : 'false'} aria-controls={`${idPrefix}-list`} onClick={onToggle}>
      <SectionChevron open={open} />
      On other devices <span class="lib-hidden-count">({galleries.length})</span>
    </button></h2>
    {open ? <DeviceIndex id={`${idPrefix}-list`} galleries={galleries} {...index} /> : null}
  </section>
) : null

/** Forgetting takes every gallery the device published, hidden or read-only
 *  included, because the device and its presence are one record. */
export const ForgetDeviceSheet = ({ deviceId, galleries, devices, busy, onForget, onClose }: {
  deviceId: string
  galleries: readonly DeviceGallery[]
  devices: readonly Device[]
  busy: boolean
  onForget: () => void
  onClose: () => void
}) => {
  const device = findDevice(devices, deviceId)
  const count = galleries.filter((row) => row.deviceId === deviceId).length
  return (
    <Sheet open onClose={() => { if (!busy) onClose() }} title={`Forget ${device ? deviceShortName(device, devices) : 'that device'}?`} dismissible={!busy}>
      <p>{count === 1 ? 'Its Local gallery leaves' : `Its ${count} Local galleries leave`} this account, read-only or not. The originals on that device are untouched.</p>
      <div class="m-form-inline">
        <button type="button" class="m-btn m-btn--destructive" disabled={busy} onClick={onForget}>{busy ? 'Forgetting…' : 'Forget device'}</button>
        <button type="button" class="m-btn m-btn--secondary" disabled={busy} onClick={onClose}>Cancel</button>
      </div>
    </Sheet>
  )
}
