#if CREDENTIAL_PILOT
import Foundation
import CryptoKit
import Security

// Real-Keychain validation probe for the credential custody key design.
// Not part of any automated lane: it needs a genuine macOS Keychain, a
// codesigned binary and — for the full answer — an embedded provisioning
// profile. Compile with the custody and store sources:
//
//   xcrun swiftc -swift-version 6 -DCREDENTIAL_PILOT \
//     macos/ManoramaMac/CredentialStore.swift \
//     macos/ManoramaMac/CredentialCustody.swift \
//     scripts/credentials/keychain-probe.swift -o keychain-probe
//
// Modes:
//   probe <account>           full create/read/persist-prepare sequence
//   probe-persist <account>   second-process readback of the same account
//   cleanup <account>         delete the test items the probe created
//
// Every line of output is evidence; raw OSStatus values are printed beside
// the behavioural results so the failure modes of unentitled builds are
// documented exactly, not paraphrased.

func statusName(_ status: OSStatus) -> String {
    if let message = SecCopyErrorMessageString(status, nil) {
        return "\(status) (\(message))"
    }
    return "\(status)"
}

func baseQuery(service: String, accountHash: String) -> [String: Any] {
    var query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: accountHash,
        kSecUseDataProtectionKeychain as String: true,
        kSecAttrSynchronizable as String: false,
    ]
    // Probe-only hypothesis test: the raw path can opt into the shared access
    // group with an environment flag, so one binary compares both shapes.
    if ProcessInfo.processInfo.environment["PROBE_ACCESS_GROUP"] != nil {
        query[kSecAttrAccessGroup as String] = "373K7W3LKU.manorama.shared"
    }
    return query
}

func probeRawAccess(service: String, account: String) {
    let accountHash = SHA256.hash(data: Data(account.utf8))
        .map { String(format: "%02x", $0) }.joined()

    // Raw read — exposes the exact status the data-protection query yields
    // in this binary's signing context before any wrapper interprets it.
    var readQuery = baseQuery(service: service, accountHash: accountHash)
    readQuery[kSecReturnData as String] = true
    readQuery[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    let readStatus = SecItemCopyMatching(readQuery as CFDictionary, &item)
    print("raw-read-status: \(statusName(readStatus))")

    // Raw insert probe with disposable bytes — the create path's error surface.
    var insert = baseQuery(service: service, accountHash: accountHash)
    insert[kSecValueData as String] = Data(repeating: 0xAB, count: 32)
    insert[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    let insertStatus = SecItemAdd(insert as CFDictionary, nil)
    print("raw-insert-status: \(statusName(insertStatus))")

    // If the insert landed, confirm what accessibility class actually persisted
    // and clean up after the raw probe.
    if insertStatus == errSecSuccess || insertStatus == errSecDuplicateItem {
        var attributesQuery = baseQuery(service: service, accountHash: accountHash)
        attributesQuery[kSecReturnAttributes as String] = true
        var attributes: CFTypeRef?
        let attrStatus = SecItemCopyMatching(attributesQuery as CFDictionary, &attributes)
        if attrStatus == errSecSuccess, let dict = attributes as? [String: Any] {
            let accessible = dict[kSecAttrAccessible as String] as? String ?? "unknown"
            print("persisted-accessibility-class: \(accessible)")
        } else {
            print("attribute-readback-status: \(statusName(attrStatus))")
        }
        let deleteStatus = SecItemDelete(baseQuery(service: service, accountHash: accountHash) as CFDictionary)
        print("raw-cleanup-status: \(statusName(deleteStatus))")
    }
}

func probeBehavioral(account: String) {
    let keychain = CredentialKeychain.system

    // 1. Loading a key for an account that does not exist must fail.
    do {
        _ = try keychain.key(account: account, create: false)
        print("behavioral-missing-load: FAIL unexpected success")
    } catch {
        print("behavioral-missing-load: PASS refused (\(error))")
    }

    // 2. Creation succeeds and yields 32 bytes.
    let created: SymmetricKey
    do {
        created = try keychain.key(account: account, create: true)
        print("behavioral-create: PASS")
    } catch {
        print("behavioral-create: FAIL \(error)")
        return
    }
    let createdBytes = created.withUnsafeBytes { Data($0) }
    print("behavioral-create-length: \(createdBytes.count == 32 ? "PASS" : "FAIL") (\(createdBytes.count) bytes)")

    // 3. Same-process readback matches the created key.
    do {
        let readback = try keychain.key(account: account, create: false)
        let matches = readback.withUnsafeBytes { Data($0) } == createdBytes
        print("behavioral-readback: \(matches ? "PASS" : "FAIL mismatch")")
    } catch {
        print("behavioral-readback: FAIL \(error)")
    }

    // 4. Create called twice returns the same key rather than duplicating.
    do {
        let second = try keychain.key(account: account, create: true)
        let matches = second.withUnsafeBytes { Data($0) } == createdBytes
        print("behavioral-create-twice-stable: \(matches ? "PASS" : "FAIL mismatch")")
    } catch {
        print("behavioral-create-twice-stable: FAIL \(error)")
    }
}

func probePersist(account: String) {
    // Second process: the key written by the first must read back identically.
    do {
        let key = try CredentialKeychain.system.key(account: account, create: false)
        let bytes = key.withUnsafeBytes { Data($0) }
        print("behavioral-cross-process-read: PASS (\(bytes.count) bytes, sha256 \(SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined().prefix(16)))")
    } catch {
        print("behavioral-cross-process-read: FAIL \(error)")
    }
}

func cleanup(account: String) {
    let accountHash = SHA256.hash(data: Data(account.utf8))
        .map { String(format: "%02x", $0) }.joined()
    let service = "manorama.credentials.edition.v1"
    let status = SecItemDelete(baseQuery(service: service, accountHash: accountHash) as CFDictionary)
    print("cleanup-status: \(statusName(status))")
}

@main
enum KeychainProbe {
    static func main() {
        let arguments = CommandLine.arguments
        guard arguments.count >= 3 else {
            print("usage: keychain-probe <probe|probe-persist|cleanup> <account>")
            exit(2)
        }
        let mode = arguments[1]
        let account = arguments[2]
        let service = "manorama.credentials.edition.v1"

        switch mode {
        case "probe":
            print("probe-binary: \(arguments[0])")
            probeRawAccess(service: service, account: account)
            probeBehavioral(account: account)
        case "probe-persist":
            probePersist(account: account)
        case "cleanup":
            cleanup(account: account)
        default:
            print("unknown mode: \(mode)")
            exit(2)
        }
    }
}
#endif
