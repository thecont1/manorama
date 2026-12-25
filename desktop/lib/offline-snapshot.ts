import { canonicalSavedRows, type SavedRow } from './offline-library'
import { libraryLockBlockedIdHash } from './library-lock-ipc'
import {
  decryptSnapshot,
  digestSnapshotText,
  sealSnapshot,
  type PasswordSpec,
  type SnapshotBinding,
} from './offline-unlock'

export type OfflineSnapshotIndexEntry = {
  idHash: string
  proofHash: string
}

const utf8 = new TextEncoder()
const hex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
const sha256Hex = async (text: string): Promise<string> =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(text))))

const invalid = (): never => { throw Error('Invalid snapshot') }

export const offlineSnapshotProofHash = async (
  row: Pick<SavedRow, 'kind' | 'id' | 'hidden' | 'sourceDigest'>,
): Promise<string> =>
  sha256Hex(JSON.stringify([row.kind, row.id, row.hidden, row.sourceDigest]))

/** The authenticated non-title index covers cloud rows only. Reconciliation
 *  compares it against verified account summaries, which describe cloud
 *  custody alone — indexing mirror or local rows would condemn them as
 *  missing on every sync. The plaintext remains the complete row set; the
 *  authenticated `rowCount` preserves that total for pre-unlock reporting. */
export const offlineSnapshotIndex = async (rows: readonly SavedRow[]): Promise<OfflineSnapshotIndexEntry[]> => {
  const canonical = canonicalSavedRows(rows)
  const index: OfflineSnapshotIndexEntry[] = []
  for (const row of canonical) {
    if (row.kind !== 'cloud') continue
    index.push({
      idHash: await libraryLockBlockedIdHash(row.id),
      proofHash: await offlineSnapshotProofHash(row),
    })
  }
  index.sort((left, right) => left.idHash < right.idHash ? -1 : left.idHash > right.idHash ? 1 : 0)
  return index
}

const validIndex = (value: unknown): value is OfflineSnapshotIndexEntry[] => {
  if (!Array.isArray(value)) return false
  let previous = ''
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    const keys = Object.keys(entry)
    if (keys.length !== 2 || keys[0] !== 'idHash' || keys[1] !== 'proofHash') return false
    const candidate = entry as Record<string, unknown>
    if (typeof candidate.idHash !== 'string' || !/^[0-9a-f]{32}$/.test(candidate.idHash) ||
        typeof candidate.proofHash !== 'string' || !/^[0-9a-f]{64}$/.test(candidate.proofHash)) return false
    if (candidate.idHash <= previous) return false
    previous = candidate.idHash
  }
  return true
}

const canonicalIndex = (index: readonly OfflineSnapshotIndexEntry[]): OfflineSnapshotIndexEntry[] => {
  if (!validIndex(index)) invalid()
  return index.map((entry) => ({ idHash: entry.idHash, proofHash: entry.proofHash }))
}

export type SealedOfflineSnapshot = {
  spec: PasswordSpec
  verifier: string
  /** Exact bytes whose digest the native record pins. For a v3 package this
   *  is the wrapper, not the inner encrypted envelope. */
  envelope: string
  digest: string
  index?: OfflineSnapshotIndexEntry[]
  /** Total plaintext rows — including the mirror and local rows the index
   *  deliberately does not cover — when the writer knew it. */
  rowCount?: number
}

/** Seal a row-bearing snapshot. Supplying rows or a preserved index produces
 *  the authenticated v3 non-title index wrapper; omitting both preserves the
 *  legacy raw-envelope shape used by pre-index records. */
export const sealOfflineSnapshot = async (
  password: string,
  binding: SnapshotBinding,
  plaintext: string,
  options: { rows?: readonly SavedRow[]; index?: readonly OfflineSnapshotIndexEntry[]; rowCount?: number; spec?: PasswordSpec } = {},
): Promise<SealedOfflineSnapshot> => {
  if (options.rows && options.index) invalid()
  const index = options.rows
    ? await offlineSnapshotIndex(options.rows)
    : options.index
      ? canonicalIndex(options.index)
      : undefined
  const rowCount = options.rows ? options.rows.length : options.rowCount
  if (rowCount !== undefined &&
      (!Number.isSafeInteger(rowCount) || rowCount < 0 || (index ? rowCount < index.length : false))) invalid()
  const sealed = await sealSnapshot(password, binding, plaintext, options.spec)
  if (!index) return { ...sealed }
  const envelope = rowCount === undefined
    ? JSON.stringify({ version: 3, index, envelope: sealed.envelope })
    : JSON.stringify({ version: 3, rowCount, index, envelope: sealed.envelope })
  return {
    spec: sealed.spec,
    verifier: sealed.verifier,
    envelope,
    digest: await digestSnapshotText(envelope),
    index,
    ...(rowCount === undefined ? {} : { rowCount }),
  }
}

type PayloadSelection = {
  /** Exact payload bytes whose digest matched native state. */
  payload: string
  /** Inner encrypted v1 envelope passed to AES-GCM opening. */
  envelope: string
  index?: OfflineSnapshotIndexEntry[]
  rowCount?: number
}

const parseJson = (text: string): unknown => {
  try { return JSON.parse(text) } catch { return undefined }
}

const validRowCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0

const decodePayload = (payload: string): PayloadSelection => {
  const parsed = parseJson(payload)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      (parsed as { version?: unknown }).version === 3) {
    const wrapper = parsed as { rowCount?: unknown; index?: unknown; envelope?: unknown }
    const index = wrapper.index
    const envelope = wrapper.envelope
    if (!validIndex(index) || typeof envelope !== 'string') invalid()
    const hasCount = Object.prototype.hasOwnProperty.call(wrapper, 'rowCount')
    if (hasCount && !validRowCount(wrapper.rowCount)) invalid()
    const canonical = hasCount
      ? JSON.stringify({ version: 3, rowCount: wrapper.rowCount, index, envelope })
      : JSON.stringify({ version: 3, index, envelope })
    if (canonical !== payload) invalid()
    if (hasCount && (wrapper.rowCount as number) < (index as OfflineSnapshotIndexEntry[]).length) invalid()
    return {
      payload,
      envelope: envelope as string,
      index: canonicalIndex(index as OfflineSnapshotIndexEntry[]),
      ...(hasCount ? { rowCount: wrapper.rowCount as number } : {}),
    }
  }
  return { payload, envelope: payload }
}

/** Select the one payload authenticated by the native digest. A v2
 *  transitional container is opened only as a container, never nested; raw
 *  pre-container envelopes remain supported. There is deliberately no
 *  fallback when zero or both candidates match. */
export const selectOfflineSnapshot = async (stored: string, expectedDigest: string): Promise<PayloadSelection> => {
  if (typeof stored !== 'string' || typeof expectedDigest !== 'string') invalid()
  if (await digestSnapshotText(stored) === expectedDigest) return decodePayload(stored)

  const parsed = parseJson(stored)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalid()
  const container = parsed as { version?: unknown; current?: unknown; previous?: unknown }
  const current = container.current
  const previous = container.previous
  if (container.version !== 2 || typeof current !== 'string' || typeof previous !== 'string') invalid()
  if (JSON.stringify({ version: 2, current, previous }) !== stored) invalid()
  for (const candidate of [current as string, previous as string]) {
    const inner = parseJson(candidate)
    if (inner && typeof inner === 'object' && !Array.isArray(inner) &&
        (inner as { version?: unknown }).version === 2) invalid()
  }
  const matches: string[] = []
  if (await digestSnapshotText(current as string) === expectedDigest) matches.push(current as string)
  if (await digestSnapshotText(previous as string) === expectedDigest) matches.push(previous as string)
  if (matches.length !== 1) invalid()
  return decodePayload(matches[0])
}

const rowsFromPlaintext = (plaintext: string): SavedRow[] => {
  const value = parseJson(plaintext)
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  const parsed = value as { version?: unknown; rows?: unknown }
  if (parsed.version !== 1 || !Array.isArray(parsed.rows) ||
      JSON.stringify({ version: 1, rows: parsed.rows }) !== plaintext) invalid()
  return canonicalSavedRows(parsed.rows)
}

const sameIndex = (left: readonly OfflineSnapshotIndexEntry[], right: readonly OfflineSnapshotIndexEntry[]): boolean =>
  left.length === right.length &&
  left.every((entry, index) => entry.idHash === right[index].idHash && entry.proofHash === right[index].proofHash)

/** Open the exact native-selected payload. The outer v3 wrapper is validated
 *  before AES-GCM sees the inner envelope, and its non-title index must prove
 *  the same rows as the decrypted canonical plaintext. */
export const decryptOfflineSnapshot = async (
  key: CryptoKey,
  binding: SnapshotBinding,
  stored: string,
  expectedDigest: string,
): Promise<{ plaintext: string; index?: OfflineSnapshotIndexEntry[]; rowCount?: number; selection: PayloadSelection }> => {
  const selection = await selectOfflineSnapshot(stored, expectedDigest)
  // The native digest pins a v3 wrapper as a whole. For its inner envelope
  // the digest parameter is therefore the envelope's own canonical digest;
  // for a legacy raw payload it remains the native digest itself.
  const envelopeDigest = selection.index ? await digestSnapshotText(selection.envelope) : expectedDigest
  const plaintext = await decryptSnapshot(key, binding, selection.envelope, envelopeDigest)
  if (selection.index) {
    const rows = rowsFromPlaintext(plaintext)
    const actual = await offlineSnapshotIndex(rows)
    if (!sameIndex(actual, selection.index)) invalid()
    if (selection.rowCount !== undefined && rows.length !== selection.rowCount) invalid()
  }
  return { plaintext, index: selection.index, rowCount: selection.rowCount, selection }
}

export const offlineSnapshotTransitionContainer = (current: string, previous: string): string => {
  if (typeof current !== 'string' || typeof previous !== 'string' || current === previous) invalid()
  for (const candidate of [current, previous]) {
    const parsed = parseJson(candidate)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
        (parsed as { version?: unknown }).version === 2) invalid()
  }
  return JSON.stringify({ version: 2, current, previous })
}
