#if CREDENTIAL_STORE_CHECKS
import Foundation
import CryptoKit
import Darwin

private func lifecycleBytes(_ seed: Int, count: Int = 32) -> Data {
    Data((0..<count).map { UInt8((seed + $0) % 251) })
}

private func expectLifecycleInvalid(_ label: String, _ operation: () throws -> Void) {
    do {
        try operation()
        CredentialStoreChecks.check(label, false, "unexpected success")
    } catch CredentialStore.Problem.invalid {
        CredentialStoreChecks.check(label, true)
    } catch {
        CredentialStoreChecks.check(label, false, "\(error)")
    }
}

private func expectLifecycleUnavailable(_ label: String, _ operation: () throws -> Void) {
    do {
        try operation()
        CredentialStoreChecks.check(label, false, "unexpected success")
    } catch CredentialStore.Problem.unavailable {
        CredentialStoreChecks.check(label, true)
    } catch {
        CredentialStoreChecks.check(label, false, "\(error)")
    }
}

private func expectLifecycleDamaged(_ label: String, _ operation: () throws -> Void) {
    do {
        try operation()
        CredentialStoreChecks.check(label, false, "unexpected success")
    } catch CredentialStore.Problem.damaged {
        CredentialStoreChecks.check(label, true)
    } catch {
        CredentialStoreChecks.check(label, false, "\(error)")
    }
}

private func expectLifecycleExists(_ label: String, _ operation: () throws -> Void) {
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
private final class LifecycleFixture: @unchecked Sendable {
    let root: URL
    let account: String
    let key: SymmetricKey
    let store: CredentialStore
    let edition: UUID
    let prepared: [CredentialStore.Prepared]

    init(count: Int = 2) throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-lifecycle-checks-\(UUID().uuidString)")
        try FileManager.default.createDirectory(
            at: root,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        account = "lifecycle-account-\(UUID().uuidString)"
        key = SymmetricKey(size: .bits256)
        edition = UUID()
        let keyCopy = key
        store = CredentialStore(directory: root, account: account, loadKey: { keyCopy })
        prepared = try store.prepare(edition: edition, count: count)
    }

    func cleanup() {
        try? FileManager.default.removeItem(at: root)
    }

    func fresh() -> CredentialStore {
        CredentialStore(directory: root, account: account, loadKey: { self.key })
    }

    func publication() throws -> CredentialStore.Publication {
        try fresh().publication(edition: edition)
    }

    func fileData() throws -> Data {
        try Data(contentsOf: root.appendingPathComponent(edition.uuidString + ".credential"))
    }

    func accept(
        _ event: CredentialStore.Event,
        revision: inout UInt64
    ) throws -> CredentialStore.Publication {
        let before = revision
        let result = try store.apply(edition: edition, revision: before, event: event)
        CredentialStoreChecks.check("accepted event at revision \(before) bumps exactly once", result.revision == before + 1,
                                    "got \(result.revision)")
        revision = result.revision
        let reread = try publication()
        CredentialStoreChecks.check("fresh store reads revision \(revision)", reread == result)
        if case .begin(let operation, _, _) = event {
            CredentialStoreChecks.check("lost response for \(operation) remains uncertain on restart", reread.pending != nil)
        }
        return result
    }

    func approveAll(snapshot: Data, revision: inout UInt64) throws {
        _ = try accept(.approve(snapshot: snapshot), revision: &revision)
    }

    func signAndSealAll(snapshot: Data, revision: inout UInt64) throws {
        for index in prepared.indices {
            var publication = try accept(
                .begin(.sign(index), snapshot: snapshot, requestDigest: lifecycleBytes(40 + index)),
                revision: &revision
            )
            let token = try requirePending(publication)
            if index == 0 {
                expectLifecycleInvalid("signed completion with wrong token is rejected") {
                    _ = try store.apply(edition: edition, revision: publication.revision,
                                        event: .signed(UUID(), store: storeBytes(index)))
                }
                expectLifecycleInvalid("empty signing evidence is rejected") {
                    _ = try store.apply(edition: edition, revision: publication.revision,
                                        event: .signed(token, store: Data()))
                }
                expectLifecycleInvalid("oversized signing evidence is rejected") {
                    _ = try store.apply(edition: edition, revision: publication.revision,
                                        event: .signed(token, store: Data(repeating: 1, count: 262_145)))
                }
            }
            publication = try accept(.signed(token, store: storeBytes(index)), revision: &revision)
            _ = try accept(.seal(index, finalDigest: finalDigest(index)), revision: &revision)
        }
    }

    func registerAll(snapshot: Data, revision: inout UInt64) throws {
        for index in prepared.indices {
            var publication = try accept(
                .begin(.register(index), snapshot: snapshot, requestDigest: lifecycleBytes(60 + index)),
                revision: &revision
            )
            let token = try requirePending(publication)
            guard let storeID = publication.items[index].storeID else { throw CredentialStore.Problem.invalid }
            if index == 0 {
                expectLifecycleInvalid("registered completion with wrong storeID is rejected") {
                    _ = try store.apply(edition: edition, revision: publication.revision,
                                        event: .registered(token, storeID: lifecycleBytes(230), verifiedReceipt: receiptBytes(index)))
                }
                expectLifecycleInvalid("registered completion with missing receipt is rejected") {
                    _ = try store.apply(edition: edition, revision: publication.revision,
                                        event: .registered(token, storeID: storeID, verifiedReceipt: Data()))
                }
            }
            publication = try accept(
                .registered(token, storeID: storeID, verifiedReceipt: receiptBytes(index)),
                revision: &revision
            )
        }
    }

    func uploadAll(snapshot: Data, revision: inout UInt64) throws {
        for index in prepared.indices {
            var publication = try accept(
                .begin(.upload(index), snapshot: snapshot, requestDigest: lifecycleBytes(80 + index)),
                revision: &revision
            )
            let token = try requirePending(publication)
            guard let finalDigest = publication.items[index].finalDigest else { throw CredentialStore.Problem.invalid }
            if index == 0 {
                expectLifecycleInvalid("uploaded completion with wrong digest is rejected") {
                    _ = try store.apply(edition: edition, revision: publication.revision,
                                        event: .uploaded(token, verifiedDigest: lifecycleBytes(231)))
                }
            }
            publication = try accept(.uploaded(token, verifiedDigest: finalDigest), revision: &revision)
        }
    }

    func verifyFolder(snapshot: Data, revision: inout UInt64) throws {
        let publication = try publication()
        let digests = publication.items.map { $0.finalDigest ?? Data() }
        let folder = try CredentialStore.verifiedFolderDigest(sealedDigests: digests)
        expectLifecycleInvalid("verified folder with wrong digest is rejected") {
            _ = try store.apply(edition: edition, revision: revision,
                                event: .verifiedFolder(snapshot: snapshot, digest: lifecycleBytes(232)))
        }
        _ = try accept(.verifiedFolder(snapshot: snapshot, digest: folder), revision: &revision)
    }

    func advanceToVerified(snapshot: Data, revision: inout UInt64) throws {
        try approveAll(snapshot: snapshot, revision: &revision)
        try signAndSealAll(snapshot: snapshot, revision: &revision)
        try registerAll(snapshot: snapshot, revision: &revision)
        try uploadAll(snapshot: snapshot, revision: &revision)
        try verifyFolder(snapshot: snapshot, revision: &revision)
    }

    func requirePending(_ publication: CredentialStore.Publication) throws -> UUID {
        guard let id = publication.pending?.id else { throw CredentialStore.Problem.invalid }
        return id
    }

    func storeBytes(_ index: Int) -> Data {
        lifecycleBytes(110 + index * 11, count: 96)
    }

    func finalDigest(_ index: Int) -> Data {
        lifecycleBytes(150 + index * 13)
    }

    func receiptBytes(_ index: Int) -> Data {
        lifecycleBytes(190 + index * 17, count: 24)
    }
}

enum CredentialLifecycleChecks {
    static func run() throws {
        try happyPathBackupAndWithdrawal()
        try negativeAndRetryChecks()
        try abandonmentChecks()
        try reducerHardeningChecks()
        try incoherentSchemaChecks()
        try backupAncestryChecks()
        try damageLockedAndRestoreChecks()
        try writeInterruptionChecks()
        try directoryLockCheck()
        try crashRecoveryChecks()
    }

    private static func happyPathBackupAndWithdrawal() throws {
        let fixture = try LifecycleFixture()
        defer { fixture.cleanup() }
        let snapshot = lifecycleBytes(7)
        var revision: UInt64 = 0

        let initial = try fixture.publication()
        CredentialStoreChecks.check("v1 prepared file opens as revision zero", initial.revision == 0)
        CredentialStoreChecks.check("v1 prepared file starts with prepared items",
              initial.items.count == 2 && initial.items.allSatisfy { $0.stage == .prepared })
        CredentialStoreChecks.check("initial publication is not uncertain", !initial.uncertain)
        CredentialStoreChecks.check("prepared file starts as version one", try fixture.fileData().first == 1)

        try fixture.advanceToVerified(snapshot: snapshot, revision: &revision)

        var publication = try fixture.accept(
            .begin(.link, snapshot: snapshot, requestDigest: lifecycleBytes(100)),
            revision: &revision
        )
        let linkToken = try fixture.requirePending(publication)
        expectLifecycleInvalid("linked completion with wrong token is rejected") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: publication.revision,
                                        event: .linked(UUID(), linkID: "link-check"))
        }
        publication = try fixture.accept(.linked(linkToken, linkID: "link-check"), revision: &revision)
        CredentialStoreChecks.check("link applies edition-wide",
              publication.linkID == "link-check" && publication.items.allSatisfy { $0.stage == .linked })

        publication = try fixture.accept(
            .begin(.publish, snapshot: snapshot, requestDigest: lifecycleBytes(101)),
            revision: &revision
        )
        let publishToken = try fixture.requirePending(publication)
        expectLifecycleInvalid("published completion with wrong token is rejected") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: publication.revision,
                                        event: .published(UUID(), galleryID: "gallery-check"))
        }
        publication = try fixture.accept(.published(publishToken, galleryID: "gallery-check"), revision: &revision)
        CredentialStoreChecks.check("publish applies edition-wide in order",
              publication.galleryID == "gallery-check" && publication.items.allSatisfy { $0.stage == .published })
        CredentialStoreChecks.check("two-item happy path reaches expected revision", publication.revision == 20,
                                    "got \(publication.revision)")
        CredentialStoreChecks.check("v1 input upgraded to version two", try fixture.fileData().first == 2)
        CredentialStoreChecks.check("read returns ordered v1 identities after upgrade",
              try fixture.fresh().read(edition: fixture.edition) == fixture.prepared)

        let diskBytes = try fixture.fileData()
        let backup = try fixture.store.backup(edition: fixture.edition, passphrase: "correct horse battery staple")
        CredentialStoreChecks.check("disk contains no plaintext account",
              diskBytes.range(of: Data(fixture.account.utf8)) == nil)
        CredentialStoreChecks.check("disk contains no plaintext secrets",
              fixture.prepared.allSatisfy { diskBytes.range(of: Data($0.secret.utf8)) == nil })
        CredentialStoreChecks.check("backup contains no plaintext account",
              backup.range(of: Data(fixture.account.utf8)) == nil)
        CredentialStoreChecks.check("backup contains no plaintext secrets",
              fixture.prepared.allSatisfy { backup.range(of: Data($0.secret.utf8)) == nil })
        CredentialStoreChecks.check("backup contains no plaintext codes",
              fixture.prepared.allSatisfy { backup.range(of: Data($0.code.utf8)) == nil })

        expectLifecycleDamaged("backup restore with wrong passphrase is rejected") {
            _ = try fixture.store.restore(backup, passphrase: "wrong passphrase")
        }
        let wrongAccount = CredentialStore(directory: fixture.root, account: "wrong-account", loadKey: { fixture.key })
        expectLifecycleDamaged("backup restore under wrong account is rejected") {
            _ = try wrongAccount.restore(backup, passphrase: "correct horse battery staple")
        }
        var corruptBackup = backup
        corruptBackup[corruptBackup.count - 1] ^= 1
        expectLifecycleDamaged("corrupt backup is rejected") {
            _ = try fixture.store.restore(corruptBackup, passphrase: "correct horse battery staple")
        }
        expectLifecycleDamaged("truncated backup is rejected") {
            _ = try fixture.store.restore(Data(backup.dropLast(3)), passphrase: "correct horse battery staple")
        }
        CredentialStoreChecks.check("duplicate backup restore is idempotent",
              try fixture.store.restore(backup, passphrase: "correct horse battery staple") == fixture.edition)

        publication = try fixture.accept(.requestWithdrawal(0), revision: &revision)
        publication = try fixture.accept(
            .begin(.withdraw(0), snapshot: lifecycleBytes(240), requestDigest: lifecycleBytes(102)),
            revision: &revision
        )
        let withdrawalToken = try fixture.requirePending(publication)
        guard let storeID = publication.items[0].storeID else { throw CredentialStore.Problem.invalid }
        publication = try fixture.accept(.withdrawn(withdrawalToken, storeID: storeID), revision: &revision)
        CredentialStoreChecks.check("partial withdrawal retains published link and gallery",
              publication.items[0].removal == .withdrawn && publication.items[1].removal == .none
              && publication.linkID == "link-check" && publication.galleryID == "gallery-check")

        let revisionBeforeOlderRestore = publication.revision
        CredentialStoreChecks.check("older backup restore leaves newer local state intact",
              try fixture.store.restore(backup, passphrase: "correct horse battery staple") == fixture.edition)
        CredentialStoreChecks.check("older backup restore does not rewind revision",
              try fixture.publication().revision == revisionBeforeOlderRestore)
    }

    private static func negativeAndRetryChecks() throws {
        let fixture = try LifecycleFixture()
        defer { fixture.cleanup() }
        let snapshot = lifecycleBytes(8)
        var revision: UInt64 = 0

        expectLifecycleInvalid("sign begin before approval is rejected") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: revision,
                                        event: .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(1)))
        }
        expectLifecycleInvalid("seal before signing is rejected") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: revision,
                                        event: .seal(0, finalDigest: lifecycleBytes(2)))
        }
        expectLifecycleInvalid("invalid sign index is rejected") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: revision,
                                        event: .begin(.sign(99), snapshot: snapshot, requestDigest: lifecycleBytes(3)))
        }

        try fixture.approveAll(snapshot: snapshot, revision: &revision)
        expectLifecycleInvalid("stale revision is rejected") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: 0,
                                        event: .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(4)))
        }
        expectLifecycleInvalid("register before every item is sealed is rejected") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: revision,
                                        event: .begin(.register(0), snapshot: snapshot, requestDigest: lifecycleBytes(5)))
        }
        expectLifecycleInvalid("link before verified folder is rejected") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: revision,
                                        event: .begin(.link, snapshot: snapshot, requestDigest: lifecycleBytes(6)))
        }
        expectLifecycleInvalid("upload before registration is rejected") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: revision,
                                        event: .begin(.upload(0), snapshot: snapshot, requestDigest: lifecycleBytes(22)))
        }
        expectLifecycleInvalid("publish before link is rejected") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: revision,
                                        event: .begin(.publish, snapshot: snapshot, requestDigest: lifecycleBytes(23)))
        }

        var publication = try fixture.accept(
            .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(9)),
            revision: &revision
        )
        let token = try fixture.requirePending(publication)
        publication = try fixture.accept(.confirmedNotApplied(token), revision: &revision)
        CredentialStoreChecks.check("confirmed not applied clears uncertainty", publication.pending == nil)
        expectLifecycleInvalid("conflicting retry digest after proof is rejected") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: publication.revision,
                                        event: .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(10)))
        }
        publication = try fixture.accept(
            .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(9)),
            revision: &revision
        )
        CredentialStoreChecks.check("same digest retry after proof is accepted", publication.pending != nil)
        publication = try fixture.accept(.confirmedNotApplied(try fixture.requirePending(publication)), revision: &revision)

        let crossDigest = try LifecycleFixture()
        defer { crossDigest.cleanup() }
        var crossRevision: UInt64 = 0
        try crossDigest.approveAll(snapshot: snapshot, revision: &crossRevision)
        var crossPublication = try crossDigest.accept(
            .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(120)),
            revision: &crossRevision
        )
        crossPublication = try crossDigest.accept(
            .confirmedNotApplied(try crossDigest.requirePending(crossPublication)),
            revision: &crossRevision
        )
        expectLifecycleInvalid("reusing another operation's failed digest is rejected") {
            _ = try crossDigest.store.apply(edition: crossDigest.edition, revision: crossPublication.revision,
                                            event: .begin(.sign(1), snapshot: snapshot, requestDigest: lifecycleBytes(120)))
        }
        CredentialStoreChecks.check("rejected cross-operation digest leaves no pending state",
              try crossDigest.publication().pending == nil && crossDigest.publication().revision == crossPublication.revision)
        crossPublication = try crossDigest.accept(
            .begin(.sign(1), snapshot: snapshot, requestDigest: lifecycleBytes(121)),
            revision: &crossRevision
        )
        crossPublication = try crossDigest.accept(
            .confirmedNotApplied(try crossDigest.requirePending(crossPublication)),
            revision: &crossRevision
        )
        CredentialStoreChecks.check("own digest for a different operation is accepted and cleared",
              crossPublication.pending == nil && crossPublication.notApplied.count == 2)

        let repeated = try LifecycleFixture()
        defer { repeated.cleanup() }
        var repeatedRevision: UInt64 = 0
        try repeated.approveAll(snapshot: snapshot, revision: &repeatedRevision)
        var repeatedPublication = try repeated.accept(
            .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(24)),
            revision: &repeatedRevision
        )
        let repeatedToken = try repeated.requirePending(repeatedPublication)
        _ = try repeated.accept(.signed(repeatedToken, store: Data(repeating: 5, count: 32)), revision: &repeatedRevision)
        repeatedPublication = try repeated.accept(
            .begin(.sign(1), snapshot: snapshot, requestDigest: lifecycleBytes(25)),
            revision: &repeatedRevision
        )
        let repeatedTokenTwo = try repeated.requirePending(repeatedPublication)
        expectLifecycleInvalid("repeated store IDs are rejected") {
            _ = try repeated.store.apply(edition: repeated.edition, revision: repeatedPublication.revision,
                                         event: .signed(repeatedTokenTwo, store: Data(repeating: 5, count: 32)))
        }

        let mismatch = try LifecycleFixture()
        defer { mismatch.cleanup() }
        var mismatchRevision: UInt64 = 0
        try mismatch.approveAll(snapshot: snapshot, revision: &mismatchRevision)
        let mismatchBefore = mismatchRevision
        let abandoned = try mismatch.store.apply(
            edition: mismatch.edition,
            revision: mismatchBefore,
            event: .begin(.sign(0), snapshot: lifecycleBytes(99), requestDigest: lifecycleBytes(11))
        )
        mismatchRevision = abandoned.revision
        CredentialStoreChecks.check("approval mismatch accepted event bumps exactly once", abandoned.revision == mismatchBefore + 1)
        CredentialStoreChecks.check("approval mismatch persists visible abandonment",
              abandoned.abandoned && abandoned.pending == nil)
        CredentialStoreChecks.check("approval mismatch is durable through a fresh store",
              try mismatch.publication() == abandoned)
        expectLifecycleInvalid("abandoned publication cannot resume publishing") {
            _ = try mismatch.store.apply(edition: mismatch.edition, revision: abandoned.revision,
                                         event: .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(12)))
        }
    }

    private static func abandonmentChecks() throws {
        let snapshot = lifecycleBytes(12)

        let registration = try LifecycleFixture()
        defer { registration.cleanup() }
        var registrationRevision: UInt64 = 0
        try registration.approveAll(snapshot: snapshot, revision: &registrationRevision)
        try registration.signAndSealAll(snapshot: snapshot, revision: &registrationRevision)
        var publication = try registration.accept(
            .begin(.register(0), snapshot: snapshot, requestDigest: lifecycleBytes(13)),
            revision: &registrationRevision
        )
        let registerToken = try registration.requirePending(publication)
        publication = try registration.accept(.abandon, revision: &registrationRevision)
        CredentialStoreChecks.check("abandon preserves pending registration uncertainty", publication.pending != nil)
        guard let storeID = publication.items[0].storeID else { throw CredentialStore.Problem.invalid }
        publication = try registration.accept(
            .registered(registerToken, storeID: storeID, verifiedReceipt: registration.receiptBytes(0)),
            revision: &registrationRevision
        )
        CredentialStoreChecks.check("late registration truth is recorded and withdrawal pending",
              publication.items[0].stage == .registered && publication.items[0].removal == .pending)
        expectLifecycleInvalid("abandoned registration cannot continue publishing") {
            _ = try registration.store.apply(edition: registration.edition, revision: publication.revision,
                                             event: .begin(.register(1), snapshot: snapshot, requestDigest: lifecycleBytes(14)))
        }

        let sealedLate = try LifecycleFixture()
        defer { sealedLate.cleanup() }
        var sealedLateRevision: UInt64 = 0
        try sealedLate.approveAll(snapshot: snapshot, revision: &sealedLateRevision)
        var sealedLatePublication = try sealedLate.accept(
            .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(26)),
            revision: &sealedLateRevision
        )
        let signToken = try sealedLate.requirePending(sealedLatePublication)
        _ = try sealedLate.accept(.abandon, revision: &sealedLateRevision)
        sealedLatePublication = try sealedLate.accept(
            .signed(signToken, store: sealedLate.storeBytes(0)),
            revision: &sealedLateRevision
        )
        expectLifecycleInvalid("abandonment blocks local sealing progress") {
            _ = try sealedLate.store.apply(edition: sealedLate.edition, revision: sealedLatePublication.revision,
                                           event: .seal(0, finalDigest: sealedLate.finalDigest(0)))
        }

        let link = try LifecycleFixture()
        defer { link.cleanup() }
        var linkRevision: UInt64 = 0
        try link.advanceToVerified(snapshot: snapshot, revision: &linkRevision)
        publication = try link.accept(
            .begin(.link, snapshot: snapshot, requestDigest: lifecycleBytes(15)),
            revision: &linkRevision
        )
        let linkToken = try link.requirePending(publication)
        publication = try link.accept(.abandon, revision: &linkRevision)
        CredentialStoreChecks.check("abandon during link marks registered items for withdrawal",
              publication.items.allSatisfy { $0.removal == .pending })
        publication = try link.accept(.linked(linkToken, linkID: "late-link"), revision: &linkRevision)
        CredentialStoreChecks.check("late link truth is retained without resuming",
              publication.abandoned && publication.linkID == "late-link" && publication.galleryID == nil)
        expectLifecycleInvalid("abandoned link cannot continue to publish") {
            _ = try link.store.apply(edition: link.edition, revision: publication.revision,
                                     event: .begin(.publish, snapshot: snapshot, requestDigest: lifecycleBytes(16)))
        }
    }

    private static func damageLockedAndRestoreChecks() throws {
        let fixture = try LifecycleFixture()
        defer { fixture.cleanup() }
        let snapshot = lifecycleBytes(17)
        var revision: UInt64 = 0
        try fixture.approveAll(snapshot: snapshot, revision: &revision)

        let unknownEdition = UUID()
        let unknownFile = fixture.root.appendingPathComponent(unknownEdition.uuidString + ".credential")
        let unknownBytes = Data([99, 1, 2, 3])
        try unknownBytes.write(to: unknownFile)
        expectLifecycleDamaged("unknown publication version is rejected") {
            _ = try fixture.fresh().publication(edition: unknownEdition)
        }
        expectLifecycleDamaged("apply never overwrites unknown version") {
            _ = try fixture.store.apply(edition: unknownEdition, revision: 0,
                                        event: .approve(snapshot: snapshot))
        }
        CredentialStoreChecks.check("unknown version bytes are preserved", try Data(contentsOf: unknownFile) == unknownBytes)
        CredentialStoreChecks.check("editions discovery includes damaged identifiers",
              try fixture.fresh().editions().contains(unknownEdition))

        let originalBytes = try fixture.fileData()
        let locked = CredentialStore(directory: fixture.root, account: fixture.account) {
            throw CredentialStore.Problem.unavailable
        }
        expectLifecycleUnavailable("locked account cannot open publication") {
            _ = try locked.publication(edition: fixture.edition)
        }
        expectLifecycleUnavailable("locked account cannot discover editions") {
            _ = try locked.editions()
        }
        expectLifecycleUnavailable("locked account cannot apply an event") {
            _ = try locked.apply(edition: fixture.edition, revision: revision, event: .abandon)
        }
        CredentialStoreChecks.check("locked account failure preserves the file", try fixture.fileData() == originalBytes)

        let backupFixture = try LifecycleFixture()
        defer { backupFixture.cleanup() }
        var backupRevision: UInt64 = 0
        try backupFixture.approveAll(snapshot: snapshot, revision: &backupRevision)
        let backup = try backupFixture.store.backup(edition: backupFixture.edition, passphrase: "restore passphrase")
        let protected = try backupFixture.fileData()
        var damaged = protected
        damaged[damaged.count - 1] ^= 1
        let damagedFile = backupFixture.root.appendingPathComponent(backupFixture.edition.uuidString + ".credential")
        try damaged.write(to: damagedFile)
        expectLifecycleDamaged("backup never restores over damaged local state") {
            _ = try backupFixture.store.restore(backup, passphrase: "restore passphrase")
        }
        CredentialStoreChecks.check("damaged local state is preserved during restore", try Data(contentsOf: damagedFile) == damaged)
        expectLifecycleInvalid("empty backup passphrase is rejected") {
            _ = try backupFixture.store.backup(edition: backupFixture.edition, passphrase: "")
        }

        let newer = try LifecycleFixture()
        defer { newer.cleanup() }
        var newerRevision: UInt64 = 0
        try newer.approveAll(snapshot: snapshot, revision: &newerRevision)
        let olderFileBytes = try newer.fileData()
        _ = try newer.accept(.abandon, revision: &newerRevision)
        let newerBackup = try newer.store.backup(edition: newer.edition, passphrase: "restore passphrase")
        let newerFile = newer.root.appendingPathComponent(newer.edition.uuidString + ".credential")
        try olderFileBytes.write(to: newerFile)
        expectLifecycleExists("newer distinct backup requires manual resolution") {
            _ = try newer.store.restore(newerBackup, passphrase: "restore passphrase")
        }

        let missing = try LifecycleFixture()
        defer { missing.cleanup() }
        var missingRevision: UInt64 = 0
        try missing.approveAll(snapshot: snapshot, revision: &missingRevision)
        let missingBackup = try missing.store.backup(edition: missing.edition, passphrase: "restore passphrase")
        let missingFile = missing.root.appendingPathComponent(missing.edition.uuidString + ".credential")
        try FileManager.default.removeItem(at: missingFile)
        CredentialStoreChecks.check("missing edition restore returns its edition",
              try missing.store.restore(missingBackup, passphrase: "restore passphrase") == missing.edition)
        let recovered = try missing.publication()
        CredentialStoreChecks.check("missing restore is recovery-only and uncertain",
              recovered.recoveryMayHaveRemoteEffects && recovered.uncertain)
        CredentialStoreChecks.check("missing restore treats a stale link as possibly live", recovered.linkMayBeLive)
        CredentialStoreChecks.check("missing restore does not auto-withdraw",
              recovered.items.allSatisfy { $0.removal == .none })
        expectLifecycleInvalid("recovery-only restore cannot resume publication") {
            _ = try missing.store.apply(edition: missing.edition, revision: recovered.revision,
                                        event: .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(18)))
        }

        let bootstrapRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-restore-bootstrap-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: bootstrapRoot, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: bootstrapRoot) }
        final class MintedKeyBox: @unchecked Sendable { var key: SymmetricKey? }
        let mintedKey = MintedKeyBox()
        let bootstrap = CredentialStore(
            directory: bootstrapRoot,
            account: missing.account,
            loadKey: {
                guard let key = mintedKey.key else { throw CredentialStore.Problem.unavailable }
                return key
            },
            createKey: {
                let key = SymmetricKey(size: .bits256)
                mintedKey.key = key
                return key
            }
        )
        CredentialStoreChecks.check("empty-device backup restore can provision a guarded key",
              try bootstrap.restore(missingBackup, passphrase: "restore passphrase") == missing.edition && mintedKey.key != nil)
        CredentialStoreChecks.check("empty-device restore opens with the new guarded key",
              try bootstrap.publication(edition: missing.edition).recoveryMayHaveRemoteEffects == true)
    }

    private static func writeInterruptionChecks() throws {
        let fixture = try LifecycleFixture()
        defer { fixture.cleanup() }
        let snapshot = lifecycleBytes(19)
        var revision: UInt64 = 0
        try fixture.approveAll(snapshot: snapshot, revision: &revision)
        let before = try fixture.fileData()

        CredentialStoreTestHooks.beforeInstallWriteFailure = true
        expectLifecycleUnavailable("before-install ENOSPC leaves the old snapshot") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: revision,
                                        event: .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(20)))
        }
        CredentialStoreTestHooks.beforeInstallWriteFailure = false
        CredentialStoreChecks.check("before-install failure preserves bytes", try fixture.fileData() == before)
        CredentialStoreChecks.check("before-install failure reopens old valid snapshot",
              try fixture.publication().revision == revision)

        CredentialStoreTestHooks.afterRenameInterruption = true
        do {
            _ = try fixture.store.apply(edition: fixture.edition, revision: revision,
                                        event: .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(20)))
            CredentialStoreChecks.check("after-rename interruption reports failure", false, "unexpected success")
        } catch CredentialStore.Problem.unavailable {
            CredentialStoreChecks.check("after-rename interruption reports failure", true)
        } catch {
            CredentialStoreChecks.check("after-rename interruption reports failure", false, "\(error)")
        }
        CredentialStoreTestHooks.afterRenameInterruption = false
        let reopened = try fixture.publication()
        CredentialStoreChecks.check("after-rename interruption reopens new valid snapshot",
              reopened.revision == revision + 1 && reopened.pending != nil)
    }

    private static func reducerHardeningChecks() throws {
        let snapshot = lifecycleBytes(31)

        let sealing = try LifecycleFixture()
        defer { sealing.cleanup() }
        var sealingRevision: UInt64 = 0
        try sealing.approveAll(snapshot: snapshot, revision: &sealingRevision)
        var publication = try sealing.accept(
            .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(32)),
            revision: &sealingRevision
        )
        let signToken = try sealing.requirePending(publication)
        publication = try sealing.accept(.signed(signToken, store: sealing.storeBytes(0)), revision: &sealingRevision)
        publication = try sealing.accept(
            .begin(.sign(1), snapshot: snapshot, requestDigest: lifecycleBytes(33)),
            revision: &sealingRevision
        )
        expectLifecycleInvalid("seal cannot advance while another request is pending") {
            _ = try sealing.store.apply(edition: sealing.edition, revision: publication.revision,
                                        event: .seal(0, finalDigest: sealing.finalDigest(0)))
        }

        let abandoning = try LifecycleFixture()
        defer { abandoning.cleanup() }
        var abandoningRevision: UInt64 = 0
        try abandoning.approveAll(snapshot: snapshot, revision: &abandoningRevision)
        publication = try abandoning.accept(.abandon, revision: &abandoningRevision)
        expectLifecycleInvalid("repeated abandon is rejected") {
            _ = try abandoning.store.apply(edition: abandoning.edition, revision: publication.revision, event: .abandon)
        }

        let published = try LifecycleFixture()
        defer { published.cleanup() }
        var publishedRevision: UInt64 = 0
        try published.advanceToVerified(snapshot: snapshot, revision: &publishedRevision)
        publication = try published.accept(
            .begin(.link, snapshot: snapshot, requestDigest: lifecycleBytes(34)),
            revision: &publishedRevision
        )
        publication = try published.accept(.linked(try published.requirePending(publication), linkID: "link-hard"),
                                           revision: &publishedRevision)
        publication = try published.accept(
            .begin(.publish, snapshot: snapshot, requestDigest: lifecycleBytes(35)),
            revision: &publishedRevision
        )
        publication = try published.accept(.published(try published.requirePending(publication), galleryID: "gallery-hard"),
                                           revision: &publishedRevision)
        expectLifecycleInvalid("begin withdrawal without pending removal is rejected") {
            _ = try published.store.apply(edition: published.edition, revision: publication.revision,
                                          event: .begin(.withdraw(0), snapshot: lifecycleBytes(36), requestDigest: lifecycleBytes(37)))
        }
        publication = try published.accept(.requestWithdrawal(0), revision: &publishedRevision)
        expectLifecycleInvalid("duplicate withdrawal request is rejected") {
            _ = try published.store.apply(edition: published.edition, revision: publication.revision,
                                          event: .requestWithdrawal(0))
        }
        let publishedState = try published.publication()
        expectLifecycleInvalid("mismatched begin on a published edition is rejected") {
            _ = try published.store.apply(edition: published.edition, revision: publishedState.revision,
                                          event: .begin(.link, snapshot: lifecycleBytes(38), requestDigest: lifecycleBytes(39)))
        }
        CredentialStoreChecks.check("rejected begin on published edition is not silently abandoned",
              try published.publication() == publishedState && !published.publication().abandoned)

        let unregistered = try LifecycleFixture()
        defer { unregistered.cleanup() }
        var unregisteredRevision: UInt64 = 0
        try unregistered.approveAll(snapshot: snapshot, revision: &unregisteredRevision)
        expectLifecycleInvalid("withdrawal request on unregistered item is rejected") {
            _ = try unregistered.store.apply(edition: unregistered.edition, revision: unregisteredRevision,
                                             event: .requestWithdrawal(0))
        }
        expectLifecycleInvalid("begin withdrawal on unregistered item is rejected") {
            _ = try unregistered.store.apply(edition: unregistered.edition, revision: unregisteredRevision,
                                             event: .begin(.withdraw(0), snapshot: lifecycleBytes(41), requestDigest: lifecycleBytes(42)))
        }

        let uploaded = try LifecycleFixture()
        defer { uploaded.cleanup() }
        var uploadedRevision: UInt64 = 0
        try uploaded.approveAll(snapshot: snapshot, revision: &uploadedRevision)
        try uploaded.signAndSealAll(snapshot: snapshot, revision: &uploadedRevision)
        try uploaded.registerAll(snapshot: snapshot, revision: &uploadedRevision)
        try uploaded.uploadAll(snapshot: snapshot, revision: &uploadedRevision)
        publication = try uploaded.accept(.abandon, revision: &uploadedRevision)
        let abandonedDigests = publication.items.map { $0.finalDigest ?? Data() }
        let abandonedFolder = try CredentialStore.verifiedFolderDigest(sealedDigests: abandonedDigests)
        expectLifecycleInvalid("verified folder is blocked while abandoned") {
            _ = try uploaded.store.apply(edition: uploaded.edition, revision: publication.revision,
                                         event: .verifiedFolder(snapshot: snapshot, digest: abandonedFolder))
        }

        let mismatch = try LifecycleFixture()
        defer { mismatch.cleanup() }
        var mismatchRevision: UInt64 = 0
        try mismatch.approveAll(snapshot: snapshot, revision: &mismatchRevision)
        try mismatch.signAndSealAll(snapshot: snapshot, revision: &mismatchRevision)
        try mismatch.registerAll(snapshot: snapshot, revision: &mismatchRevision)
        try mismatch.uploadAll(snapshot: snapshot, revision: &mismatchRevision)
        let mismatchDigests = try mismatch.publication().items.map { $0.finalDigest ?? Data() }
        let mismatchFolder = try CredentialStore.verifiedFolderDigest(sealedDigests: mismatchDigests)
        publication = try mismatch.accept(
            .verifiedFolder(snapshot: lifecycleBytes(43), digest: mismatchFolder),
            revision: &mismatchRevision
        )
        CredentialStoreChecks.check("verify-folder snapshot mismatch persists visible abandonment",
              publication.abandoned && publication.pending == nil)
        CredentialStoreChecks.check("verify-folder mismatch marks confirmed registrations for withdrawal",
              publication.items.allSatisfy { $0.removal == .pending })
        CredentialStoreChecks.check("verify-folder mismatch abandonment is durable",
              try mismatch.publication() == publication)
        expectLifecycleInvalid("verify-folder mismatch blocks further publishing") {
            _ = try mismatch.store.apply(edition: mismatch.edition, revision: publication.revision,
                                         event: .verifiedFolder(snapshot: snapshot, digest: mismatchFolder))
        }

        let recovery = try LifecycleFixture()
        defer { recovery.cleanup() }
        var recoveryRevision: UInt64 = 0
        try recovery.approveAll(snapshot: snapshot, revision: &recoveryRevision)
        try recovery.signAndSealAll(snapshot: snapshot, revision: &recoveryRevision)
        try recovery.registerAll(snapshot: snapshot, revision: &recoveryRevision)
        try recovery.uploadAll(snapshot: snapshot, revision: &recoveryRevision)
        let recoveryBackup = try recovery.store.backup(edition: recovery.edition, passphrase: "recovery pass")
        let recoveryDigests = try recovery.publication().items.map { $0.finalDigest ?? Data() }
        let recoveryFolder = try CredentialStore.verifiedFolderDigest(sealedDigests: recoveryDigests)
        try FileManager.default.removeItem(at: recovery.root.appendingPathComponent(recovery.edition.uuidString + ".credential"))
        _ = try recovery.store.restore(recoveryBackup, passphrase: "recovery pass")
        let recovered = try recovery.publication()
        expectLifecycleInvalid("verified folder is blocked for recovery-only state") {
            _ = try recovery.store.apply(edition: recovery.edition, revision: recovered.revision,
                                         event: .verifiedFolder(snapshot: snapshot, digest: recoveryFolder))
        }
    }

    private static func relineage(_ publication: CredentialStore.Publication) throws -> CredentialStore.Publication {
        var copy = publication
        guard copy.revision > 0, !copy.lineage.isEmpty else { return copy }
        copy.lineage.removeLast()
        var input = copy
        input.recoveryMayHaveRemoteEffects = false
        let encoded = try CredentialStore.canonicalEncoder().encode(input)
        copy.lineage.append(Data(SHA256.hash(data: encoded)))
        return copy
    }

    private static func expectSchemaRejection(
        _ label: String,
        base: CredentialStore.Publication,
        mutate: (inout CredentialStore.Publication) -> Void
    ) throws {
        var mutated = base
        mutate(&mutated)
        mutated = try relineage(mutated)
        CredentialStoreChecks.check(label, !CredentialStore.validatePublicationSchema(mutated))
    }

    private static func incoherentSchemaChecks() throws {
        let fixture = try LifecycleFixture()
        defer { fixture.cleanup() }
        let snapshot = lifecycleBytes(51)
        var revision: UInt64 = 0
        try fixture.approveAll(snapshot: snapshot, revision: &revision)
        try fixture.signAndSealAll(snapshot: snapshot, revision: &revision)
        try fixture.registerAll(snapshot: snapshot, revision: &revision)
        try fixture.uploadAll(snapshot: snapshot, revision: &revision)
        let uploaded = try fixture.publication()
        CredentialStoreChecks.check("coherent uploaded publication passes schema validation",
              CredentialStore.validatePublicationSchema(uploaded))

        try expectSchemaRejection("prepared item with approval present is incoherent", base: uploaded) {
            $0.items[0].stage = .prepared
        }
        try expectSchemaRejection("stage rank spread outside permitted groups is incoherent", base: uploaded) {
            $0.items[0].stage = .approved
        }
        try expectSchemaRejection("link identifier without linked items is incoherent", base: uploaded) {
            $0.linkID = "premature-link"
        }
        try expectSchemaRejection("gallery identifier without published items is incoherent", base: uploaded) {
            $0.galleryID = "premature-gallery"
        }
        try expectSchemaRejection("withdrawal on active unpublished edition is incoherent", base: uploaded) {
            $0.items[0].removal = .pending
        }
        try expectSchemaRejection("not-applied index out of range is incoherent", base: uploaded) {
            $0.notApplied = [CredentialStore.FailedOperation(operation: .sign(99), requestDigest: lifecycleBytes(52))]
        }
        try expectSchemaRejection("duplicate not-applied operations are incoherent", base: uploaded) {
            $0.notApplied = [
                CredentialStore.FailedOperation(operation: .link, requestDigest: lifecycleBytes(53)),
                CredentialStore.FailedOperation(operation: .link, requestDigest: lifecycleBytes(54)),
            ]
        }
        try expectSchemaRejection("duplicate not-applied digests are incoherent", base: uploaded) {
            $0.notApplied = [
                CredentialStore.FailedOperation(operation: .link, requestDigest: lifecycleBytes(55)),
                CredentialStore.FailedOperation(operation: .publish, requestDigest: lifecycleBytes(55)),
            ]
        }
        try expectSchemaRejection("store identifier not matching store bytes is incoherent", base: uploaded) {
            $0.items[0].storeID = lifecycleBytes(56)
        }
        try expectSchemaRejection("verified folder digest mismatch is incoherent", base: uploaded) {
            $0.verifiedFolder = lifecycleBytes(57)
        }
        try expectSchemaRejection("revision and lineage length mismatch is incoherent", base: uploaded) {
            $0.revision += 1
        }

        var corruptedLineage = uploaded
        if !corruptedLineage.lineage.isEmpty {
            corruptedLineage.lineage[corruptedLineage.lineage.count - 1][0] ^= 1
        }
        CredentialStoreChecks.check("corrupted lineage digest is incoherent",
              !CredentialStore.validatePublicationSchema(corruptedLineage))

        let linked = try LifecycleFixture()
        defer { linked.cleanup() }
        var linkedRevision: UInt64 = 0
        try linked.advanceToVerified(snapshot: snapshot, revision: &linkedRevision)
        var publication = try linked.accept(
            .begin(.link, snapshot: snapshot, requestDigest: lifecycleBytes(58)),
            revision: &linkedRevision
        )
        publication = try linked.accept(.linked(try linked.requirePending(publication), linkID: "linked-schema"),
                                        revision: &linkedRevision)
        CredentialStoreChecks.check("coherent linked publication passes schema validation",
              CredentialStore.validatePublicationSchema(publication))
        try expectSchemaRejection("linked items without verified folder are incoherent", base: publication) {
            $0.verifiedFolder = nil
        }
        try expectSchemaRejection("verified folder digest stale after relinkage is incoherent", base: publication) {
            $0.verifiedFolder = lifecycleBytes(59)
        }
        try expectSchemaRejection("pending operation failing begin rules is incoherent", base: publication) {
            $0.pending = CredentialStore.Intent(id: UUID(), operation: .sign(0), requestDigest: lifecycleBytes(60))
        }
        try expectSchemaRejection("pending withdrawal without pending removal is incoherent", base: publication) {
            $0.pending = CredentialStore.Intent(id: UUID(), operation: .withdraw(0), requestDigest: lifecycleBytes(61))
        }
        try expectSchemaRejection("linked items without link identifier are incoherent", base: publication) {
            $0.linkID = nil
        }
    }

    private static func backupAncestryChecks() throws {
        let account = "shared-backup-account-\(UUID().uuidString)"
        let edition = UUID()
        let passphrase = "ancestry passphrase"

        let rootA = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-ancestry-a-\(UUID().uuidString)")
        let rootB = FileManager.default.temporaryDirectory
            .appendingPathComponent("manorama-ancestry-b-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: rootA, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try FileManager.default.createDirectory(at: rootB, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        defer {
            try? FileManager.default.removeItem(at: rootA)
            try? FileManager.default.removeItem(at: rootB)
        }

        let keyA = SymmetricKey(size: .bits256)
        let storeA = CredentialStore(directory: rootA, account: account, loadKey: { keyA })
        _ = try storeA.prepare(edition: edition, count: 2)
        let approved = try storeA.apply(edition: edition, revision: 0, event: .approve(snapshot: lifecycleBytes(71)))
        CredentialStoreChecks.check("ancestry fixture advanced locally", approved.revision == 1)

        let keyB = SymmetricKey(size: .bits256)
        let storeB = CredentialStore(directory: rootB, account: account, loadKey: { keyB })
        _ = try storeB.prepare(edition: edition, count: 2)
        let alternateBackup = try storeB.backup(edition: edition, passphrase: passphrase)

        expectLifecycleExists("alternate v1 secrets for the same UUID are not silently accepted") {
            _ = try storeA.restore(alternateBackup, passphrase: passphrase)
        }
        CredentialStoreChecks.check("rejected alternate backup leaves advanced local state intact",
              try storeA.publication(edition: edition).revision == 1)

        let emptyAccountStore = CredentialStore(directory: rootA, account: "", loadKey: { keyA })
        expectLifecycleInvalid("backup with an empty account is rejected") {
            _ = try emptyAccountStore.backup(edition: edition, passphrase: passphrase)
        }
        expectLifecycleInvalid("restore with an empty account is rejected") {
            _ = try emptyAccountStore.restore(alternateBackup, passphrase: passphrase)
        }
    }

    private static func crashRecoveryChecks() throws {
        let executable = URL(fileURLWithPath: CommandLine.arguments[0])
        let account = "crash-check-account"
        let keyData = CredentialCrashChild.fixedKeyData
        let stages: [CredentialStore.Stage] = [
            .prepared, .approved, .approved, .signed, .sealed, .sealed, .registered,
            .registered, .uploaded, .uploaded, .uploaded, .linked, .linked,
            .published, .published, .published, .published,
        ]
        let pendingKinds: [String?] = [
            nil, nil, "sign", nil, nil, "register", nil, "upload", nil, nil,
            "link", nil, "publish", nil, nil, "withdraw", nil,
        ]
        let removals: [CredentialStore.Removal] = [
            .none, .none, .none, .none, .none, .none, .none,
            .none, .none, .none, .none, .none, .none,
            .none, .pending, .pending, .withdrawn,
        ]

        for target in UInt64(0)...UInt64(16) {
            let root = FileManager.default.temporaryDirectory
                .appendingPathComponent("manorama-crash-check-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            defer { try? FileManager.default.removeItem(at: root) }

            let process = Process()
            process.executableURL = executable
            process.arguments = ["--crash-child", root.path, account, String(target)]
            do {
                try process.run()
            } catch {
                CredentialStoreChecks.check("crash child revision \(target) launches", false, "\(error)")
                continue
            }
            process.waitUntilExit()
            CredentialStoreChecks.check("crash child revision \(target) exits deliberately",
                  process.terminationReason == .exit && process.terminationStatus == 73,
                  "status \(process.terminationStatus)")

            let key = SymmetricKey(data: keyData)
            let store = CredentialStore(directory: root, account: account, loadKey: { key })
            do {
                let publication = try store.publication(edition: CredentialCrashChild.fixedEdition)
                let index = Int(target)
                var coherent = publication.revision == target
                coherent = coherent && publication.items.count == 1
                coherent = coherent && publication.items[0].stage == stages[index]
                coherent = coherent && pendingKind(publication) == pendingKinds[index]
                coherent = coherent && publication.items[0].removal == removals[index]
                coherent = coherent && (publication.approval != nil) == (target >= 1)
                coherent = coherent && (publication.verifiedFolder != nil) == (target >= 9)
                coherent = coherent && (publication.linkID != nil) == (target >= 11)
                coherent = coherent && (publication.galleryID != nil) == (target >= 13)
                coherent = coherent && publication.uncertain == (publication.pending != nil)
                CredentialStoreChecks.check(
                    "crash at revision \(target) reopens exact durable state with no auto advancement",
                    coherent,
                    "stage \(publication.items[0].stage) pending \(pendingKind(publication) ?? "none")"
                )
            } catch {
                CredentialStoreChecks.check("crash at revision \(target) reopens readable state", false, "\(error)")
            }
        }
    }

    private static func pendingKind(_ publication: CredentialStore.Publication) -> String? {
        guard let operation = publication.pending?.operation else { return nil }
        switch operation {
        case .sign: return "sign"
        case .register: return "register"
        case .upload: return "upload"
        case .link: return "link"
        case .publish: return "publish"
        case .withdraw: return "withdraw"
        }
    }

    private static func directoryLockCheck() throws {
        let fixture = try LifecycleFixture()
        defer { fixture.cleanup() }
        let descriptor = open(fixture.root.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard descriptor >= 0, flock(descriptor, LOCK_EX | LOCK_NB) == 0 else {
            CredentialStoreChecks.check("directory lock fixture can be held", false)
            if descriptor >= 0 { close(descriptor) }
            return
        }
        expectLifecycleUnavailable("busy directory lock fails closed") {
            _ = try fixture.store.apply(edition: fixture.edition, revision: 0,
                                        event: .approve(snapshot: lifecycleBytes(21)))
        }
        flock(descriptor, LOCK_UN)
        close(descriptor)
    }
}
enum CredentialCrashChild {
    static let fixedKeyData = Data(repeating: 0x43, count: 32)
    static let fixedEdition = UUID(uuidString: "C0FFEE00-0000-4000-8000-000000000001")!

    static func run(root: URL, account: String, target: UInt64) -> Never {
        do {
            try sequence(root: root, account: account, target: target)
        } catch {
            FileHandle.standardError.write(Data("crash child failed: \(error)\n".utf8))
            _exit(74)
        }
        _exit(75)
    }

    private static func sequence(root: URL, account: String, target: UInt64) throws {
        let key = SymmetricKey(data: fixedKeyData)
        let store = CredentialStore(directory: root, account: account, loadKey: { key })
        _ = try store.prepare(edition: fixedEdition, count: 1)
        if target == 0 { _exit(73) }

        var revision: UInt64 = 0
        func applyAndMaybeExit(_ event: CredentialStore.Event) throws -> CredentialStore.Publication {
            let result = try store.apply(edition: fixedEdition, revision: revision, event: event)
            revision = result.revision
            if revision == target { _exit(73) }
            return result
        }

        let snapshot = lifecycleBytes(91)
        let storeBytes = lifecycleBytes(92, count: 64)
        let finalDigest = lifecycleBytes(93)
        let receipt = lifecycleBytes(94, count: 24)

        var publication = try applyAndMaybeExit(.approve(snapshot: snapshot))
        publication = try applyAndMaybeExit(
            .begin(.sign(0), snapshot: snapshot, requestDigest: lifecycleBytes(95))
        )
        publication = try applyAndMaybeExit(.signed(publication.pending!.id, store: storeBytes))
        guard let storeID = publication.items[0].storeID else { throw CredentialStore.Problem.invalid }
        publication = try applyAndMaybeExit(.seal(0, finalDigest: finalDigest))
        publication = try applyAndMaybeExit(
            .begin(.register(0), snapshot: snapshot, requestDigest: lifecycleBytes(96))
        )
        publication = try applyAndMaybeExit(
            .registered(publication.pending!.id, storeID: storeID, verifiedReceipt: receipt)
        )
        publication = try applyAndMaybeExit(
            .begin(.upload(0), snapshot: snapshot, requestDigest: lifecycleBytes(97))
        )
        publication = try applyAndMaybeExit(.uploaded(publication.pending!.id, verifiedDigest: finalDigest))
        let folder = try CredentialStore.verifiedFolderDigest(sealedDigests: [finalDigest])
        publication = try applyAndMaybeExit(.verifiedFolder(snapshot: snapshot, digest: folder))
        publication = try applyAndMaybeExit(
            .begin(.link, snapshot: snapshot, requestDigest: lifecycleBytes(98))
        )
        publication = try applyAndMaybeExit(.linked(publication.pending!.id, linkID: "crash-link"))
        publication = try applyAndMaybeExit(
            .begin(.publish, snapshot: snapshot, requestDigest: lifecycleBytes(99))
        )
        publication = try applyAndMaybeExit(.published(publication.pending!.id, galleryID: "crash-gallery"))
        publication = try applyAndMaybeExit(.requestWithdrawal(0))
        publication = try applyAndMaybeExit(
            .begin(.withdraw(0), snapshot: lifecycleBytes(100), requestDigest: lifecycleBytes(101))
        )
        _ = try applyAndMaybeExit(.withdrawn(publication.pending!.id, storeID: storeID))
    }
}

#endif
