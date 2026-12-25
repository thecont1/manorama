import { afterEach, describe, expect, test } from 'bun:test'
import { mayEnroll } from './offline-key-store'

// The mirrored full suite preloads a DOM; a direct single-file run has no
// window at all. Either way the Tauri client library resolves internals
// through the same global at call time, so a bare object suffices.
const globals = globalThis as Record<string, unknown>
if (!globals.window) globals.window = {}
const windowRef = globals.window as Record<string, unknown>
const originalInternals = windowRef.__TAURI_INTERNALS__

afterEach(() => {
  if (!windowRef) return
  if (originalInternals === undefined) delete windowRef.__TAURI_INTERNALS__
  else windowRef.__TAURI_INTERNALS__ = originalInternals
})

const selftest = (result: { backend: string; durable: boolean; reason: string | null } | Error) => {
  windowRef.__TAURI_INTERNALS__ = {
    invoke: async () => {
      if (result instanceof Error) throw result
      return result
    },
  }
}

describe('mayEnroll', () => {
  test('macOS admits only a durable macos-keychain self-test without a reason', async () => {
    selftest({ backend: 'macos-keychain', durable: true, reason: null })
    expect(await mayEnroll('macos-keychain')).toBe(true)
  })

  test('macOS refuses when the runtime backend differs from the expected one', async () => {
    selftest({ backend: 'sync-secret-service', durable: true, reason: null })
    expect(await mayEnroll('macos-keychain')).toBe(false)
  })

  test('macOS refuses a non-durable or explained self-test', async () => {
    selftest({ backend: 'macos-keychain', durable: false, reason: null })
    expect(await mayEnroll('macos-keychain')).toBe(false)
    selftest({ backend: 'macos-keychain', durable: true, reason: 'probe cleanup failed' })
    expect(await mayEnroll('macos-keychain')).toBe(false)
  })

  test('Windows and Linux remain unqualified even for perfect self-tests', async () => {
    selftest({ backend: 'windows-native', durable: true, reason: null })
    expect(await mayEnroll('windows-native')).toBe(false)
    selftest({ backend: 'sync-secret-service', durable: true, reason: null })
    expect(await mayEnroll('sync-secret-service')).toBe(false)
  })

  test('a throwing or unavailable bridge refuses rather than errors', async () => {
    selftest(new Error('no native bridge'))
    expect(await mayEnroll('macos-keychain')).toBe(false)
  })
})
