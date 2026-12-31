#if CREDENTIAL_PILOT
import Foundation
import CryptoKit
import Darwin

@MainActor
extension CredentialStore {
    enum Stage: String, Codable {
        case prepared, approved, signed, sealed, registered, uploaded, linked, published
    }

    enum Removal: String, Codable {
        case none, pending, withdrawn
    }

    enum Operation: Codable, Equatable {
        case sign(Int), register(Int), upload(Int), link, publish, withdraw(Int)
    }

    struct Intent: Codable, Equatable {
        let id: UUID
        let operation: Operation
        // Domain-separated digest binding the operation kind, item index and exact
        // stable request bytes; the same digest may never name a different operation.
        let requestDigest: Data
    }

    struct Item: Codable, Equatable {
        let identity: Prepared
        var stage: Stage = .prepared
        var store: Data?
        var storeID: Data?
        var finalDigest: Data?
        var receipt: Data?
        var removal: Removal = .none
    }

    struct FailedOperation: Codable, Equatable {
        let operation: Operation
        let requestDigest: Data
    }

    struct Publication: Codable, Equatable {
        var revision: UInt64 = 0
        var items: [Item]
        var approval: Data?
        var abandoned = false
        var pending: Intent?
        var verifiedFolder: Data?
        var linkID: String?
        var galleryID: String?
        var notApplied: [FailedOperation] = []
        var lineage: [Data] = []
        var recoveryMayHaveRemoteEffects = false
        var linkMayBeLive: Bool { linkID != nil || pending?.operation == .link || recoveryMayHaveRemoteEffects }
        var uncertain: Bool { pending != nil || recoveryMayHaveRemoteEffects }
    }

    enum Event {
        case approve(snapshot: Data)
        case begin(Operation, snapshot: Data, requestDigest: Data)
        case signed(UUID, store: Data)
        case seal(Int, finalDigest: Data)
        case registered(UUID, storeID: Data, verifiedReceipt: Data)
        case uploaded(UUID, verifiedDigest: Data)
        case verifiedFolder(snapshot: Data, digest: Data)
        case linked(UUID, linkID: String)
        case published(UUID, galleryID: String)
        case confirmedNotApplied(UUID)
        case abandon
        case requestWithdrawal(Int)
        case withdrawn(UUID, storeID: Data)
    }

    func publication(edition: UUID) throws -> Publication {
        guard !account.isEmpty else { throw Problem.invalid }
        let key = try validatedKey()
        return try withDirectoryLock {
            try publicationWithoutLock(edition: edition, key: key)
        }
    }

    func apply(edition: UUID, revision: UInt64, event: Event) throws -> Publication {
        guard !account.isEmpty else { throw Problem.invalid }
        let key = try validatedKey()
        return try withDirectoryLock {
            try applyWithoutLock(edition: edition, revision: revision, event: event, key: key)
        }
    }

    /// The body of `apply` without key validation or the directory lock, so a
    /// caller already holding both can compose one event with other writes —
    /// the staged-copy pairing in `applySignedStaged` — inside a single lock.
    func applyWithoutLock(edition: UUID, revision: UInt64, event: Event, key: SymmetricKey) throws -> Publication {
        let current = try publicationWithoutLock(edition: edition, key: key)
        guard current.revision == revision else { throw Problem.invalid }
        var next = try Self.reduced(publication: current, event: event)
        guard next.revision < UInt64.max else { throw Problem.invalid }
        next.revision = current.revision + 1

        var digestInput = next
        digestInput.lineage = current.lineage
        digestInput.recoveryMayHaveRemoteEffects = false
        let encoded = try Self.canonicalEncoder().encode(digestInput)
        let digest = Data(SHA256.hash(data: encoded))
        next.lineage = current.lineage + [digest]

        guard Self.validatePublicationSchema(next) else { throw Problem.invalid }
        let bytes = try encryptedPublicationData(next, key: key, edition: edition)
        try installFile(bytes, at: fileURL(edition), overwrite: true)
        return next
    }

    static func verifiedFolderDigest(sealedDigests: [Data]) throws -> Data {
        guard (1...100).contains(sealedDigests.count), sealedDigests.allSatisfy({ $0.count == 32 }) else {
            throw Problem.invalid
        }
        var input = Data("manorama.credential.verified-folder.v1".utf8)
        input.append(UInt8(sealedDigests.count))
        for digest in sealedDigests { input.append(digest) }
        return Data(SHA256.hash(data: input))
    }

    static func canonicalEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return encoder
    }

    static func hasValidFinalLineageDigest(_ publication: Publication) -> Bool {
        if publication.revision == 0 { return publication.lineage.isEmpty }
        guard UInt64(publication.lineage.count) == publication.revision, !publication.lineage.isEmpty else { return false }
        var input = publication
        let expected = input.lineage.removeLast()
        input.recoveryMayHaveRemoteEffects = false
        guard let encoded = try? canonicalEncoder().encode(input) else { return false }
        return Data(SHA256.hash(data: encoded)) == expected
    }

    func publicationWithoutLock(edition: UUID, key: SymmetricKey) throws -> Publication {
        let envelope = try decryptedEnvelope(edition: edition, key: key)
        if envelope.version == 1 {
            guard let records = try? JSONDecoder().decode([Prepared].self, from: envelope.plaintext),
                  Self.validPreparedRecords(records) else { throw Problem.damaged }
            return Publication(items: records.map { Item(identity: $0) })
        }
        guard envelope.version == 2,
              let publication = try? JSONDecoder().decode(Publication.self, from: envelope.plaintext),
              Self.validatePublicationSchema(publication) else { throw Problem.damaged }
        return publication
    }

    private static func reduced(publication: Publication, event: Event) throws -> Publication {
        var next = publication
        switch event {
        case .approve(let snapshot):
            guard isDigest(snapshot), next.approval == nil, !next.abandoned,
                  !next.recoveryMayHaveRemoteEffects, next.pending == nil,
                  next.items.allSatisfy({ $0.stage == .prepared && $0.removal == .none }) else { throw Problem.invalid }
            next.approval = snapshot
            for index in next.items.indices { next.items[index].stage = .approved }

        case .begin(let operation, let snapshot, let requestDigest):
            guard isDigest(snapshot), isDigest(requestDigest), next.pending == nil else { throw Problem.invalid }
            guard next.notApplied.allSatisfy({
                ($0.operation == operation) == ($0.requestDigest == requestDigest)
            }) else { throw Problem.invalid }

            if case .withdraw(let index) = operation {
                guard next.items.indices.contains(index) else { throw Problem.invalid }
                let item = next.items[index]
                guard isConfirmedRegistration(item), item.removal == .pending, item.storeID != nil else { throw Problem.invalid }
                next.pending = Intent(id: UUID(), operation: operation, requestDigest: requestDigest)
                return next
            }

            guard !next.recoveryMayHaveRemoteEffects, !next.abandoned, let approval = next.approval else {
                throw Problem.invalid
            }
            guard next.galleryID == nil else { throw Problem.invalid }
            try validateBegin(operation, publication: next)
            guard next.items.allSatisfy({ $0.removal == .none }) else { throw Problem.invalid }
            guard approval == snapshot else {
                next.abandoned = true
                markWithdrawalsPending(&next)
                return next
            }
            next.pending = Intent(id: UUID(), operation: operation, requestDigest: requestDigest)

        case .signed(let id, let store):
            guard store.count >= 1, store.count <= 262_144 else { throw Problem.invalid }
            guard let pending = next.pending, pending.id == id,
                  case .sign(let index) = pending.operation,
                  next.items.indices.contains(index) else { throw Problem.invalid }
            var item = next.items[index]
            guard item.stage == .approved else { throw Problem.invalid }
            let storeID = Data(SHA256.hash(data: store))
            guard !next.items.contains(where: { $0.storeID == storeID }) else { throw Problem.invalid }
            item.store = store
            item.storeID = storeID
            item.stage = .signed
            next.items[index] = item
            next.pending = nil
            next.notApplied.removeAll { $0.operation == pending.operation }

        case .seal(let index, let finalDigest):
            guard isDigest(finalDigest), next.items.indices.contains(index) else { throw Problem.invalid }
            guard !next.abandoned, !next.recoveryMayHaveRemoteEffects, next.pending == nil,
                  next.items[index].stage == .signed else { throw Problem.invalid }
            next.items[index].finalDigest = finalDigest
            next.items[index].stage = .sealed

        case .registered(let id, let storeID, let verifiedReceipt):
            guard isDigest(storeID), isBounded(verifiedReceipt, maximum: 65_536) else { throw Problem.invalid }
            guard let pending = next.pending, pending.id == id,
                  case .register(let index) = pending.operation,
                  next.items.indices.contains(index) else { throw Problem.invalid }
            var item = next.items[index]
            guard item.stage == .sealed, item.storeID == storeID else { throw Problem.invalid }
            item.receipt = verifiedReceipt
            item.stage = .registered
            if next.abandoned, item.removal != .withdrawn { item.removal = .pending }
            next.items[index] = item
            next.pending = nil
            next.notApplied.removeAll { $0.operation == pending.operation }

        case .uploaded(let id, let verifiedDigest):
            guard isDigest(verifiedDigest) else { throw Problem.invalid }
            guard let pending = next.pending, pending.id == id,
                  case .upload(let index) = pending.operation,
                  next.items.indices.contains(index) else { throw Problem.invalid }
            var item = next.items[index]
            guard item.stage == .registered, item.finalDigest == verifiedDigest else { throw Problem.invalid }
            item.stage = .uploaded
            next.items[index] = item
            next.pending = nil
            next.notApplied.removeAll { $0.operation == pending.operation }

        case .verifiedFolder(let snapshot, let digest):
            guard isDigest(snapshot), isDigest(digest), !next.abandoned,
                  !next.recoveryMayHaveRemoteEffects, next.pending == nil,
                  next.approval != nil, next.verifiedFolder == nil,
                  next.items.allSatisfy({ $0.stage == .uploaded }) else { throw Problem.invalid }
            guard next.approval == snapshot else {
                next.abandoned = true
                markWithdrawalsPending(&next)
                return next
            }
            let digests = next.items.map { $0.finalDigest ?? Data() }
            guard try verifiedFolderDigest(sealedDigests: digests) == digest else { throw Problem.invalid }
            next.verifiedFolder = digest

        case .linked(let id, let linkID):
            guard isIdentifier(linkID) else { throw Problem.invalid }
            guard let pending = next.pending, pending.id == id, pending.operation == .link,
                  next.verifiedFolder != nil else { throw Problem.invalid }
            next.linkID = linkID
            for index in next.items.indices where next.items[index].stage == .uploaded {
                next.items[index].stage = .linked
            }
            next.pending = nil
            next.notApplied.removeAll { $0.operation == pending.operation }

        case .published(let id, let galleryID):
            guard isIdentifier(galleryID) else { throw Problem.invalid }
            guard let pending = next.pending, pending.id == id, pending.operation == .publish,
                  next.linkID != nil else { throw Problem.invalid }
            next.galleryID = galleryID
            for index in next.items.indices where next.items[index].stage == .linked {
                next.items[index].stage = .published
            }
            next.pending = nil
            next.notApplied.removeAll { $0.operation == pending.operation }

        case .confirmedNotApplied(let id):
            guard let pending = next.pending, pending.id == id else { throw Problem.invalid }
            if !next.notApplied.contains(where: { $0.operation == pending.operation }) {
                next.notApplied.append(FailedOperation(operation: pending.operation, requestDigest: pending.requestDigest))
            }
            next.pending = nil

        case .abandon:
            guard !next.abandoned else { throw Problem.invalid }
            next.abandoned = true
            markWithdrawalsPending(&next)

        case .requestWithdrawal(let index):
            guard next.items.indices.contains(index) else { throw Problem.invalid }
            let item = next.items[index]
            guard isConfirmedRegistration(item), item.storeID != nil, item.removal == .none,
                  next.galleryID != nil || next.abandoned else { throw Problem.invalid }
            next.items[index].removal = .pending

        case .withdrawn(let id, let storeID):
            guard isDigest(storeID) else { throw Problem.invalid }
            guard let pending = next.pending, pending.id == id,
                  case .withdraw(let index) = pending.operation,
                  next.items.indices.contains(index) else { throw Problem.invalid }
            guard next.items[index].storeID == storeID, next.items[index].removal == .pending else {
                throw Problem.invalid
            }
            next.items[index].removal = .withdrawn
            next.pending = nil
            next.notApplied.removeAll { $0.operation == pending.operation }
        }
        return next
    }

    private static func validateBegin(_ operation: Operation, publication: Publication) throws {
        switch operation {
        case .sign(let index):
            guard publication.items.indices.contains(index), publication.items[index].stage == .approved else {
                throw Problem.invalid
            }
        case .register(let index):
            guard publication.items.indices.contains(index), publication.items[index].stage == .sealed,
                  publication.items.allSatisfy({ $0.stage == .sealed || $0.stage == .registered }) else {
                throw Problem.invalid
            }
        case .upload(let index):
            guard publication.items.indices.contains(index), publication.items[index].stage == .registered,
                  publication.items.allSatisfy({ $0.stage == .registered || $0.stage == .uploaded }) else {
                throw Problem.invalid
            }
        case .link:
            guard publication.verifiedFolder != nil, publication.linkID == nil,
                  publication.items.allSatisfy({ $0.stage == .uploaded }) else { throw Problem.invalid }
        case .publish:
            guard publication.linkID != nil, publication.galleryID == nil,
                  publication.items.allSatisfy({ $0.stage == .linked }) else { throw Problem.invalid }
        case .withdraw:
            throw Problem.invalid
        }
    }

    private static func markWithdrawalsPending(_ publication: inout Publication) {
        for index in publication.items.indices {
            if isConfirmedRegistration(publication.items[index]), publication.items[index].removal != .withdrawn {
                publication.items[index].removal = .pending
            }
        }
    }

    private static func isConfirmedRegistration(_ item: Item) -> Bool {
        stageRank(item.stage) >= stageRank(.registered)
    }

    static func stageRank(_ stage: Stage) -> Int {
        switch stage {
        case .prepared: return 0
        case .approved: return 1
        case .signed: return 2
        case .sealed: return 3
        case .registered: return 4
        case .uploaded: return 5
        case .linked: return 6
        case .published: return 7
        }
    }

    private static func isDigest(_ data: Data) -> Bool {
        data.count == 32
    }

    private static func isBounded(_ data: Data, maximum: Int) -> Bool {
        data.count >= 1 && data.count <= maximum
    }

    private static func isIdentifier(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 256
    }

    static func validatePublicationSchema(_ publication: Publication) -> Bool {
        guard (1...100).contains(publication.items.count),
              validPreparedRecords(publication.items.map(\.identity)),
              UInt64(publication.lineage.count) == publication.revision,
              publication.lineage.allSatisfy({ $0.count == 32 }),
              hasValidFinalLineageDigest(publication) else { return false }
        if let approval = publication.approval, approval.count != 32 { return false }
        if let verifiedFolder = publication.verifiedFolder, verifiedFolder.count != 32 { return false }
        if let linkID = publication.linkID, !isIdentifier(linkID) { return false }
        if let galleryID = publication.galleryID, !isIdentifier(galleryID) { return false }

        if publication.approval == nil {
            guard publication.items.allSatisfy({ $0.stage == .prepared }) else { return false }
        } else if publication.items.contains(where: { $0.stage == .prepared }) {
            return false
        }

        let ranks = Set(publication.items.map { stageRank($0.stage) })
        if ranks.count > 1 {
            let signingGroup = ranks.allSatisfy { (1...3).contains($0) }
            let registrationGroup = ranks.allSatisfy { (3...4).contains($0) }
            let uploadGroup = ranks.allSatisfy { (4...5).contains($0) }
            guard signingGroup || registrationGroup || uploadGroup else { return false }
        }

        if let pending = publication.pending {
            guard pending.requestDigest.count == 32 else { return false }
            switch pending.operation {
            case .withdraw(let index):
                guard publication.items.indices.contains(index) else { return false }
                let item = publication.items[index]
                guard isConfirmedRegistration(item), item.storeID != nil, item.removal == .pending else { return false }
            case .sign(let index), .register(let index), .upload(let index):
                guard publication.items.indices.contains(index),
                      (try? validateBegin(pending.operation, publication: publication)) != nil else { return false }
            case .link, .publish:
                guard (try? validateBegin(pending.operation, publication: publication)) != nil else { return false }
            }
        }

        var seenOperations: [Operation] = []
        var seenRetryDigests = Set<Data>()
        for failed in publication.notApplied {
            if let pending = publication.pending,
               (pending.operation == failed.operation) != (pending.requestDigest == failed.requestDigest) { return false }
            guard failed.requestDigest.count == 32,
                  !seenOperations.contains(failed.operation),
                  seenRetryDigests.insert(failed.requestDigest).inserted else { return false }
            seenOperations.append(failed.operation)
            switch failed.operation {
            case .sign(let index), .register(let index), .upload(let index), .withdraw(let index):
                guard publication.items.indices.contains(index) else { return false }
            case .link, .publish:
                break
            }
        }

        var storeIDs = Set<Data>()
        for item in publication.items {
            if let store = item.store {
                guard store.count >= 1, store.count <= 262_144 else { return false }
                guard item.storeID == Data(SHA256.hash(data: store)) else { return false }
            }
            if let storeID = item.storeID {
                guard storeID.count == 32, storeIDs.insert(storeID).inserted, item.store != nil else { return false }
            }
            if let finalDigest = item.finalDigest, finalDigest.count != 32 { return false }
            if let receipt = item.receipt, !isBounded(receipt, maximum: 65_536) { return false }

            let rank = stageRank(item.stage)
            if rank >= stageRank(.signed), item.store == nil || item.storeID == nil { return false }
            if rank >= stageRank(.sealed), item.finalDigest == nil { return false }
            if rank >= stageRank(.registered), item.receipt == nil { return false }
            if rank <= stageRank(.approved), item.store != nil || item.finalDigest != nil || item.receipt != nil { return false }
            if item.stage == .signed, item.finalDigest != nil || item.receipt != nil { return false }
            if item.stage == .sealed, item.receipt != nil { return false }

            if item.removal != .none {
                guard isConfirmedRegistration(item), item.storeID != nil,
                      publication.abandoned || publication.galleryID != nil else { return false }
            }
        }

        let allLinkedOrPublished = publication.items.allSatisfy {
            $0.stage == .linked || $0.stage == .published
        }
        guard (publication.linkID != nil) == allLinkedOrPublished else { return false }
        let allPublished = publication.items.allSatisfy { $0.stage == .published }
        guard (publication.galleryID != nil) == allPublished else { return false }

        let finalDigests = publication.items.map { $0.finalDigest }
        if finalDigests.allSatisfy({ $0?.count == 32 }) {
            let digests = finalDigests.compactMap { $0 }
            if let expected = try? verifiedFolderDigest(sealedDigests: digests) {
                if let verifiedFolder = publication.verifiedFolder, verifiedFolder != expected { return false }
            }
        }
        if let verifiedFolder = publication.verifiedFolder {
            guard verifiedFolder.count == 32,
                  publication.items.allSatisfy({ stageRank($0.stage) >= stageRank(.uploaded) }) else { return false }
        }
        if publication.items.contains(where: { stageRank($0.stage) >= stageRank(.linked) }),
           publication.verifiedFolder == nil { return false }
        return true
    }

}
#endif
