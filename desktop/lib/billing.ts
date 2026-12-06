/**
 * The desktop shell's billing client — the thin invoke layer over the
 * macOS shell's StoreKit surface.
 *
 * Billing is a macOS-only capability today: the SwiftUI shell answers the
 * `billing_*` commands, the Tauri build does not, and the web never will
 * (invariant 7 — no purchase infrastructure in the portable version). An
 * unanswered invoke rejects, which is exactly how availability is probed:
 * `billingAvailable` is false on Windows, Linux, and in tests, and the
 * upgrade surfaces fall back to the mailto path they started with.
 *
 * No price is hard-coded anywhere. The store catalog answers what
 * Visionary costs; the UI quotes `priceString` verbatim.
 */

import { invoke } from '@tauri-apps/api/core'

export type BillingOffering = {
  packageId: string
  productId: string
  priceString: string
  title: string
}

export type BillingStatus = {
  isPro: boolean
  activeEntitlements: string[]
  expiresAt?: string
}

export type BillingPurchaseResult =
  | ({ purchased: true; cancelled: false } & BillingStatus)
  | { purchased: false; cancelled: true }

/** The macOS App Store app's RevenueCat SDK key, baked in at build time.
 *  The iOS key must not be reused — RevenueCat issues keys per app, and
 *  the macOS bundle id is its own app in the project. Empty in dev builds
 *  that never export the variable, which disables purchase cleanly rather
 *  than failing at runtime. */
const revenueCatMacosApiKey = (): string =>
  (import.meta.env.VITE_REVENUECAT_MACOS_API_KEY as string | undefined)?.trim() ?? ''

/** The account id the server knows this session by — the JWT subject,
 *  decoded the same way native/lib/session.ts does it. RevenueCat keys
 *  the purchase to this id, and the webhook credits the same account. */
export const appUserIdFromToken = (token: string): string | undefined => {
  const encodedPayload = token.split('.')[1]
  if (!encodedPayload) return undefined
  try {
    const normalized = encodedPayload.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
    const payload = JSON.parse(atob(padded)) as { sub?: unknown }
    return typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub : undefined
  } catch {
    return undefined
  }
}

let configuredFor: string | undefined

/** Configure the store for the signed-in account. Idempotent per user;
 *  silently no-ops when there is no key, no session, or no shell — the
 *  caller reads availability from the returned boolean. */
export const configureBilling = async (sessionToken: string | null | undefined): Promise<boolean> => {
  const apiKey = revenueCatMacosApiKey()
  const appUserId = sessionToken ? appUserIdFromToken(sessionToken) : undefined
  if (!apiKey || !appUserId) return false
  if (configuredFor === appUserId) return true
  try {
    const result = await invoke<{ configured?: boolean }>('billing_configure', { apiKey, appUserId })
    const ok = result?.configured === true
    if (ok) configuredFor = appUserId
    return ok
  } catch {
    return false
  }
}

/** Sign-out forgets the association, so the next sign-in never inherits
 *  the previous account's store identity. */
export const unconfigureBilling = async (): Promise<void> => {
  configuredFor = undefined
  try { await invoke('billing_unconfigure') } catch { /* no shell */ }
}

export const billingOffering = async (): Promise<BillingOffering> =>
  invoke<BillingOffering>('billing_offering')

export const billingPurchase = async (): Promise<BillingPurchaseResult> =>
  invoke<BillingPurchaseResult>('billing_purchase')

export const billingRestore = async (): Promise<BillingStatus> =>
  invoke<BillingStatus>('billing_restore')

export const billingStatus = async (): Promise<BillingStatus> =>
  invoke<BillingStatus>('billing_status')
