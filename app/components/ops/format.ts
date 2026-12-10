/** Shared display helpers for the ops console — relative time first,
 *  exact UTC on hover, per the plan's rule 6. */

export const opsTimeMs = (value?: string | null): number => {
  if (!value) return NaN
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`
  return Date.parse(normalized)
}

/** '3h ago' / '2d ago' / '—'; the title attribute carries the exact UTC. */
export const relTime = (value?: string | null, now = Date.now()): { text: string; title: string } => {
  const ms = opsTimeMs(value)
  if (!Number.isFinite(ms)) return { text: '—', title: '' }
  const diff = now - ms
  const abs = Math.abs(diff)
  const future = diff < 0
  let text: string
  if (abs < 60_000) text = 'just now'
  else if (abs < 3600_000) text = `${Math.floor(abs / 60_000)}m`
  else if (abs < 86400_000) text = `${Math.floor(abs / 3600_000)}h`
  else if (abs < 7 * 86400_000) text = `${Math.floor(abs / 86400_000)}d`
  else if (abs < 30 * 86400_000) text = `${Math.floor(abs / (7 * 86400_000))}w`
  else text = `${Math.floor(abs / (30 * 86400_000))}mo`
  const title = new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
  return { text: future ? `in ${text}` : `${text} ago`, title }
}

export const PROVIDER_LABEL: Record<string, string> = {
  dropbox: 'Dropbox', gdrive: 'Google Drive', icloud: 'iCloud', gphotos: 'Google Photos',
  mega: 'MEGA', ente: 'Ente', proton: 'Proton Drive', local: 'Local', other: 'Other',
}

export const DEVICE_KIND_LABEL: Record<string, string> = {
  mac: 'Mac', windows: 'Windows', linux: 'Linux', iphone: 'iPhone', ipad: 'iPad', android: 'Android',
}

export const VIA_LABEL: Record<string, string> = {
  gallery: 'gallery end-card', landing: 'landing page', utm: 'campaign link',
  app_store: 'app store', direct: 'direct',
}

export const galleryCap = (tier: string): number => (tier === 'pro' ? 99 : 9)
