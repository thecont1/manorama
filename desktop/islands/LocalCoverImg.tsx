import { useEffect, useRef, useState } from 'hono/jsx'

import { CompactCoverImg } from '../../app/components/library/CompactCoverImg'
import { probeLocalCover, vaultLocalCover } from '../lib/local-covers'
import { desktopOfflineStore } from '../lib/offline-gallery'
import { assetUrl, readFileBytes } from '../lib/tauri'
import type { LocalGalleryRecord } from '../lib/catalogue'
import type { LocalGalleryItem } from '../lib/local-scan'

/**
 * The Local section's compact cover, painted vault-first.
 *
 * The vault probe decides the paint: a hit means the gallery keeps its
 * face whether or not its source is attached — the disconnected-drive
 * case this exists for. A miss falls back to the live file exactly as
 * before, and the same moment queues derivation so the next visit — or
 * the next time the drive is away — paints from the vault instead.
 *
 * Read-only probes and one serialized derivation at a time keep the cost
 * story boring: a library visit never decodes originals for covers beyond
 * the ones the screen already paints, and never more than one at a time.
 */
export function LocalCoverImg({
  record,
  cover,
  path,
  unavailable,
  onNaturalSize,
}: {
  record: LocalGalleryRecord
  cover: LocalGalleryItem
  /** The resolved filesystem path — the caller owns reference resolution. */
  path: string
  unavailable?: boolean
  onNaturalSize?: (width: number, height: number) => void
}) {
  const [vaultedUrl, setVaultedUrl] = useState<string | null>(null)
  const [probed, setProbed] = useState(false)
  const generation = useRef(0)

  useEffect(() => {
    generation.current += 1
    const mine = generation.current
    let objectUrl: string | null = null
    setVaultedUrl(null)
    setProbed(false)
    void (async () => {
      const bytes = await probeLocalCover({ store: desktopOfflineStore, recordId: record.id, itemId: cover.id })
      if (generation.current !== mine) { bytes?.fill(0); return }
      if (bytes) {
        try {
          objectUrl = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: 'image/jpeg' }))
        } finally {
          bytes.fill(0)
        }
        if (generation.current !== mine) { URL.revokeObjectURL(objectUrl); return }
        setVaultedUrl(objectUrl)
      } else if (!unavailable) {
        // The live paint carries this visit; derivation warms the vault for
        // the visits — and the disconnections — after it. Fire and forget:
        // the store dedupes in-flight and per-session attempts, failures
        // are quiet, and a disconnected source simply yields no cover yet.
        void vaultLocalCover({
          store: desktopOfflineStore,
          recordId: record.id,
          item: { id: cover.id, name: cover.name },
          path,
          assetUrl: assetUrl(path),
          readBytes: readFileBytes,
        }).catch(() => {})
      }
      setProbed(true)
    })()
    return () => {
      // Stale every in-flight read first: an unmount or a deps change must
      // not let a late read paint — it discards its bytes before ever
      // creating a URL, and only a COMPLETED read's URL is revoked here.
      generation.current += 1
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [record.id, cover.id, path, unavailable])

  const liveSrc = assetUrl(path)
  if (vaultedUrl) {
    // The vaulted frame's decoded size is the DERIVED cover's, never the
    // item's intrinsic dimensions — it must not reach recordDims, which
    // heals the catalogue's true file dims. Aspect ratio is unaffected
    // (derivation preserves it), so the stored dims still seed the box.
    return (
      <CompactCoverImg
        src={vaultedUrl}
        storedWidth={cover.width}
        storedHeight={cover.height}
      />
    )
  }
  // Three honest blanks: the probe still in flight, an unavailable source
  // with nothing vaulted (never derived, or evicted), and — beside the
  // availability badge that names the situation — no pretense a dead path
  // is worth a request. Only a connected source earns the live render.
  if (!probed || unavailable) {
    return (
      <CompactCoverImg
        src=""
        storedWidth={cover.width}
        storedHeight={cover.height}
        onNaturalSize={onNaturalSize}
      />
    )
  }
  return (
    <CompactCoverImg
      src={liveSrc}
      storedWidth={cover.width}
      storedHeight={cover.height}
      onNaturalSize={onNaturalSize}
    />
  )
}
