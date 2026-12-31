import { useEffect, useState } from 'hono/jsx'

/** Camera Roll scan progress. Counts are visual only: a progressbar is not
 *  a live region, so a scan does not announce every chunk to a screen reader. */
export default function ScanProgress({ busy, progress }: {
  busy: boolean
  progress: { done: number; total: number } | null
}) {
  const [delayed, setDelayed] = useState(false)
  useEffect(() => {
    if (!busy) {
      setDelayed(false)
      return
    }
    const timer = setTimeout(() => setDelayed(true), 400)
    return () => clearTimeout(timer)
  }, [busy])
  if (!busy || (!progress && !delayed)) return null
  return <div class="scan-progress">
    <div class="m-meter scan-progress-meter">
      <div
        class="m-meter-track"
        role="progressbar"
        aria-label="Camera Roll scan"
        aria-valuemin={progress ? 0 : undefined}
        aria-valuemax={progress?.total}
        aria-valuenow={progress?.done}
        aria-valuetext={progress ? `${progress.done.toLocaleString()} of ${progress.total.toLocaleString()}` : undefined}
      >
        {progress ? <div class="m-meter-fill" style={`width:${Math.min(100, (progress.done / progress.total) * 100)}%`} /> : null}
      </div>
    </div>
    <span class="scan-progress-copy">
      {progress
        ? `Reading new photographs — ${progress.done.toLocaleString()} of ${progress.total.toLocaleString()}`
        : 'Looking through your folders…'}
    </span>
  </div>
}
