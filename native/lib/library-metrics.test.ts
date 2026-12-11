import { describe, expect, test } from 'bun:test'
import { createLibraryPaintMetrics } from './library-metrics'

const makeHarness = (settleMs = 250) => {
  let clock = 1000
  const timers: Array<{ at: number; callback: () => void; cancelled: boolean }> = []
  const metrics = createLibraryPaintMetrics({
    now: () => clock,
    settleMs,
    schedule: (callback, ms) => {
      const timer = { at: clock + ms, callback, cancelled: false }
      timers.push(timer)
      return () => { timer.cancelled = true }
    },
  })
  /** Advance time, firing any debounce timers that fall inside the window. */
  const advance = (ms: number) => {
    clock += ms
    for (const timer of timers) {
      if (!timer.cancelled && timer.at <= clock) {
        timer.cancelled = true
        timer.callback()
      }
    }
  }
  return { metrics, advance, jump: (ms: number) => { clock += ms } }
}

describe('createLibraryPaintMetrics', () => {
  test('tiles before a mount are ignored', () => {
    const { metrics } = makeHarness()
    metrics.tileRequested()
    metrics.tileSettled('vault')
    expect(metrics.snapshot().pending).toBe(0)
    expect(metrics.snapshot().vault).toBe(0)
  })

  test('settle time measures from mount to the last paint of the cohort', () => {
    const { metrics, advance } = makeHarness()
    metrics.mount()
    metrics.tileRequested()
    metrics.tileRequested()
    advance(40)
    metrics.tileSettled('vault')
    // One still pending: no settle yet, not even after the window.
    advance(400)
    expect(metrics.snapshot().settledAt).toBeUndefined()
    metrics.tileSettled('remote')
    advance(249)
    expect(metrics.snapshot().settledAt).toBeUndefined()
    // The debounce fires 250ms after the last settle: clock 1440 + 250.
    advance(1)
    const snapshot = metrics.snapshot()
    expect(snapshot.settledAt).toBe(1690)
    expect(snapshot.settleMs).toBe(690)
  })

  test('a late request inside the settle window cancels the measurement', () => {
    const { metrics, advance } = makeHarness()
    metrics.mount()
    metrics.tileRequested()
    metrics.tileSettled('vault')
    advance(100)
    // A sibling mounts inside the debounce: painting has not settled.
    metrics.tileRequested()
    advance(400)
    expect(metrics.snapshot().settledAt).toBeUndefined()
    metrics.tileSettled('remote')
    advance(300)
    expect(metrics.snapshot().settledAt).toBeDefined()
  })

  test('vault share counts painted tiles only', () => {
    const { metrics } = makeHarness()
    metrics.mount()
    for (let i = 0; i < 4; i += 1) metrics.tileRequested()
    metrics.tileSettled('vault')
    metrics.tileSettled('vault')
    metrics.tileSettled('remote')
    metrics.tileSettled('failed')
    expect(metrics.snapshot().vaultShare).toBe(2 / 3)
    expect(metrics.snapshot().failed).toBe(1)
  })

  test('abandoned tiles unblock the settle without counting as painted', () => {
    const { metrics, advance } = makeHarness()
    metrics.mount()
    metrics.tileRequested()
    metrics.tileRequested()
    metrics.tileSettled('vault')
    metrics.tileSettled('abandoned')
    advance(300)
    const snapshot = metrics.snapshot()
    expect(snapshot.settledAt).toBeDefined()
    expect(snapshot.vaultShare).toBe(1)
    expect(snapshot.abandoned).toBe(1)
  })

  test('a fresh mount re-measures from zero', () => {
    const { metrics, advance } = makeHarness()
    metrics.mount()
    metrics.tileRequested()
    metrics.tileSettled('vault')
    advance(300)
    expect(metrics.snapshot().settledAt).toBeDefined()
    metrics.mount()
    const snapshot = metrics.snapshot()
    expect(snapshot.settledAt).toBeUndefined()
    expect(snapshot.vault).toBe(0)
    expect(snapshot.pending).toBe(0)
  })

  test('settling without a matching request is a no-op', () => {
    const { metrics } = makeHarness()
    metrics.mount()
    metrics.tileSettled('vault')
    expect(metrics.snapshot().vault).toBe(0)
    expect(metrics.snapshot().pending).toBe(0)
  })
})
