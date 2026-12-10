import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'in.thecontrarian.manorama',
  appName: 'Manorama',
  webDir: 'native/dist',
  backgroundColor: '#0a0a0a',
  ios: {
    contentInset: 'never',
    scrollEnabled: true,
  },
  android: {
    allowMixedContent: false,
    backgroundColor: '#0a0a0a',
  },
  plugins: {
    StatusBar: {
      // The WebView paints under the status bar. With `overlaysWebView: false`
      // the native root background — `backgroundColor` above — showed through
      // as a band above every surface. Overlaying hands the whole screen to
      // the page, which already carries `env(safe-area-inset-top)` as body
      // padding and so keeps its content clear of the notch. The page body
      // paints var(--m-ground) (#0a0a0a dark) behind the welcome/library
      // surfaces, matching this backgroundColor and the splash exactly (A4).
      overlaysWebView: true,
      style: 'DARK',
      backgroundColor: '#0a0a0a',
    },
    SplashScreen: {
      launchAutoHide: true,
      launchShowDuration: 350,
      backgroundColor: '#0a0a0a',
      showSpinner: false,
      splashFullScreen: false,
      splashImmersive: false,
    },
  },
};

export default config;
