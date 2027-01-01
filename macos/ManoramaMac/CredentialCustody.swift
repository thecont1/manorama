#if CREDENTIAL_PILOT
import Foundation
import CryptoKit
import Security
import Synchronization

/// Keychain Services are synchronous round-trips to securityd and safe to
/// call from any thread; isolating them to the main actor would pin file
/// and derivation work to the UI thread for no benefit. The closures are
/// `Sendable` so the store they serve can run on any lane.
struct CredentialKeychain {
    typealias Query = [String: Any]

    let read: @Sendable (Query) -> (OSStatus, Data?)
    let add: @Sendable (Query) -> OSStatus

    static let system = CredentialKeychain(read: { query in
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return (status, item as? Data)
    }, add: { query in
        SecItemAdd(query as CFDictionary, nil)
    })

    func key(account: String, create: Bool) throws -> SymmetricKey {
        let accountHash = SHA256.hash(data: Data(account.utf8))
            .map { String(format: "%02x", $0) }.joined()
        let base = baseQuery(accountHash: accountHash)
        var readQuery = base
        readQuery[kSecReturnData as String] = true
        readQuery[kSecMatchLimit as String] = kSecMatchLimitOne

        let (status, existing) = read(readQuery)
        if status == errSecSuccess {
            guard let existing, existing.count == 32 else { throw CredentialStore.Problem.unavailable }
            return SymmetricKey(data: existing)
        }
        guard status == errSecItemNotFound, create else { throw CredentialStore.Problem.unavailable }

        let generatedKey = SymmetricKey(size: .bits256)
        let generated = generatedKey.withUnsafeBytes { Data($0) }
        var insert = base
        insert[kSecValueData as String] = generated
        // AfterFirstUnlockThisDeviceOnly, not WhenUnlockedThisDeviceOnly: the
        // WhenUnlocked classes are refused outright on macOS — securityd answers
        // every insert errSecInteractionNotAllowed, entitled or not (measured in
        // scripts/credentials/keychain-probe.swift). AfterFirstUnlock is also the
        // vault's own posture for the same class of secret on this platform: the
        // item is device-only, FileVault covers it at rest, and the practical
        // exposure boundary is login and reboot, not screen lock.
        insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let insertStatus = add(insert)
        guard insertStatus == errSecSuccess || insertStatus == errSecDuplicateItem else {
            throw CredentialStore.Problem.unavailable
        }

        let (readbackStatus, readback) = read(readQuery)
        guard readbackStatus == errSecSuccess, let readback, readback.count == 32 else {
            throw CredentialStore.Problem.unavailable
        }
        if insertStatus == errSecSuccess, readback != generated {
            throw CredentialStore.Problem.unavailable
        }
        return SymmetricKey(data: readback)
    }

    private func baseQuery(accountHash: String) -> Query {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "manorama.credentials.edition.v1",
            kSecAttrAccount as String: accountHash,
            kSecUseDataProtectionKeychain as String: true,
            // The explicit shared group, not the entitlement-list default: the
            // item must land exactly where the team-signed builds expect it —
            // the vault's own custody group — or fail closed, never silently
            // in whatever group an entitlement edit happens to order first.
            kSecAttrAccessGroup as String: "373K7W3LKU.manorama.shared",
            kSecAttrSynchronizable as String: false,
        ]
    }
}

/// Session custody is a tiny piece of mutable state — the active token —
/// guarded by a Mutex so the synchronous validation inside every key access
/// stays honest no matter which lane the store runs on. `unchecked Sendable`
/// is justified exactly by that guard: every read and write of `session`
/// goes through the Mutex, and the remaining properties are immutable.
final class CredentialCustody: @unchecked Sendable {
    private let activeAccount: @Sendable () -> String?
    private let keys: CredentialKeychain
    private let root: URL
    private let session = Mutex<UUID?>(nil)

    init(root: URL, activeAccount: @escaping @Sendable () -> String?, keys: CredentialKeychain = .system) {
        self.root = root
        self.activeAccount = activeAccount
        self.keys = keys
    }

    static func local(activeAccount: @escaping @Sendable () -> String?) throws -> CredentialCustody {
        let support = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: false
        )
        return CredentialCustody(
            root: support.appendingPathComponent("Manorama-CredentialRecords-v1", isDirectory: true),
            activeAccount: activeAccount
        )
    }

    func unlock() throws -> CredentialStore {
        session.withLock { $0 = nil }
        guard let account = activeAccount(), !account.isEmpty else {
            throw CredentialStore.Problem.invalid
        }
        _ = try prepareDirectory(root)
        let accountHash = SHA256.hash(data: Data(account.utf8))
            .map { String(format: "%02x", $0) }.joined()
        let directory = try prepareDirectory(root.appendingPathComponent(accountHash, isDirectory: true))
        let token = UUID()
        session.withLock { $0 = token }

        return CredentialStore(
            directory: directory,
            account: account,
            loadKey: { [weak self] in
                guard let self else { throw CredentialStore.Problem.unavailable }
                try self.validate(token: token, account: account)
                return try self.keys.key(account: account, create: false)
            },
            createKey: { [weak self] in
                guard let self else { throw CredentialStore.Problem.unavailable }
                try self.validate(token: token, account: account)
                guard let entries = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else {
                    throw CredentialStore.Problem.unavailable
                }
                return try self.keys.key(account: account, create: entries.isEmpty)
            }
        )
    }

    func lock() {
        session.withLock { $0 = nil }
    }

    private func validate(token: UUID, account: String) throws {
        guard session.withLock({ $0 }) == token else { throw CredentialStore.Problem.unavailable }
        guard activeAccount() == account else {
            session.withLock { $0 = nil }
            throw CredentialStore.Problem.unavailable
        }
    }

    private func prepareDirectory(_ directory: URL) throws -> URL {
        do {
            if !FileManager.default.fileExists(atPath: directory.path) {
                try FileManager.default.createDirectory(
                    at: directory,
                    withIntermediateDirectories: false,
                    attributes: [.posixPermissions: 0o700]
                )
            }
            var values = try directory.resourceValues(forKeys: [
                .isDirectoryKey, .isSymbolicLinkKey, .isExcludedFromBackupKey,
            ])
            guard values.isDirectory == true, values.isSymbolicLink != true else {
                throw CredentialStore.Problem.unavailable
            }
            var backup = URLResourceValues()
            backup.isExcludedFromBackup = true
            var mutableDirectory = directory
            try mutableDirectory.setResourceValues(backup)
            values = try directory.resourceValues(forKeys: [
                .isDirectoryKey, .isSymbolicLinkKey, .isExcludedFromBackupKey,
            ])
            let attributes = try FileManager.default.attributesOfItem(atPath: directory.path)
            let permissions = (attributes[.posixPermissions] as? NSNumber)?.uint32Value
            guard values.isDirectory == true,
                  values.isSymbolicLink != true,
                  (permissions ?? 0) & 0o777 == 0o700,
                  values.isExcludedFromBackup == true else {
                throw CredentialStore.Problem.unavailable
            }
            return directory
        } catch let problem as CredentialStore.Problem {
            throw problem
        } catch {
            throw CredentialStore.Problem.unavailable
        }
    }
}
#endif
