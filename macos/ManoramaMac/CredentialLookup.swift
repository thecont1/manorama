#if CREDENTIAL_PILOT
import Foundation
import CryptoKit

/// Only a candidate code leaves the Mac, never an asset or a local identifier.
/// Refuse redirects, third-party endpoints, multiple hits and oversized replies.
enum CredentialLookup {
    enum Problem: Error { case unavailable, ambiguous, invalid }
    struct Candidate: Decodable { let bits: String? }
    struct Evidence: Decodable {
        let fileMatches: Bool
        let trusted: Bool
        var message: String {
            let finding = fileMatches ? "The signed record matches this file."
                : "The code matches a signed record, but the file is different. It may have been resized or edited."
            return trusted ? finding : finding + " The signer isn’t recognised on this Mac."
        }
    }
    struct Matches: Decodable {
        struct Match: Decodable { let manifestId: String; let endpoint: String? }
        let matches: [Match]
    }
    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest,
                        completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
    typealias Fetch = @Sendable (URL, String, Int) async throws -> Data
    static let fetch: Fetch = { url, type, limit in
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 25
        let session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: url)
        request.setValue(type, forHTTPHeaderField: "Accept")
        let (stream, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.mimeType == type, http.expectedContentLength <= Int64(limit) else { throw Problem.unavailable }
        var data = Data()
        for try await byte in stream {
            guard data.count < limit else { throw Problem.invalid }
            data.append(byte)
        }
        return data
    }

    static func store(for bits: String, get: Fetch = fetch) async throws -> Data? {
        guard bits.utf8.count == 61, bits.utf8.allSatisfy({ $0 == 48 || $0 == 49 }) else { throw Problem.invalid }
        let origin = "https://c2pa.creds.im/v1"
        let value = Data("1*\(bits)".utf8).base64EncodedString()
        var query = URLComponents(string: origin + "/matches/byBinding")!
        query.queryItems = [URLQueryItem(name: "alg", value: "com.adobe.trustmark.P"),
                            URLQueryItem(name: "value", value: value),
                            URLQueryItem(name: "maxResults", value: "2")]
        guard let url = query.url else { throw Problem.invalid }
        let body = try await get(url, "application/json", 16384)
        let hits = try JSONDecoder().decode(Matches.self, from: body).matches
        guard let hit = hits.first else { return nil }
        guard hits.count == 1 else { throw Problem.ambiguous }
        let id = hit.manifestId
        guard hit.endpoint == nil, id.utf8.count == 64,
              id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              let target = URL(string: origin + "/manifests/" + id) else { throw Problem.invalid }
        let store = try await get(target, "application/c2pa", 262144)
        guard SHA256.hash(data: store).map({ String(format: "%02x", $0) }).joined() == id else {
            throw Problem.invalid
        }
        return store
    }

    static func recover(_ url: URL, expected: Data, reference: URL? = nil) async throws -> String {
        let bytes = try CredentialEngine.data(url)
        guard Data(SHA256.hash(data: bytes)) == expected else { throw CredentialProblem.changed }
        if let reference {
            let original = try CredentialEngine.data(reference)
            if original == bytes { return "These files are identical." }
            guard original.count + bytes.count + 4 <= 128 * 1024 * 1024 else { throw CredentialProblem.large }
            var length = UInt32(original.count).bigEndian
            var message = withUnsafeBytes(of: &length) { Data($0) }
            message.append(original)
            message.append(bytes)
            return try await CredentialEngine.run("compare", message, as: Evidence.self).message
        }
        let candidate = try await CredentialEngine.run("candidate", bytes, as: Candidate.self)
        guard let bits = candidate.bits else { return "No readable code found. Nothing was sent." }
        try Task.checkCancellation()
        guard let store = try await store(for: bits) else {
            return "No matching record found. This doesn’t mean the photo is fake."
        }
        var length = UInt32(store.count).bigEndian
        var message = withUnsafeBytes(of: &length) { Data($0) }
        message.append(store)
        message.append(bytes)
        // The photo keeps its full 128 MB allowance and the manifest its own
        // 256 KB — they are capped separately, at the file read and at the
        // fetch, never as a combined tax on either. The helper's stdin budget
        // is exactly these bounds plus the header; this guard is the invariant
        // written down, not a limit that can fire.
        guard message.count <= 128 * 1024 * 1024 + 256 * 1024 + 4 else { throw CredentialProblem.large }
        let evidence = try await CredentialEngine.run("resolve", message, as: Evidence.self)
        return evidence.message
    }
}
#endif
