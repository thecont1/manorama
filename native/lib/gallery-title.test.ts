import { describe, expect, test } from 'bun:test'
import { galleryDisplayName, humanizedSlugTitle } from './gallery-title'

describe('untitled gallery display titles (Lane E3)', () => {
  test('a real title always wins, trimmed', () => {
    expect(galleryDisplayName({ title: 'Kashmir', slug: 'kashmir' })).toBe('Kashmir')
    expect(galleryDisplayName({ title: '  Ladakh  ', slug: 'ladakh' })).toBe('Ladakh')
  })

  test('missing or blank titles humanise the slug, never show it raw', () => {
    expect(galleryDisplayName({ title: '', slug: 'inlet-opal-coral' })).toBe('Inlet Opal Coral')
    expect(galleryDisplayName({ title: '   ', slug: 'inlet_opal' })).toBe('Inlet Opal')
    expect(galleryDisplayName({ slug: 'single' })).toBe('Single')
    expect(galleryDisplayName({ title: null, slug: 'a--b__c' })).toBe('A B C')
  })

  test('a slug with no words reads as untitled', () => {
    expect(humanizedSlugTitle('---')).toBe('Untitled gallery')
    expect(humanizedSlugTitle('')).toBe('Untitled gallery')
  })
})
