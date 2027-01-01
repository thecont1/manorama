#if CREDENTIAL_STORE_CHECKS
import Foundation
import CryptoKit

private func stagingBytes(_ seed: Int, count: Int = 32) -> Data {
    var output = Data()
    var state = UInt64(bitPattern: Int64(seed))
    while output.count < count {
        state = state &* 6364136223846793005 &+ 1442695040888963407
        withUnsafeBytes(of: state.bigEndian) { output.append(contentsOf: $0) }
    }
    return Data(output.prefix(count))
}

private func expectStagingInvalid(_ label: String, _ operation: () throws -> Void) {
    do {
        try operation()
        CredentialStoreChecks.check(label, false, "unexpected success")
    } catch CredentialStore.Problem.invalid {
        CredentialStoreChecks.check(label, true)
    } catch {
        CredentialStoreChecks.check(label, false, "\(error)")
    }
}

private func expectStagingDamaged(_ label: String, _ operation: () throws -> Void) {
    do {
        try operation()
        CredentialStoreChecks.check(label, false, "unexpected success")
    } catch CredentialStore.Problem.damaged {
        CredentialStoreChecks.check(label, true)
    } catch {
        CredentialStoreChecks.check(label, false, "\(error)")
    }
}

private func expectStagingExists(_ label: String, _ operation: () throws -> Void) {
    do {
        try operation()
        CredentialStoreChecks.check(label, false, "unexpected success")
    } catch CredentialStore.Problem.exists {
        CredentialStoreChecks.check(label, true)
    } catch {
        CredentialStoreChecks.check(label, false, "\(error)")
    }
}

// unchecked: the harness is single-lane — every access is serialized test orchestration.
private final class StagingFixture: @unchecked Sendable {
    let root: URL
    let account: String
    let key: SymmetricKey
    let store: CredentialStore
    let edition = UUID()
    var revision: UInt64 = 0
    let snapshot = stagingBytes(7)

    init(count: Int = 2) throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-staging-checks-\(UUID().uuidString)")
        try FileManager.default.createDirectory(
            at: root,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        account = "staging-account-\(UUID().uuidString)"
        key = SymmetricKey(size: .bits256)
        let keyCopy = key
        store = CredentialStore(directory: root, account: account, loadKey: { keyCopy })
        _ = try store.prepare(edition: edition, count: count)
    }

    func cleanup() {
        try? FileManager.default.removeItem(at: root)
    }

    func fresh() -> CredentialStore {
        CredentialStore(directory: root, account: account, loadKey: { self.key })
    }

    @discardableResult
    func apply(_ event: CredentialStore.Event) throws -> CredentialStore.Publication {
        let result = try store.apply(edition: edition, revision: revision, event: event)
        revision = result.revision
        return result
    }

    /// Approves the edition if needed and begins signing for the index,
    /// returning the publication carrying the pending intent. The fixture is
    /// then exactly where a real pipeline hands signed bytes to staging.
    @discardableResult
    func reachSigning(index: Int) throws -> CredentialStore.Publication {
        if revision == 0 {
            _ = try apply(.approve(snapshot: snapshot))
        }
        return try apply(.begin(.sign(index), snapshot: snapshot, requestDigest: stagingBytes(40 + index)))
    }

    /// Commits a signed item through the combined pairing API and returns its bytes.
    @discardableResult
    func signCommitted(index: Int, seed: Int) throws -> Data {
        let publication = try reachSigning(index: index)
        guard let pending = publication.pending else { throw CredentialStore.Problem.invalid }
        let copy = jpegLike(seed)
        let result = try store.applySignedStaged(
            edition: edition, revision: revision,
            id: pending.id, store: stagingBytes(seed + 1, count: 64), copyBytes: copy
        )
        revision = result.revision
        return copy
    }

    func jpegLike(_ seed: Int, count: Int = 4096) -> Data {
        var bytes = Data([0xFF, 0xD8, 0xFF, 0xE1])
        bytes.append(stagingBytes(seed, count: count - 4))
        return bytes
    }

    func copyPath(_ index: Int, edition: UUID? = nil) -> String {
        store.copyURL(edition: edition ?? self.edition, index: index).path
    }

    func copyFileBytes(_ index: Int) -> Data? {
        try? Data(contentsOf: URL(fileURLWithPath: copyPath(index)))
    }
}

enum CredentialStagingChecks {
    static func run() throws {
        try writePreconditionChecks()
        try roundtripAndEncryptionChecks()
        try combinedPairingChecks()
        try verificationChecks()
        try transplantChecks()
        try reconciliationChecks()
        try removalChecks()
        try crashRecoveryChecks()
    }

    // MARK: write preconditions

    private static func writePreconditionChecks() throws {
        let fixture = try StagingFixture()
        defer { fixture.cleanup() }

        expectStagingInvalid("stageCopy refuses before approval") {
            _ = try fixture.store.stageCopy(edition: fixture.edition, index: 0, bytes: fixture.jpegLike(1))
        }

        _ = try fixture.apply(.approve(snapshot: fixture.snapshot))

        expectStagingInvalid("stageCopy refuses an approved item with no pending intent") {
            _ = try fixture.store.stageCopy(edition: fixture.edition, index: 0, bytes: fixture.jpegLike(1))
        }

        _ = try fixture.apply(.begin(.sign(0), snapshot: fixture.snapshot, requestDigest: stagingBytes(40)))

        expectStagingInvalid("stageCopy refuses the index the intent does not name") {
            _ = try fixture.store.stageCopy(edition: fixture.edition, index: 1, bytes: fixture.jpegLike(1))
        }
        expectStagingInvalid("stageCopy refuses empty bytes") {
            _ = try fixture.store.stageCopy(edition: fixture.edition, index: 0, bytes: Data())
        }
        expectStagingInvalid("stageCopy refuses an out-of-range index") {
            _ = try fixture.store.stageCopy(edition: fixture.edition, index: 5, bytes: fixture.jpegLike(1))
        }
        let oversized = stagingBytes(1, count: CredentialStore.stagingPlaintextLimit + 1)
        expectStagingInvalid("stageCopy refuses plaintext over the limit") {
            _ = try fixture.store.stageCopy(edition: fixture.edition, index: 0, bytes: oversized)
        }
        let atLimit = stagingBytes(1, count: CredentialStore.stagingPlaintextLimit)
        do {
            try fixture.store.stageCopy(edition: fixture.edition, index: 0, bytes: atLimit)
            CredentialStoreChecks.check("stageCopy accepts plaintext at the exact limit", true)
        } catch {
            CredentialStoreChecks.check("stageCopy accepts plaintext at the exact limit", false, "\(error)")
        }
        expectStagingExists("a second write to the same index never overwrites") {
            _ = try fixture.store.stageCopy(edition: fixture.edition, index: 0, bytes: fixture.jpegLike(2))
        }
    }

    // MARK: roundtrip and at-rest encryption

    private static func roundtripAndEncryptionChecks() throws {
        let fixture = try StagingFixture()
        defer { fixture.cleanup() }
        _ = try fixture.reachSigning(index: 0)

        let copy = fixture.jpegLike(11)
        try fixture.store.stageCopy(edition: fixture.edition, index: 0, bytes: copy)

        let staged = try fixture.store.stagedCopy(edition: fixture.edition, index: 0)
        CredentialStoreChecks.check("staged copy roundtrips byte-for-byte", staged == copy)
        let freshStaged = try fixture.fresh().stagedCopy(edition: fixture.edition, index: 0)
        CredentialStoreChecks.check("staged copy roundtrips through a fresh store", freshStaged == copy)

        let onDisk = fixture.copyFileBytes(0) ?? Data()
        CredentialStoreChecks.check("staged file carries the version byte", onDisk.first == 1)
        CredentialStoreChecks.check("staged file does not start with the plaintext JPEG magic",
                                    !onDisk.starts(with: [0xFF, 0xD8, 0xFF, 0xE1]))
        let plaintextPrefix = copy.prefix(64)
        var windowFound = false
        if onDisk.count >= 64 {
            for offset in 0...(onDisk.count - 64) where onDisk[offset..<(offset + 64)] == plaintextPrefix {
                windowFound = true
                break
            }
        }
        CredentialStoreChecks.check("staged file contains no 64-byte plaintext window anywhere", !windowFound)
        CredentialStoreChecks.check("staged file is larger than plaintext by exactly the sealing overhead",
                                    onDisk.count == copy.count + 29)

        let attributes = try FileManager.default.attributesOfItem(atPath: fixture.copyPath(0))
        let permissions = (attributes[.posixPermissions] as? NSNumber)?.uint32Value ?? UInt32.max
        CredentialStoreChecks.check("staged file is owner-read-write only", permissions & 0o777 == 0o600)

        CredentialStoreChecks.check("stagedCopy answers nil for an index never written",
                                    try fixture.store.stagedCopy(edition: fixture.edition, index: 1) == nil)
        CredentialStoreChecks.check("stagedCopy answers nil for an edition never written",
                                    try fixture.store.stagedCopy(edition: UUID(), index: 0) == nil)
    }

    // MARK: combined pairing

    private static func combinedPairingChecks() throws {
        let fixture = try StagingFixture(count: 1)
        defer { fixture.cleanup() }
        let publication = try fixture.reachSigning(index: 0)
        guard let pending = publication.pending else {
            CredentialStoreChecks.check("fixture reaches a pending signing intent", false, "no intent")
            return
        }

        let copy = fixture.jpegLike(21)
        let storeBytes = stagingBytes(22, count: 64)

        expectStagingInvalid("applySignedStaged refuses a wrong revision") {
            _ = try fixture.store.applySignedStaged(
                edition: fixture.edition, revision: fixture.revision + 1,
                id: pending.id, store: storeBytes, copyBytes: copy
            )
        }
        CredentialStoreChecks.check("wrong revision leaves no copy file behind",
                                    fixture.copyFileBytes(0) == nil)

        expectStagingInvalid("applySignedStaged refuses a wrong intent token") {
            _ = try fixture.store.applySignedStaged(
                edition: fixture.edition, revision: fixture.revision,
                id: UUID(), store: storeBytes, copyBytes: copy
            )
        }
        CredentialStoreChecks.check("wrong token leaves no copy file behind",
                                    fixture.copyFileBytes(0) == nil)

        let before = fixture.revision
        let result = try fixture.store.applySignedStaged(
            edition: fixture.edition, revision: fixture.revision,
            id: pending.id, store: storeBytes, copyBytes: copy
        )
        fixture.revision = result.revision
        CredentialStoreChecks.check("applySignedStaged records exactly one revision", result.revision == before + 1)
        CredentialStoreChecks.check("applySignedStaged records the manifest store bytes",
                                    result.items[0].store == storeBytes)
        CredentialStoreChecks.check("applySignedStaged stages the exact copy bytes",
                                    try fixture.store.stagedCopy(edition: fixture.edition, index: 0) == copy)
        CredentialStoreChecks.check("applySignedStaged clears the pending intent", result.pending == nil)
        let reread = try fixture.fresh().publication(edition: fixture.edition)
        CredentialStoreChecks.check("the paired commit survives a fresh store", reread == result)

        expectStagingInvalid("once committed, the copy can never be rewritten") {
            _ = try fixture.store.stageCopy(edition: fixture.edition, index: 0, bytes: fixture.jpegLike(23))
        }
    }

    // MARK: verification

    private static func verificationChecks() throws {
        let fixture = try StagingFixture(count: 1)
        defer { fixture.cleanup() }
        let copy = try fixture.signCommitted(index: 0, seed: 31)

        expectStagingInvalid("verifiedStagedCopy refuses before the digest is sealed") {
            _ = try fixture.store.verifiedStagedCopy(edition: fixture.edition, index: 0)
        }

        let digest = Data(SHA256.hash(data: copy))
        let sealed = try fixture.apply(.seal(0, finalDigest: digest))
        CredentialStoreChecks.check("sealing commits", sealed.items[0].stage == .sealed)

        do {
            let verified = try fixture.store.verifiedStagedCopy(edition: fixture.edition, index: 0)
            CredentialStoreChecks.check("verified copy matches the sealed plaintext", verified == copy)
        } catch {
            CredentialStoreChecks.check("verified copy matches the sealed plaintext", false, "\(error)")
        }

        // Replacement forgery: encrypt different bytes under the correct key and
        // AAD and plant them at the copy path — GCM passes, the digest must not.
        let forgery = fixture.jpegLike(33)
        let aad = try JSONEncoder().encode(["manorama.credential.copy", "1", fixture.account, fixture.edition.uuidString, "0"])
        guard let combined = try AES.GCM.seal(forgery, using: fixture.key, authenticating: aad).combined else {
            CredentialStoreChecks.check("forgery fixture encrypts", false, "seal failed")
            return
        }
        var forgedFile = Data([1])
        forgedFile.append(combined)
        try forgedFile.write(to: URL(fileURLWithPath: fixture.copyPath(0)), options: .atomic)

        expectStagingDamaged("a GCM-valid replacement with wrong content fails digest verification") {
            _ = try fixture.store.verifiedStagedCopy(edition: fixture.edition, index: 0)
        }
        do {
            let read = try fixture.store.stagedCopy(edition: fixture.edition, index: 0)
            CredentialStoreChecks.check("the replacement itself decrypts — detection comes from the digest",
                                        read == forgery)
        } catch {
            CredentialStoreChecks.check("the replacement itself decrypts — detection comes from the digest", false, "\(error)")
        }

        // Bit-level corruption.
        guard var onDisk = fixture.copyFileBytes(0), onDisk.count > 20 else { return }
        onDisk[onDisk.count - 5] ^= 0x01
        try onDisk.write(to: URL(fileURLWithPath: fixture.copyPath(0)))
        expectStagingDamaged("a flipped ciphertext byte fails authentication loudly") {
            _ = try fixture.store.stagedCopy(edition: fixture.edition, index: 0)
        }

        // Truncation.
        if let truncated = fixture.copyFileBytes(0) {
            try Data(truncated.dropLast(7)).write(to: URL(fileURLWithPath: fixture.copyPath(0)))
            expectStagingDamaged("a truncated copy fails authentication loudly") {
                _ = try fixture.store.stagedCopy(edition: fixture.edition, index: 0)
            }
        }

        // Absence on the verified read path.
        _ = try fixture.store.removeStagedCopy(edition: fixture.edition, index: 0)
        do {
            _ = try fixture.store.verifiedStagedCopy(edition: fixture.edition, index: 0)
            CredentialStoreChecks.check("verifiedStagedCopy throws when the file is absent", false, "unexpected success")
        } catch {
            CredentialStoreChecks.check("verifiedStagedCopy throws when the file is absent", true)
        }
    }

    // MARK: transplant resistance

    private static func transplantChecks() throws {
        let fixture = try StagingFixture(count: 2)
        defer { fixture.cleanup() }
        _ = try fixture.signCommitted(index: 0, seed: 41)
        _ = try fixture.signCommitted(index: 1, seed: 43)

        // Transplant the ciphertext of index 0 onto the path of index 1.
        guard let zeroBytes = fixture.copyFileBytes(0) else {
            CredentialStoreChecks.check("transplant fixture reads source copy", false, "missing")
            return
        }
        try zeroBytes.write(to: URL(fileURLWithPath: fixture.copyPath(1)))
        expectStagingDamaged("a copy transplanted across indices fails authentication") {
            _ = try fixture.store.stagedCopy(edition: fixture.edition, index: 1)
        }

        // Transplant into a different edition entirely.
        let otherEdition = UUID()
        _ = try fixture.store.prepare(edition: otherEdition, count: 1)
        try zeroBytes.write(to: URL(fileURLWithPath: fixture.copyPath(0, edition: otherEdition)))
        expectStagingDamaged("a copy transplanted across editions fails authentication") {
            _ = try fixture.store.stagedCopy(edition: otherEdition, index: 0)
        }

        // A store answering for a different account cannot open the copy either:
        // the account sits in the authenticated data.
        let alien = CredentialStore(directory: fixture.root, account: "alien-account", loadKey: { fixture.key })
        expectStagingDamaged("a copy read under the wrong account fails authentication") {
            _ = try alien.stagedCopy(edition: fixture.edition, index: 0)
        }
    }

    // MARK: reconciliation

    private static func reconciliationChecks() throws {
        let fixture = try StagingFixture(count: 2)
        defer { fixture.cleanup() }

        // Orphan: bytes staged, then the intent is proven not applied — the
        // exact state a crash between staging and recording leaves behind.
        let publication = try fixture.reachSigning(index: 0)
        guard let pending = publication.pending else { return }
        try fixture.store.stageCopy(edition: fixture.edition, index: 0, bytes: fixture.jpegLike(51))
        _ = try fixture.apply(.confirmedNotApplied(pending.id))

        var report = try fixture.store.reconcileStaging(edition: fixture.edition)
        CredentialStoreChecks.check("reconciliation removes the orphan copy", report.removedOrphans == [0],
                                    "got \(report.removedOrphans)")
        CredentialStoreChecks.check("orphan removal leaves nothing to read",
                                    try fixture.store.stagedCopy(edition: fixture.edition, index: 0) == nil)
        CredentialStoreChecks.check("orphan removal reports nothing missing or kept",
                                    report.missing.isEmpty && report.kept.isEmpty && report.damaged.isEmpty)

        // Committed copies are kept.
        _ = try fixture.signCommitted(index: 0, seed: 52)
        _ = try fixture.signCommitted(index: 1, seed: 54)
        report = try fixture.store.reconcileStaging(edition: fixture.edition)
        CredentialStoreChecks.check("reconciliation keeps committed copies", report.kept == [0, 1],
                                    "got \(report.kept)")
        CredentialStoreChecks.check("reconciliation reports no orphans for committed copies",
                                    report.removedOrphans.isEmpty && report.missing.isEmpty && report.damaged.isEmpty)

        // Missing: a committed copy deleted behind the store's back.
        _ = try fixture.store.removeStagedCopy(edition: fixture.edition, index: 1)
        report = try fixture.store.reconcileStaging(edition: fixture.edition)
        CredentialStoreChecks.check("reconciliation reports a missing committed copy", report.missing == [1],
                                    "got \(report.missing)")
        CredentialStoreChecks.check("the surviving copy is still kept", report.kept == [0])

        // Damaged: a size-insane file at a committed copy's path is reported
        // and preserved, never removed.
        try Data(repeating: 0xAA, count: 10).write(to: URL(fileURLWithPath: fixture.copyPath(1)))
        report = try fixture.store.reconcileStaging(edition: fixture.edition)
        CredentialStoreChecks.check("reconciliation reports a size-insane copy as damaged", report.damaged == [1],
                                    "got \(report.damaged)")
        CredentialStoreChecks.check("the damaged file is preserved, not removed",
                                    FileManager.default.fileExists(atPath: fixture.copyPath(1)))

        // Foreign files and malformed copy-ish names are never touched.
        try Data("foreign".utf8).write(to: fixture.root.appendingPathComponent("notes.txt"))
        try Data("malformed".utf8).write(to: fixture.root.appendingPathComponent("\(fixture.edition.uuidString).abc.copy"))
        _ = try fixture.store.reconcileStaging(edition: fixture.edition)
        let names = try FileManager.default.contentsOfDirectory(atPath: fixture.root.path)
        CredentialStoreChecks.check("foreign files survive reconciliation untouched",
                                    names.contains("notes.txt") && names.contains("\(fixture.edition.uuidString).abc.copy"))

        // Temporary-file residue from interrupted writes is swept.
        try Data("residue".utf8).write(to: fixture.root.appendingPathComponent(".credential-deadbeef.tmp"))
        report = try fixture.store.reconcileStaging(edition: fixture.edition)
        CredentialStoreChecks.check("interrupted-write residue is swept", report.sweptTemporaryFiles == 1,
                                    "got \(report.sweptTemporaryFiles)")
        CredentialStoreChecks.check("the temporary file is gone",
                                    !FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent(".credential-deadbeef.tmp").path))

        // Reconciliation refuses to classify without a readable record.
        do {
            _ = try fixture.store.reconcileStaging(edition: UUID())
            CredentialStoreChecks.check("reconciliation refuses an edition with no record", false, "unexpected success")
        } catch {
            CredentialStoreChecks.check("reconciliation refuses an edition with no record", true)
        }
    }

    // MARK: removal

    private static func removalChecks() throws {
        let fixture = try StagingFixture(count: 2)
        defer { fixture.cleanup() }
        _ = try fixture.signCommitted(index: 0, seed: 61)
        _ = try fixture.signCommitted(index: 1, seed: 63)

        let otherEdition = UUID()
        _ = try fixture.store.prepare(edition: otherEdition, count: 1)
        // Plant a copy for the other edition directly through staging: approve,
        // begin and stage. The other edition has its own lifecycle.
        var otherRevision: UInt64 = 0
        var publication = try fixture.store.apply(edition: otherEdition, revision: otherRevision, event: .approve(snapshot: fixture.snapshot))
        otherRevision = publication.revision
        publication = try fixture.store.apply(
            edition: otherEdition, revision: otherRevision,
            event: .begin(.sign(0), snapshot: fixture.snapshot, requestDigest: stagingBytes(70))
        )
        try fixture.store.stageCopy(edition: otherEdition, index: 0, bytes: fixture.jpegLike(71))

        let removed = try fixture.store.removeStagedCopies(edition: fixture.edition)
        CredentialStoreChecks.check("removeStagedCopies removes every copy of the edition", removed == 2,
                                    "got \(removed)")
        CredentialStoreChecks.check("removed copies are gone",
                                    !FileManager.default.fileExists(atPath: fixture.copyPath(0))
                                    && !FileManager.default.fileExists(atPath: fixture.copyPath(1)))
        CredentialStoreChecks.check("copies of other editions are untouched",
                                    FileManager.default.fileExists(atPath: fixture.copyPath(0, edition: otherEdition)))
        CredentialStoreChecks.check("removeStagedCopies on an empty edition removes zero",
                                    try fixture.store.removeStagedCopies(edition: fixture.edition) == 0)

        CredentialStoreChecks.check("single removal answers true then false",
                                    try fixture.store.removeStagedCopy(edition: otherEdition, index: 0) == true
                                    && (try? fixture.store.removeStagedCopy(edition: otherEdition, index: 0)) == false)
    }

    // MARK: crash recovery

    private static func crashRecoveryChecks() throws {
        for target in [UInt64(1), 2] {
            let root = FileManager.default.temporaryDirectory
                .appendingPathComponent("manorama-staging-crash-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: root) }
            let account = "staging-crash-account"

            let process = Process()
            process.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
            process.arguments = ["--crash-child-staging", root.path, account, String(target)]
            try process.run()
            process.waitUntilExit()
            CredentialStoreChecks.check("staging crash child target \(target) exits deliberately",
                                        process.terminationStatus == 73,
                                        "got \(process.terminationStatus)")
            guard process.terminationStatus == 73 else { continue }

            let key = SymmetricKey(data: CredentialStagingCrashChild.fixedKeyData)
            let store = CredentialStore(directory: root, account: account, loadKey: { key })
            let edition = CredentialStagingCrashChild.fixedEdition
            let publication = try store.publication(edition: edition)

            if target == 1 {
                // Power loss after staging but before the event: the copy is an
                // orphan, the intent is still uncertain, nothing advances blindly.
                CredentialStoreChecks.check("crash after staging preserves the uncertain intent",
                                            publication.pending != nil)
                CredentialStoreChecks.check("crash after staging leaves the item approved",
                                            publication.items[0].stage == .approved)
                let orphaned = try store.stagedCopy(edition: edition, index: 0)
                CredentialStoreChecks.check("the orphan bytes are readable before reconciliation",
                                                orphaned == CredentialStagingCrashChild.copyBytes)
                let report = try store.reconcileStaging(edition: edition)
                CredentialStoreChecks.check("reconciliation removes the crash-window orphan",
                                            report.removedOrphans == [0], "got \(report.removedOrphans)")
                CredentialStoreChecks.check("the reconciled orphan can no longer be read",
                                            try store.stagedCopy(edition: edition, index: 0) == nil)
            } else {
                // Power loss after the paired commit: copy and event survive together.
                CredentialStoreChecks.check("crash after pairing keeps the item signed",
                                            publication.items[0].stage == .signed)
                CredentialStoreChecks.check("crash after pairing clears the intent",
                                            publication.pending == nil)
                let staged = try store.stagedCopy(edition: edition, index: 0)
                CredentialStoreChecks.check("the committed copy survives the crash byte-for-byte",
                                            staged == CredentialStagingCrashChild.copyBytes)
                let report = try store.reconcileStaging(edition: edition)
                CredentialStoreChecks.check("reconciliation keeps the crash-surviving copy",
                                            report.kept == [0] && report.removedOrphans.isEmpty,
                                            "kept \(report.kept) orphans \(report.removedOrphans)")
            }
        }
    }
}

/// A deliberate-crash child for staging crash windows. The parent spawns it
/// with a target step; it builds the deterministic lifecycle, then `_exit`s
/// without cleanup at exactly the crash point — simulating power loss.
enum CredentialStagingCrashChild {
    static let fixedKeyData = Data(repeating: 0x53, count: 32)
    static let fixedEdition = UUID(uuidString: "C0FFEE00-0000-4000-8000-000000000002")!
    static let copyBytes: Data = {
        var bytes = Data([0xFF, 0xD8, 0xFF, 0xE1])
        var state = UInt64(99)
        while bytes.count < 2048 {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            withUnsafeBytes(of: state.bigEndian) { bytes.append(contentsOf: $0) }
        }
        return Data(bytes.prefix(2048))
    }()

    static func run(root: URL, account: String, target: UInt64) -> Never {
        do {
            try sequence(root: root, account: account, target: target)
        } catch {
            FileHandle.standardError.write(Data("staging crash child failed: \(error)\n".utf8))
            _exit(74)
        }
        _exit(75)
    }

    private static func sequence(root: URL, account: String, target: UInt64) throws {
        let key = SymmetricKey(data: fixedKeyData)
        let store = CredentialStore(directory: root, account: account, loadKey: { key })
        _ = try store.prepare(edition: fixedEdition, count: 1)

        var revision: UInt64 = 0
        let snapshot = stagingBytes(7)
        var publication = try store.apply(edition: fixedEdition, revision: revision, event: .approve(snapshot: snapshot))
        revision = publication.revision
        publication = try store.apply(
            edition: fixedEdition, revision: revision,
            event: .begin(.sign(0), snapshot: snapshot, requestDigest: stagingBytes(40))
        )
        revision = publication.revision
        guard let pending = publication.pending else { throw CredentialStore.Problem.invalid }

        if target == 1 {
            // Crash window one: bytes staged, the `.signed` event never recorded.
            try store.stageCopy(edition: fixedEdition, index: 0, bytes: copyBytes)
            _exit(73)
        }

        _ = try store.applySignedStaged(
            edition: fixedEdition, revision: revision,
            id: pending.id, store: stagingBytes(61, count: 64), copyBytes: copyBytes
        )
        // Crash window two: the paired commit is durable.
        _exit(73)
    }
}
#endif
