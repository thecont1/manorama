#if CREDENTIAL_PILOT
import Foundation
import CryptoKit

@MainActor
extension CredentialStore {
    /// Plaintext cap for one staged copy: comfortably above any quality-98
    /// sharing copy of a supported source photograph, small enough that the
    /// sealed output stays well inside installFile's own 48 MB bound.
    static let stagingPlaintextLimit = 32 * 1024 * 1024

    /// The outcome of reconciling staged copies against the lifecycle record
    /// at recovery time. Reconciliation is shallow by design — it classifies
    /// by existence, size sanity and lifecycle stage without decrypting
    /// anything; deep verification happens lazily in `verifiedStagedCopy`,
    /// exactly when the bytes are needed.
    struct StagingReconciliation: Equatable {
        /// Committed copies present with a sane encrypted size.
        var kept: [Int] = []
        /// Committed items whose copy file is absent. The edition cannot
        /// proceed for these items; loss of committed bytes after the
        /// `.signed` event is damage, not a reason to sign again.
        var missing: [Int] = []
        /// Committed copies present but outside the encrypted size bounds.
        /// Preserved untouched, never overwritten — the damaged-record rule.
        var damaged: [Int] = []
        /// Copy files the lifecycle never committed — interrupted or
        /// abandoned writes, never trustworthy — removed during reconciliation.
        var removedOrphans: [Int] = []
        /// Interrupted-write residue (`.credential-*.tmp`) swept directory-wide.
        var sweptTemporaryFiles = 0
    }

    func copyURL(edition: UUID, index: Int) -> URL {
        directory.appendingPathComponent("\(edition.uuidString).\(index).copy")
    }

    /// Encrypts and atomically installs one signed copy. A copy may be written
    /// exactly once in a lifecycle: only while the item is approved with the
    /// signing intent for this very index still pending, and never over an
    /// existing file. Once the `.signed` event is recorded the copy is
    /// immutable, because the sealed digest and the recorded manifest pin it.
    func stageCopy(edition: UUID, index: Int, bytes: Data) throws {
        guard !account.isEmpty else { throw Problem.invalid }
        let key = try validatedKey()
        try withDirectoryLock {
            let current = try publicationWithoutLock(edition: edition, key: key)
            try Self.validateStagingWrite(publication: current, index: index, bytes: bytes)
            try stageCopyWithoutLock(edition: edition, index: index, bytes: bytes, key: key)
        }
    }

    /// Stages the signed copy and records the `.signed` event inside one
    /// directory lock, in that order. A crash anywhere in the pairing can only
    /// leave an orphan copy — which reconciliation removes — never a committed
    /// item whose bytes were never written. This is the primary signing-path
    /// API; the separate `stageCopy` exists for flows that must inspect the
    /// bytes between staging and recording.
    func applySignedStaged(edition: UUID, revision: UInt64, id: UUID, store storeBytes: Data, copyBytes: Data) throws -> Publication {
        guard !account.isEmpty else { throw Problem.invalid }
        let key = try validatedKey()
        return try withDirectoryLock {
            let current = try publicationWithoutLock(edition: edition, key: key)
            guard current.revision == revision,
                  let pending = current.pending, pending.id == id,
                  case .sign(let index) = pending.operation else { throw Problem.invalid }
            try Self.validateStagingWrite(publication: current, index: index, bytes: copyBytes)
            try stageCopyWithoutLock(edition: edition, index: index, bytes: copyBytes, key: key)
            return try applyWithoutLock(edition: edition, revision: revision, event: .signed(id, store: storeBytes), key: key)
        }
    }

    static func validateStagingWrite(publication: Publication, index: Int, bytes: Data) throws {
        guard publication.items.indices.contains(index),
              bytes.count >= 1, bytes.count <= stagingPlaintextLimit else { throw Problem.invalid }
        guard publication.items[index].stage == .approved,
              let pending = publication.pending,
              case .sign(let pendingIndex) = pending.operation,
              pendingIndex == index else { throw Problem.invalid }
    }

    func stageCopyWithoutLock(edition: UUID, index: Int, bytes: Data, key: SymmetricKey) throws {
        let authenticated = try stagingAuthenticatedData(edition: edition, index: index)
        let sealed: Data
        do {
            guard let combined = try AES.GCM.seal(bytes, using: key, authenticating: authenticated).combined else {
                throw Problem.unavailable
            }
            sealed = combined
        } catch let problem as Problem {
            throw problem
        } catch {
            throw Problem.unavailable
        }
        var output = Data([1])
        output.append(sealed)
        try installFile(output, at: copyURL(edition: edition, index: index), overwrite: false)
    }

    /// The decrypted copy bytes, or nil when no file exists. A file that
    /// exists but fails authentication is damage and is reported loudly —
    /// it is never silently treated as absent.
    func stagedCopy(edition: UUID, index: Int) throws -> Data? {
        guard !account.isEmpty else { throw Problem.invalid }
        let key = try validatedKey()
        return try withDirectoryLock {
            let url = copyURL(edition: edition, index: index)
            var isDirectory: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory) else { return nil }
            return try decryptStagedCopy(at: url, edition: edition, index: index, key: key)
        }
    }

    /// The copy bytes for an item whose final digest is sealed, verified
    /// against that digest. This is the upload-path read: GCM proves the
    /// ciphertext is untampered, and the digest equality proves the plaintext
    /// is the exact pipeline output that was sealed — replacement with
    /// differently-encrypted but authentic bytes is still detected.
    func verifiedStagedCopy(edition: UUID, index: Int) throws -> Data {
        guard !account.isEmpty else { throw Problem.invalid }
        let key = try validatedKey()
        return try withDirectoryLock {
            let current = try publicationWithoutLock(edition: edition, key: key)
            guard current.items.indices.contains(index),
                  let expected = current.items[index].finalDigest else { throw Problem.invalid }
            let bytes = try decryptStagedCopy(at: copyURL(edition: edition, index: index), edition: edition, index: index, key: key)
            guard Data(SHA256.hash(data: bytes)) == expected else { throw Problem.damaged }
            return bytes
        }
    }

    func removeStagedCopy(edition: UUID, index: Int) throws -> Bool {
        guard !account.isEmpty else { throw Problem.invalid }
        return try withDirectoryLock {
            try removeCopyFile(at: copyURL(edition: edition, index: index))
        }
    }

    /// Removes every staged copy of one edition — the abandonment and
    /// erasure paths. Copies of other editions and foreign files are untouched.
    func removeStagedCopies(edition: UUID) throws -> Int {
        guard !account.isEmpty else { throw Problem.invalid }
        return try withDirectoryLock {
            let names: [String]
            do {
                names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
            } catch {
                throw Problem.unavailable
            }
            let prefix = "\(edition.uuidString)."
            var removed = 0
            var anyRemoval = false
            for name in names where name.hasPrefix(prefix) && name.hasSuffix(".copy") {
                let middle = name.dropFirst(prefix.count).dropLast(".copy".count)
                guard let index = Int(middle), String(index) == middle else { continue }
                if try removeCopyFile(at: copyURL(edition: edition, index: index), syncing: false) {
                    removed += 1
                    anyRemoval = true
                }
            }
            if anyRemoval { try syncDirectory() }
            return removed
        }
    }

    /// Classifies every staged copy of one edition against the lifecycle
    /// record and removes orphans. Orphans are interrupted or abandoned
    /// writes: the write-before-record ordering guarantees a trustworthy copy
    /// always has its event already committed, so a copy the record does not
    /// commit can never be anything but garbage. Committed copies are never
    /// removed here, however damaged — damage is reported and preserved.
    /// Throws rather than classifying when the record itself is unreadable:
    /// without the record there is no evidence to distinguish copy from garbage.
    func reconcileStaging(edition: UUID) throws -> StagingReconciliation {
        guard !account.isEmpty else { throw Problem.invalid }
        let key = try validatedKey()
        return try withDirectoryLock {
            let current = try publicationWithoutLock(edition: edition, key: key)
            var report = StagingReconciliation()
            let names: [String]
            do {
                names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
            } catch {
                throw Problem.unavailable
            }

            let prefix = "\(edition.uuidString)."
            var present: [Int: String] = [:]
            var swept = 0
            var anySweep = false
            for name in names {
                if name.hasPrefix(".credential-"), name.hasSuffix(".tmp") {
                    // A temporary file visible under the directory lock can only
                    // be the residue of an interrupted write: completed writes
                    // are renamed away. Removal is always safe.
                    let path = directory.appendingPathComponent(name).path
                    if unlink(path) == 0 {
                        swept += 1
                        anySweep = true
                    }
                    continue
                }
                guard name.hasPrefix(prefix), name.hasSuffix(".copy") else { continue }
                let middle = name.dropFirst(prefix.count).dropLast(".copy".count)
                guard let index = Int(middle), String(index) == middle else { continue }
                present[index] = name
            }

            var orphansRemoved = false
            for index in present.keys.sorted() {
                let committed = current.items.indices.contains(index)
                    && Self.stageRank(current.items[index].stage) >= Self.stageRank(.signed)
                if !committed {
                    if try removeCopyFile(at: copyURL(edition: edition, index: index), syncing: false) {
                        report.removedOrphans.append(index)
                        orphansRemoved = true
                    }
                    continue
                }
                var status = stat()
                // lstat, not stat: a symlink planted at the copy path is foreign
                // manipulation — classified damaged, never trusted as the copy.
                if lstat(copyURL(edition: edition, index: index).path, &status) == 0,
                   (status.st_mode & S_IFMT) == S_IFREG,
                   status.st_size >= Self.stagingEncryptedMinimum,
                   status.st_size <= Self.stagingEncryptedMaximum {
                    report.kept.append(index)
                } else {
                    report.damaged.append(index)
                }
            }

            for index in current.items.indices
            where Self.stageRank(current.items[index].stage) >= Self.stageRank(.signed) && present[index] == nil {
                report.missing.append(index)
            }

            if anySweep || orphansRemoved { try syncDirectory() }
            report.sweptTemporaryFiles = swept
            return report
        }
    }

    /// Version byte (1) plus nonce (12) plus tag (16) plus one plaintext byte.
    private static let stagingEncryptedMinimum: Int64 = 30
    private static let stagingEncryptedMaximum: Int64 = Int64(stagingPlaintextLimit) + 29

    private func removeCopyFile(at url: URL, syncing: Bool = true) throws -> Bool {
        guard unlink(url.path) == 0 else {
            if errno == ENOENT { return false }
            throw Problem.unavailable
        }
        if syncing { try syncDirectory() }
        return true
    }

    private func decryptStagedCopy(at url: URL, edition: UUID, index: Int, key: SymmetricKey) throws -> Data {
        let stored = try readBoundedFile(at: url)
        guard stored.count > 1, stored[stored.startIndex] == 1 else { throw Problem.damaged }
        let authenticated: Data
        do {
            authenticated = try stagingAuthenticatedData(edition: edition, index: index)
        } catch {
            throw Problem.unavailable
        }
        do {
            let box = try AES.GCM.SealedBox(combined: Data(stored.dropFirst()))
            return try AES.GCM.open(box, using: key, authenticating: authenticated)
        } catch let problem as Problem {
            throw problem
        } catch {
            throw Problem.damaged
        }
    }

    private func stagingAuthenticatedData(edition: UUID, index: Int) throws -> Data {
        try JSONEncoder().encode(["manorama.credential.copy", "1", account, edition.uuidString, String(index)])
    }
}
#endif
