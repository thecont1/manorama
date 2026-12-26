import Foundation

/// Isolated synthetic coverage of the vault-key migration engine. Every
/// keychain operation is a closure over in-memory tables — no genuine
/// Keychain is ever touched, consent prompts are simulated by whether the
/// interactive read is armed, and refusal is a thrown synthetic error.
enum VaultMigrationTestSuite {
    private struct SyntheticStore {
        var legacyValues: [String: String] = [:]
        var sharedValues: [String: String] = [:]
        var interactiveReads = 0
        var inventoryReads = 0
        var refuseInteractiveRead = false
        var failSharedInsert = false
        var corruptReadback = false

        func operations(into counters: Counters) -> VaultMigration.Operations {
            VaultMigration.Operations(
                legacyNames: {
                    counters.inventory += 1
                    return Array(self.legacyValues.keys)
                },
                sharedExists: { name in self.sharedValues[name] != nil },
                readShared: { name in
                    let value = self.sharedValues[name]
                    if self.corruptReadback, let value { return value + "!" }
                    return value
                },
                readLegacyInteractive: { name in
                    counters.interactive += 1
                    if self.refuseInteractiveRead { throw BridgeError.failed("user declined") }
                    return self.legacyValues[name]
                },
                addShared: { name, value in
                    if self.failSharedInsert { throw BridgeError.failed("write refused") }
                    if self.sharedValues[name] != nil { return false }
                    counters.inserts.append((name, value))
                    return true
                }
            )
        }
    }

    private final class Counters {
        var interactive = 0
        var inventory = 0
        var inserts: [(String, String)] = []
    }

    static func run(check: (String, Bool, String) -> Void) {
        let vaultKey = "manorama-vault-key-v1:gallery-a"
        let galleryKey = "manorama.gallery-key.v1.gallery-b"

        // The strict filter: the two prefixes alone are eligible — the
        // device identity, the registry and everything else stay out.
        check("migration filter admits exactly the vault and gallery key prefixes",
              VaultMigration.eligible(vaultKey)
              && VaultMigration.eligible(galleryKey)
              && !VaultMigration.eligible("device-id")
              && !VaultMigration.eligible("manorama.gallery-key-registry.v1")
              && !VaultMigration.eligible("manorama.gallery-key.v1x")
              && !VaultMigration.eligible("manorama-vault-key-v1x")
              && !VaultMigration.eligible(""), "")

        // Inventory performs no interactive reads: status costs no prompt.
        do {
            let counters = Counters()
            var store = SyntheticStore()
            store.legacyValues = [vaultKey: "secret-a", galleryKey: "secret-b", "device-id": "device"]
            let ops = store.operations(into: counters)
            do {
                let remaining = try VaultMigration.pending(ops: ops)
                check("inventory counts only eligible legacy names without shared copies",
                      remaining == [galleryKey, vaultKey].sorted(), "got \(remaining)")
                check("inventory never reads legacy values interactively",
                      counters.interactive == 0, "interactive reads: \(counters.interactive)")
            } catch {
                check("inventory counts only eligible legacy names without shared copies", false, "\(error)")
                check("inventory never reads legacy values interactively", false, "threw")
            }
        }

        // A key whose files are gone is never worth a password prompt.
        do {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent("vault-scopes-\(UUID().uuidString)")
            check("a vault that does not exist holds no scopes", VaultMigration.storedScopes(in: root) == [], "")
            try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            for file in ["g.gallery-a.e.b25l.bin.r1-x", "g.gallery-a.e.dHdv.bin", "index.json", "vault-debug.log"] {
                FileManager.default.createFile(atPath: root.appendingPathComponent(file).path, contents: Data([1]))
            }
            let stored = VaultMigration.storedScopes(in: root)
            check("stored scopes are read from the vault's own file names", stored == ["gallery-a"], "got \(String(describing: stored))")
            try? FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: root.path)
            check("a vault that cannot be listed dismisses nothing", VaultMigration.storedScopes(in: root) == nil, "")
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: root.path)
            let inner = root.appendingPathComponent("vault")
            try? FileManager.default.createDirectory(at: inner, withIntermediateDirectories: true)
            try? FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: root.path)
            check("a vault behind a folder that cannot be read is not taken for a missing one", VaultMigration.storedScopes(in: inner) == nil, "")
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: root.path)
            try? FileManager.default.removeItem(at: root)

            let counters = Counters()
            var store = SyntheticStore()
            store.legacyValues = [vaultKey: "secret-a", galleryKey: "secret-b", "manorama-vault-key-v1:gone": "leftover"]
            var ops = store.operations(into: counters)
            ops.protects = { name in VaultMigration.vaultScope(name).map { stored?.contains($0) ?? true } ?? true }
            let remaining = (try? VaultMigration.pending(ops: ops)) ?? []
            check("inventory leaves out a key with nothing left to open, and keeps a gallery's link",
                  remaining == [galleryKey, vaultKey].sorted(), "got \(remaining)")
        }

        // Already-shared names are skipped — migrated items never re-pend.
        do {
            let counters = Counters()
            var store = SyntheticStore()
            store.legacyValues = [vaultKey: "secret-a", galleryKey: "secret-b"]
            store.sharedValues = [vaultKey: "secret-a"]
            do {
                let remaining = try VaultMigration.pending(ops: store.operations(into: counters))
                check("inventory skips names already present in the shared store",
                      remaining == [galleryKey], "got \(remaining)")
            } catch {
                check("inventory skips names already present in the shared store", false, "\(error)")
            }
        }

        // A successful step copies exactly one item insert-only and proves
        // the bytes by read-back; the legacy copy is never removed.
        do {
            let counters = Counters()
            var store = SyntheticStore()
            store.legacyValues = [vaultKey: "secret-a", galleryKey: "secret-b"]
            var shared: [String: String] = [:]
            var ops = store.operations(into: counters)
            // Route inserts into the live shared table.
            ops.addShared = { name, value in
                if shared[name] != nil { return false }
                shared[name] = value
                counters.inserts.append((name, value))
                return true
            }
            ops.readShared = { name in shared[name] }
            ops.sharedExists = { name in shared[name] != nil }
            do {
                let first = try VaultMigration.migrateNext(ops: ops)
                check("one explicit step migrates exactly one item",
                      first && counters.inserts.count == 1
                      && counters.inserts[0].0 == vaultKey && counters.inserts[0].1 == "secret-a",
                      "inserts: \(counters.inserts)")
                check("migration never removes the legacy copy",
                      store.legacyValues.count == 2, "")
                let second = try VaultMigration.migrateNext(ops: ops)
                let done = try VaultMigration.migrateNext(ops: ops)
                check("repeated explicit steps drain the inventory then stop",
                      second && !done && shared.count == 2, "shared: \(shared)")
            } catch {
                check("one explicit step migrates exactly one item", false, "\(error)")
                check("migration never removes the legacy copy", false, "threw")
                check("repeated explicit steps drain the inventory then stop", false, "threw")
            }
        }

        // A refused interactive read stops the step before any write — the
        // first refusal ends the loop, nothing is copied, nothing removed.
        do {
            let counters = Counters()
            var store = SyntheticStore()
            store.legacyValues = [vaultKey: "secret-a"]
            store.refuseInteractiveRead = true
            do {
                _ = try VaultMigration.migrateNext(ops: store.operations(into: counters))
                check("a refused legacy read stops the migration with no write", false, "unexpected success")
            } catch {
                check("a refused legacy read stops the migration with no write",
                      counters.inserts.isEmpty && store.legacyValues[vaultKey] == "secret-a", "")
            }
            // Resume: disarming the refusal migrates the same item later.
            store.refuseInteractiveRead = false
            var shared: [String: String] = [:]
            var ops = store.operations(into: counters)
            ops.addShared = { name, value in
                if shared[name] != nil { return false }
                shared[name] = value
                return true
            }
            ops.readShared = { name in shared[name] }
            ops.sharedExists = { name in shared[name] != nil }
            do {
                let migrated = try VaultMigration.migrateNext(ops: ops)
                check("migration resumes after a refusal through the same explicit request",
                      migrated && shared[vaultKey] == "secret-a", "")
            } catch {
                check("migration resumes after a refusal through the same explicit request", false, "\(error)")
            }
        }

        // A pre-existing DIFFERENT shared copy is never overwritten: the
        // step throws and the original bytes survive on both sides.
        do {
            let counters = Counters()
            var store = SyntheticStore()
            store.legacyValues = [vaultKey: "legacy-secret"]
            var shared: [String: String] = [:]
            var ops = store.operations(into: counters)
            ops.addShared = { name, value in
                if shared[name] != nil { return false }
                shared[name] = value
                counters.inserts.append((name, value))
                return true
            }
            ops.readShared = { name in shared[name] }
            // The deterministic race: inventory finds nothing shared, then
            // a byte-DIFFERENT shared copy exists by the time the insert is
            // attempted — insert-only means it is never overwritten.
            ops.sharedExists = { _ in false }
            ops.addShared = { name, value in
                shared[name] = shared[name] ?? "other-secret"
                return false
            }
            ops.readShared = { name in shared[name] }
            do {
                _ = try VaultMigration.migrateNext(ops: ops)
                check("a conflicting shared copy is never overwritten", false, "unexpected success")
            } catch {
                check("a conflicting shared copy is never overwritten",
                      shared[vaultKey] == "other-secret" && store.legacyValues[vaultKey] == "legacy-secret", "")
            }
        }

        // A pre-existing IDENTICAL shared copy is already migrated — the
        // step completes without an insert and without an error.
        do {
            let counters = Counters()
            var store = SyntheticStore()
            store.legacyValues = [vaultKey: "same-secret"]
            var shared: [String: String] = [:]
            var ops = store.operations(into: counters)
            ops.sharedExists = { _ in false }
            ops.addShared = { name, _ in
                shared[name] = "same-secret"
                return false
            }
            ops.readShared = { name in shared[name] }
            do {
                let migrated = try VaultMigration.migrateNext(ops: ops)
                check("a byte-identical shared copy counts as already migrated",
                      migrated && counters.inserts.isEmpty, "")
            } catch {
                check("a byte-identical shared copy counts as already migrated", false, "\(error)")
            }
        }

        // A tampered read-back after a real insert is an uncertain state —
        // it throws rather than reporting migration.
        do {
            let counters = Counters()
            var store = SyntheticStore()
            store.legacyValues = [vaultKey: "secret-a"]
            var shared: [String: String] = [:]
            var ops = store.operations(into: counters)
            ops.addShared = { name, value in
                if shared[name] != nil { return false }
                shared[name] = value
                counters.inserts.append((name, value))
                return true
            }
            // The read-back must come from the same table the insert wrote
            // — reading the store's own empty table would answer nil, and
            // a missing read-back passing the test would say nothing about
            // a non-nil mismatching one. The alteration is deliberate:
            // exact bytes plus one, so a migration accepting ANY mismatching
            // read-back fails this test.
            ops.readShared = { name in shared[name].map { $0 + "!" } }
            ops.sharedExists = { name in shared[name] != nil }
            do {
                _ = try VaultMigration.migrateNext(ops: ops)
                check("a read-back mismatch after insert refuses the migration", false, "unexpected success")
            } catch {
                check("a read-back mismatch after insert refuses the migration",
                      counters.inserts.count == 1 && shared[vaultKey] == "secret-a",
                      "inserts: \(counters.inserts)")
            }
        }

        // An inventory answering a name its read then denies is uncertain —
        // never a silent skip, never a minted replacement.
        do {
            let counters = Counters()
            var store = SyntheticStore()
            store.legacyValues = [vaultKey: "secret-a"]
            var ops = store.operations(into: counters)
            ops.readLegacyInteractive = { _ in nil }
            do {
                _ = try VaultMigration.migrateNext(ops: ops)
                check("a legacy read answering absence after inventory is refused", false, "unexpected success")
            } catch {
                check("a legacy read answering absence after inventory is refused",
                      counters.inserts.isEmpty, "")
            }
        }
    }
}
