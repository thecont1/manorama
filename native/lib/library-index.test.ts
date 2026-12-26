import { expect, test } from 'bun:test'
import { restoreCards, saveCards, type LibraryCards } from './library-index'
import type { LibraryVault } from './library-record'

const card = (slug: string) => ({ slug, galleryId: slug, title: slug, pin: undefined,
  image: { id: slug, width: 1, height: 1, libraryOnly: 'x', encryptedCover: false, filename: '', alt: '', src: '' } })
const list = (slug: string) => [card(slug)] as unknown as LibraryCards

const memory = () => {
  let held: Uint8Array | undefined
  let clear = 0
  const waits: Promise<void>[] = []
  const vault = {
    epoch: () => ({ clear, mutation: 0 }),
    read: async () => { const found = held?.slice(); await waits.shift(); return found },
    write: async (_scope: unknown, _entry: unknown, bytes: Uint8Array, guard: { since: { clear: number } }) => {
      if (guard.since.clear !== clear) throw new Error('stale')
      held = bytes.slice()
    },
  } as unknown as LibraryVault
  return { vault, waits, purge: () => { clear += 1; held = undefined } }
}

test('a slow earlier list never lands on top of a later one', async () => {
  const { vault, waits } = memory()
  let release = () => {}
  waits.push(new Promise((resolve) => { release = resolve }))
  const first = saveCards(vault, 'owner', 'visit', list('old'))
  const second = saveCards(vault, 'owner', 'visit', list('new'))
  await new Promise((resolve) => setTimeout(resolve, 5))
  release()
  await Promise.all([first, second])
  expect((await restoreCards(vault, 'owner', 'visit')).map((entry) => entry.slug)).toEqual(['new'])
})

test('a save still queued when the Vault is purged is refused, and the next one is not', async () => {
  const { vault, waits, purge } = memory()
  let release = () => {}
  waits.push(new Promise((resolve) => { release = resolve }))
  const first = saveCards(vault, 'owner', 'visit', list('one')).catch(() => 'refused')
  const second = saveCards(vault, 'owner', 'visit', list('two')).catch(() => 'refused')
  await new Promise((resolve) => setTimeout(resolve, 5))
  purge()
  release()
  expect(await Promise.all([first, second])).toEqual(['refused', 'refused'])
  expect(await restoreCards(vault, 'owner', 'visit')).toEqual([])
  await saveCards(vault, 'owner', 'visit', list('three'))
  expect(await restoreCards(vault, 'owner', 'visit')).toHaveLength(1)
})
