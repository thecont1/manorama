/** Version 1 uses PBKDF2. Reject invalid work factors rather than rounding
 *  or clamping them: a different count derives a different key. */
export const validVaultIterations = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 100_000 && value <= 10_000_000
