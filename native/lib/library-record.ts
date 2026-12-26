import { libraryRecord, libraryScope, type EncryptedVault } from './vault'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
export const MAX_COVER_BYTES = 15 * 1024 * 1024
export type LibraryVault = Pick<EncryptedVault, 'read' | 'write' | 'epoch' | 'clearGallery'> & Partial<Pick<EncryptedVault, 'clearedSince'>>

// One authenticated record, including the identity. A failed replacement can
// never pair yesterday's stamp with today's photograph or vice versa.
export async function readLibraryRecord(vault: LibraryVault, id: string, identity: string) {
  const record = await vault.read(libraryScope(id), libraryRecord, { readOnly: true })
  if (!record) return
  try {
    if (record.length < 5) return
    const end = 4 + new DataView(record.buffer, record.byteOffset).getUint32(0)
    if (end >= record.length || decoder.decode(record.subarray(4, end)) !== identity) return
    return record.slice(end)
  } finally { record.fill(0) }
}

export async function writeLibraryRecord(vault: LibraryVault, id: string, identity: string,
  bytes: Uint8Array, since: ReturnType<LibraryVault['epoch']>) {
  if (!bytes.length || bytes.length > MAX_COVER_BYTES || !identity) throw Error('Invalid Library record')
  const stamp = encoder.encode(identity)
  const record = new Uint8Array(4 + stamp.length + bytes.length)
  try {
    new DataView(record.buffer).setUint32(0, stamp.length)
    record.set(stamp, 4)
    record.set(bytes, 4 + stamp.length)
    await vault.write(libraryScope(id), libraryRecord, record, { since })
  } finally { stamp.fill(0); record.fill(0) }
}
