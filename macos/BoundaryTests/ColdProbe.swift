import Foundation
import Security
import WebKit

/// The cold-process storage qualification probe.
///
/// `vault_key_selftest` writes, reads and deletes inside one process — the
/// audit correctly notes that same-process read-back cannot certify durable
/// storage. This probe exists so the evidence can cross the boundary that
/// matters: one process writes through the production bridge and exits, a
/// cold process — no shared memory, no shared state but the real keychain —
/// reads through the same production path, and a third deletes. Every mode
/// also inspects both store shapes directly and prints which one actually
/// holds the item, so the evidence names the store rather than assuming it.
///
/// The item identity is exactly the production one — same service, same
/// account-shape queries — under one fixed probe name. Orphaned probe items
/// are impossible in the happy path because `delete` always runs; the
/// driver script also deletes before it writes, so a crashed earlier run
/// cannot shadow the measurement.
///
/// Modes (`--keychain-cold-probe <mode> [hexnonce]`):
///   write    store the nonce through the bridge's vault_key_set
///   read     answer vault_key_get_strict and vault_key_get for the name
///   delete   remove through vault_key_remove, then confirm absence
///   device   resolve the stable device id through the bridge command
///   inspect  report store placement only, touching nothing
///
/// Output is one `probe.key=value` line per fact so the driver script can
/// compare cold answers without parsing prose.
enum ColdProbe {
    static let flag = "--keychain-cold-probe"
    static let probeName = "cold-probe-restart"

    /// The shared-store query shape, copied from `NativeBridge.sharedQuery`
    /// — same service, same data-protection keychain, same team access
    /// group. If this shape drifts from production the evidence is about
    /// the wrong item, so the constants are spelled out rather than
    /// retyped from memory.
    private static func sharedQuery(_ name: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "in.thecontrarian.manorama.vault",
            kSecAttrAccount as String: name,
            kSecUseDataProtectionKeychain as String: true,
            kSecAttrAccessGroup as String: "373K7W3LKU.manorama.shared",
        ]
    }

    /// The legacy file-based shape, verbatim `NativeBridge.legacyQuery`.
    private static func legacyQuery(_ name: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "in.thecontrarian.manorama.vault",
            kSecAttrAccount as String: name,
        ]
    }

    /// A direct read against one store shape that never mutates and never
    /// throws — the answer is placement evidence, not an access attempt
    /// that could migrate anything.
    private static func placement(_ query: [String: Any]) -> (present: Bool, status: OSStatus) {
        var read = query
        read[kSecReturnData as String] = true
        read[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &item)
        return (status == errSecSuccess && item is Data, status)
    }

    private static func storeReport() -> String {
        let shared = placement(sharedQuery(probeName))
        let legacy = placement(legacyQuery(probeName))
        func describe(_ answer: (present: Bool, status: OSStatus)) -> String {
            if answer.present { return "present" }
            if answer.status == errSecItemNotFound { return "absent" }
            return "refused(\(answer.status))"
        }
        return "probe.store.shared=\(describe(shared))\nprobe.store.legacy=\(describe(legacy))"
    }

    static func run(_ arguments: [String]) -> Int32 {
        guard let flagIndex = arguments.firstIndex(of: flag) else { return 2 }
        let mode = flagIndex + 1 < arguments.count ? arguments[flagIndex + 1] : ""
        let nonce = flagIndex + 2 < arguments.count ? arguments[flagIndex + 2] : nil
        var exitCode: Int32 = 1
        MainActor.assumeIsolated {
            let scratch = URL(fileURLWithPath: NSTemporaryDirectory())
                .appendingPathComponent("manorama-coldprobe-\(ProcessInfo.processInfo.processIdentifier)")
            try? FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: scratch) }
            let store = FolderStore(fileURL: scratch.appendingPathComponent("folders.json"), configDir: scratch)
            let bridge = NativeBridge(folderStore: store, grantedRoots: GrantedRoots(), configDir: scratch,
                                      authWebsiteDataStore: WKWebsiteDataStore.nonPersistent(),
                                      legacyWebsiteDataStore: WKWebsiteDataStore.nonPersistent())
            let page = RecordingBridgeWebView()
            bridge.webView = page
            var commandID = 0
            @MainActor func invoke(_ cmd: String, _ args: [String: Any] = [:]) -> (ok: Bool, value: Any?) {
                commandID += 1
                let id = commandID
                bridge.handle(["type": "invoke", "id": id, "cmd": cmd, "args": args])
                let deadline = Date().addingTimeInterval(2)
                while page.replies[id] == nil && Date() < deadline {
                    RunLoop.main.run(until: Date().addingTimeInterval(0.01))
                }
                guard let reply = page.replies[id] else { return (false, "no reply") }
                return (reply["ok"] as? Bool == true, reply["value"])
            }

            switch mode {
            case "write":
                guard let nonce, nonce.count == 64 else {
                    print("probe.error=write needs a 32-byte hex nonce")
                    break
                }
                // Sweep first inside the write process itself: an orphaned
                // item from a crashed run would otherwise make the add fail
                // with a duplicate-item error that says nothing about
                // durability. The orphan is a probe item by construction —
                // the fixed name is never used by the application.
                _ = invoke("vault_key_remove", ["name": probeName])
                let written = invoke("vault_key_set", ["name": probeName, "value": nonce])
                print("probe.write.ok=\(written.ok)")
                print(storeReport())
                exitCode = written.ok ? 0 : 1

            case "read":
                let strict = invoke("vault_key_get_strict", ["name": probeName])
                let fallback = invoke("vault_key_get", ["name": probeName])
                // A refused shared read makes strict throw — correct fail-closed
                // behaviour, but distinct from a confirmed absence, so the ok
                // flags are evidence too rather than flattening both to "absent".
                print("probe.read.strict=\((strict.value as? String) ?? (strict.ok ? "absent" : "refused"))")
                print("probe.read.bridge=\((fallback.value as? String) ?? (fallback.ok ? "absent" : "refused"))")
                print(storeReport())
                exitCode = 0

            case "delete":
                let removed = invoke("vault_key_remove", ["name": probeName])
                print("probe.delete.ok=\(removed.ok)")
                print(storeReport())
                let shared = placement(sharedQuery(probeName))
                let legacy = placement(legacyQuery(probeName))
                // Absence is confirmed only by errSecItemNotFound. A refused
                // or otherwise inaccessible query proves nothing about the
                // item — that store is unverified, and an unverified store
                // fails the probe rather than masquerading as absent.
                let sharedGone = !shared.present && shared.status == errSecItemNotFound
                let legacyGone = !legacy.present && legacy.status == errSecItemNotFound
                print("probe.delete.verified=\(sharedGone && legacyGone)")
                exitCode = removed.ok && sharedGone && legacyGone ? 0 : 1

            case "device":
                let device = invoke("device_id")
                print("probe.device=\((device.value as? String) ?? "unresolved")")
                exitCode = device.ok ? 0 : 1

            case "inspect":
                print(storeReport())
                exitCode = 0

            default:
                print("probe.error=unknown mode \(mode)")
                exitCode = 2
            }
        }
        return exitCode
    }
}
