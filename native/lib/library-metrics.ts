/** Peppiness, measured. Two numbers the vault warm-up exists to move: how
 *  long the Library takes to paint every tile its first viewport asks for,
 *  and what share of those paints the device itself supplied. The recorder
 *  is a plain state machine with an injected clock so the unit tests never
 *  touch a timer; the production shell wires the singleton into RailCell
 *  and exposes `snapshot` on `window.__manoramaLibraryMetrics` for the
 *  capture harness and on-device probes.
 *
 *  "All visible tiles painted" cannot be a structural condition — cells
 *  mount over several frames, and a fast vault paint can finish before a
 *  sibling has even asked for its bytes. It is therefore a debounce: when
 *  the pending count reaches zero and stays there for the settle window,
 *  painting has settled. The window is long enough that late-mounting
 *  siblings still count, short enough that a scroll burst re-measures
 *  rather than resetting the clock forever. */

export type LibraryPaintSnapshot = {
  /** performance.now() of the Library mount this measurement belongs to. */
  mountedAt?: number
  /** First moment every requested tile had settled and stayed settled. */
  settledAt?: number
  /** settledAt - mountedAt when both exist — the headline number. */
  settleMs?: number
  /** Tiles asked for but not yet painted or abandoned. */
  pending: number
  vault: number
  remote: number
  /** Cells that errored or had no bytes anywhere. */
  failed: number
  /** Cells scrolled away or unmounted before their first paint. */
  abandoned: number
  /** vault / (vault + remote), undefined before anything painted. */
  vaultShare?: number
}

export type LibraryPaintKind = 'vault' | 'remote' | 'failed' | 'abandoned'

export type LibraryPaintMetrics = {
  mount(): void
  tileRequested(): void
  tileSettled(kind: LibraryPaintKind): void
  snapshot(): LibraryPaintSnapshot
}

const DEFAULT_SETTLE_MS = 250

export const createLibraryPaintMetrics = (options: {
  now?: () => number
  settleMs?: number
  schedule?: (callback: () => void, ms: number) => () => void
} = {}): LibraryPaintMetrics => {
  const now = options.now ?? (() => performance.now())
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS
  const schedule = options.schedule ?? ((callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms)
    return () => clearTimeout(timer)
  })

  let mountedAt: number | undefined
  let settledAt: number | undefined
  let pending = 0
  let vault = 0
  let remote = 0
  let failed = 0
  let abandoned = 0
  let cancelSettle: (() => void) | undefined

  const cancelPendingSettle = () => {
    cancelSettle?.()
    cancelSettle = undefined
  }

  return {
    mount() {
      cancelPendingSettle()
      mountedAt = now()
      settledAt = undefined
      pending = 0
      vault = 0
      remote = 0
      failed = 0
      abandoned = 0
    },
    tileRequested() {
      if (mountedAt === undefined) return
      cancelPendingSettle()
      pending += 1
    },
    tileSettled(kind) {
      if (mountedAt === undefined || pending === 0) return
      pending -= 1
      if (kind === 'vault') vault += 1
      else if (kind === 'remote') remote += 1
      else if (kind === 'failed') failed += 1
      else abandoned += 1
      if (pending !== 0 || settledAt !== undefined) return
      cancelPendingSettle()
      cancelSettle = schedule(() => {
        cancelSettle = undefined
        if (pending === 0 && settledAt === undefined) settledAt = now()
      }, settleMs)
    },
    snapshot() {
      const painted = vault + remote
      return {
        mountedAt,
        settledAt,
        settleMs: mountedAt !== undefined && settledAt !== undefined ? settledAt - mountedAt : undefined,
        pending,
        vault,
        remote,
        failed,
        abandoned,
        vaultShare: painted > 0 ? vault / painted : undefined,
      }
    },
  }
}

/** The production recorder. Module scope because tiles and the Library live
 *  in different components; the hook install below is the only side effect
 *  and it happens in the app entrypoint, not here. */
export const libraryPaintMetrics = createLibraryPaintMetrics()

// Aggregate only. Never retain a URL, gallery identifier or exception.
let coverCounts: Record<string, number> = {}
export const reportCoverCounts = (counts: Record<string, number>) => { coverCounts = { ...counts } }

export const installLibraryMetricsHook = (target: { __manoramaLibraryMetrics?: unknown }): void => {
  target.__manoramaLibraryMetrics = { snapshot: () => libraryPaintMetrics.snapshot(), covers: () => ({ ...coverCounts }) }
}
