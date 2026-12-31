#if CREDENTIAL_PILOT
import Foundation
import CryptoKit
import CommonCrypto

private struct CredentialBackupPayload: Codable {
    let account: String
    let edition: String
    let publication: CredentialStore.Publication
}

@MainActor
extension CredentialStore {
    private static let backupIterations: UInt32 = 600_000
    private static let backupSaltLength = 16
    private static let backupHeaderLength = 4 + 16 + 2 + 16
    private static let backupMaximumCiphertext = 48 * 1024 * 1024 + 64

    func backup(edition: UUID, passphrase: String) throws -> Data {
        let passphraseData = Data(passphrase.utf8)
        guard !passphraseData.isEmpty, !account.isEmpty, account.utf8.count <= 1024 else { throw Problem.invalid }
        let publication = try publication(edition: edition)
        let payload = CredentialBackupPayload(
            account: account,
            edition: edition.uuidString,
            publication: publication
        )
        let plaintext = try Self.canonicalEncoder().encode(payload)
        let salt = Self.randomBytes(16)
        let key = try Self.backupKey(passphrase: passphraseData, salt: salt)
        let header = Self.backupHeader(edition: edition, salt: salt)
        let authenticated = Self.backupAuthenticatedData(header: header, account: account)
        do {
            guard let sealed = try AES.GCM.seal(plaintext, using: key, authenticating: authenticated).combined else {
                throw Problem.unavailable
            }
            var output = header
            output.append(sealed)
            guard output.count <= Self.backupHeaderLength + Self.backupMaximumCiphertext else { throw Problem.invalid }
            return output
        } catch let problem as Problem {
            throw problem
        } catch {
            throw Problem.unavailable
        }
    }

    func restore(_ data: Data, passphrase: String) throws -> UUID {
        let passphraseData = Data(passphrase.utf8)
        guard !passphraseData.isEmpty, !account.isEmpty, account.utf8.count <= 1024 else { throw Problem.invalid }
        let parsed = try Self.parseBackup(data)
        let key = try Self.backupKey(passphrase: passphraseData, salt: parsed.salt)
        let authenticated = Self.backupAuthenticatedData(header: parsed.header, account: account)
        let plaintext: Data
        do {
            let box = try AES.GCM.SealedBox(combined: parsed.ciphertext)
            plaintext = try AES.GCM.open(box, using: key, authenticating: authenticated)
        } catch {
            throw Problem.damaged
        }
        guard let payload = try? JSONDecoder().decode(CredentialBackupPayload.self, from: plaintext),
              payload.account == account,
              payload.edition == parsed.edition.uuidString,
              Self.validatePublicationSchema(payload.publication) else { throw Problem.damaged }

        return try withDirectoryLock {
            let destination = fileURL(parsed.edition)
            if FileManager.default.fileExists(atPath: destination.path) {
                let localKey = try validatedKey()
                let local = try publicationWithoutLock(edition: parsed.edition, key: localKey)
                if Self.backupEquivalent(payload.publication, local) { return parsed.edition }
                if Self.isAncestorSnapshot(payload.publication, of: local) { return parsed.edition }
                throw Problem.exists
            }

            let targetKey = try validatedKey(creating: true)
            var recovered = payload.publication
            recovered.recoveryMayHaveRemoteEffects = true
            guard Self.validatePublicationSchema(recovered) else { throw Problem.damaged }
            let encrypted = try encryptedPublicationData(recovered, key: targetKey, edition: parsed.edition)
            try installFile(encrypted, at: destination, overwrite: false)
            return parsed.edition
        }
    }

    private static func backupEquivalent(_ backup: Publication, _ local: Publication) -> Bool {
        var left = backup
        var right = local
        left.recoveryMayHaveRemoteEffects = false
        right.recoveryMayHaveRemoteEffects = false
        return left == right
    }

    private static func isAncestorSnapshot(_ backup: Publication, of local: Publication) -> Bool {
        guard backup.items.map(\.identity) == local.items.map(\.identity),
              hasValidFinalLineageDigest(backup), hasValidFinalLineageDigest(local),
              backup.revision < local.revision,
              backup.lineage.count <= local.lineage.count else { return false }
        return Array(local.lineage.prefix(backup.lineage.count)) == backup.lineage
    }

    private static func parseBackup(_ input: Data) throws -> (edition: UUID, salt: Data, ciphertext: Data, header: Data) {
        guard input.count > backupHeaderLength + 28,
              input.count <= backupHeaderLength + backupMaximumCiphertext else { throw Problem.damaged }
        let data = Data(input)
        guard data[0] == 77, data[1] == 67, data[2] == 66, data[3] == 49 else { throw Problem.damaged }
        let editionData = data[4..<20]
        guard let edition = uuid(from: Data(editionData)) else { throw Problem.damaged }
        let saltLength = (Int(data[20]) << 8) | Int(data[21])
        guard saltLength == backupSaltLength else { throw Problem.damaged }
        let header = Data(data.prefix(backupHeaderLength))
        let salt = Data(data[22..<38])
        let ciphertext = Data(data.dropFirst(backupHeaderLength))
        return (edition, salt, ciphertext, header)
    }

    private static func backupHeader(edition: UUID, salt: Data) -> Data {
        var header = Data([77, 67, 66, 49])
        header.append(uuidData(edition))
        header.append(UInt8(backupSaltLength >> 8))
        header.append(UInt8(backupSaltLength & 255))
        header.append(salt)
        return header
    }

    private static func backupAuthenticatedData(header: Data, account: String) -> Data {
        let accountData = Data(account.utf8)
        var authenticated = Data("manorama.credential.backup".utf8)
        authenticated.append(1)
        authenticated.append(header)
        let count = UInt32(accountData.count)
        authenticated.append(UInt8((count >> 24) & 255))
        authenticated.append(UInt8((count >> 16) & 255))
        authenticated.append(UInt8((count >> 8) & 255))
        authenticated.append(UInt8(count & 255))
        authenticated.append(accountData)
        return authenticated
    }

    private static func backupKey(passphrase: Data, salt: Data) throws -> SymmetricKey {
        var derived = Data(count: 32)
        let status = derived.withUnsafeMutableBytes { derivedBytes -> Int32 in
            salt.withUnsafeBytes { saltBytes -> Int32 in
                passphrase.withUnsafeBytes { passphraseBytes -> Int32 in
                    guard let derivedBase = derivedBytes.baseAddress,
                          let saltBase = saltBytes.baseAddress,
                          let passphraseBase = passphraseBytes.baseAddress else { return Int32(kCCParamError) }
                    return CCKeyDerivationPBKDF(
                        CCPBKDFAlgorithm(kCCPBKDF2),
                        passphraseBase.assumingMemoryBound(to: Int8.self),
                        passphrase.count,
                        saltBase.assumingMemoryBound(to: UInt8.self),
                        salt.count,
                        CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
                        backupIterations,
                        derivedBase.assumingMemoryBound(to: UInt8.self),
                        32
                    )
                }
            }
        }
        guard status == kCCSuccess else { throw Problem.unavailable }
        return SymmetricKey(data: derived)
    }

    private static func randomBytes(_ count: Int) -> Data {
        var generator = SystemRandomNumberGenerator()
        var bytes = Data()
        bytes.reserveCapacity(count)
        for _ in 0..<count {
            bytes.append(UInt8.random(in: 0...255, using: &generator))
        }
        return bytes
    }

    private static func uuidData(_ uuid: UUID) -> Data {
        withUnsafeBytes(of: uuid.uuid) { Data($0) }
    }

    private static func uuid(from data: Data) -> UUID? {
        guard data.count == 16 else { return nil }
        let bytes = [UInt8](data)
        return UUID(uuid: (
            bytes[0], bytes[1], bytes[2], bytes[3],
            bytes[4], bytes[5], bytes[6], bytes[7],
            bytes[8], bytes[9], bytes[10], bytes[11],
            bytes[12], bytes[13], bytes[14], bytes[15]
        ))
    }
}
#endif
