/** Proactive vault cover warm-up for the phone Library. The visible cells'
 *  lazy fills only vault covers that have already been on screen; this queue
 *  walks the rest of the feed so a second launch renders every cover from
 *  the device. It is deliberately the lowest-priority network consumer in
 *  the shell: at most two fills in flight, each one admitted only after the
 *  visible cells' media loader has gone idle and the loop has yielded a
 *  macrotask, nothing new started while a gallery is open, and the whole
 *  run abandoned the moment the platform reports a metered or Low Data
 *  connection. Fills go through the store's own `ensureCover`, so dedupe,
 *  headroom gating and identity stamping stay single-sourced — a cover the
 *  vault already holds costs one indexeddb probe and no bytes.
 *
 *  In-flight fills are never aborted: an aborted attempt is still consumed
 *  in the store's per-session attempt set, so cancelling the fetch would
 *  strand the cover remote for the rest of the session. Pausing simply
 *  stops admitting new work; the bounded pair of small fetches already in
 *  flight drains on its own. */

export type CoverWarmupCell = {
  galleryId: string
  entryId: string
  remote: string
  mimeType: string
  itemId?: string
  identity?: string
}

export type CoverWarmupOutcome = 'finished' | 'metered' | 'cancelled'

export type CoverWarmupEvent =
  | { type: 'start'; total: number }
  | { type: 'fill-start'; cell: CoverWarmupCell }
  | { type: 'fill-end'; cell: CoverWarmupCell }
  | { type: 'metered-skip'; attempted: number; total: number }
  | { type: 'finish'; outcome: CoverWarmupOutcome; attempted: number; total: number }

export type CoverWarmupOptions = {
  /** The store's cover fill. Errors are already swallowed inside it — a
   *  rejection here is treated as a failed cell, never as a reason to stop. */
  ensureCover: (cell: CoverWarmupCell) => Promise<void>
  /** Resolves when the visible cells' loader has no running or queued work. */
  waitForIdle?: () => Promise<void>
  /** True when the platform reports a metered or Low Data connection. Probe
   *  errors read as unmetered — the check is protection, not a gate that
   *  should fail closed on its own breakdown. */
  metered?: () => boolean | Promise<boolean>
  /** False while the device reports itself offline (navigator.onLine). The
   *  loop waits rather than burning the per-session fill attempts a dead
   *  network would cost every remaining cover. */
  online?: () => boolean
  /** Macrotask yield between admissions — visible work scheduling ahead of
   *  warm-up is the whole point, so this is never a microtask. */
  yieldControl?: () => Promise<void>
  /** Poll wait used while `online` is false. */
  offlineRetryMs?: number
  /** Injectable delay so tests never wait real time. */
  delay?: (ms: number) => Promise<void>
  concurrency?: number
  onEvent?: (event: CoverWarmupEvent) => void
}

export type CoverWarmup = {
  pause(): void
  resume(): void
  cancel(): void
  readonly paused: boolean
  readonly finished: Promise<CoverWarmupOutcome>
}

const defaultYield = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const defaultDelay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const startCoverWarmup = (cells: readonly CoverWarmupCell[], options: CoverWarmupOptions): CoverWarmup => {
  const concurrency = Math.max(1, options.concurrency ?? 2)
  const yieldControl = options.yieldControl ?? defaultYield
  const delay = options.delay ?? defaultDelay
  const offlineRetryMs = Math.max(50, options.offlineRetryMs ?? 5000)
  const emit = (event: CoverWarmupEvent) => {
    try { options.onEvent?.(event) } catch { /* instrumentation must never break the queue */ }
  }

  // One cover per vault entry: the feed order's first occurrence wins.
  const seen = new Set<string>()
  const queue: CoverWarmupCell[] = []
  for (const cell of cells) {
    const key = `${cell.galleryId} ${cell.entryId}`
    if (!cell.galleryId || !cell.entryId || !cell.remote || seen.has(key)) continue
    seen.add(key)
    queue.push(cell)
  }

  let index = 0
  let active = 0
  let attempted = 0
  let paused = false
  let cancelled = false
  let meteredSkip = false
  let pumping = false
  let dirty = false
  let settle!: (outcome: CoverWarmupOutcome) => void
  const finished = new Promise<CoverWarmupOutcome>((resolve) => { settle = resolve })
  let settled = false

  const finish = (outcome: CoverWarmupOutcome) => {
    if (settled) return
    settled = true
    emit({ type: 'finish', outcome, attempted, total: queue.length })
    settle(outcome)
  }

  const meteredNow = async (): Promise<boolean> => {
    if (!options.metered) return false
    // A synchronous throw never reaches a Promise chain — the try is the
    // only catch that covers both failure shapes.
    try {
      return await options.metered()
    } catch {
      return false
    }
  }

  /** The single admission loop. Pausing is observed after every await, so a
   *  cell is never consumed for a fill the pause should have blocked — the
   *  index only advances once admission is certain. */
  const pumpLoop = async () => {
    while (!cancelled && !paused && !meteredSkip && index < queue.length) {
      if (active >= concurrency) return
      if (options.online && !options.online()) {
        await delay(offlineRetryMs)
        continue
      }
      if (await meteredNow()) {
        meteredSkip = true
        emit({ type: 'metered-skip', attempted, total: queue.length })
        return
      }
      if (options.waitForIdle) await options.waitForIdle()
      if (cancelled || paused || meteredSkip) return
      await yieldControl()
      if (cancelled || paused || meteredSkip) return
      // The idle wait and the yield are exactly the windows in which a
      // connection drops or turns metered — a radio handover does not wait
      // for the queue. Eligibility is rechecked after them, not remembered
      // from before, or the fill the metered stop exists to prevent slips
      // through the one gap in the loop.
      if (options.online && !options.online()) {
        await delay(offlineRetryMs)
        continue
      }
      if (await meteredNow()) {
        meteredSkip = true
        emit({ type: 'metered-skip', attempted, total: queue.length })
        return
      }
      // The probe is the last await before consumption, so it is the window
      // a viewer opening or a cancel lands in — recheck here or the fill the
      // pause exists to block starts anyway, and the cell is gone for resume.
      if (cancelled || paused || meteredSkip) return
      const cell = queue[index]
      if (!cell) return
      index += 1
      active += 1
      attempted += 1
      emit({ type: 'fill-start', cell })
      void options.ensureCover(cell).catch(() => {}).then(() => {
        active -= 1
        emit({ type: 'fill-end', cell })
        pump()
      })
    }
  }

  const pump = () => {
    if (settled) return
    if (cancelled) { finish('cancelled'); return }
    if (meteredSkip && active === 0) { finish(index < queue.length ? 'metered' : 'finished'); return }
    // Pause is about admissions — once nothing remains unadmitted the run is
    // over no matter what the viewer is doing.
    if (index >= queue.length && active === 0) { finish('finished'); return }
    if (pumping) { dirty = true; return }
    pumping = true
    void pumpLoop().finally(() => {
      pumping = false
      if (dirty) {
        dirty = false
        pump()
      } else if (meteredSkip && active === 0) {
        finish(index < queue.length ? 'metered' : 'finished')
      } else if (!cancelled && index >= queue.length && active === 0) {
        finish('finished')
      } else if (cancelled) {
        finish('cancelled')
      }
    })
  }

  if (queue.length === 0) {
    finish('finished')
  } else {
    emit({ type: 'start', total: queue.length })
    pump()
  }

  return {
    get paused() { return paused },
    finished,
    pause() { paused = true },
    resume() {
      if (!paused || cancelled || settled) return
      paused = false
      pump()
    },
    cancel() {
      if (cancelled) return
      cancelled = true
      pump()
    },
  }
}
