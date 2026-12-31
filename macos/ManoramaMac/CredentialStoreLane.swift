#if CREDENTIAL_PILOT
import Foundation
import CryptoKit

/// The production integration surface for credential custody.
///
/// The store's operations are synchronous transactions over POSIX file I/O,
/// AES-GCM sealing and — for backup — 600,000 rounds of PBKDF2. None of that
/// may run on the UI thread, so callers never touch a store directly: one
/// lane actor owns one account's directory and runs every operation on the
/// cooperative executor, serialized. Serialization inside the process is the
/// lane's job; the store's own nonblocking directory lock remains as the
/// fail-closed guard against everything else — a second lane, another
/// process, a restored backup racing a publish — because actors serialize
/// per instance, not per resource.
///
/// Every operation body is synchronous end to end: there are no suspension
/// points inside, so actor reentrancy cannot interleave half-transactions.
/// A crash mid-operation leaves the same durable states the synchronous
/// harness proves; awaiting callers simply never receive an answer.
actor CredentialStoreLane {
    private let store: CredentialStore

    init(store: CredentialStore) {
        self.store = store
    }

    init(directory: URL, account: String,
         loadKey: @escaping @Sendable () throws -> SymmetricKey,
         createKey: (@Sendable () throws -> SymmetricKey)? = nil) {
        self.store = CredentialStore(directory: directory, account: account, loadKey: loadKey, createKey: createKey)
    }

    // MARK: metadata surface

    func prepare(edition: UUID, count: Int) throws -> [CredentialStore.Prepared] {
        try store.prepare(edition: edition, count: count)
    }

    func read(edition: UUID) throws -> [CredentialStore.Prepared] {
        try store.read(edition: edition)
    }

    func editions() throws -> [UUID] {
        try store.editions()
    }

    func publication(edition: UUID) throws -> CredentialStore.Publication {
        try store.publication(edition: edition)
    }

    func apply(edition: UUID, revision: UInt64, event: CredentialStore.Event) throws -> CredentialStore.Publication {
        try store.apply(edition: edition, revision: revision, event: event)
    }

    // MARK: backup

    func backup(edition: UUID, passphrase: String) throws -> Data {
        try store.backup(edition: edition, passphrase: passphrase)
    }

    func restore(_ data: Data, passphrase: String) throws -> UUID {
        try store.restore(data, passphrase: passphrase)
    }

    // MARK: staging surface

    func stageCopy(edition: UUID, index: Int, bytes: Data) throws {
        try store.stageCopy(edition: edition, index: index, bytes: bytes)
    }

    func applySignedStaged(edition: UUID, revision: UInt64, id: UUID, store storeBytes: Data, copyBytes: Data) throws -> CredentialStore.Publication {
        try store.applySignedStaged(edition: edition, revision: revision, id: id, store: storeBytes, copyBytes: copyBytes)
    }

    func stagedCopy(edition: UUID, index: Int) throws -> Data? {
        try store.stagedCopy(edition: edition, index: index)
    }

    func verifiedStagedCopy(edition: UUID, index: Int) throws -> Data {
        try store.verifiedStagedCopy(edition: edition, index: index)
    }

    func removeStagedCopy(edition: UUID, index: Int) throws -> Bool {
        try store.removeStagedCopy(edition: edition, index: index)
    }

    func removeStagedCopies(edition: UUID) throws -> Int {
        try store.removeStagedCopies(edition: edition)
    }

    func reconcileStaging(edition: UUID) throws -> CredentialStore.StagingReconciliation {
        try store.reconcileStaging(edition: edition)
    }
}
#endif
