#if CREDENTIAL_STORE_CHECKS
import Foundation
import CryptoKit

/// Lock-guarded one-bit recorder: did any key access ever run on the main
/// thread. Genuinely concurrent-capable — lane operations can overlap the
/// readout — so no unchecked shortcuts.
private final class MainThreadFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var hit = false

    func recordIfMainThread() {
        guard Thread.isMainThread else { return }
        lock.lock()
        hit = true
        lock.unlock()
    }

    var wasHit: Bool {
        lock.lock()
        defer { lock.unlock() }
        return hit
    }
}

/// Async checks for the lane actor: the proof that custody work leaves the
/// UI thread without losing serialization. Invoked from the harness's async
/// main after every synchronous suite has passed.
enum CredentialLaneChecks {
    static func run() async throws {
        try await happyPathChecks()
        try await offMainThreadChecks()
        try await concurrencyChecks()
        try await backupChecks()
    }

    private static func makeLane(
        root: URL, account: String, key: SymmetricKey,
        recording flag: MainThreadFlag? = nil
    ) -> CredentialStoreLane {
        CredentialStoreLane(directory: root, account: account, loadKey: {
            flag?.recordIfMainThread()
            return key
        }, createKey: {
            flag?.recordIfMainThread()
            return key
        })
    }

    private static func happyPathChecks() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-lane-checks-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let key = SymmetricKey(size: .bits256)
        let lane = makeLane(root: root, account: "lane-account", key: key)
        let edition = UUID()

        let prepared = try await lane.prepare(edition: edition, count: 1)
        CredentialStoreChecks.check("lane prepares an edition", prepared.count == 1)

        let snapshot = laneBytes(1)
        var publication = try await lane.apply(edition: edition, revision: 0, event: .approve(snapshot: snapshot))
        publication = try await lane.apply(
            edition: edition, revision: publication.revision,
            event: .begin(.sign(0), snapshot: snapshot, requestDigest: laneBytes(2))
        )
        guard let pending = publication.pending else {
            CredentialStoreChecks.check("lane reaches a pending signing intent", false, "no intent")
            return
        }
        var copy = Data([0xFF, 0xD8, 0xFF, 0xE1])
        copy.append(laneBytes(3, count: 2044))
        publication = try await lane.applySignedStaged(
            edition: edition, revision: publication.revision,
            id: pending.id, store: laneBytes(4, count: 64), copyBytes: copy
        )
        CredentialStoreChecks.check("lane pairs staging and signing", publication.items[0].stage == .signed)
        let digest = Data(SHA256.hash(data: copy))
        publication = try await lane.apply(edition: edition, revision: publication.revision, event: .seal(0, finalDigest: digest))
        CredentialStoreChecks.check("lane seals", publication.items[0].stage == .sealed)
        let verified = try await lane.verifiedStagedCopy(edition: edition, index: 0)
        CredentialStoreChecks.check("lane verifies the staged copy end to end", verified == copy)
        let reconciliation = try await lane.reconcileStaging(edition: edition)
        CredentialStoreChecks.check("lane reconciles the committed copy as kept",
                                    reconciliation.kept == [0] && reconciliation.missing.isEmpty)
    }

    private static func offMainThreadChecks() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-lane-checks-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let key = SymmetricKey(size: .bits256)
        // Records whether any key access — the innermost point of every store
        // operation — ever executed on the main thread. The lane must never
        // let that happen: file I/O and key derivation belong off the UI thread.
        let everOnMainThread = MainThreadFlag()
        let lane = makeLane(root: root, account: "lane-account", key: key, recording: everOnMainThread)

        let edition = UUID()
        _ = try await lane.prepare(edition: edition, count: 1)
        _ = try await lane.publication(edition: edition)
        var copy = Data([0xFF, 0xD8, 0xFF, 0xE0])
        copy.append(laneBytes(5, count: 1024))
        _ = try await lane.backup(edition: edition, passphrase: "lane passphrase")
        _ = try await lane.editions()

        CredentialStoreChecks.check("no lane operation ever touches the main thread",
                                    !everOnMainThread.wasHit)
    }

    private static func concurrencyChecks() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-lane-checks-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let key = SymmetricKey(size: .bits256)
        let lane = makeLane(root: root, account: "lane-account", key: key)

        // Eight editions prepared concurrently through one lane. The lane
        // serializes them, so every one must succeed: without serialization
        // the nonblocking directory lock would fail the losers closed.
        let outcomes = await withTaskGroup(of: Bool.self, returning: [Bool].self) { group in
            for _ in 0..<8 {
                group.addTask {
                    do {
                        let records = try await lane.prepare(edition: UUID(), count: 2)
                        return records.count == 2
                    } catch {
                        return false
                    }
                }
            }
            var results: [Bool] = []
            for await result in group { results.append(result) }
            return results
        }
        CredentialStoreChecks.check("concurrent prepares through one lane all succeed",
                                    outcomes.count == 8 && outcomes.allSatisfy { $0 },
                                    "\(outcomes)")

        let editions = try await lane.editions()
        CredentialStoreChecks.check("all eight concurrent editions are durable", editions.count == 8,
                                    "got \(editions.count)")

        // Concurrent reads against committed state must likewise never see a
        // spurious lock failure.
        let someEdition = editions[0]
        let reads = await withTaskGroup(of: Bool.self, returning: [Bool].self) { group in
            for _ in 0..<8 {
                group.addTask {
                    (try? await lane.publication(edition: someEdition)) != nil
                }
            }
            var results: [Bool] = []
            for await result in group { results.append(result) }
            return results
        }
        CredentialStoreChecks.check("concurrent reads through one lane never fail",
                                    reads.count == 8 && reads.allSatisfy { $0 },
                                    "\(reads)")
    }

    private static func backupChecks() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-lane-checks-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let key = SymmetricKey(size: .bits256)
        let lane = makeLane(root: root, account: "lane-account", key: key)
        let edition = UUID()
        _ = try await lane.prepare(edition: edition, count: 2)

        let backup = try await lane.backup(edition: edition, passphrase: "lane backup passphrase")
        CredentialStoreChecks.check("lane backup produces a portable envelope", backup.count > 48)

        // Restore onto a different device profile: empty directory, guarded key.
        let restoreRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-lane-checks-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: restoreRoot) }
        try FileManager.default.createDirectory(at: restoreRoot, withIntermediateDirectories: true)
        let restoreLane = makeLane(root: restoreRoot, account: "lane-account", key: key)
        let restored = try await restoreLane.restore(backup, passphrase: "lane backup passphrase")
        CredentialStoreChecks.check("lane restore recovers the edition", restored == edition)
        let publication = try await restoreLane.publication(edition: edition)
        CredentialStoreChecks.check("lane-restored publication is recovery-only",
                                    publication.recoveryMayHaveRemoteEffects)
    }

    private static func laneBytes(_ seed: Int, count: Int = 32) -> Data {
        var output = Data()
        var state = UInt64(bitPattern: Int64(seed))
        while output.count < count {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            withUnsafeBytes(of: state.bigEndian) { output.append(contentsOf: $0) }
        }
        return Data(output.prefix(count))
    }
}
#endif
