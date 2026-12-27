import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const requireEnv = join(repoRoot, 'scripts', 'require-env.sh')
const androidWorkflow = readFileSync(join(repoRoot, '.github', 'workflows', 'android-release.yml'), 'utf8')
const desktopWorkflow = readFileSync(join(repoRoot, '.github', 'workflows', 'desktop-release.yml'), 'utf8')

// The spawned script gets a fully replaced environment — nothing ambient
// can leak a variable the test did not set.
const runRequireEnv = (names: string[], vars: Record<string, string>) => {
  const result = spawnSync(requireEnv, names, {
    env: { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', ...vars },
    encoding: 'utf8',
  })
  return { output: `${result.stdout ?? ''}${result.stderr ?? ''}`, exitCode: result.status ?? -1 }
}

describe('scripts/require-env.sh', () => {
  test('every required variable set exits 0 and never prints a value', async () => {
    const { output, exitCode } = runRequireEnv(
      ['APPLE_CERTIFICATE', 'APPLE_ID', 'APPLE_TEAM_ID'],
      {
        APPLE_CERTIFICATE: 'cert-p12-bytes-abc123',
        APPLE_ID: 'owner@example.com',
        APPLE_TEAM_ID: 'TEAM123456',
      },
    )
    expect(exitCode).toBe(0)
    expect(output).toMatch(/APPLE_CERTIFICATE\s+set \(21 characters\)/)
    expect(output).toMatch(/APPLE_ID\s+set \(17 characters\)/)
    expect(output).toMatch(/APPLE_TEAM_ID\s+set \(10 characters\)/)
    expect(output).not.toContain('cert-p12-bytes-abc123')
    expect(output).not.toContain('owner@example.com')
    expect(output).not.toContain('TEAM123456')
    expect(output).not.toContain('::error::')
  })

  test('one missing variable exits 1 and names it in ::error::', async () => {
    const { output, exitCode } = runRequireEnv(
      ['ANDROID_KEY_ALIAS', 'ANDROID_KEYSTORE_BASE64'],
      {
        ANDROID_KEY_ALIAS: 'upload',
        ANDROID_KEYSTORE_BASE64: '',
      },
    )
    expect(exitCode).toBe(1)
    expect(output).toMatch(/ANDROID_KEY_ALIAS\s+set \(6 characters\)/)
    expect(output).toMatch(/ANDROID_KEYSTORE_BASE64\s+MISSING/)
    expect(output).toContain('::error::ANDROID_KEYSTORE_BASE64 is not set for this repository')
    expect(output).toContain('Settings -> Secrets and variables -> Actions')
    expect(output).not.toContain('::error::ANDROID_KEY_ALIAS')
  })

  test('several missing variables are all named', async () => {
    const { output, exitCode } = runRequireEnv(
      [
        'ANDROID_KEYSTORE_BASE64',
        'ANDROID_KEYSTORE_PASSWORD',
        'ANDROID_KEY_ALIAS',
        'ANDROID_KEY_PASSWORD',
        'CLOUDFLARE_API_TOKEN',
        'CLOUDFLARE_ACCOUNT_ID',
      ],
      {
        CLOUDFLARE_ACCOUNT_ID: 'acct-1',
        CLOUDFLARE_API_TOKEN: 'cf-token-value',
      },
    )
    expect(exitCode).toBe(1)
    for (const name of ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD']) {
      expect(output).toMatch(new RegExp(`${name}\\s+MISSING`))
      expect(output).toContain(`::error::${name} is not set`)
    }
    expect(output).toMatch(/CLOUDFLARE_ACCOUNT_ID\s+set \(6 characters\)/)
    expect(output).toMatch(/CLOUDFLARE_API_TOKEN\s+set \(14 characters\)/)
    expect(output).not.toContain('cf-token-value')
  })

  test('an empty string counts as missing', async () => {
    const { output, exitCode } = runRequireEnv(['APPLE_TEAM_ID'], { APPLE_TEAM_ID: '' })
    expect(exitCode).toBe(1)
    expect(output).toMatch(/APPLE_TEAM_ID\s+MISSING/)
    expect(output).toContain('::error::APPLE_TEAM_ID is not set')
  })
})

describe('release workflow credential gates', () => {
  test('android-release.yml fails closed instead of warn-and-skip', () => {
    expect(androidWorkflow).toContain('scripts/require-env.sh')
    expect(androidWorkflow).toContain('ANDROID_KEYSTORE_BASE64')
    expect(androidWorkflow).toContain('CLOUDFLARE_ACCOUNT_ID')
    // The helper is fetched from the workflow's own commit — a manual
    // dispatch against an old tag must not depend on the tag carrying it.
    expect(androidWorkflow).toContain('github.workflow_sha')
    // No ready output, no step gate, no warning-based skip path survives.
    expect(androidWorkflow).not.toContain('outputs.ready')
    expect(androidWorkflow).not.toContain('steps.keys')
    expect(androidWorkflow).not.toContain('::warning')
    expect(androidWorkflow).not.toContain('ready=')
  })

  test('desktop-release.yml notarizes unconditionally and validates the staple', () => {
    expect(desktopWorkflow).toContain('scripts/require-env.sh')
    // Same old-tag hazard as Android: the helper resolves from the
    // workflow's commit, not the checked-out tag.
    expect(desktopWorkflow).toContain('github.workflow_sha')
    // The default five-minute keychain auto-lock is shorter than the
    // RevenueCat-era compile; without an explicit timeout, codesign waits
    // forever for a password prompt CI cannot show.
    expect(desktopWorkflow).toContain('security set-keychain-settings -t 7200 -u build.keychain')
    expect(desktopWorkflow).toContain('xcrun stapler validate')
    // The notarytool submit must not sit inside an `if [ -n … ]` credential
    // guard — walk back from the submit line to its `run: |` block.
    const lines = desktopWorkflow.split('\n')
    const submitIndex = lines.findIndex((line) => line.includes('xcrun notarytool submit'))
    expect(submitIndex).toBeGreaterThan(-1)
    let runStart = submitIndex
    while (runStart >= 0 && !lines[runStart].includes('run: |')) runStart -= 1
    expect(runStart).toBeGreaterThan(-1)
    for (let i = runStart + 1; i < submitIndex; i += 1) {
      expect(lines[i]).not.toMatch(/^\s*if \[ -n/)
    }
  })

  test('the released Mac app carries secure storage, or the build fails', () => {
    const build = readFileSync(join(repoRoot, 'scripts', 'build-macos.sh'), 'utf8')
    const entitlements = readFileSync(join(repoRoot, 'macos', 'ManoramaMac', 'ManoramaMac-DeveloperID.entitlements'), 'utf8')
    expect(entitlements).toContain('<string>373K7W3LKU.manorama.shared</string>')
    // The secret is required before any credential is touched, then reaches
    // the build as a profile, and the signed app is checked for the group.
    expect(desktopWorkflow).toMatch(/require-env\.sh" .*MACOS_PROVISIONING_PROFILE_BASE64/)
    expect(desktopWorkflow).toContain('export MANORAMA_MACOS_PROFILE=')
    expect(desktopWorkflow).toContain('MANORAMA_MACOS_REQUIRE_SECURE_STORAGE: "1"')
    expect(build).toContain('DEFAULT_ENTITLEMENTS="$APP/ManoramaMac-DeveloperID.entitlements"')
    expect(build).toContain('MANORAMA_MACOS_REQUIRE_SECURE_STORAGE')
  })

  test('a profile that cannot authorise secure storage stops the Mac release', () => {
    const cert = join(mkdtempSync(join(tmpdir(), 'mac-profile-')), 'cert0')
    writeFileSync(cert, 'signer')
    const check = (app: string, group: string, signer = 'signer') => spawnSync('python3', [join(repoRoot, 'scripts', 'check-macos-profile.py'), 'in.thecontrarian.manorama', cert], {
      encoding: 'utf8',
      input: `<?xml version="1.0"?><plist version="1.0"><dict><key>Entitlements</key><dict><key>com.apple.application-identifier</key><string>${app}</string><key>keychain-access-groups</key><array><string>${group}</string></array></dict><key>DeveloperCertificates</key><array><data>${btoa(signer)}</data></array></dict></plist>`,
    })
    const app = '373K7W3LKU.in.thecontrarian.manorama'
    expect(check(app, '373K7W3LKU.*').status).toBe(0)
    expect(check(app, '373K7W3LKU.manorama.shared').status).toBe(0)
    expect(check(`${app}.desktop`, '373K7W3LKU.*').stderr).toContain('the profile is for')
    expect(check(app, '373K7W3LKU.other').stderr).toContain('does not authorise')
    expect(check(app, '373K7W3LKU.*', 'renewed').stderr).toContain('not issued for the certificate')
    expect(check(app, '373K7W3LKU.*', 'renewed').status).toBe(1)
  })
})
