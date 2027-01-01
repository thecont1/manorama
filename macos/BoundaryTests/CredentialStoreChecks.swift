#if CREDENTIAL_STORE_CHECKS
import Foundation
import CryptoKit
import Security

private enum HarnessProblem: Error { case locked }


// unchecked: the harness is single-lane — every access is serialized test orchestration.
private final class FakeCredentialKeychain: @unchecked Sendable {
    var rows: [String: Data] = [:]
    var readQueries: [CredentialKeychain.Query] = []
    var addQueries: [CredentialKeychain.Query] = []
    var locked = false
    var failInsert = false
    var onAdd: (() -> Void)?

    func make() -> CredentialKeychain {
        CredentialKeychain(read: { query in
            self.readQueries.append(query)
            if self.locked { return (errSecInteractionNotAllowed, nil) }
            let account = query[kSecAttrAccount as String] as? String ?? ""
            if let data = self.rows[account] { return (errSecSuccess, data) }
            return (errSecItemNotFound, nil)
        }, add: { query in
            self.addQueries.append(query)
            self.onAdd?()
            if self.failInsert { return errSecAuthFailed }
            let account = query[kSecAttrAccount as String] as? String ?? ""
            if self.rows[account] != nil { return errSecDuplicateItem }
            guard let data = query[kSecValueData as String] as? Data else { return errSecParam }
            self.rows[account] = data
            return errSecSuccess
        })
    }
}

// unchecked: the harness is single-lane — every access is serialized test orchestration.
private final class MutableAccount: @unchecked Sendable {
    var value: String?

    init(_ value: String?) {
        self.value = value
    }
}

@main
enum CredentialStoreChecks {
    // nonisolated(unsafe): the harness is single-lane; every mutation is serialized.
    nonisolated(unsafe) private static var failures = 0

    static func main() async {
        let arguments = CommandLine.arguments
        if let flag = arguments.firstIndex(of: "--crash-child"), arguments.count >= flag + 4 {
            CredentialCrashChild.run(
                root: URL(fileURLWithPath: arguments[flag + 1]),
                account: arguments[flag + 2],
                target: UInt64(arguments[flag + 3]) ?? 0
            )
        }
        if let flag = arguments.firstIndex(of: "--crash-child-staging"), arguments.count >= flag + 4 {
            CredentialStagingCrashChild.run(
                root: URL(fileURLWithPath: arguments[flag + 1]),
                account: arguments[flag + 2],
                target: UInt64(arguments[flag + 3]) ?? 0
            )
        }
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-credential-checks-\(UUID().uuidString)")
        do {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            try await run(in: root)
        } catch {
            check("harness initialises in a temporary directory", false, "\(error)")
        }
        try? FileManager.default.removeItem(at: root)
        print(failures == 0 ? "ALL PASS" : "\(failures) FAILURE(S)")
        exit(failures == 0 ? 0 : 1)
    }

    private static func run(in root: URL) async throws {
        let account = "boundary-account-\(UUID().uuidString)"
        let key = SymmetricKey(size: .bits256)
        let provider: @Sendable () throws -> SymmetricKey = { key }
        let store = CredentialStore(directory: root, account: account, loadKey: provider)
        let edition = UUID()

        let before = try entries(in: root)
        for count in [0, 101] {
            do {
                _ = try store.prepare(edition: UUID(), count: count)
                check("prepare refuses invalid count \(count)", false, "unexpected success")
            } catch CredentialStore.Problem.invalid {
                check("prepare refuses invalid count \(count)", true)
            } catch {
                check("prepare refuses invalid count \(count)", false, "\(error)")
            }
        }
        check("invalid counts leave no files", try entries(in: root) == before)

        do {
            let emptyAccount = CredentialStore(directory: root, account: "", loadKey: provider)
            _ = try emptyAccount.prepare(edition: UUID(), count: 1)
            check("prepare refuses an empty account", false, "unexpected success")
        } catch CredentialStore.Problem.invalid {
            check("prepare refuses an empty account", true)
        } catch {
            check("prepare refuses an empty account", false, "\(error)")
        }

        do {
            let shortKey = CredentialStore(directory: root, account: account) { SymmetricKey(size: .bits128) }
            _ = try shortKey.prepare(edition: UUID(), count: 1)
            check("prepare refuses a non-256-bit key", false, "unexpected success")
        } catch CredentialStore.Problem.invalid {
            check("prepare refuses a non-256-bit key", true)
        } catch {
            check("prepare refuses a non-256-bit key", false, "\(error)")
        }

        let prepared: [CredentialStore.Prepared]
        do {
            prepared = try store.prepare(edition: edition, count: 100)
            check("prepare creates 100 records", prepared.count == 100)
        } catch {
            check("prepare creates 100 records", false, "\(error)")
            return
        }

        let codes = Set(prepared.map(\.code))
        check("100 prepared codes are unique", codes.count == 100)
        check("codes are exactly 61 ASCII bits", prepared.allSatisfy {
            $0.code.utf8.count == 61 && $0.code.utf8.allSatisfy { $0 == 48 || $0 == 49 }
        })
        check("secrets are 32-byte unpadded base64url", prepared.allSatisfy {
            $0.secret.utf8.count == 43 && $0.secret.utf8.allSatisfy {
                (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
            }
        })

        let file = root.appendingPathComponent(edition.uuidString + ".credential")
        let original = try Data(contentsOf: file)
        check("stored file has a version byte and ciphertext", original.count > 18 && original.first == 1)
        check("stored file is owner-read/write only", permissions(of: file) == 0o600,
              String(format: "%o", permissions(of: file)))
        check("ciphertext contains no plaintext account", original.range(of: Data(account.utf8)) == nil)
        check("ciphertext contains no plaintext secrets", prepared.allSatisfy {
            original.range(of: Data($0.secret.utf8)) == nil
        })
        check("ciphertext contains no plaintext codes", prepared.allSatisfy {
            original.range(of: Data($0.code.utf8)) == nil
        })

        do {
            let fresh = CredentialStore(directory: root, account: account, loadKey: provider)
            let roundtrip = try fresh.read(edition: edition)
            check("roundtrip succeeds through a new store instance", roundtrip == prepared)
        } catch {
            check("roundtrip succeeds through a new store instance", false, "\(error)")
        }

        do {
            let wrong = CredentialStore(directory: root, account: account + "-wrong", loadKey: provider)
            _ = try wrong.read(edition: edition)
            check("wrong account is rejected", false, "unexpected success")
        } catch CredentialStore.Problem.damaged {
            check("wrong account is rejected", true)
        } catch {
            check("wrong account is rejected", false, "\(error)")
        }
        check("wrong-account failure preserves the file", try Data(contentsOf: file) == original)

        let swappedEdition = UUID()
        let swapped = root.appendingPathComponent(swappedEdition.uuidString + ".credential")
        try original.write(to: swapped)
        do {
            _ = try store.read(edition: swappedEdition)
            check("edition swap is rejected", false, "unexpected success")
        } catch CredentialStore.Problem.damaged {
            check("edition swap is rejected", true)
        } catch {
            check("edition swap is rejected", false, "\(error)")
        }
        check("edition-swap failure preserves the copied file", try Data(contentsOf: swapped) == original)
        try FileManager.default.removeItem(at: swapped)

        do {
            let locked = CredentialStore(directory: root, account: account) { throw HarnessProblem.locked }
            _ = try locked.read(edition: edition)
            check("locked key failure is propagated", false, "unexpected success")
        } catch HarnessProblem.locked {
            check("locked key failure is propagated", true)
        } catch {
            check("locked key failure is propagated", false, "\(error)")
        }
        check("locked-key failure preserves the file", try Data(contentsOf: file) == original)

        do {
            _ = try store.prepare(edition: edition, count: 1)
            check("duplicate create is refused", false, "unexpected success")
        } catch CredentialStore.Problem.exists {
            check("duplicate create is refused", true)
        } catch {
            check("duplicate create is refused", false, "\(error)")
        }
        check("duplicate create preserves the original bytes", try Data(contentsOf: file) == original)
        check("duplicate create leaves no temporary file", try entries(in: root).count == 1)

        let corruptEdition = UUID()
        let corruptFile = root.appendingPathComponent(corruptEdition.uuidString + ".credential")
        _ = try store.prepare(edition: corruptEdition, count: 1)
        var corrupt = try Data(contentsOf: corruptFile)
        corrupt[corrupt.count - 1] ^= 0x01
        try corrupt.write(to: corruptFile)
        do {
            _ = try store.read(edition: corruptEdition)
            check("corrupt file is rejected", false, "unexpected success")
        } catch CredentialStore.Problem.damaged {
            check("corrupt file is rejected", true)
        } catch {
            check("corrupt file is rejected", false, "\(error)")
        }
        check("corrupt file is preserved byte-for-byte", try Data(contentsOf: corruptFile) == corrupt)

        let truncatedEdition = UUID()
        let truncatedFile = root.appendingPathComponent(truncatedEdition.uuidString + ".credential")
        _ = try store.prepare(edition: truncatedEdition, count: 1)
        let truncated = try Data(contentsOf: truncatedFile).prefix(12)
        try Data(truncated).write(to: truncatedFile)
        do {
            _ = try store.read(edition: truncatedEdition)
            check("truncated file is rejected", false, "unexpected success")
        } catch CredentialStore.Problem.damaged {
            check("truncated file is rejected", true)
        } catch {
            check("truncated file is rejected", false, "\(error)")
        }
        check("truncated file is preserved byte-for-byte", try Data(contentsOf: truncatedFile) == Data(truncated))

        do {
            try runCustodyChecks()
        } catch {
            check("custody harness completes", false, "\(error)")
        }

        do {
            try CredentialLifecycleChecks.run()
        } catch {
            check("lifecycle harness completes", false, "\(error)")
        }

        do {
            try CredentialStagingChecks.run()
        } catch {
            check("staging harness completes", false, "\(error)")
        }

        do {
            try await CredentialLaneChecks.run()
        } catch {
            check("lane harness completes", false, "\(error)")
        }

        let files = try entries(in: root)
        check("no temporary files remain", files.allSatisfy { !$0.hasPrefix(".credential-") }, files.joined(separator: ","))
    }


    private static func runCustodyChecks() throws {
        let custodyRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-custody-checks-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: custodyRoot, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: custodyRoot) }

        let current = MutableAccount("account-a")
        let fake = FakeCredentialKeychain()
        let keychain = fake.make()
        let custody = CredentialCustody(root: custodyRoot, activeAccount: { current.value }, keys: keychain)
        let accountA = "account-a"
        let accountB = "account-b"
        let digestA = digest(accountA)
        let digestB = digest(accountB)
        let editionA = UUID()

        current.value = nil
        expectInvalid("unlock rejects a missing active account") { _ = try custody.unlock() }
        current.value = ""
        expectInvalid("unlock rejects an empty active account") { _ = try custody.unlock() }
        current.value = accountA

        let readsBeforeUnlock = fake.readQueries.count
        let addsBeforeUnlock = fake.addQueries.count
        let storeA = try custody.unlock()
        check("unlock never reads or provisions a key",
              fake.readQueries.count == readsBeforeUnlock && fake.addQueries.count == addsBeforeUnlock)

        let preparedA = try storeA.prepare(edition: editionA, count: 2)
        check("first prepare creates exactly one 32-byte keychain item",
              fake.addQueries.count == 1 && fake.rows[digestA]?.count == 32)
        check("prepare reads the authoritative key back",
              fake.readQueries.count >= 2)
        check("prepared records roundtrip under custody", try storeA.read(edition: editionA) == preparedA)

        if let insert = fake.addQueries.first, let read = fake.readQueries.first {
            check("keychain insert uses protected generic-password attributes",
                  (insert[kSecClass as String] as? String) == (kSecClassGenericPassword as String)
                  && (insert[kSecAttrService as String] as? String) == "manorama.credentials.edition.v1"
                  && (insert[kSecAttrAccount as String] as? String) == digestA
                  && (insert[kSecUseDataProtectionKeychain as String] as? Bool) == true
                  && (insert[kSecAttrSynchronizable as String] as? Bool) == false
                  && (insert[kSecAttrAccessible as String] as? String) == (kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
                  && (insert[kSecAttrAccessGroup as String] as? String) == "373K7W3LKU.manorama.shared"
                  && (insert[kSecValueData as String] as? Data)?.count == 32)
            check("keychain read requests one data item",
                  (read[kSecReturnData as String] as? Bool) == true
                  && (read[kSecMatchLimit as String] as? String) == (kSecMatchLimitOne as String))
        } else {
            check("keychain insert uses protected generic-password attributes", false, "missing insert")
            check("keychain read requests one data item", false, "missing read")
        }

        let profileA = custodyRoot.appendingPathComponent(digestA, isDirectory: true)
        let profileB = custodyRoot.appendingPathComponent(digestB, isDirectory: true)
        let valuesA = try profileA.resourceValues(forKeys: [.isExcludedFromBackupKey])
        check("profile directory is private and excluded from backup",
              permissions(of: profileA) == 0o700 && valuesA.isExcludedFromBackup == true,
              String(format: "%o excluded=%@", permissions(of: profileA), String(describing: valuesA.isExcludedFromBackup)))

        current.value = accountB
        let storeB = try custody.unlock()
        expectUnavailable("account switch invalidates the prior store") {
            _ = try storeA.read(edition: editionA)
        }
        let editionB = UUID()
        _ = try storeB.prepare(edition: editionB, count: 1)
        check("account isolation uses separate opaque keys and directories",
              fake.rows.count == 2 && digestA != digestB
              && fake.rows[digestA] != fake.rows[digestB]
              && FileManager.default.fileExists(atPath: profileA.path)
              && FileManager.default.fileExists(atPath: profileB.path))
        let directoryNames = try FileManager.default.contentsOfDirectory(atPath: custodyRoot.path)
        check("profile names are opaque digests",
              directoryNames.contains(digestA) && directoryNames.contains(digestB)
              && !directoryNames.contains(accountA) && !directoryNames.contains(accountB),
              directoryNames.joined(separator: ","))

        let wrongAccountStore = CredentialStore(directory: profileA, account: accountB) {
            try keychain.key(account: accountB, create: false)
        }
        expectDamaged("another account cannot read the first account record") {
            _ = try wrongAccountStore.read(edition: editionA)
        }

        custody.lock()
        expectUnavailable("lock invalidates the unlocked store") {
            _ = try storeB.read(edition: editionB)
        }
        expectUnavailable("expired store cannot prepare after lock") {
            _ = try storeB.prepare(edition: UUID(), count: 1)
        }

        current.value = accountA
        let reopenedA = try custody.unlock()
        check("reopen reads the original records", try reopenedA.read(edition: editionA) == preparedA)

        current.value = accountB
        expectUnavailable("active-account mismatch denies the old store") {
            _ = try reopenedA.read(edition: editionA)
        }
        current.value = accountA
        expectUnavailable("mismatch invalidates the session even after switching back") {
            _ = try reopenedA.read(edition: editionA)
        }

        let failedUnlockHandle = try custody.unlock()
        current.value = nil
        expectInvalid("unlock rejects a missing active account after a valid session") {
            _ = try custody.unlock()
        }
        current.value = accountA
        expectUnavailable("failed unlock invalidates the prior handle") {
            _ = try failedUnlockHandle.read(edition: editionA)
        }

        let missingKeyStore = try custody.unlock()
        let addsBeforeExistingPrepare = fake.addQueries.count
        let existingKeyEdition = UUID()
        _ = try missingKeyStore.prepare(edition: existingKeyEdition, count: 1)
        check("existing files keep prepare read-only when the key exists",
              fake.addQueries.count == addsBeforeExistingPrepare)
        let keyA = fake.rows[digestA]
        fake.rows.removeValue(forKey: digestA)
        let addsBeforeMissing = fake.addQueries.count
        expectUnavailable("existing record refuses a missing key") {
            _ = try missingKeyStore.read(edition: editionA)
        }
        expectUnavailable("existing files refuse preparation while the key is missing") {
            _ = try missingKeyStore.prepare(edition: UUID(), count: 1)
        }
        check("missing key with existing files never provisions",
              fake.addQueries.count == addsBeforeMissing)
        if let keyA { fake.rows[digestA] = keyA }

        let damagedAccount = "damaged-account"
        let damagedDigest = digest(damagedAccount)
        let damagedProfile = custodyRoot.appendingPathComponent(damagedDigest, isDirectory: true)
        try FileManager.default.createDirectory(at: damagedProfile, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let damagedEdition = UUID()
        try Data([1, 2, 3]).write(to: damagedProfile.appendingPathComponent(damagedEdition.uuidString + ".credential"))
        current.value = damagedAccount
        let damagedStore = try custody.unlock()
        let addsBeforeDamaged = fake.addQueries.count
        expectUnavailable("a damaged existing record blocks key minting") {
            _ = try damagedStore.prepare(edition: UUID(), count: 1)
        }
        check("damaged existing record causes no insert", fake.addQueries.count == addsBeforeDamaged)

        let absentAccount = "absent-record-account"
        current.value = absentAccount
        let absentStore = try custody.unlock()
        let addsBeforeAbsentRead = fake.addQueries.count
        expectUnavailable("direct read when no record does not provision") {
            _ = try absentStore.read(edition: UUID())
        }
        check("read with no record causes no insert", fake.addQueries.count == addsBeforeAbsentRead)

        let lockedAccount = "locked-account"
        current.value = lockedAccount
        let lockedStore = try custody.unlock()
        fake.locked = true
        let addsBeforeLocked = fake.addQueries.count
        expectUnavailable("locked keychain refuses preparation") {
            _ = try lockedStore.prepare(edition: UUID(), count: 1)
        }
        fake.locked = false
        check("locked keychain causes no insert", fake.addQueries.count == addsBeforeLocked)

        let malformedAccount = "malformed-account"
        let malformedDigest = digest(malformedAccount)
        fake.rows[malformedDigest] = Data(repeating: 3, count: 16)
        current.value = malformedAccount
        let malformedStore = try custody.unlock()
        let addsBeforeMalformed = fake.addQueries.count
        expectUnavailable("malformed keychain value refuses preparation") {
            _ = try malformedStore.prepare(edition: UUID(), count: 1)
        }
        check("malformed keychain value causes no insert", fake.addQueries.count == addsBeforeMalformed)

        let failedAccount = "failed-insert-account"
        let failedDigest = digest(failedAccount)
        current.value = failedAccount
        let failedStore = try custody.unlock()
        fake.failInsert = true
        expectUnavailable("failed insertion refuses preparation") {
            _ = try failedStore.prepare(edition: UUID(), count: 1)
        }
        fake.failInsert = false
        let failedProfile = custodyRoot.appendingPathComponent(failedDigest, isDirectory: true)
        let failedEntries = try FileManager.default.contentsOfDirectory(atPath: failedProfile.path)
        check("failed insertion leaves no key or credential record",
              fake.rows[failedDigest] == nil && failedEntries.isEmpty)

        let raceAccount = "race-account"
        let raceDigest = digest(raceAccount)
        let winning = Data(repeating: 9, count: 32)
        fake.onAdd = {
            fake.rows[raceDigest] = winning
            fake.onAdd = nil
        }
        current.value = raceAccount
        let raceStore = try custody.unlock()
        let raceEdition = UUID()
        let racePrepared = try raceStore.prepare(edition: raceEdition, count: 1)
        let raceRoundtrip = try raceStore.read(edition: raceEdition)
        check("duplicate add race uses the winning authoritative key",
              fake.rows[raceDigest] == winning && raceRoundtrip == racePrepared)

        let symlinkAccount = "symlink-account"
        let symlinkDigest = digest(symlinkAccount)
        let symlinkProfile = custodyRoot.appendingPathComponent(symlinkDigest, isDirectory: true)
        let symlinkTarget = custodyRoot.appendingPathComponent("symlink-target", isDirectory: true)
        try FileManager.default.createDirectory(at: symlinkTarget, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(atPath: symlinkProfile.path, withDestinationPath: symlinkTarget.path)
        current.value = symlinkAccount
        expectUnavailable("profile symlink is refused") {
            _ = try custody.unlock()
        }

        let rootTarget = custodyRoot.appendingPathComponent("root-target", isDirectory: true)
        let rootLink = custodyRoot.appendingPathComponent("root-link", isDirectory: true)
        try FileManager.default.createDirectory(at: rootTarget, withIntermediateDirectories: false)
        try FileManager.default.createSymbolicLink(atPath: rootLink.path, withDestinationPath: rootTarget.path)
        let rootLinkCustody = CredentialCustody(root: rootLink, activeAccount: { current.value }, keys: keychain)
        current.value = accountA
        expectUnavailable("root symlink is refused") {
            _ = try rootLinkCustody.unlock()
        }
        let rootTargetEntries = try FileManager.default.contentsOfDirectory(atPath: rootTarget.path)
        check("root symlink refusal creates nothing in target", rootTargetEntries.isEmpty,
              rootTargetEntries.joined(separator: ","))
    }

    private static func digest(_ account: String) -> String {
        SHA256.hash(data: Data(account.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private static func expectUnavailable(_ label: String, _ operation: () throws -> Void) {
        do {
            try operation()
            check(label, false, "unexpected success")
        } catch CredentialStore.Problem.unavailable {
            check(label, true)
        } catch {
            check(label, false, "\(error)")
        }
    }

    private static func expectDamaged(_ label: String, _ operation: () throws -> Void) {
        do {
            try operation()
            check(label, false, "unexpected success")
        } catch CredentialStore.Problem.damaged {
            check(label, true)
        } catch {
            check(label, false, "\(error)")
        }
    }

    private static func expectInvalid(_ label: String, _ operation: () throws -> Void) {
        do {
            try operation()
            check(label, false, "unexpected success")
        } catch CredentialStore.Problem.invalid {
            check(label, true)
        } catch {
            check(label, false, "\(error)")
        }
    }

    private static func entries(in root: URL) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: root.path).sorted()
    }

    private static func permissions(of file: URL) -> UInt32 {
        guard let number = try? FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? NSNumber else {
            return UInt32.max
        }
        return number.uint32Value & 0o777
    }

    static func check(_ label: String, _ condition: Bool, _ detail: String = "") {
        if condition {
            print("PASS  \(label)")
        } else {
            print("FAIL  \(label) \(detail)")
            failures += 1
        }
    }
}
#endif
