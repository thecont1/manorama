import { expect, test } from 'bun:test'
import { tryCameraRoll } from './ExploreVisionary'

test('only an opted-in, still-current, usable personal event starts the month', async () => {
  let confirmations = 0
  const confirm = async () => { confirmations++; return 'deadline' }
  const scan = async () => ({ clusters: [{ itemIds: ['photo'] }] })
  const pick = async () => ({ label: 'Personal' })
  const current = () => true
  const denied = async (): Promise<never> => { throw new Error('denied') }
  expect(await tryCameraRoll({ pick: async () => null, scan: denied }, confirm, current)).toBeNull()
  await expect(tryCameraRoll({ pick: denied, scan }, confirm, current)).rejects.toThrow('denied')
  await expect(tryCameraRoll({ pick, scan: denied }, confirm, current)).rejects.toThrow('denied')
  expect(await tryCameraRoll({ pick, scan: async () => ({ clusters: [] }) }, confirm, current)).toBe('empty')
  let live = true
  expect(await tryCameraRoll({ pick, scan: async () => { live = false; return scan() } }, confirm, () => live)).toBeNull()
  expect(confirmations).toBe(0)
  expect(await tryCameraRoll({ pick, scan }, confirm, current)).toBe('deadline')
  expect(confirmations).toBe(1)
})
