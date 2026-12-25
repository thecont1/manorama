import { GALLERY_READ_ONLY_MESSAGE } from '../../packages/core/account'

export type GalleryPolicyCode = 'GALLERY_READ_ONLY' | 'MANIFEST_TOO_LARGE' | 'CAMERA_ROLL_REQUIRED' | 'DEVICE_GALLERY_CONFLICT'

export class GalleryPolicyError extends Error {
  constructor(public readonly code: GalleryPolicyCode, message: string) { super(message); this.name = 'GalleryPolicyError' }
}

export const CAMERA_ROLL_REQUIRED_MESSAGE = 'Camera Roll requires Visionary after your one-month free trial.'
export const cameraRollRequiredError = () => new GalleryPolicyError('CAMERA_ROLL_REQUIRED', CAMERA_ROLL_REQUIRED_MESSAGE)

/** Read-only is account state, never a caller-supplied editing permission. */
export const assertGalleryEditable = (gallery: { readOnly?: boolean }): void => {
  if (gallery.readOnly) throw new GalleryPolicyError('GALLERY_READ_ONLY', GALLERY_READ_ONLY_MESSAGE)
}
