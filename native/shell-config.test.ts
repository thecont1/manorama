import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

describe('native platform adaptations', () => {
  test('Android resizes the WebView around the keyboard', () => {
    const manifest = readFileSync(new URL('../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8')
    expect(manifest).toContain('android:windowSoftInputMode="adjustResize"')
  })

  test('Android keeps the vault out of cloud backup, as the privacy policy promises', () => {
    // The vault root travels in both rule files — and it is read back out of
    // vault.ts so a rename cannot silently re-enable the backup. Checks are
    // structural: the exclude has to live inside each backup section, and
    // the manifest references on the application element itself.
    const vaultSource = readFileSync(new URL('./lib/vault.ts', import.meta.url), 'utf8')
    const vaultRoot = vaultSource.match(/VAULT_ROOT = '([^']+)'/)?.[1]
    expect(vaultRoot).toBeTruthy()
    const section = (xml: string, tag: string) =>
      xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? ''
    const exclude = `<exclude domain="file" path="${vaultRoot}"`
    const manifest = readFileSync(new URL('../android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8')
    const application = manifest.match(/<application[\s\S]*?>/)?.[0] ?? ''
    expect(application).toContain('android:fullBackupContent="@xml/backup_rules"')
    expect(application).toContain('android:dataExtractionRules="@xml/data_extraction_rules"')
    const legacy = readFileSync(new URL('../android/app/src/main/res/xml/backup_rules.xml', import.meta.url), 'utf8')
    expect(section(legacy, 'full-backup-content')).toContain(exclude)
    const extraction = readFileSync(new URL('../android/app/src/main/res/xml/data_extraction_rules.xml', import.meta.url), 'utf8')
    expect(section(extraction, 'cloud-backup')).toContain(exclude)
    expect(section(extraction, 'device-transfer')).toContain(exclude)
  })

  test('the Library and editor have explicit Light grounds', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    for (const selector of ['.native-list-shell', '.native-editor']) {
      expect(css).toContain(`html.light body.manorama-native ${selector}`)
    }
  })

  test('Android system bars keep a dark canvas with light glyphs', () => {
    const styles = readFileSync(new URL('../android/app/src/main/res/values/styles.xml', import.meta.url), 'utf8')
    for (const item of ['android:statusBarColor', 'android:navigationBarColor']) {
      expect(styles).toContain(`${item}">@color/colorPrimaryDark`)
    }
    expect(styles).toContain('android:windowLightStatusBar">false')
    expect(styles).toContain('android:windowLightNavigationBar">false')
    const main = readFileSync(new URL('./main.tsx', import.meta.url), 'utf8')
    // A4: the runtime setBackgroundColor call is gone — with overlaysWebView
    // the page paints the strip itself (body ground = splash = config =
    // #0a0a0a), and Android 15+ ignores the call under enforced edge-to-edge.
    // The pre-15 band colour lives in styles.xml/config above; glyph colour
    // is setStyle's job and stays theme-driven.
    expect(main).not.toContain('StatusBar.setBackgroundColor')
    expect(main).toContain('StatusBar.setOverlaysWebView({ overlay: true })')
  })

  test('compact Library covers outrank the rail cell sizing rule', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    const start = css.indexOf('.native-library-layout .native-gallery-list .lib-card .native-library-cover')
    expect(start).toBeGreaterThan(-1)
    const rule = css.slice(start, css.indexOf('}', start))
    expect(rule).toContain('width: 100%')
    expect(rule).toContain('height: auto')
  })

  test('the phone Library grid is three-column masonry while wider breakpoints stay in charge', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    const twoUp = css.indexOf('@container native-galleries (min-width: 380px)')
    const threeUp = css.indexOf('@container native-galleries (min-width: 760px)')
    const phoneStart = css.indexOf('@container native-galleries (max-width: 560px)')
    expect(twoUp).toBeGreaterThan(-1)
    expect(threeUp).toBeGreaterThan(-1)
    expect(phoneStart).toBeGreaterThan(twoUp)
    expect(phoneStart).toBeGreaterThan(threeUp)
    const phoneEnd = css.indexOf('@media (min-width: 760px)', phoneStart)
    const phone = css.slice(phoneStart, phoneEnd)
    expect(phone).toContain('repeat(var(--native-library-cols, 3), minmax(0, 1fr))')
    expect(phone).toContain('column-gap: 2px')
    expect(phone).toContain("data-masonry='on'")
    expect(phone).toContain('grid-auto-rows: 4px')
    expect(phone).toContain('align-items: start')
    expect(phone).toContain('max-height: none')
    // CSS multi-column packing is forbidden: its column-first order is not
    // feed order. The hook owns explicit grid-row/grid-column writes instead.
    expect(phone).not.toMatch(/[^-]columns\s*:/)
  })

  test('the phone tile menu is plated, sibling chrome and pinned strips cap at three', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    const phoneStart = css.indexOf('@container native-galleries (max-width: 560px)')
    const phoneEnd = css.indexOf('@media (min-width: 760px)', phoneStart)
    const phone = css.slice(phoneStart, phoneEnd)
    expect(phone).toContain('bottom: calc(100% + 2px)')
    expect(phone).toContain('background: rgba(10, 10, 10, .88)')
    expect(phone).toContain('z-index: 2')
    expect(phone).toContain(".native-pinned-list:not([data-show-all='true']) > li:nth-of-type(n+4)")
    expect(phone).toContain('min-height: 44px')
    expect(phone).toContain('text-overflow: ellipsis')
    expect(phone).toContain('white-space: nowrap')
  })

  test('the native body ground behind welcome/library matches the splash ground', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    expect(css).toContain('body.manorama-native:has(.native-list-shell) { background: var(--m-ground); }')
    expect(css).not.toContain('background: #111312')
    const config = readFileSync(new URL('../capacitor.config.ts', import.meta.url), 'utf8')
    expect(config).toContain("backgroundColor: '#0a0a0a'")
  })

  test('the Welcome logo anchors its domain suffix to the mark, not the viewport', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    const rule = css.match(/\.native-welcome-logo \{[^}]*\}/)?.[0] ?? ''
    expect(rule).toContain('position: relative')
    expect(rule).toContain('display: inline-flex')
    expect(rule).toContain('justify-self: start')
  })

  test('status-bar content follows the owner theme', () => {
    const main = readFileSync(new URL('./main.tsx', import.meta.url), 'utf8')
    // Capacitor names the background: Dark = light glyphs; Light = dark glyphs.
    expect(main).toContain("theme === 'light' ? Style.Light : Style.Dark")
    expect(main).toContain('void configureNativeChrome(ownerTheme)')
  })
})
