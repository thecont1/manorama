import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { AdbError, parseDevices, parseMeminfo, parseWebviewProvider, pickSocket, selectDevice } from './adb'

// Selection reads ANDROID_SERIAL; a developer's exported value must not
// decide what these tests assert.
let savedSerial: string | undefined
beforeEach(() => { savedSerial = process.env.ANDROID_SERIAL; delete process.env.ANDROID_SERIAL })
afterEach(() => { if (savedSerial === undefined) delete process.env.ANDROID_SERIAL; else process.env.ANDROID_SERIAL = savedSerial })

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
    process.env.ANDROID_SERIAL = 'efe7b128'
    expect(selectDevice(LIST).serial).toBe('efe7b128')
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

  test('a known app pid never falls back to another app\'s socket', () => {
    expect(() => pickSocket(table, 12345)).toThrow('pid 12345')
    expect(() => pickSocket('0000: ... @webview_devtools_remote_24604\n', 9586)).toThrow(AdbError)
  })

  test('no socket is an error with the reason', () => {
    expect(() => pickSocket('0000: ... @chrome_devtools_remote\n')).toThrow('debug build')
  })
})

describe('WebView provider', () => {
  test('reads the current provider, not the first installed package', () => {
    const dump = `Current WebView Update Service state
  Current WebView package (name, version): (com.google.android.webview.beta, 160.0.1234.5)
  Preferred WebView package (name, version): (com.google.android.webview, 159.0.8154.58)
`
    expect(parseWebviewProvider(dump)).toEqual({ package: 'com.google.android.webview.beta', version: '160.0.1234.5' })
  })
  test('no provider line yields null', () => {
    expect(parseWebviewProvider('Current WebView Update Service state\n')).toBeNull()
  })
})

describe('meminfo parsing', () => {
  const dump = `Applications Memory Usage (in Kilobytes):
                   Pss  Private  Private  SwapPss      Heap     Heap     Heap
                 Total    Dirty    Clean    Dirty     Size    Alloc     Free
                ------   ------   ------   ------   ------   ------   ------
  Native Heap    11548    11500        0    66431    24000    21000     3000
  Dalvik Heap     6885     6800        0        0    12000    10000     2000
    EGL mtrack   73264    73264        0        0
     GL mtrack    1152     1152        0        0
        TOTAL   257177   136832    37056    66431   309308    54815    37475

App Summary
                       Pss(KB)                        Rss(KB)
                        ------                         ------
           Java Heap:    10580                          26408
         Native Heap:    11548                          13264
                Code:    25244                         142084
               Stack:     2568                           2784
            Graphics:   100548                         100548
           TOTAL PSS:   258433            TOTAL RSS:   310564       TOTAL SWAP PSS:    66431
`
  test('reads TOTAL PSS and the first (PSS) number of each compared row', () => {
    expect(parseMeminfo(dump)).toEqual({ totalPssKb: 258433, rowsKb: { 'Native Heap': 11548, 'Dalvik Heap': 6885, 'EGL mtrack': 73264, 'GL mtrack': 1152, 'Java Heap': 10580, Code: 25244, Stack: 2568, Graphics: 100548, 'TOTAL PSS': 258433, 'TOTAL RSS': 310564, 'TOTAL SWAP PSS': 66431 } })
  })
  test('an empty dump yields nothing rather than zeroes', () => {
    expect(parseMeminfo('')).toEqual({ totalPssKb: null, rowsKb: {} })
  })
})