import { expect, test } from 'bun:test'
import { isRefreshCommand } from './refresh-command'

const press = (key: string, held: Partial<Record<'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey', boolean>> = {}, code = '') =>
  isRefreshCommand({ key, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...held })

test('each platform refreshes with its own keys', () => {
  expect(press('r', { metaKey: true })).toBe(true)
  expect(press('R', { ctrlKey: true })).toBe(true)
  expect(press('F5')).toBe(true)
})

test('a keyboard without Latin letters refreshes from the same key; Dvorak keeps its own', () => {
  expect(press('к', { metaKey: true }, 'KeyR')).toBe(true)
  expect(press('к', { metaKey: true }, 'KeyK')).toBe(false)
  // Dvorak types P where QWERTY has R: that is Print, not Refresh.
  expect(press('p', { ctrlKey: true }, 'KeyR')).toBe(false)
  expect(press('r', { ctrlKey: true }, 'KeyO')).toBe(true)
})

test('plain typing and the hard reload are left alone', () => {
  expect(press('r')).toBe(false)
  expect(press('r', { ctrlKey: true, shiftKey: true })).toBe(false)
  expect(press('r', { ctrlKey: true, metaKey: true })).toBe(false)
  expect(press('F5', { ctrlKey: true })).toBe(false)
})
