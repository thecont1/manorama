import { useId } from 'hono/jsx'
import ground from '../assets/gallery-ground'

/* The owner-selected woven field is baked once, not repacked on the device.
   Motif contours live in per-instance defs; placements are wrapped copies
   referencing them, so the tile ships compact and paints at its natural
   1024-unit size. Only this decorative vector field scales; photographs and
   their boxes do not. The generator and project parser stay out of every
   app bundle. */
type Props = { enabled?: boolean }

export default function SeededDoodleBackground({ enabled = true }: Props) {
  /* Multiple mounted viewers may use different palettes. A local paint-server
     id keeps one SVG from resolving another viewer's currentColor pattern,
     and namespaced motif ids keep one viewer's defs out of another's uses. */
  const patternId = `gallery-ground-${useId().replace(/[^a-zA-Z0-9_-]/g, '-')}`
  if (!enabled) return null

  return (
    <svg
      class="doodle-bg"
      data-doodle-bg
      data-doodle-artwork={ground.artworkId}
      data-doodle-seed={String(ground.seed)}
      data-doodle-count={String(ground.placementCount)}
      width="100%"
      height="100%"
      shape-rendering="geometricPrecision"
      aria-hidden="true"
      role="presentation"
      focusable="false"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        {ground.motifs.map(motif => (
          <g key={motif.id} id={`${patternId}-${motif.id}`}>
            {motif.paths.map((path, index) => (
              <path
                key={index}
                d={path}
                fill="none"
                stroke="currentColor"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            ))}
          </g>
        ))}
        {/* The repeat is fixed in CSS pixels at half the artwork's size —
            the same 700 placements the walls show per 512px square, never
            fitted to the viewport. Each placement carries its own transform
            and a stroke width that cancels its scale, so every line paints
            at a uniform width before the tile's own halving. */}
        <pattern
          id={patternId}
          x="0"
          y="0"
          width={ground.width}
          height={ground.height}
          patternUnits="userSpaceOnUse"
          patternContentUnits="userSpaceOnUse"
          patternTransform="scale(0.5)"
          overflow="hidden"
        >
          {ground.groups.map((group, index) => (
            <use
              key={index}
              href={`#${patternId}-${group.motifId}`}
              data-gallery-ground-motif={group.motifId}
              data-gallery-ground-placement={group.placementId}
              transform={group.transform}
              stroke-width={group.strokeWidth}
            />
          ))}
        </pattern>
      </defs>
      <rect x="0" y="0" width="100%" height="100%" fill={`url(#${patternId})`} />
    </svg>
  )
}
