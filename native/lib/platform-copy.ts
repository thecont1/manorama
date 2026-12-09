import { Capacitor } from '@capacitor/core'

/**
 * Store- and sign-in copy that must name the platform the owner is actually
 * standing on. On Android the App Store, Apple's EULA and "Settings ›
 * Subscriptions" are simply wrong instructions; on iOS Google Play would be.
 * Every other platform (web, desktop shells) keeps the Apple wording, which
 * is the long-standing default the existing tests pin.
 */

const isAndroid = (platform: string) => platform === 'android'

/** The store name as it reads after "in" or "billed by": "in Google Play",
 *  "billed by the App Store". */
export const nativeStoreLabel = (platform: string = Capacitor.getPlatform()) =>
  isAndroid(platform) ? 'Google Play' : 'the App Store'

export const nativeStorePriceLabel = (platform: string = Capacitor.getPlatform()) =>
  `See price in ${nativeStoreLabel(platform)}`

/** The EULA the store itself publishes: Apple's standard EULA on iOS,
 *  Google Play's terms on Android. */
export const nativeTermsUrl = (platform: string = Capacitor.getPlatform()) =>
  isAndroid(platform)
    ? 'https://play.google.com/intl/ALL_us/about/play-terms/'
    : 'https://www.apple.com/legal/internet-services/itunes/dev/stdeula/'

/** Where a subscriber cancels, in the words of the store that bills them. */
export const nativeSubscriptionCancelPath = (platform: string = Capacitor.getPlatform()) =>
  isAndroid(platform)
    ? 'Google Play: Play Store app › Payments & subscriptions › Subscriptions'
    : 'App Store: Settings › Subscriptions'

/** The sign-in provider that leads the Welcome list on this platform. */
export const nativeFirstSignInProvider = (platform: string = Capacitor.getPlatform()) =>
  isAndroid(platform) ? 'google' : 'apple'
