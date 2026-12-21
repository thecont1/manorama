/**
 * Library display preferences — `library-prefs.json` in the private store
 * (the same 0600 allowlisted file family as catalogue.json). It carries
 * two things, both device-local display choices that never sync:
 *
 * - `hidden`: namespaced gallery keys ("account:{slug}", "device:{id}",
 *   "local:{id}") concealed from the Library's pinned/compact sections and
 *   gathered in the collapsed "Hidden galleries" section at the bottom.
 *   Declutter and screen-privacy, not deletion — nothing is removed.
 * - `hiddenPassword`: an optional salted SHA-256 gate on opening that
 *   section. A display lock only — it is not vault crypto and makes no
 *   confidentiality claim beyond a casual-glance barrier. Off by default.
 */

export const LIBRARY_PREFS_FILE = 'library-prefs.json'
const LIBRARY_PREFS_VERSION = 1

export type HiddenPassword = { salt: string; hash: string }

export type LibraryPrefs = {
  version: number
  lockRequired?: boolean
  hidden?: string[]
  hiddenPassword?: HiddenPassword | null
  /** The app-update version this device last dismissed — the banner
   *  stays quiet until a NEWER release publishes; it is not a mute. */
  dismissedUpdateVersion?: string | null
}

const isHex = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]+$/i.test(value) && value.length > 0

export const parseLibraryPrefs = (text: string | null | undefined): LibraryPrefs => {
  const fallback: LibraryPrefs = { version: LIBRARY_PREFS_VERSION, hidden: [] }
  if (!text) return fallback
  try {
    const raw = JSON.parse(text) as Partial<LibraryPrefs>
    const hidden = Array.isArray(raw.hidden)
      ? raw.hidden.filter((key): key is string => typeof key === 'string' && /^[a-z]+:[^\s]+$/.test(key))
      : []
    const password = raw.hiddenPassword
    return {
      version: LIBRARY_PREFS_VERSION,
      hidden,
      hiddenPassword:
        password && isHex(password.salt) && isHex(password.hash)
          ? { salt: password.salt, hash: password.hash }
          : null,
      dismissedUpdateVersion: typeof raw.dismissedUpdateVersion === 'string' && raw.dismissedUpdateVersion ? raw.dismissedUpdateVersion : null,
    }
  } catch {
    return fallback
  }
}

// The lenient display parser above is not an access-control decision.
// Only an explicit native absence can initialise a new preferences file.
export const requireLibraryPrefs = (text: string | null): LibraryPrefs => {
  if (text === null) return { version: 1, hidden: [] }
  const raw = JSON.parse(text) as LibraryPrefs
  if (!raw || ![1, 2].includes(raw.version) ||
      (raw.version === 1 && 'lockRequired' in raw) ||
      (raw.version === 2 && (typeof raw.lockRequired !== 'boolean' || 'hiddenPassword' in raw)) ||
      (raw.hidden !== undefined && (!Array.isArray(raw.hidden) ||
        !raw.hidden.every(key => typeof key === 'string' && /^(account|device|local):[^\s]+$/.test(key))))) {
    throw new Error('Library preferences need repair')
  }
  const legacy = raw.hiddenPassword
  if (legacy != null && (!isHex(legacy.salt) || !isHex(legacy.hash) || legacy.hash.length !== 64)) {
    throw new Error('Library password needs repair')
  }
  return raw
}

export const serializeLibraryPrefs = (prefs: LibraryPrefs): string => {
  const text = JSON.stringify({ ...prefs, hidden: [...(prefs.hidden ?? [])] }, null, 2)
  requireLibraryPrefs(text)
  return text
}

const toHex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')

export const hashPassword = async (password: string, saltHex: string): Promise<string> => {
  const data = new TextEncoder().encode(`${saltHex}:${password}`)
  return toHex(await crypto.subtle.digest('SHA-256', data))
}

export const newPasswordSalt = (): string => toHex(crypto.getRandomValues(new Uint8Array(16)).buffer)

export const verifyPassword = async (password: string, stored: HiddenPassword): Promise<boolean> =>
  password.length > 0 && (await hashPassword(password, stored.salt)) === stored.hash
