import Foundation
import RevenueCat

/// The shell's in-app purchase surface — the one thing the web layer can
/// never be. App Review's 2.1(b) found the app's Visionary references
/// without a purchasable product behind them; this is that product.
///
/// The shape mirrors the iOS integration exactly, because the account
/// depends on it: the same RevenueCat project, the same `is_visionary`
/// entitlement, the same account id as appUserID. A purchase here lands
/// in the same webhook the iOS build already credits, so the server side
/// of a macOS subscription is already deployed and proven. Nothing in
/// this file decides tier — it reports the store's answer, and the
/// server reconciles.
@MainActor
final class Billing {
    /// Configure is deliberately idempotent-ish: repeated calls with the
    /// same identity are free, but a sign-out and sign-in as somebody
    /// else must reach Purchases.logIn or the wrong account gets credit.
    private var configuredAppUserId: String?

    /// Purchases writes delegate callbacks on a main-thread-ish schedule;
    /// the bridge that owns this object is already main-actor, so no
    /// further hopping is needed.

    enum BillingError: Error, LocalizedError {
        case notConfigured
        case noAnnualPackage
        case purchaseFailed(String)

        var errorDescription: String? {
            switch self {
            case .notConfigured: return "billing is not configured"
            case .noAnnualPackage: return "the store offered no annual package"
            case .purchaseFailed(let reason): return reason
            }
        }
    }

    /// The entitlement the RevenueCat project issues for Visionary. The
    /// name is the contract the iOS build and the server webhook already
    /// share — changing it here would buy nothing and split the account.
    nonisolated static let proEntitlement = "is_visionary"
    /// The one product the macOS app sells. The store catalog is the
    /// source of truth for pricing; this is only the lookup key.
    nonisolated static let annualProductId = "in.thecontrarian.manorama.visionary.annual"

    func configure(apiKey: String, appUserId: String) -> [String: Any] {
        let key = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let user = appUserId.trimmingCharacters(in: .whitespacesAndNewlines)
        if key.isEmpty || user.isEmpty {
            configuredAppUserId = nil
            return ["configured": false]
        }
        if configuredAppUserId == nil {
            Purchases.configure(withAPIKey: key, appUserID: user)
        } else if configuredAppUserId != user {
            // logIn is async; the synchronous surface here can only kick
            // it off. A purchase immediately after an account switch is
            // not a flow the UI offers — the upgrade button appears on the
            // signed-in account surface, after configure has settled.
            Task { _ = try? await Purchases.shared.logIn(user) }
        }
        configuredAppUserId = user
        return ["configured": true]
    }

    /// Forget the association on sign-out, matching the iOS flow.
    func unconfigure() {
        configuredAppUserId = nil
    }

    private func requireConfigured() throws {
        guard configuredAppUserId != nil else { throw BillingError.notConfigured }
    }

    private static func isPro(_ info: CustomerInfo) -> Bool {
        info.entitlements.active[proEntitlement]?.isActive == true
    }

    private static func stateDict(_ info: CustomerInfo, extra: [String: Any] = [:]) -> [String: Any] {
        var dict: [String: Any] = [
            "isPro": isPro(info),
            "activeEntitlements": info.entitlements.active.keys.sorted(),
        ]
        if let expiration = info.entitlements.active[proEntitlement]?.expirationDate {
            dict["expiresAt"] = ISO8601DateFormatter().string(from: expiration)
        }
        for (key, value) in extra { dict[key] = value }
        return dict
    }

    /// The store's own description of the annual package — price string
    /// and title in the user's storefront language — or a hard failure if
    /// the catalog does not offer one. The UI never hard-codes a price.
    func annualOffering() async throws -> [String: Any] {
        try requireConfigured()
        let offerings = try await Purchases.shared.offerings()
        // The current offering's annual package is the preferred shape,
        // but a catalog reorganization must not strand the button: fall
        // back to any package wrapping the known product.
        let package = offerings.current?.annual
            ?? offerings.current?.availablePackages.first(where: { $0.storeProduct.productIdentifier == Self.annualProductId })
            ?? offerings.all.values.lazy.compactMap(\.annual).first
        guard let package else { throw BillingError.noAnnualPackage }
        let product = package.storeProduct
        return [
            "packageId": package.identifier,
            "productId": product.productIdentifier,
            "priceString": product.localizedPriceString,
            "title": product.localizedTitle,
        ]
    }

    /// Run the purchase for the annual package. Cancellation is an
    /// answer, not an error — the UI distinguishes them.
    func purchaseAnnual() async throws -> [String: Any] {
        try requireConfigured()
        let offerings = try await Purchases.shared.offerings()
        let package = offerings.current?.annual
            ?? offerings.current?.availablePackages.first(where: { $0.storeProduct.productIdentifier == Self.annualProductId })
            ?? offerings.all.values.lazy.compactMap(\.annual).first
        guard let package else { throw BillingError.noAnnualPackage }
        let result = try await Purchases.shared.purchase(package: package)
        if result.userCancelled {
            return ["purchased": false, "cancelled": true]
        }
        return Self.stateDict(result.customerInfo, extra: ["purchased": true, "cancelled": false])
    }

    /// Restore — App Store rules require the path to exist and it costs
    /// one menu of work here.
    func restore() async throws -> [String: Any] {
        try requireConfigured()
        let info = try await Purchases.shared.restorePurchases()
        return Self.stateDict(info)
    }

    /// The current state — used after sign-in to paint the account
    /// honestly before the webhook has caught up.
    func status() async throws -> [String: Any] {
        try requireConfigured()
        let info = try await Purchases.shared.customerInfo()
        return Self.stateDict(info)
    }
}
