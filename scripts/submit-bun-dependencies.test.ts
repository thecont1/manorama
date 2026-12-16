import { describe, expect, test } from 'bun:test'
import { parseBunLock, snapshot } from './submit-bun-dependencies'

const LOCK = `{
  "lockfileVersion": 3,
  "workspaces": { "": { "name": "x", "dependencies": { "a": "^1", }, }, },
  "packages": {
    "a": ["a@1.2.3", "", {}, "sha512-x"],
    "@scope/b": ["@scope/b@2.0.0", "", { "dependencies": { "a": "^1", }, }, ""],
    "a/nested": ["a@1.9.0", "", {}, ""],
    "alias": ["other@3.0.0", "", {}, ""],
    "workspace": ["root@workspace:.", "", {}, ""],
    "bad": ["no-version", "", {}, ""],
  },
}`

describe('bun.lock dependency submission', () => {
  test('reads every installed name@version, scoped and nested, deduped', () => {
    expect(parseBunLock(LOCK)).toEqual([
      { name: '@scope/b', version: '2.0.0' },
      { name: 'a', version: '1.2.3' },
      { name: 'a', version: '1.9.0' },
      { name: 'other', version: '3.0.0' },
    ])
  })
  test('the snapshot names the lockfile and carries purls', () => {
    const s = snapshot(parseBunLock(LOCK), { repo: 'o/r', sha: 'abc', ref: 'refs/heads/main' })
    expect(s.sha).toBe('abc')
    expect(s.manifests['bun.lock'].file.source_location).toBe('bun.lock')
    expect(s.manifests['bun.lock'].resolved['@scope/b@2.0.0'].package_url).toBe('pkg:npm/%40scope/b@2.0.0')
    expect(s.manifests['bun.lock'].resolved['a@1.2.3'].package_url).toBe('pkg:npm/a@1.2.3')
    expect(s.manifests['bun.lock'].resolved['a@1.9.0'].package_url).toBe('pkg:npm/a@1.9.0')
    expect(s.job.correlator).toBe('submit-bun-dependencies')
    expect(s.manifests['bun.lock'].resolved['a@1.9.0'].relationship).toBe('indirect')
  })
  test('an empty lock yields an empty manifest, not a crash', () => {
    expect(parseBunLock('{"packages":{}}')).toEqual([])
  })
})