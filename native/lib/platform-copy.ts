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

/** Where a subscriber cancels, in the words of the store that bills them.
 *  Android shows BOTH paths: a subscription bought on iPhone follows the
 *  owner across devices, and the billing origin is not plumbed to either
 *  call site yet — directing an Apple-billed owner only to Google Play
 *  strands them. iOS keeps the single App Store path: subscriptions
 *  bought on Android can be managed at play.google.com, but the owner
 *  standing in the iOS app overwhelmingly billed through Apple, and the
 *  Customer Center (Settings/Paywall) routes by origin regardless. */
export const nativeSubscriptionCancelPath = (platform: string = Capacitor.getPlatform()) =>
  isAndroid(platform)
    ? 'Google Play: Play Store app › Payments & subscriptions › Subscriptions — or, if you subscribed on iPhone, the App Store: Settings › Subscriptions'
    : 'App Store: Settings › Subscriptions'

/** Whether "A folder on this device" can be offered. The folder pick-copy
 *  runs in the LocalGallery plugin, which only the iOS shell registers;
 *  Android local galleries come from the Camera Roll instead. */
export const nativeFolderImportAvailable = (platform: string = Capacitor.getPlatform()) =>
  !isAndroid(platform)

/** The sign-in provider that leads the Welcome list on this platform. */
export const nativeFirstSignInProvider = (platform: string = Capacitor.getPlatform()) =>
  isAndroid(platform) ? 'google' : 'apple'
