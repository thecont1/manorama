/**
 * Scan-failure copy, shared by the admin dashboard and the quick-add
 * interstitial. Scanner errors are written for operators; these are the
 * sentences a visitor sees. Both surfaces must say the same thing about
 * the same failure, so the mapping lives here rather than in either
 * island.
 *
 * The input is deliberately `unknown`: callers pass a caught error, a
 * server-supplied `{ error }` string, or nothing at all.
 *
 * The same ordered rules also produce `sourceErrorClass` — the stable enum
 * the ops console's owner_events rows carry — so the console's categories
 * can never drift from the copy visitors actually see.
 */

type SourceErrorRule = {
  /** Stable class stored on owner_events.detail — never shown to owners. */
  cls: string
  pattern: RegExp
  /** Visitor-facing sentence; `null` means pass the scanner's own text through. */
  copy: string | null
}

const SOURCE_ERROR_RULES: readonly SourceErrorRule[] = [
  { cls: 'wrong_link_kind', pattern: /Use a public Dropbox folder link/i, copy: 'Paste a public Dropbox folder link, not a file link.' },
  { cls: 'wrong_link_kind', pattern: /Use a public Google Drive folder link/i, copy: 'Paste a Google Drive folder link, not a file link.' },
  { cls: 'wrong_link_kind', pattern: /Use a public iCloud shared album link/i, copy: 'Paste a public iCloud Shared Album link (icloud.com/sharedalbum or share.icloud.com/photos).' },
  { cls: 'wrong_link_kind', pattern: /Use a public Google Photos shared album link/i, copy: 'Paste a public Google Photos shared album link (photos.google.com/share/… or photos.app.goo.gl/…).' },
  { cls: 'videos_only', pattern: /only contains videos/i, copy: null },
  { cls: 'unreadable', pattern: /could not read that Google Photos/i, copy: 'Manorama could not read that Google Photos album. Check that it is shared with "Anyone with the link".' },
  { cls: 'unreadable', pattern: /Google Drive folder was not found|could not read that Google Drive/i, copy: 'Manorama could not read that Google Drive folder. Check that it is shared with "Anyone with the link".' },
  { cls: 'unreadable', pattern: /could not read that iCloud|could not locate that shared album/i, copy: 'Manorama could not read that iCloud album. Check that it is a public Shared Album link.' },
  { cls: 'wrong_link_kind', pattern: /iCloud Drive links cannot be read/i, copy: 'That is an iCloud Drive link, which Apple keeps behind sign-in. In Photos, share a Shared Album instead and paste its public link.' },
  { cls: 'wrong_link_kind', pattern: /Use a public MEGA|usable key|MEGA link was not found|could not read that MEGA|MEGA folder was not found/i, copy: 'Paste a public MEGA folder or collection link (mega.nz/folder/… or mega.nz/collection/…) with its #key fragment.' },
  { cls: 'rate_limited', pattern: /MEGA is rate limiting|bandwidth limit/i, copy: 'MEGA is rate limiting requests — wait a few minutes and try again.' },
  { cls: 'password_protected', pattern: /Proton Drive link is password-protected|password-protected links are not supported/i, copy: 'That Proton Drive link carries its own password — password-protected Proton Drive links are not supported yet.' },
  { cls: 'wrong_link_kind', pattern: /no longer supported by Proton/i, copy: 'That Proton Drive link is no longer supported — ask the owner for a fresh link.' },
  { cls: 'wrong_link_kind', pattern: /complete public Proton Drive link/i, copy: 'Paste a public Proton Drive link (drive.proton.me/urls/…) with its #password fragment.' },
  { cls: 'device_scanned', pattern: /Proton Drive sources are scanned on your device|Proton Drive does not let websites call its API/i, copy: null },
  { cls: 'password_protected', pattern: /password-protected/i, copy: 'That Ente album is password-protected — password-protected albums are not supported yet.' },
  { cls: 'wrong_link_kind', pattern: /Ente album key is malformed|complete public Ente album link/i, copy: 'Paste a public Ente album link (albums.ente.io/…) with its #key fragment.' },
  { cls: 'expired', pattern: /expired or was revoked/i, copy: 'That Ente album link has expired or was revoked. Ask the owner for a fresh link.' },
  { cls: 'device_scanned', pattern: /Ente sources are scanned on your device/i, copy: null },
  { cls: 'empty', pattern: /No photos or videos were found/i, copy: 'No photos or videos were found at that link. Add images or videos to the shared album and try again.' },
  { cls: 'empty', pattern: /No (image files|photos) were found/i, copy: 'No supported image files were found at that link. Add JPG, WebP, AVIF, HEIC, or HEIF images and try again.' },
  // Count-cap refusals already carry owner-facing text — the number and
  // the limit are the point, so pass them through rather than rephrasing.
  { cls: 'over_limit', pattern: /galleries are limited to/i, copy: null },
  { cls: 'unreadable', pattern: /401|403|409|not_found|access_denied|shared_link/i, copy: 'Manorama could not read that link. Check that it is public, downloading is enabled, and the URL points to the folder or album itself.' },
  { cls: 'too_large', pattern: /taking a very long time|too large/i, copy: 'That album is taking a very long time to read — it may be too large. Try again, or split it into smaller folders.' },
  { cls: 'not_configured', pattern: /not configured|credentials are not configured/i, copy: 'Manorama is temporarily unable to reach that service. Please try again later.' },
]


const WRONG_LINK_KIND_COPY: Record<string, string> = {
  dropbox: 'Paste a public Dropbox folder link, not a file link.',
  gdrive: 'Paste a Google Drive folder link, not a file link.',
  icloud: 'Paste a public iCloud Shared Album link (icloud.com/sharedalbum or share.icloud.com/photos).',
  gphotos: 'Paste a public Google Photos shared album link (photos.google.com/share/… or photos.app.goo.gl/…).',
  mega: 'Paste a public MEGA folder or collection link (mega.nz/folder/… or mega.nz/collection/…) with its #key fragment.',
  proton: 'Paste a public Proton Drive link (drive.proton.me/urls/…) with its #password fragment.',
  ente: 'Paste a public Ente album link (albums.ente.io/…) with its #key fragment.',
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === 'string' ? error : ''

/** The stable class a scan failure belongs to — 'other' when nothing matches.
 *  Stored on owner_events.detail so source health can rank providers by
 *  failure shape without ever holding the error text itself. */
export const sourceErrorClass = (error: unknown): string => {
  const message = errorMessage(error)
  for (const rule of SOURCE_ERROR_RULES) {
    if (rule.pattern.test(message)) return rule.cls
  }
  return 'other'
}

export const friendlySourceError = (error: unknown) => {
  const message = errorMessage(error)
  for (const rule of SOURCE_ERROR_RULES) {
    if (!rule.pattern.test(message)) continue
    // Rules with null copy pass the scanner's own text through — it is
    // already owner-facing (count caps, videos-only, device-scanned notes).
    return rule.copy ?? message
  }
  return 'We could not read that link. Check the URL and try again.'
}

/** The canonical visitor-facing sentence for a stored error class — the
 *  ops console's drafts quote this so an operator's email says exactly
 *  what the owner would have seen. 'other' gets the generic fallback. */
export const friendlySourceErrorClass = (cls: string | null | undefined, provider?: string | null): string => {
  if (!cls) return 'We could not read that link. Check the URL and try again.'
  if (cls === 'wrong_link_kind') {
    return (provider && WRONG_LINK_KIND_COPY[provider])
      ?? 'Paste a public folder or album link, not a file link.'
  }
  for (const rule of SOURCE_ERROR_RULES) {
    if (rule.cls === cls && rule.copy) return rule.copy
  }
  return 'We could not read that link. Check the URL and try again.'
}
