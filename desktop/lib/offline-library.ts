// Source attestations must come from protected ownership metadata, not
// catalogue.json or display names. A source digest identifies the exact
// committed bytes/association, not a slug-derived Vault directory.
export type Association = {
  kind: 'cloud' | 'mirror' | 'local'
  account: string
  id: string
  sourceDigest: string
  hidden: boolean
}
export type Attestation = Association & { complete: boolean; confirmed: boolean }

export function eligible<T extends Association>(account: string, snapshot: readonly T[],
  current: readonly Attestation[], revealHidden = false): T[] {
  const match = (a: Association, b: Association) => a.kind === b.kind && a.id === b.id
  return snapshot.filter(row => {
    if (!account.trim() || row.account !== account || !row.id?.trim() ||
        !['cloud', 'mirror', 'local'].includes(row.kind) || !/^[0-9a-f]{64}$/.test(row.sourceDigest) ||
        typeof row.hidden !== 'boolean' || (row.hidden && !revealHidden)) return false
    const matches = current.filter(entry => match(row, entry))
    if (matches.length !== 1 || snapshot.filter(entry => match(row, entry)).length !== 1) return false
    const [entry] = matches
    return entry.confirmed === true && entry.complete === true && entry.account === account &&
      entry.sourceDigest === row.sourceDigest && entry.hidden === row.hidden
  })
}
