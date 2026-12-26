/** Rewrites one proxy's rendition parameter without depending on the URL
 *  being relative — account summaries reach the native shell already
 *  absolutized against the API origin. `add` is for Dropbox, whose legacy
 *  manifests often carry no size parameter at all; the other providers keep
 *  the scanner's URL when the parameter was never present. */
export const rewriteProxyRendition = (src: string, path: string, parameter: string, value: string, add = false): string | undefined => {
  let pathname: string
  try { pathname = new URL(src, 'https://manorama.invalid').pathname } catch { return undefined }
  if (pathname !== path) return undefined
  const hashAt = src.indexOf('#')
  const beforeHash = hashAt >= 0 ? src.slice(0, hashAt) : src
  const hash = hashAt >= 0 ? src.slice(hashAt) : ''
  const queryAt = beforeHash.indexOf('?')
  const base = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash
  const query = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : ''
  const pattern = new RegExp(`(^|&)${parameter}=([^&]*)`)
  if (pattern.test(query)) return `${base}?${query.replace(pattern, `$1${parameter}=${value}`)}${hash}`
  if (!add) return undefined
  return `${base}?${query ? `${query}&` : ''}${parameter}=${value}${hash}`
}

const HEIGHTS = [512, 768, 1024, 1536, 2048]

const parameterOf = (src: string, name: string) => {
  try { return new URL(src, 'https://manorama.invalid').searchParams.get(name) } catch { return null }
}

/** The larger copies a provider can be asked for when a recorded thumbnail
 *  has fewer pixels than its tile paints, best fit first. Several are named
 *  because a proxy or an album may lack one: a refused size can come back as
 *  the small picture with status 200, so the caller judges each answer by its
 *  own pixels. Encrypted media has no URL to ask at, and gets no answer.
 *
 *  `still` is the photograph's own source, never a film. `need` is in device
 *  pixels. */
export const largerRenditions = (
  thumb: string,
  still: string | undefined,
  need: { width: number; height: number },
  intrinsicHeight: number,
): string[] => {
  const asked = (candidates: (string | undefined)[]) =>
    candidates.filter((candidate, index): candidate is string => Boolean(candidate) && candidate !== thumb && candidates.indexOf(candidate) === index)
  const rewrite = (path: string, parameter: string, values: readonly string[], add = false) =>
    values.map((value) => rewriteProxyRendition(thumb, path, parameter, value, add))

  const height = Math.min(HEIGHTS.find((size) => size >= need.height) ?? 2048, Math.max(1, Math.round(intrinsicHeight)))
  const google = rewrite('/api/gphotos/image', 'r', [`h${height}`])
  if (google[0]) return asked(google)

  const drive = rewrite('/api/drive/thumbnail', 'size', need.width > 1024 ? ['w2048'] : ['w1024', 'w2048'], true)
  if (drive[0]) return asked(drive)

  const dropbox = rewrite('/api/dropbox/thumbnail', 'size', need.width > 1024 || need.height > 768 ? ['w2048h1536'] : ['w1024h768', 'w2048h1536'], true)
  if (dropbox[0]) return asked(dropbox)

  const local = rewrite('/api/local/file', 'w', ['768'])
  if (local[0]) return asked(local)

  const icloud = rewrite('/api/icloud/image', 'c', ['resJPEGMedRes'])
  if (icloud[0]) {
    // A shared stream's copies are named by checksum, so the only other one
    // the manifest knows is the photograph's own, itself a web-sized JPEG. A
    // CloudKit original is the camera's file, too heavy for a tile.
    if (parameterOf(thumb, 'v') !== 'ck') return asked([still])
    return asked([icloud[0], still && parameterOf(still, 'c') !== 'resOriginalRes' ? still : undefined])
  }
  return []
}
