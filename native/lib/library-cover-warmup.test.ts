import { describe, expect, test } from 'bun:test'
import { startCoverWarmup, type CoverWarmupCell, type CoverWarmupEvent } from './library-cover-warmup'

const cell = (n: number, gallery = `gallery-${n}`): CoverWarmupCell => ({
  galleryId: gallery,
  entryId: `cover:grid:image-${n}`,
  remote: `https://provider.test/cover-${n}.jpg`,
  mimeType: 'image/jpeg',
  itemId: `image-${n}`,
  identity: `src:https://provider.test/cover-${n}.jpg`,
})

/** A manual clock harness: fills resolve only when the test releases them,
 *  and every yield is a controlled gate so ordering assertions never depend
 *  on real timers. */
const makeHarness = (cells: CoverWarmupCell[], options: {
  metered?: () => boolean | Promise<boolean>
  online?: () => boolean
  concurrency?: number
  waitForIdle?: () => Promise<void>
} = {}) => {
  const fills = new Map<string, { resolve(): void; cell: CoverWarmupCell }>()
  const started: string[] = []
  const events: CoverWarmupEvent[] = []
  let yields: Array<() => void> = []
  const warmup = startCoverWarmup(cells, {
    ensureCover: (input) => {
      started.push(input.entryId)
      return new Promise<void>((resolve) => {
        fills.set(input.entryId, { resolve, cell: input })
      })
    },
    metered: options.metered,
    online: options.online,
    concurrency: options.concurrency,
    waitForIdle: options.waitForIdle,
    // A microtask-instant delay would starve the event loop while the probe
    // stays offline — the wait must turn the loop even in tests.
    delay: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
    yieldControl: () => new Promise<void>((resolve) => { yields.push(resolve) }),
    onEvent: (event) => { events.push(event) },
  })
  /** Release every pending yield, then let the microtask queue drain. */
  const step = async (rounds = 6) => {
    for (let round = 0; round < rounds; round += 1) {
      const pending = yields
      yields = []
      for (const release of pending) release()
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  const endFill = async (entryId: string) => {
    fills.get(entryId)?.resolve()
    fills.delete(entryId)
    await step()
  }
  return { warmup, fills, started, events, step, endFill }
}

describe('startCoverWarmup', () => {
  test('an empty feed finishes without touching the network', async () => {
    const { warmup, step } = makeHarness([])
    await step()
    expect(await warmup.finished).toBe('finished')
  })

  test('fills run in feed order with at most two in flight', async () => {
    const { warmup, started, endFill, step } = makeHarness([cell(1), cell(2), cell(3), cell(4)])
    await step()
    expect(started).toEqual(['cover:grid:image-1', 'cover:grid:image-2'])
    // The third cover waits for a slot even though its data is ready.
    expect(started).not.toContain('cover:grid:image-3')
    await endFill('cover:grid:image-1')
    expect(started).toEqual(['cover:grid:image-1', 'cover:grid:image-2', 'cover:grid:image-3'])
    await endFill('cover:grid:image-2')
    await endFill('cover:grid:image-3')
    expect(started).toContain('cover:grid:image-4')
    await endFill('cover:grid:image-4')
    expect(await warmup.finished).toBe('finished')
  })

  test('concurrency one serializes the queue completely', async () => {
    const { started, endFill, step } = makeHarness([cell(1), cell(2)], { concurrency: 1 })
    await step()
    expect(started).toEqual(['cover:grid:image-1'])
    await endFill('cover:grid:image-1')
    expect(started).toEqual(['cover:grid:image-1', 'cover:grid:image-2'])
  })

  test('duplicate covers fill once, in their first feed position', async () => {
    const dupe = { ...cell(1), galleryId: 'gallery-1' }
    const { started, endFill, step } = makeHarness([cell(1), cell(2), dupe])
    await step()
    expect(started).toEqual(['cover:grid:image-1', 'cover:grid:image-2'])
    await endFill('cover:grid:image-1')
    await endFill('cover:grid:image-2')
    // The duplicate never starts — two unique covers, two fills.
    expect(started).toHaveLength(2)
  })

  test('cells without a gallery, entry or remote never enter the queue', async () => {
    const broken = { ...cell(9), remote: '' }
    const { started, endFill, step, warmup } = makeHarness([broken, cell(1)])
    await step()
    expect(started).toEqual(['cover:grid:image-1'])
    await endFill('cover:grid:image-1')
    expect(await warmup.finished).toBe('finished')
    expect(started).toHaveLength(1)
  })

  test('pause stops admitting fills and resume continues where it stopped', async () => {
    const { warmup, started, endFill, step } = makeHarness([cell(1), cell(2), cell(3)])
    await step()
    expect(started).toHaveLength(2)
    warmup.pause()
    await endFill('cover:grid:image-1')
    expect(started).toHaveLength(2)
    warmup.resume()
    await step()
    expect(started).toContain('cover:grid:image-3')
  })

  test('a pause mid-admission never consumes the cell it blocked', async () => {
    const gates: Array<() => void> = []
    const { warmup, started, endFill, step } = makeHarness([cell(1), cell(2)], {
      waitForIdle: () => new Promise<void>((resolve) => { gates.push(resolve) }),
    })
    // Admission is a pipeline of gates and yields: a round releases both,
    // because a gate can only be opened once the loop has actually reached it.
    const round = async () => {
      for (let i = 0; i < 8; i += 1) {
        for (const open of gates.splice(0)) open()
        await step(1)
      }
    }
    // One gate per admission: open the first cover's gate only, so the
    // second admission is still parked inside the pipeline when pause lands.
    await step(2)
    gates.shift()?.()
    await step()
    expect(started).toEqual(['cover:grid:image-1'])
    expect(gates.length).toBe(1)
    warmup.pause()
    // Releasing the parked admission while paused must not consume the cell:
    // the recheck after the gate returns the loop without starting the fill.
    await round()
    expect(started).toEqual(['cover:grid:image-1'])
    warmup.resume()
    await round()
    expect(started).toEqual(['cover:grid:image-1', 'cover:grid:image-2'])
    await endFill('cover:grid:image-1')
    await endFill('cover:grid:image-2')
    expect(await warmup.finished).toBe('finished')
  })

  test('a cell parked in admission when pause lands is admitted only after resume', async () => {
    const gates: Array<() => void> = []
    let idleOpen = false
    const { warmup, started, endFill, step } = makeHarness([cell(1), cell(2)], {
      concurrency: 1,
      waitForIdle: () => idleOpen ? Promise.resolve() : new Promise<void>((resolve) => { gates.push(resolve) }),
    })
    const round = async () => {
      for (let i = 0; i < 8; i += 1) {
        for (const open of gates.splice(0)) open()
        await step(1)
      }
    }
    await round()
    expect(started).toEqual(['cover:grid:image-1'])
    // Concurrency one keeps the second admission queued behind the first
    // fill: pause now, then let the fill finish. The slot frees while the
    // controller is paused, so cover two must still not start.
    warmup.pause()
    idleOpen = true
    await endFill('cover:grid:image-1')
    await round()
    expect(started).toEqual(['cover:grid:image-1'])
    warmup.resume()
    await round()
    expect(started).toEqual(['cover:grid:image-1', 'cover:grid:image-2'])
    await endFill('cover:grid:image-2')
    expect(await warmup.finished).toBe('finished')
  })

  test('a pause landing inside the metered probe still blocks the admission', async () => {
    const probes: Array<() => void> = []
    const { warmup, started, endFill, step } = makeHarness([cell(1), cell(2)], {
      concurrency: 1,
      metered: () => new Promise<boolean>((resolve) => { probes.push(() => resolve(false)) }),
    })
    const round = async () => {
      for (let i = 0; i < 8; i += 1) {
        for (const open of probes.splice(0)) open()
        await step(1)
      }
    }
    // Every admission awaits the probe twice — before the idle window and
    // again after it. The first admission rides the round machinery to
    // completion; the second is walked by hand so its post-idle probe is
    // the one left parked when the pause lands.
    await round()
    expect(started).toEqual(['cover:grid:image-1'])
    // The freed slot starts the second admission: release its first probe,
    // let the yield drain, and the loop parks inside the post-idle probe.
    await endFill('cover:grid:image-1')
    probes.shift()?.()
    await step()
    expect(probes.length).toBe(1)
    warmup.pause()
    // Releasing the parked probe while paused must not consume the cell:
    // the probe await is exactly the window a viewer opening lands in.
    for (const open of probes.splice(0)) open()
    await step()
    expect(started).toEqual(['cover:grid:image-1'])
    warmup.resume()
    await round()
    expect(started).toEqual(['cover:grid:image-1', 'cover:grid:image-2'])
    await endFill('cover:grid:image-2')
    expect(await warmup.finished).toBe('finished')
  })

  test('a metered connection skips the run but lets admitted fills drain', async () => {
    let metered = false
    const { warmup, started, endFill, step, events } = makeHarness([cell(1), cell(2), cell(3)], {
      metered: () => metered,
    })
    await step()
    expect(started).toHaveLength(2)
    // The first fill settling while the connection is still unmetered lets
    // the third cover in; the metered flip then ends the run.
    metered = true
    await endFill('cover:grid:image-1')
    expect(started).toHaveLength(2)
    await endFill('cover:grid:image-2')
    expect(await warmup.finished).toBe('metered')
    expect(events.some((event) => event.type === 'metered-skip')).toBe(true)
  })

  test('metered before the first fill means no cover is ever attempted', async () => {
    const { warmup, started, step } = makeHarness([cell(1), cell(2)], { metered: () => true })
    await step()
    expect(started).toHaveLength(0)
    expect(await warmup.finished).toBe('metered')
  })

  test('a throwing metered probe reads as unmetered', async () => {
    const { started, step } = makeHarness([cell(1)], {
      metered: () => { throw new Error('bridge missing') },
    })
    await step()
    expect(started).toEqual(['cover:grid:image-1'])
  })

  test('the offline wait costs no attempts and the return of the network resumes the run', async () => {
    let online = false
    const delays: number[] = []
    const started: string[] = []
    const events: CoverWarmupEvent[] = []
    const warmup = startCoverWarmup([cell(1)], {
      ensureCover: (input) => { started.push(input.entryId); return Promise.resolve() },
      online: () => online,
      delay: (ms) => { delays.push(ms); return new Promise<void>((resolve) => setTimeout(resolve, 0)) },
      yieldControl: () => Promise.resolve(),
      onEvent: (event) => { events.push(event) },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(started).toHaveLength(0)
    online = true
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(started).toEqual(['cover:grid:image-1'])
    expect(delays.length).toBeGreaterThan(0)
    expect(await warmup.finished).toBe('finished')
  })

  test('cancel ends the run without admitting more fills', async () => {
    const { warmup, started, endFill, step } = makeHarness([cell(1), cell(2), cell(3)])
    await step()
    warmup.cancel()
    await endFill('cover:grid:image-1')
    expect(started).toHaveLength(2)
    expect(await warmup.finished).toBe('cancelled')
  })

  test('cancel while parked in the idle wait still settles', async () => {
    const { warmup, step } = makeHarness([cell(1)], {
      waitForIdle: () => new Promise<void>(() => {}),
    })
    await step(1)
    warmup.cancel()
    expect(await warmup.finished).toBe('cancelled')
  })

  test('a rejected fill never stops the rest of the queue', async () => {
    const started: string[] = []
    const warmup = startCoverWarmup([cell(1), cell(2)], {
      ensureCover: async (input) => {
        started.push(input.entryId)
        if (input.entryId === 'cover:grid:image-1') throw new Error('fetch exploded')
      },
      concurrency: 1,
      yieldControl: () => Promise.resolve(),
    })
    expect(await warmup.finished).toBe('finished')
    expect(started).toEqual(['cover:grid:image-1', 'cover:grid:image-2'])
  })

  test('identity and item coordinates pass through to the fill untouched', async () => {
    const seen: CoverWarmupCell[] = []
    const warmup = startCoverWarmup([cell(1)], {
      ensureCover: async (input) => { seen.push(input) },
      yieldControl: () => Promise.resolve(),
    })
    await warmup.finished
    expect(seen).toEqual([cell(1)])
  })
})
