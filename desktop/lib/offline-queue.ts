/** One renderer-side ordering point for every production offline-Library
 *  state transition. Native compare-and-swap remains authoritative; this
 *  queue prevents ordinary sign-in, sign-out, unlock and password-management
 *  interleavings from becoming avoidable stale-revision failures or applying
 *  in the opposite order from the user's actions. */
let tail: Promise<void> = Promise.resolve()

export const enqueueOfflineLibraryWork = <T>(work: () => Promise<T>): Promise<T> => {
  const run = tail.then(work)
  tail = run.then(() => undefined, () => undefined)
  return run
}
