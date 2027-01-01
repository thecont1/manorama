#if CREDENTIAL_PILOT
import Foundation
import CryptoKit
import Darwin

#if CREDENTIAL_STORE_CHECKS
// Compile-gated fault injection for the boundary harness. `nonisolated(unsafe)`
// is sound here exactly because the harness is single-lane: every write and
// read of these flags happens from serialized test operations, never concurrently.
enum CredentialStoreTestHooks {
    nonisolated(unsafe) static var beforeInstallWriteFailure = false
    nonisolated(unsafe) static var afterRenameInterruption = false
}
#endif

private func credentialPOSIXRead(_ descriptor: Int32, _ buffer: UnsafeMutableRawPointer, _ count: Int) -> Int {
    read(descriptor, buffer, count)
}

/// The store is a value type with immutable storage and no in-memory mutable
/// state at all: every operation is one synchronous transaction over the
/// locked directory. That makes it safe to run on any lane — serialization
/// for production callers is the lane actor's job, and the nonblocking
/// directory lock fails closed against everything else, in or out of process.
struct CredentialStore {
    enum Problem: Error { case invalid, unavailable, damaged, exists }

    struct Prepared: Codable, Equatable {
        let code: String
        let secret: String
        var commitment: String {
            SHA256.hash(data: Data(secret.utf8)).map { String(format: "%02x", $0) }.joined()
        }
    }

    let directory: URL
    let account: String
    private let loadKey: @Sendable () throws -> SymmetricKey
    private let createKey: (@Sendable () throws -> SymmetricKey)?

    init(
        directory: URL,
        account: String,
        loadKey: @escaping @Sendable () throws -> SymmetricKey,
        createKey: (@Sendable () throws -> SymmetricKey)? = nil
    ) {
        self.directory = directory
        self.account = account
        self.loadKey = loadKey
        self.createKey = createKey
    }

    func prepare(edition: UUID, count: Int) throws -> [Prepared] {
        guard !account.isEmpty, (1...100).contains(count) else { throw Problem.invalid }
        return try withDirectoryLock {
            let key = try validatedKey(creating: true)
            let destination = fileURL(edition)
            guard !FileManager.default.fileExists(atPath: destination.path) else { throw Problem.exists }

            var codes = Set<String>()
            let records = (0..<count).map { _ in
                var code = Self.randomCode()
                while codes.contains(code) { code = Self.randomCode() }
                codes.insert(code)
                return Prepared(code: code, secret: Self.randomSecret())
            }

            let plaintext = try JSONEncoder().encode(records)
            let authenticated = try authenticatedData(edition: edition, purpose: "manorama.credential.prepared", version: "1")
            let combined: Data
            do {
                guard let sealed = try AES.GCM.seal(plaintext, using: key, authenticating: authenticated).combined else {
                    throw Problem.unavailable
                }
                combined = sealed
            } catch let problem as Problem {
                throw problem
            } catch {
                throw Problem.unavailable
            }

            var bytes = Data([1])
            bytes.append(combined)
            try installFile(bytes, at: destination, overwrite: false)
            return records
        }
    }

    func read(edition: UUID) throws -> [Prepared] {
        try publication(edition: edition).items.map(\.identity)
    }

    func editions() throws -> [UUID] {
        guard !account.isEmpty else { throw Problem.invalid }
        _ = try validatedKey()
        let names: [String]
        do {
            names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
        } catch {
            throw Problem.unavailable
        }
        return names.compactMap { name in
            guard name.hasSuffix(".credential"), !name.hasPrefix(".credential-") else { return nil }
            return UUID(uuidString: String(name.dropLast(".credential".count)))
        }.sorted { $0.uuidString < $1.uuidString }
    }

    func decryptedEnvelope(edition: UUID, key: SymmetricKey) throws -> (version: UInt8, plaintext: Data) {
        let stored = try readRecordFile(edition: edition)
        guard stored.count > 1 else { throw Problem.damaged }
        let version = stored[stored.startIndex]
        let purpose: String
        let aadVersion: String
        switch version {
        case 1:
            purpose = "manorama.credential.prepared"
            aadVersion = "1"
        case 2:
            purpose = "manorama.credential.publication"
            aadVersion = "2"
        default:
            throw Problem.damaged
        }
        let authenticated: Data
        do {
            authenticated = try authenticatedData(edition: edition, purpose: purpose, version: aadVersion)
        } catch {
            throw Problem.unavailable
        }
        do {
            let box = try AES.GCM.SealedBox(combined: Data(stored.dropFirst()))
            return (version, try AES.GCM.open(box, using: key, authenticating: authenticated))
        } catch let problem as Problem {
            throw problem
        } catch {
            throw Problem.damaged
        }
    }

    func encryptedPublicationData(_ publication: Publication, key: SymmetricKey, edition: UUID) throws -> Data {
        guard Self.validatePublicationSchema(publication) else { throw Problem.invalid }
        let plaintext = try Self.canonicalEncoder().encode(publication)
        let authenticated = try authenticatedData(edition: edition, purpose: "manorama.credential.publication", version: "2")
        do {
            guard let sealed = try AES.GCM.seal(plaintext, using: key, authenticating: authenticated).combined else {
                throw Problem.unavailable
            }
            var bytes = Data([2])
            bytes.append(sealed)
            return bytes
        } catch let problem as Problem {
            throw problem
        } catch {
            throw Problem.unavailable
        }
    }

    func validatedKey(creating: Bool = false) throws -> SymmetricKey {
        let key: SymmetricKey
        if creating, let createKey {
            key = try createKey()
        } else {
            key = try loadKey()
        }
        guard key.bitCount == 256 else { throw Problem.invalid }
        return key
    }

    func authenticatedData(edition: UUID, purpose: String, version: String) throws -> Data {
        try JSONEncoder().encode([purpose, version, account, edition.uuidString])
    }

    func fileURL(_ edition: UUID) -> URL {
        directory.appendingPathComponent(edition.uuidString + ".credential")
    }

    func withDirectoryLock<T>(_ body: () throws -> T) throws -> T {
        let descriptor = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard descriptor >= 0 else { throw Problem.unavailable }
        guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else {
            close(descriptor)
            throw Problem.unavailable
        }
        defer {
            flock(descriptor, LOCK_UN)
            close(descriptor)
        }
        return try body()
    }

    func readRecordFile(edition: UUID) throws -> Data {
        try readBoundedFile(at: fileURL(edition))
    }

    /// Bounded regular-file read shared by record and staged-copy loading:
    /// no symlinks, no special files, size-capped, interruption-retried.
    func readBoundedFile(at source: URL) throws -> Data {
        let descriptor = open(source.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else { throw Problem.unavailable }
        defer { close(descriptor) }

        var status = stat()
        guard fstat(descriptor, &status) == 0 else { throw Problem.unavailable }
        guard (status.st_mode & S_IFMT) == S_IFREG else { throw Problem.damaged }
        let maximum = 48 * 1024 * 1024
        guard status.st_size > 1, status.st_size <= maximum else { throw Problem.damaged }
        let size = Int(status.st_size)
        var data = Data(count: size)
        var offset = 0
        while offset < size {
            let amount = data.withUnsafeMutableBytes { buffer in
                guard let base = buffer.baseAddress else { return 0 }
                return credentialPOSIXRead(descriptor, base.advanced(by: offset), size - offset)
            }
            if amount < 0 {
                if errno == EINTR { continue }
                throw Problem.unavailable
            }
            guard amount > 0 else { throw Problem.damaged }
            offset += amount
        }
        return data
    }

    func installFile(_ bytes: Data, at destination: URL, overwrite: Bool) throws {
        guard bytes.count <= 48 * 1024 * 1024 else { throw Problem.invalid }
        var descriptor: Int32 = -1
        var temporaryPath: String?
        for _ in 0..<32 {
            let candidate = directory.appendingPathComponent(".credential-\(UUID().uuidString).tmp").path
            let opened = open(candidate, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
            if opened >= 0 {
                descriptor = opened
                temporaryPath = candidate
                break
            }
            if errno != EEXIST { throw Problem.unavailable }
        }
        guard descriptor >= 0, let temporaryPath else { throw Problem.unavailable }

        var closeNeeded = true
        var moved = false
        defer {
            if closeNeeded { close(descriptor) }
            if !moved { unlink(temporaryPath) }
        }

        guard fchmod(descriptor, 0o600) == 0 else { throw Problem.unavailable }
        try writeAll(bytes, to: descriptor)
        guard fcntl(descriptor, F_FULLFSYNC) == 0 else { throw Problem.unavailable }
        let closeResult = close(descriptor)
        closeNeeded = false
        guard closeResult == 0 else { throw Problem.unavailable }

        if overwrite {
            guard rename(temporaryPath, destination.path) == 0 else { throw Problem.unavailable }
        } else if renamex_np(temporaryPath, destination.path, UInt32(RENAME_EXCL)) != 0 {
            throw errno == EEXIST ? Problem.exists : Problem.unavailable
        }
        moved = true
        #if CREDENTIAL_STORE_CHECKS
        if CredentialStoreTestHooks.afterRenameInterruption {
            errno = EIO
            throw Problem.unavailable
        }
        #endif
        try syncDirectory()
    }

    static func validPreparedRecords(_ records: [Prepared]) -> Bool {
        guard (1...100).contains(records.count) else { return false }
        var codes = Set<String>()
        for record in records {
            guard record.code.utf8.count == 61,
                  record.code.utf8.allSatisfy({ $0 == 48 || $0 == 49 }),
                  codes.insert(record.code).inserted,
                  let secret = base64URLDecoded(record.secret),
                  secret.count == 32,
                  base64URLEncoded(secret) == record.secret else { return false }
        }
        return true
    }

    static func base64URLEncoded(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func randomCode() -> String {
        var generator = SystemRandomNumberGenerator()
        var characters: [Character] = []
        characters.reserveCapacity(61)
        for _ in 0..<61 {
            characters.append(UInt8.random(in: 0...1, using: &generator) == 0 ? "0" : "1")
        }
        return String(characters)
    }

    private static func randomSecret() -> String {
        let key = SymmetricKey(size: .bits256)
        return base64URLEncoded(key.withUnsafeBytes { Data($0) })
    }

    private static func base64URLDecoded(_ string: String) -> Data? {
        guard string.utf8.allSatisfy({
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }) else { return nil }
        var base64 = string.replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        switch base64.count % 4 {
        case 0: break
        case 2: base64 += "=="
        case 3: base64 += "="
        default: return nil
        }
        return Data(base64Encoded: base64)
    }

    private func writeAll(_ bytes: Data, to descriptor: Int32) throws {
        #if CREDENTIAL_STORE_CHECKS
        if CredentialStoreTestHooks.beforeInstallWriteFailure {
            errno = ENOSPC
            throw Problem.unavailable
        }
        #endif
        var offset = 0
        while offset < bytes.count {
            let written = bytes.withUnsafeBytes { buffer in
                guard let base = buffer.baseAddress else { return 0 }
                return write(descriptor, base.advanced(by: offset), bytes.count - offset)
            }
            if written < 0 {
                if errno == EINTR { continue }
                throw Problem.unavailable
            }
            guard written > 0 else { throw Problem.unavailable }
            offset += written
        }
    }

    func syncDirectory() throws {
        let descriptor = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard descriptor >= 0 else { throw Problem.unavailable }
        let result = fsync(descriptor)
        close(descriptor)
        guard result == 0 else { throw Problem.unavailable }
    }
}
#endif
