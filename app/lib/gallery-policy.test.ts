import { describe, expect, test } from 'bun:test'
import { galleryLimitMessage, GALLERY_READ_ONLY_MESSAGE } from '../../packages/core/account'
import {
  assertGalleryEditable,
  cameraRollRequiredError,
  CAMERA_ROLL_REQUIRED_MESSAGE,
  GalleryPolicyError,
  galleryLimitError,
} from './gallery-policy'

describe('gallery edit policy', () => {
  test('writable and legacy galleries remain editable', () => {
    expect(() => assertGalleryEditable({ readOnly: false })).not.toThrow()
    expect(() => assertGalleryEditable({})).not.toThrow()
  })

  test('read-only galleries fail with the typed policy error without changing the record', () => {
    const gallery = { readOnly: true }
    try {
      assertGalleryEditable(gallery)
      throw new Error('expected a GalleryPolicyError')
    } catch (error) {
      expect(error).toBeInstanceOf(GalleryPolicyError)
      expect(error).toMatchObject({ name: 'GalleryPolicyError', code: 'GALLERY_READ_ONLY', message: GALLERY_READ_ONLY_MESSAGE })
    }
    expect(gallery).toEqual({ readOnly: true })
  })

  test('both tier limits preserve their public code and tier-specific copy', () => {
    for (const tier of ['free', 'pro'] as const) {
      const error = galleryLimitError(tier)
      expect(error).toBeInstanceOf(GalleryPolicyError)
      expect(error).toMatchObject({ name: 'GalleryPolicyError', code: 'GALLERY_LIMIT', message: galleryLimitMessage(tier) })
    }
  })

  test('the Camera Roll gate has a distinct actionable refusal', () => {
    const error = cameraRollRequiredError()
    expect(error).toBeInstanceOf(GalleryPolicyError)
    expect(error).toMatchObject({ name: 'GalleryPolicyError', code: 'CAMERA_ROLL_REQUIRED', message: CAMERA_ROLL_REQUIRED_MESSAGE })
    expect(error.message).toContain('Visionary')
    expect(error.message).toContain('one-month')
  })
})
