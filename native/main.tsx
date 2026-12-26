import { useEffect, useMemo, useState } from 'hono/jsx'
import { render } from 'hono/jsx/dom'
import { SplashScreen } from '@capacitor/splash-screen'
import { StatusBar, Style } from '@capacitor/status-bar'
import GalleryList from './islands/GalleryList'
import { productionVault } from './lib/vault'
import { applyVaultCap, loadVaultCapPreference } from './lib/vault-settings'
import { RevenueCatBilling, type BillingState } from './lib/billing'
import { authErrorMessage, beginProviderSignIn, getSessionAppUserId, installNativeAuth, type AuthProvider, type NativeGallerySelection } from './lib/session'
import { applyTheme, readStoredTheme, storeTheme, type Theme } from '../app/lib/owner-theme'
import { configureEncryptedDisplayKeyStore } from '../app/lib/encrypted-display'
import { nativeGalleryKeyStore } from './lib/gallery-key-store'
import { installNativeKeyVault } from './lib/key-sync'
import { installLibraryMetricsHook } from './lib/library-metrics'
import { initGlassBend } from './lib/glass-bend'
import './styles.css'
import '../app/styles/canvas.css'

configureEncryptedDisplayKeyStore(nativeGalleryKeyStore)
installLibraryMetricsHook(window as unknown as { __manoramaLibraryMetrics?: unknown })

const root = document.getElementById('app')
if (!root) throw new Error('Native app root is missing')
// body.manorama-native is a static class in index.html — the marker must be
// present before first paint, not after module evaluation.

const apiBase = import.meta.env.VITE_API_BASE || 'https://manorama.xyz'
// The owner's key vault reaches the account API with this device's session
// and keeps its key in the secure store, beside the gallery keys.
installNativeKeyVault(apiBase)

// Tier-A bend is a no-op off Android — the module gates itself on UA,
// feDisplacementMap support and a single-segment viewport before the
// data-android-glass marker ever lands.
initGlassBend()

function NativeApp() {
  const [authError, setAuthError] = useState<string | null>(null)
  const [linkConflict, setLinkConflict] = useState<string | null>(null)
  const [deepLinkSelection, setDeepLinkSelection] = useState<NativeGallerySelection | null>(null)
  const [billingState, setBillingState] = useState<BillingState | undefined>(undefined)
  const [ownerTheme, setOwnerTheme] = useState<Theme>(() => readStoredTheme(typeof localStorage === 'undefined' ? null : localStorage))
  useEffect(() => {
    applyTheme(ownerTheme, document.documentElement)
    storeTheme(localStorage, ownerTheme)
    void configureNativeChrome(ownerTheme)
  }, [ownerTheme])
  const billing = useMemo(() => new RevenueCatBilling(undefined, setBillingState), [])
  const configureRevenueCat = async () => {
    const apiKey = import.meta.env.VITE_REVENUECAT_API_KEY?.trim()
    const appUserId = await getSessionAppUserId()
    if (!apiKey || !appUserId) return
    await billing.configure({ apiKey, appUserId })
  }
  const signIn = (provider: AuthProvider) => {
    setAuthError(null)
    void beginProviderSignIn(provider, apiBase).catch((reason) => setAuthError(authErrorMessage(reason)))
  }
  useEffect(() => {
    let cleanup: (() => Promise<void>) | undefined
    let active = true
    void installNativeAuth(apiBase, setAuthError, setDeepLinkSelection, setLinkConflict)
      .then((removeListener) => {
        cleanup = removeListener
        if (active) return configureRevenueCat()
        return undefined
      })
      .catch((reason) => setAuthError(authErrorMessage(reason)))
    return () => {
      active = false
      void cleanup?.()
    }
  }, [billing])
  return <GalleryList apiBase={apiBase} billing={billing} billingState={billingState} ownerTheme={ownerTheme} onOwnerThemeChange={setOwnerTheme} authError={authError} linkConflict={linkConflict} onClearLinkConflict={() => setLinkConflict(null)} deepLinkSelection={deepLinkSelection} onSignIn={signIn} />
}

// Apply the device choice before any thumbnail or offline cache can write.
void loadVaultCapPreference()
  .then(preference => applyVaultCap(productionVault, preference))
  .catch(() => { /* An unreadable preference leaves the device default intact. */ })
  .then(() => render(<NativeApp />, root))

const configureNativeChrome = async (theme: Theme) => {
  try {
    // Overlay, not inset: the page owns the status-bar strip and paints its own
    // safe-area padding, so no native background band can show above a surface.
    // No setBackgroundColor call (A4): with overlay on it is never visible, and
    // Android 15+ enforces edge-to-edge and ignores it outright — a dead call
    // that only pretended to theme the bar. Glyph colour is setStyle's job.
    await StatusBar.setOverlaysWebView({ overlay: true })
    // Capacitor names the background, not the glyphs: Dark gives light content
    // on our dark canvas; Light gives dark content on the light owner theme.
    await StatusBar.setStyle({ style: theme === 'light' ? Style.Light : Style.Dark })
  } catch {
    // Capacitor plugins are no-ops in the browser preview.
  }
  try {
    await SplashScreen.hide()
  } catch {
    // Capacitor plugins are no-ops in the browser preview.
  }
}
