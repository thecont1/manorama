import { describe, expect, test } from 'bun:test'
import { WebSettings } from './WebSettings'
import { galleryLimitMessage } from '../../packages/core/account'

const props = (overrides: Partial<Parameters<typeof WebSettings>[0]> = {}): Parameters<typeof WebSettings>[0] => ({
  ownerName: 'Test Owner',
  ownerSlug: 'quiet-owner',
  ownerSlugDraft: 'quiet-owner',
  onOwnerSlugDraft: () => {},
  onSaveOwnerSlug: () => {},
  ownerSlugBusy: false,
  identities: [{ provider: 'dropbox', displayName: 'Test Owner' }],
  onUnlinkIdentity: () => {},
  tier: 'free',
  galleryCount: 2,
  galleryLimit: 9,
  upgradeHref: 'https://buy.stripe.com/example?client_reference_id=646f6964',
  theme: 'dark',
  onTheme: () => {},
  deleteConfirm: '',
  onDeleteConfirmChange: () => {},
  deleteOpen: true,
  onRequestDelete: () => {},
  onCancelDelete: () => {},
  deleteBusy: false,
  onDeleteAccount: () => {},
  onBack: () => {},
  ...overrides,
})

describe('WebSettings', () => {
  test('keeps identity, plan, appearance and sign-out controls on one surface', () => {
    const html = String(WebSettings(props()))
    expect(html).toContain('data-screen="settings"')
    expect(html).toContain('Dropbox')
    expect(html).toContain('Unlink')
    expect(html).toContain('href="/auth/google?link=1"')
    expect(html).toContain('href="/auth/apple?link=1"')
    expect(html).toContain('href="https://buy.stripe.com/example?client_reference_id=646f6964"')
    expect(html).toContain('Free User')
    expect(html).toContain('Galleries never expire')
    expect(html).toContain('2 of 9')
    expect(html).not.toContain('Temporary galleries')
    expect(html).toContain('© 2026 Mahesh Shantaram / <a href="https://thecontrarian.in"')
    expect(html).toContain('Allowance')
    expect(html).toContain('aria-label="Appearance"')
    expect(html).toContain('method="post"')
    expect(html).toContain('action="/auth/logout"')
    expect(html).not.toContain('encrypted vault')
  })

  test('protects the last identity and permits unlinking when another remains', () => {
    expect(String(WebSettings(props()))).toMatch(/<button[^>]*disabled=""[^>]*>Unlink<\/button>/)
    const html = String(WebSettings(props({ identities: [{ provider: 'dropbox' }, { provider: 'google' }] })))
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Unlink<\/button>/)
  })

  test('keeps the deletion panel behind the destructive row until asked', () => {
    const closed = String(WebSettings(props({ deleteOpen: false })))
    expect(closed).toContain('Delete my account')
    expect(closed).not.toContain('Type your URL name')
    const open = String(WebSettings(props({ deleteOpen: true })))
    expect(open).toContain('Type your URL name')
    expect(open).toContain('>Cancel</button>')
  })

  test('gates deletion on the exact URL name and reports address errors', () => {
    const disabled = String(WebSettings(props({ deleteConfirm: 'someone-else' })))
    expect(disabled).toMatch(/<button[^>]*disabled=""[^>]*>Delete my account<\/button>/)
    const ready = String(WebSettings(props({ deleteConfirm: 'quiet-owner', ownerSlugNote: 'That URL is taken' })))
    expect(ready).not.toMatch(/<button[^>]*disabled=""[^>]*>Delete my account<\/button>/)
    expect(ready).toContain('role="alert"')
    expect(ready).toContain('That URL is taken')
  })

  test('paid settings show the cap warning without a redundant upgrade action', () => {
    const html = String(WebSettings(props({ tier: 'pro', galleryCount: 99, galleryLimit: 99 })))
    expect(html).toContain('Visionary')
    expect(html).toContain('99 of 99')
    expect(html).toContain(galleryLimitMessage('pro'))
    expect(html).not.toContain('buy.stripe.com')
  })

  test('Free counts Local and hidden galleries within the shared nine-gallery cap', () => {
    const html = String(WebSettings(props({ galleryCount: 9, galleryLimit: 9, localCount: 2, hiddenCount: 1 })))
    expect(html).toContain('9 of 9')
    expect(html).toContain('Local galleries')
    expect(html).toContain('Hidden galleries')
    expect(html).toContain(galleryLimitMessage('free'))
    expect(html).not.toContain('0 of 0')
    expect(html).not.toContain('∞')
  })

  test('the pane drops the screen frame and carries the way back to the Library', () => {
    const html = String(WebSettings(props({ presentation: 'pane' })))
    expect(html).toContain('web-settings--pane')
    expect(html).toContain('data-screen="settings"')
    expect(html).not.toContain('m-screen--fixed')
    expect(html).not.toContain('m-topbar')
    expect(html).toContain('aria-label="Back to the library"')
    expect(html).toContain('<h1>Settings</h1>')
    // Same groups, same controls — only the chrome changes.
    expect(html).toContain('Allowance')
    expect(html).toContain('action="/auth/logout"')
  })
})
