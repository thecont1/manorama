import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

// A plugin can start from a manifest provider before the first WebView
// render. Checking only the JavaScript bundle would miss that regression.
const read = (path: string) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
const sdk = /admob|googlemobileads|google-mobile-ads|google-user-messaging-platform|com\.google\.android\.gms[.:]ads|play-services-ads|ca-app-pub-|SKAdNetwork|GADApplicationIdentifier|GADIsAdManagerApp/i

describe('no advertising SDK in mobile distribution', () => {
  for (const path of [
    'package.json', 'package-lock.json', 'bun.lock',
    'android/capacitor.settings.gradle', 'android/app/capacitor.build.gradle',
    'android/app/build.gradle', 'android/app/src/main/AndroidManifest.xml',
    '.github/workflows/android-release.yml',
    'ios/App/CapApp-SPM/Package.swift', 'ios/App/CapApp-SPM/Package.resolved',
    'ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved',
    'ios/App/App/Info.plist', 'ios/App/App/PrivacyInfo.xcprivacy',
  ]) {
    test(path, () => {
      expect(read(path).match(sdk)?.[0]).toBeUndefined()
    })
  }

  test('the Library has no advertising bridge to initialise or retire', () => {
    const library = read('native/islands/GalleryList.tsx')
    expect(library).not.toMatch(/createAccountAdAdapter|accountAdAdapter|VITE_ADMOB_ACCOUNT_UNIT/)
  })

  test('billing is not an attribution integration', () => {
    expect(read('native/lib/billing.ts')).not.toMatch(/collectDeviceIdentifiers|setAdjustID|setAppsflyerID/)
    expect(read('android/app/src/main/AndroidManifest.xml')).not.toMatch(/permission\.(AD_ID|ACCESS_ADSERVICES_)/)
  })
})
