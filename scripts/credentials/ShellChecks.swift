import Foundation
import CryptoKit

// Exercise the actual pipe boundary, including the auxiliary executable lookup.
// All registry requests are injected. This test must never use a live service.
@main
struct ShellChecks {
    static func main() async throws {
        let fixtures = URL(fileURLWithPath: CommandLine.arguments[1])
        let gps = fixtures.appendingPathComponent("signed-gps.jpg")
        let (info,_) = try await CredentialEngine.inspect(gps)
        precondition(info.location && !info.eligible && info.status == "unlisted")
        let forwarded = fixtures.appendingPathComponent("registry/share-copy-recompressed.jpg")
        let signed = fixtures.appendingPathComponent("registry/share-copy.jpg")
        let (report, digest) = try await CredentialEngine.inspect(forwarded)
        precondition(report.status == "none")
        let message = try await CredentialLookup.recover(forwarded, expected: digest, reference: signed)
        precondition(message.contains("file is different"))
        let same = try await CredentialLookup.recover(forwarded, expected: digest, reference: forwarded)
        precondition(same.contains("identical"))
        do {
            _ = try await CredentialLookup.recover(forwarded, expected: Data(), reference: signed)
            fatalError("accepted changed source")
        } catch CredentialProblem.changed {}

        let bits = String(repeating: "1", count: 61)
        let record = Data("record".utf8)
        let id = SHA256.hash(data: record).map { String(format: "%02x", $0) }.joined()
        let payload = Data("{\"matches\":[{\"manifestId\":\"\(id)\"}]}".utf8)
        let result = try await CredentialLookup.store(for: bits) { url, mime, _ in
            precondition(url.scheme == "https" && url.host == "c2pa.creds.im")
            if mime == "application/json" {
                let query = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!
                precondition(url.path == "/v1/matches/byBinding")
                precondition(query.count == 3)
                precondition(query.first { $0.name == "value" }?.value == Data("1*\(bits)".utf8).base64EncodedString())
                return payload
            }
            precondition(url.path == "/v1/manifests/" + id)
            return record
        }
        precondition(result == record)
        let noResult = try await CredentialLookup.store(for: bits) { _, _, _ in Data("{\"matches\":[]}".utf8) }
        precondition(noResult == nil)
        do {
            _ = try await CredentialLookup.store(for: "bad") { _,_,_ in fatalError("sent invalid candidate") }
            fatalError("accepted invalid code")
        } catch CredentialLookup.Problem.invalid {}
        do {
            _ = try await CredentialLookup.store(for: bits) { _,_,_ in
                Data("{\"matches\":[{\"manifestId\":\"\(id)\"},{\"manifestId\":\"\(id)\"}]}".utf8)
            }
            fatalError("chose one of several matches")
        } catch CredentialLookup.Problem.ambiguous {}
        do {
            _ = try await CredentialLookup.store(for: bits) { _,_,_ in payload }
            fatalError("accepted store with the wrong digest")
        } catch CredentialLookup.Problem.invalid {}
        do {
            _ = try await CredentialLookup.store(for: bits) { _,mime,_ in
                precondition(mime == "application/json")
                return Data("{\"matches\":[{\"manifestId\":\"\(id)\",\"endpoint\":\"https://example.invalid\"}]}".utf8)
            }
            fatalError("followed external lookup")
        } catch CredentialLookup.Problem.invalid {}
        print("Native credential checks passed: verification, privacy, offline comparison and lookup boundaries.")
    }
}
