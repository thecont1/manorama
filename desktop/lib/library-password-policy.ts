// Count Unicode code points after the same normalization used for derivation.
export const libraryPasswordMinimum = 6
export const libraryPasswordHint = `At least ${libraryPasswordMinimum} characters.`
export const libraryPasswordError = `Use at least ${libraryPasswordMinimum} characters`
export const meetsLibraryPasswordMinimum = (value: unknown): boolean =>
  typeof value === 'string' && Array.from(value.normalize('NFKC')).length >= libraryPasswordMinimum
