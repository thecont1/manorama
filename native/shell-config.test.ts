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
    // The secure store's entries are sealed by a Keystore that never leaves
    // the phone; a restored copy could only fail to open.
    expect(legacy).toContain('path="WSSecureStorageSharedPreferences.xml"')
    expect(extraction.match(/path="WSSecureStorageSharedPreferences\.xml"/g)).toHaveLength(2)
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

  test('a measured wall hangs covers at their own proportions with titles in the picture', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    const start = css.indexOf('.native-library-layout .native-library-grid[data-wall] {')
    const end = css.indexOf('@media (max-width: 759px)', start)
    expect(start).toBeGreaterThan(-1)
    // Every pane width hangs the wall: it is not inside the phone query.
    expect(css.slice(start - 120, start)).not.toContain('@container native-galleries')
    const wall = css.slice(start, end)
    expect(wall).toContain('height: var(--wall-height)')
    expect(wall).toContain('inset-inline-start: var(--wall-x)')
    expect(wall).toContain('inset-block-start: var(--wall-y)')
    expect(wall).toContain('width: var(--wall-w)')
    expect(wall).toContain('height: var(--wall-h)')
    expect(wall).toContain('outline: 2px solid var(--m-ground)')
    // Nothing in the wall may crop, stretch or round a photograph.
    expect(wall).not.toContain('object-fit')
    expect(wall).not.toContain('border-radius: 1')
    expect(wall).not.toContain('gradient')
    // The title is written on the cover; the actions target stays 44px.
    expect(wall).toMatch(/\.native-tile-label \{[^}]*position: absolute;[^}]*pointer-events: none/)
    expect(wall).toMatch(/\.lib-card-menu \{[^}]*width: 44px;[^}]*height: 44px/)
    expect(wall).toContain('outline: 2px solid var(--m-focus)')
    expect(wall).not.toContain('--wall-band')
  })

  test('an unmeasured list and Local galleries keep equal rows while wider breakpoints stay in charge', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    const twoUp = css.indexOf('@container native-galleries (min-width: 380px)')
    const threeUp = css.indexOf('@container native-galleries (min-width: 760px)')
    const phoneStart = css.indexOf('@container native-galleries (max-width: 560px)')
    expect(twoUp).toBeGreaterThan(-1)
    expect(threeUp).toBeGreaterThan(-1)
    expect(css.slice(threeUp, phoneStart)).toContain('repeat(auto-fill, minmax(240px, 1fr))')
    expect(phoneStart).toBeGreaterThan(twoUp)
    expect(phoneStart).toBeGreaterThan(threeUp)
    const phoneEnd = css.indexOf('@media (min-width: 760px)', phoneStart)
    const phone = css.slice(phoneStart, phoneEnd)
    expect(phone).toContain('repeat(2, minmax(0, 1fr))')
    expect(phone).toContain('gap: 2px')
    expect(phone).toContain('grid-auto-flow: row')
    expect(phone).toContain('aspect-ratio: 1')
    expect(phone).not.toContain('grid-auto-rows: 4px')
    expect(phone).not.toContain('data-masonry')
    expect(phone).not.toMatch(/[^-]columns\s*:/)
  })

  test('phone actions share the label band and pinned strips cap at three', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    const phoneStart = css.indexOf('@container native-galleries (max-width: 560px)')
    const phoneEnd = css.indexOf('@media (min-width: 760px)', phoneStart)
    const phone = css.slice(phoneStart, phoneEnd)
    expect(phone).not.toContain('bottom: calc(100% + 2px)')
    expect(phone).toContain('height: var(--wall-band)')
    expect(phone).toContain('width: 44px')
    expect(phone).toContain(".native-pinned-list:not([data-show-all='true']) > li:nth-of-type(n+4)")
    expect(phone).toContain('min-height: 44px')
    expect(phone).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))')
  })

  test('the native body ground behind welcome/library matches the splash ground', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    expect(css).toContain('body.manorama-native:has(.native-list-shell) { background: var(--m-ground); }')
    expect(css).not.toContain('background: #111312')
    const config = readFileSync(new URL('../capacitor.config.ts', import.meta.url), 'utf8')
    expect(config).toContain("backgroundColor: '#0a0a0a'")
  })

  test('the Welcome wordmark is centred and keeps its intrinsic proportions', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
    expect(css).toMatch(/\.native-welcome-focal \{[^}]*justify-items: center/)
    expect(css).toMatch(/\.native-welcome-logo img \{[^}]*height: auto/)
  })

  test('status-bar content follows the owner theme, unless a gallery stands in front of it', () => {
    const main = readFileSync(new URL('./main.tsx', import.meta.url), 'utf8')
    const bar = readFileSync(new URL('./lib/status-bar.ts', import.meta.url), 'utf8')
    // Capacitor names the background: Dark = light glyphs; Light = dark glyphs.
    expect(bar).toContain("ground === 'light' ? Style.Light : Style.Dark")
    expect(main).toContain('statusBarGround.theme(theme)')
    expect(main).toContain('void configureNativeChrome(ownerTheme)')
  })
})
