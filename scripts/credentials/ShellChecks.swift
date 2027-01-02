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
        // Error paths of the framed exchange — no service needed, because
        // a helper that fails before the pause never emits an envelope.
        // The one output frame must arrive with its error intact, and the
        // writes of a host whose helper has already exited must throw
        // rather than kill the process with SIGPIPE.
        do {
            let notJpeg = URL(fileURLWithPath: NSTemporaryDirectory())
                .appendingPathComponent("loop-check-not-jpeg-\(ProcessInfo.processInfo.processIdentifier)")
            try Data(repeating: 0, count: 4096).write(to: notJpeg)
            defer { try? FileManager.default.removeItem(at: notJpeg) }
            let digest = Data(SHA256.hash(data: Data(repeating: 0, count: 4096)))
            do {
                _ = try await CredentialEngine.sign(notJpeg, digest: digest) {
                    (String(repeating: "00", count: 32), ["anVuaw=="])
                } exchange: { _ in
                    fatalError("a failed helper never emits an envelope")
                }
                fatalError("a non-JPEG was signed")
            } catch CredentialProblem.format {}
            // anything else — including the protocol-failure fallback the
            // pre-fix code produced — is not the truthful error
        }
        do {
            // The helper rejects the unhexable challenge after reading the
            // parameters frame and exits without touching the photo frame.
            // Four megabytes of photo cannot fit the pipe buffer, so the
            // write is still in progress when the reader disappears — the
            // exact SIGPIPE shape. Survival is the assertion: without the
            // suppression this process never reaches the catch.
            let large = URL(fileURLWithPath: NSTemporaryDirectory())
                .appendingPathComponent("loop-check-large-\(ProcessInfo.processInfo.processIdentifier)")
            let zeros = Data(repeating: 0, count: 4 * 1024 * 1024)
            try zeros.write(to: large)
            defer { try? FileManager.default.removeItem(at: large) }
            let digest = Data(SHA256.hash(data: zeros))
            // The process-wide disposition is restored to default first:
            // survival now cannot be inherited from app startup, so the
            // check fails the moment signing-side suppression is removed.
            signal(SIGPIPE, SIG_DFL)
            do {
                _ = try await CredentialEngine.sign(large, digest: digest) {
                    ("zz", ["anVuaw=="])
                } exchange: { _ in
                    fatalError("a failed helper never emits an envelope")
                }
                fatalError("an unreadable parameter set was signed")
            } catch is CredentialProblem {
                // the helper's framed input error, or a failed write —
                // both are honest; a crash is neither
            } catch {
                // the EPIPE write failure surfaces as a Foundation error
            }
        }

        // The signing loop, driven against the local conformance service
        // when its URL is the second argument. The service is harness
        // infrastructure — started by run-loop-checks.sh, never production,
        // never the registry. Everything else is the shipped path: the
        // frames, the helper, the mediation in CredentialEngine.sign.
        if CommandLine.arguments.count > 2, let base = URL(string: CommandLine.arguments[2]) {
            func request(_ path: String, _ method: String, _ body: Data?) async throws -> Data {
                var request = URLRequest(url: base.appendingPathComponent(path))
                request.httpMethod = method
                request.httpBody = body
                let (data, response) = try await URLSession.shared.data(for: request)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw CredentialProblem.failed }
                return data
            }
            struct Chain: Decodable { let chain: [String] }
            struct Challenge: Decodable { let challenge: String }
            let photo = fixtures.appendingPathComponent("A.jpg")
            let (before, digest) = try await CredentialEngine.inspect(photo)
            precondition(before.status == "none" && before.eligible && !before.location)
            let copy = try await CredentialEngine.sign(photo, digest: digest) {
                let chain = try JSONDecoder().decode(Chain.self, from: try await request("chain", "GET", nil))
                let challenge = try JSONDecoder().decode(Challenge.self, from: try await request("challenge", "POST", Data()))
                return (challenge.challenge, chain.chain)
            } exchange: { envelope in
                try await request("sign", "POST", envelope)
            }
            precondition(copy.recovered)
            let signed = URL(fileURLWithPath: NSTemporaryDirectory())
                .appendingPathComponent("loop-check-signed-\(ProcessInfo.processInfo.processIdentifier).jpg")
            try copy.jpeg.write(to: signed, options: .atomic)
            defer { try? FileManager.default.removeItem(at: signed) }
            let (after, _) = try await CredentialEngine.inspect(signed)
            // unlisted: the signature verifies cryptographically but the
            // throwaway chain is trusted nowhere — exactly what a conforming
            // verifier must say about the local service's key.
            precondition(after.status == "unlisted" && !after.location && after.complete)
            precondition(after.width == before.width && after.height == before.height)
            print("Signing loop verified through the Swift host: pause mediated, signature embedded, signed copy checks clean.")
        } else {
            print("NOTE: no service URL argument — the signing-loop check did not run.")
        }
        print("Native credential checks passed: verification, privacy, offline comparison, lookup and signing-loop boundaries.")
    }
}
