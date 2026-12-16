/* Submits the versions bun.lock actually installs to GitHub's dependency
 * graph, so Dependabot alerts cover them. The graph parses package-lock.json
 * but not bun.lock; CI installs from bun.lock, so without this the alerts
 * describe a tree nothing runs.
 *
 *   bun scripts/submit-bun-dependencies.ts --dry-run   # print the snapshot
 *   bun scripts/submit-bun-dependencies.ts             # POST it (needs GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_REF_NAME)
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export type Resolved = { name: string; version: string }

/** bun.lock is JSON with trailing commas; `packages` maps a key to
 *  ["name@version", …]. Scoped names keep their leading @; the version is
 *  after the last @. Several versions of one name can coexist — all count. */
export const parseBunLock = (text: string): Resolved[] => {
  const lock = JSON.parse(text.replace(/,(\s*[}\]])/g, '$1')) as { packages?: Record<string, unknown[]> }
  const seen = new Set<string>()
  const out: Resolved[] = []
  for (const entry of Object.values(lock.packages ?? {})) {
    const id = Array.isArray(entry) ? entry[0] : undefined
    if (typeof id !== 'string') continue
    const at = id.lastIndexOf('@')
    if (at <= 0) continue
    const name = id.slice(0, at), version = id.slice(at + 1)
    if (!name || !/^\d/.test(version)) continue
    const key = `${name}@${version}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name, version })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}

/** The root workspace's declared dependencies are direct; everything else
 *  in the lock is transitive. */
export const directNames = (text: string): Set<string> => {
  const lock = JSON.parse(text.replace(/,(\s*[}\]])/g, '$1')) as { workspaces?: Record<string, { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }> }
  const root = lock.workspaces?.['']
  return new Set([...Object.keys(root?.dependencies ?? {}), ...Object.keys(root?.devDependencies ?? {})])
}

export const snapshot = (resolved: Resolved[], env: { repo: string; sha: string; ref: string; runId?: string; job?: string }, direct: Set<string> = new Set()) => ({
  version: 0,
  job: { correlator: `${env.job ?? 'submit-bun-dependencies'}-${env.runId ?? 'local'}`, id: env.runId ?? 'local', html_url: `https://github.com/${env.repo}/blob/${env.sha}/bun.lock` },
  sha: env.sha,
  ref: env.ref,
  detector: { name: 'manorama-bun-lock', version: '1.0.0', url: 'https://github.com/thecont1/manorama/blob/main/scripts/submit-bun-dependencies.ts' },
  scanned: new Date().toISOString(),
  manifests: {
    'bun.lock': {
      name: 'bun.lock',
      file: { source_location: 'bun.lock' },
      resolved: Object.fromEntries(resolved.map((r) => [r.name, { package_url: `pkg:npm/${r.name.replace('@', '%40')}@${r.version}`, relationship: direct.has(r.name) ? 'direct' : 'transitive', scope: 'runtime', dependencies: [] }])),
    },
  },
})

if (import.meta.main) {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const lockText = readFileSync(`${root}bun.lock`, 'utf8')
  const resolved = parseBunLock(lockText)
  const body = snapshot(resolved, {
    repo: process.env.GITHUB_REPOSITORY ?? 'thecont1/manorama',
    sha: process.env.GITHUB_SHA ?? 'local',
    ref: process.env.GITHUB_REF_NAME ? `refs/heads/${process.env.GITHUB_REF_NAME}` : 'refs/heads/main',
    runId: process.env.GITHUB_RUN_ID,
    job: process.env.GITHUB_JOB,
  }, directNames(lockText))
  if (process.argv.includes('--dry-run')) {
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`)
  } else {
    const token = process.env.GITHUB_TOKEN
    if (!token || !process.env.GITHUB_REPOSITORY || !process.env.GITHUB_SHA) throw new Error('GITHUB_TOKEN, GITHUB_REPOSITORY and GITHUB_SHA are required')
    const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/dependency-graph/snapshots`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
      body: JSON.stringify(body),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`dependency submission failed: ${response.status} ${text}`)
    process.stderr.write(`submitted ${resolved.length} resolved packages: ${text}\n`)
  }
}