import { describe, expect, test } from 'bun:test'
import {
  nativeFirstSignInProvider,
  nativeFolderImportAvailable,
  nativeStoreLabel,
  nativeStorePriceLabel,
  nativeSubscriptionCancelPath,
  nativeTermsUrl,
} from './platform-copy'

describe('native platform copy (Android parity C1/C4)', () => {
  test('Android names Google Play everywhere the App Store was hardcoded', () => {
    expect(nativeStoreLabel('android')).toBe('Google Play')
    expect(nativeStorePriceLabel('android')).toBe('See price in Google Play')
    expect(nativeTermsUrl('android')).toBe('https://play.google.com/intl/ALL_us/about/play-terms/')
    // Both store paths: a subscription bought on iPhone follows the owner
    // to Android, and billing origin is not plumbed to the call sites —
    // Google Play alone would strand Apple-billed owners.
    expect(nativeSubscriptionCancelPath('android')).toBe(
      'Google Play: Play Store app › Payments & subscriptions › Subscriptions — or, if you subscribed on iPhone, the App Store: Settings › Subscriptions',
    )
    expect(nativeFirstSignInProvider('android')).toBe('google')
    expect(nativeFolderImportAvailable('android')).toBe(false)
  })

  test('iOS and every other platform keep the Apple wording', () => {
    for (const platform of ['ios', 'web', 'macos']) {
      expect(nativeStoreLabel(platform)).toBe('the App Store')
      expect(nativeStorePriceLabel(platform)).toBe('See price in the App Store')
      expect(nativeTermsUrl(platform)).toBe(
        'https://www.apple.com/legal/internet-services/itunes/dev/stdeula/',
      )
      expect(nativeSubscriptionCancelPath(platform)).toBe('App Store: Settings › Subscriptions')
      expect(nativeFirstSignInProvider(platform)).toBe('apple')
      expect(nativeFolderImportAvailable(platform)).toBe(true)
    }
  })
})
