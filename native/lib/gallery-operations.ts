export type GalleryOperationQueue = {
  enqueue<T>(galleryId: string, operation: () => Promise<T>): Promise<T>
}

/** Serializes one gallery's remote and local mutations without blocking other
 *  galleries. The stored tail always resolves, so a failed operation rejects
 *  its own caller but cannot poison the work queued behind it. */
export const createGalleryOperationQueue = (): GalleryOperationQueue => {
  const tails = new Map<string, Promise<void>>()
  return {
    enqueue<T>(galleryId: string, operation: () => Promise<T>): Promise<T> {
      const previous = tails.get(galleryId) ?? Promise.resolve()
      const run = previous.then(operation)
      const tail = run.then(() => undefined, () => undefined)
      tails.set(galleryId, tail)
      void tail.then(() => {
        if (tails.get(galleryId) === tail) tails.delete(galleryId)
      })
      return run
    },
  }
}

export const galleryOperations = createGalleryOperationQueue()
