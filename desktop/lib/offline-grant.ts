export const ONLINE_SESSION_PROOF_MAX_SECONDS = 604_800
export const OFFLINE_GRANT_SECONDS = 2_592_000
export const MAX_SAFE_UNIX_SECONDS = 9_007_199_254_740_991

export const offlineGrantExpiryForTrustedAt = (trustedAt: number): number =>
  Math.min(trustedAt + OFFLINE_GRANT_SECONDS, MAX_SAFE_UNIX_SECONDS)

/** Authenticated-record expiry validity. Records written before the separate
 *  offline grant existed could end at most one week after proof issuance;
 *  current records end exactly thirty days after the native trusted online
 *  verification time. Nothing may precede issuance. */
export const validOfflineGrantExpiry = (input: { iat: number; exp: number; trustedAt: number }): boolean =>
  input.iat <= input.trustedAt && input.iat < input.exp &&
  (input.exp <= input.iat + ONLINE_SESSION_PROOF_MAX_SECONDS ||
    input.exp === offlineGrantExpiryForTrustedAt(input.trustedAt))
