import { expect, test } from 'bun:test'
import { enqueueOfflineLibraryWork } from './offline-queue'

test('offline Library work runs in call order even when earlier work stays pending', async () => {
  const events: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const first = enqueueOfflineLibraryWork(async () => {
    events.push('first-start')
    await gate
    events.push('first-end')
    return 'first'
  })
  const second = enqueueOfflineLibraryWork(async () => {
    events.push('second')
    return 'second'
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(events).toEqual(['first-start'])
  release()
  await expect(first).resolves.toBe('first')
  await expect(second).resolves.toBe('second')
  expect(events).toEqual(['first-start', 'first-end', 'second'])
})

test('a rejected transition does not poison the offline Library queue', async () => {
  await expect(enqueueOfflineLibraryWork(async () => { throw Error('failed') })).rejects.toThrow('failed')
  await expect(enqueueOfflineLibraryWork(async () => 'next')).resolves.toBe('next')
})
