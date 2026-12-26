import { expect, test } from 'bun:test'
import { isRefreshCommand } from './refresh-command'

const press = (key: string, held: Partial<Record<'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey', boolean>> = {}) =>
  isRefreshCommand({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...held })

test('each platform refreshes with its own keys', () => {
  expect(press('r', { metaKey: true })).toBe(true)
  expect(press('R', { ctrlKey: true })).toBe(true)
  expect(press('F5')).toBe(true)
})

test('plain typing and the hard reload are left alone', () => {
  expect(press('r')).toBe(false)
  expect(press('r', { ctrlKey: true, shiftKey: true })).toBe(false)
  expect(press('r', { ctrlKey: true, metaKey: true })).toBe(false)
  expect(press('F5', { ctrlKey: true })).toBe(false)
})
