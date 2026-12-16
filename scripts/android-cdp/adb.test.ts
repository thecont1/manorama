import { describe, expect, test } from 'bun:test'
import { AdbError, parseDevices, pickSocket, selectDevice } from './adb'

const LIST = `List of devices attached
efe7b128               device usb:1-1 product:OnePlus8Pro model:IN2025 device:OnePlus8Pro transport_id:1
ZD222T4NF2             device usb:2-1 product:leap_g model:motorola_razr_60_ultra device:leap transport_id:4
`

describe('adb device selection', () => {
  test('parses serial, state and model', () => {
    expect(parseDevices(LIST)).toEqual([
      { serial: 'efe7b128', state: 'device', model: 'IN2025' },
      { serial: 'ZD222T4NF2', state: 'device', model: 'motorola_razr_60_ultra' },
    ])
  })

  test('a single attached device is picked without asking', () => {
    expect(selectDevice('List of devices attached\nefe7b128 device model:IN2025\n')).toEqual({ serial: 'efe7b128', model: 'IN2025' })
  })

  test('several devices need an explicit choice', () => {
    expect(() => selectDevice(LIST)).toThrow(AdbError)
    expect(selectDevice(LIST, 'ZD222T4NF2').model).toBe('motorola_razr_60_ultra')
  })

  test('ANDROID_SERIAL selects when --device is absent', () => {
    const previous = process.env.ANDROID_SERIAL
    process.env.ANDROID_SERIAL = 'efe7b128'
    try { expect(selectDevice(LIST).serial).toBe('efe7b128') } finally {
      if (previous === undefined) delete process.env.ANDROID_SERIAL
      else process.env.ANDROID_SERIAL = previous
    }
  })

  test('an unauthorized or absent device is reported, not silently skipped', () => {
    expect(() => selectDevice(LIST, 'nope')).toThrow('not attached')
    expect(() => selectDevice('List of devices attached\nZD222T4NF2 unauthorized\n')).toThrow('no usable device: ZD222T4NF2 (unauthorized)')
    expect(() => selectDevice('List of devices attached\n')).toThrow('no device attached')
  })
})

describe('WebView socket selection', () => {
  const table = '0000: ... @webview_devtools_remote_9586\n0000: ... @webview_devtools_remote_24604\n0000: ... @chrome_devtools_remote\n'

  test('the app pid wins over a newer unrelated socket', () => {
    expect(pickSocket(table, 9586)).toBe('webview_devtools_remote_9586')
  })

  test('without a pid the highest pid is the newest process', () => {
    expect(pickSocket(table)).toBe('webview_devtools_remote_24604')
  })

  test('no socket is an error with the reason', () => {
    expect(() => pickSocket('0000: ... @chrome_devtools_remote\n')).toThrow('debug build')
  })
})