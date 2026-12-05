import type { LocalGalleryRecord } from './catalogue'
import { GALLERY_READ_ONLY_MESSAGE } from '../../packages/core/account'
import { isReferencedRecord } from './referenced-gallery'
import { scanLocalDirectory } from './local-scan'
import type { CopyEventAssetsResult } from '../../packages/core/event-clustering'

/**
 * Graduate-before-publish. A referenced record owns no bytes, and the
 * share lane reads files — so publishing one first makes the copy the
 * publish always needed. The record does not gain a sibling: it BECOMES
 * the copy, because the user's gallery is one thing and its storage
 * truth changed underneath it, not its identity. Order survives — the
 * scan of the copy folder folds into the frozen arrangement, copy names
 * being the extraction's own flattened ones.
 *
 * What the caller owes: the destination parent (picked or supplied), the
 * platform's copy command, and a directory reader. What it gets back is
 * the graduated record plus the ids that could not copy — the publish
 * flow reports them rather than hiding the gap.
 */

export type GraduationOutcome =
  | { kind: 'graduated'; record: LocalGalleryRecord; failed: string[] }
  | { kind: 'empty' }

export const graduateReferencedRecord = async (
  record: LocalGalleryRecord,
  input: {
    parentPath: string
    copy: CopyEventAssetsResult
    readDir: Parameters<typeof scanLocalDirectory>[1]
    now?: string
  },
): Promise<GraduationOutcome> => {
  if (record.readOnly) throw new Error(GALLERY_READ_ONLY_MESSAGE)
  if (!isReferencedRecord(record)) throw new Error('Only a referenced record can graduate')
  if (!input.copy.copied) return { kind: 'empty' }
  // The copy folder scans like any folder — the extraction wrote real
  // files, and the scanner's own contract (natural order, dims probing)
  // describes them better than the copy reply alone could.
  const scan = await scanLocalDirectory(input.copy.rootPath, input.readDir)
  if (!scan.items.length) return { kind: 'empty' }
  // Order is the user's frozen arrangement: the extraction's flattened
  // names map scan ids onto copy filenames, so the record's item order can
  // be rebuilt exactly, with members the scan missed appended in scan
  // order — the merge contract, applied by hand because the previous
  // items were scan ids, not files.
  const byCopyName = new Map(scan.items.map((item) => [item.name, item]))
  const ordered: typeof scan.items = []
  const usedCopyNames = new Set<string>()
  const failed: string[] = []
  for (const item of record.items) {
    // Hidden members stay hidden: they claim neither a copy name nor a
    // failure, exactly as they will not appear in the graduated gallery.
    if (record.hidden?.includes(item.id)) continue
    // `renamed` answers only collision-forced suffixes on both desktop
    // shells: an id absent from the map landed under its own leaf name —
    // the extraction's flattening — not under nothing at all. Treating
    // the absence as failure was the gap that failed every clean copy.
    const copyName = input.copy.renamed[item.id] ?? item.id.split('/').pop()
    const scanned = copyName ? byCopyName.get(copyName) : undefined
    if (scanned && !usedCopyNames.has(copyName!)) {
      ordered.push(scanned)
      usedCopyNames.add(copyName!)
    } else {
      failed.push(item.id)
    }
  }
  for (const item of scan.items) {
    if (!usedCopyNames.has(item.name)) ordered.push(item)
  }
  if (!ordered.length) return { kind: 'empty' }
  return {
    kind: 'graduated',
    failed,
    record: {
      ...record,
      rootPath: input.copy.rootPath,
      items: ordered,
      itemCount: ordered.length,
      reference: undefined,
      creationSource: 'camera-roll',
      // Hidden stays behind with the reference: the entries name scan ids,
      // not the copy folder's, and the members they hid never crossed — so
      // nothing in the graduated gallery could wear them.
      hidden: undefined,
      lastSeenAt: input.now ?? new Date().toISOString(),
    },
  }
}
