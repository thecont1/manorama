import { describe, expect, test } from 'bun:test'
import { createGalleryOperationQueue } from './gallery-operations'

describe('gallery operation queue', () => {
  test('a rejection reaches its caller without blocking the next operation', async () => {
    const queue = createGalleryOperationQueue()
    const events: string[] = []
    const failed = queue.enqueue('gallery-a', async () => {
      events.push('failed')
      throw new Error('sync failed')
    })
    const next = queue.enqueue('gallery-a', async () => {
      events.push('next')
      return 'saved'
    })

    await expect(failed).rejects.toThrow('sync failed')
    await expect(next).resolves.toBe('saved')
    expect(events).toEqual(['failed', 'next'])
  })

  test('different gallery ids run independently', async () => {
    const queue = createGalleryOperationQueue()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const events: string[] = []
    const blocked = queue.enqueue('gallery-a', async () => {
      events.push('a:start')
      await gate
      events.push('a:end')
    })
    const independent = queue.enqueue('gallery-b', async () => {
      events.push('b')
      return 42
    })

    await expect(independent).resolves.toBe(42)
    expect(events).toEqual(['a:start', 'b'])
    release()
    await blocked
    expect(events).toEqual(['a:start', 'b', 'a:end'])
  })
})
