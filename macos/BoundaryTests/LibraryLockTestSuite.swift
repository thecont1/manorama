import CryptoKit
import Foundation

/// The Swift mirror of the Rust `library_transition` test module: the same
/// shared vector, the same in-memory boundary with write/delete fault
/// injection, and the same parity constants — so a divergence between the
/// two cores fails here, not in production. No credential store is touched.
final class LibraryLockMemoryStore: LibraryLockStore {
    var key: Data?
    let device: String
    let backend: String
    var slots: [String: Data] = [:]
    private(set) var writes = 0
    private(set) var deletes = 0
    private(set) var keyWrites = 0
    var corruptKeyWrite = false
    var failWriteAt = 0
    var failDeleteAt = 0

    init(key: Data, device: String = "device", backend: String = "macos-keychain") {
        self.key = key
        self.device = device
        self.backend = backend
    }

    func seed(_ slot: String, _ bytes: Data) { slots[slot] = bytes }
    func resetCounters() { writes = 0; deletes = 0; failWriteAt = 0; failDeleteAt = 0 }

    func macKey() throws -> Data {
        guard let key else { throw LibraryLockError.absent }
        guard key.count == 32 else { throw LibraryLockError.corrupt }
        return key
    }

    func writeMacKey(_ key: Data) throws {
        guard key.count == 32 else { throw LibraryLockError.corrupt }
        keyWrites += 1
        self.key = corruptKeyWrite ? Data(repeating: 0, count: 32) : key
    }

    func deviceID() throws -> String { device }

    func readSlot(_ slot: String) throws -> Data? { slots[slot] }

    func writeSlot(_ slot: String, bytes: Data) throws {
        writes += 1
        if writes == failWriteAt { throw LibraryLockError.unavailable }
        slots[slot] = bytes
    }

    func deleteSlot(_ slot: String) throws {
        deletes += 1
        if deletes == failDeleteAt { throw LibraryLockError.unavailable }
        slots.removeValue(forKey: slot)
    }
}

enum LibraryLockTestSuite {
    /// Parity constant shared with the Rust suite: the committed attempt
    /// slot for the fixture record at now=100.
    private static let attemptParitySlot =
        "account-f16d05ec6b29248d2c61adb1e9263f78e4f7bace1b955014a2d17872cfe4064d-cf24497d035afa155c11c9757b2136bd6bc7e0d697f2dfe7f7ae087d2404cce3"
    /// Parity constant shared with the Rust suite: the authenticated
    /// pending intent binding the fixture slot to the committed slot.
    private static let pendingParityBase64 =
        "eyJib2R5Ijp7ImtpbmQiOiJ1cGRhdGUiLCJuZXdTbG90IjoiYWNjb3VudC1mMTZkMDVlYzZiMjkyNDhkMmM2MWFkYjFlOTI2M2Y3OGU0ZjdiYWNlMWI5NTUwMTRhMmQxNzg3MmNmZTQwNjRkLWNmMjQ0OTdkMDM1YWZhMTU1YzExYzk3NTdiMjEzNmJkNmJjN2UwZDY5N2YyZGZlN2Y3YWUwODdkMjQwNGNjZTMiLCJvbGRTbG90IjoiYWNjb3VudC1mMTZkMDVlYzZiMjkyNDhkMmM2MWFkYjFlOTI2M2Y3OGU0ZjdiYWNlMWI5NTUwMTRhMmQxNzg3MmNmZTQwNjRkLWI4M2FhZjc1OTQyNWFmYjEyZWRhNWYyNDNlYWVmYjA1YmYzYjc4ZDUyNGYyOTU5NWQ3MmNmOGE3YzcyMTU4NTkiLCJ2ZXJzaW9uIjoyfSwidGFnIjoiR3lvMkhSTjZEWmhiazV4ZmtJbFhGcXAwcW9lNithd2tPNE5BT1AwanhnVT0ifQ=="

    // Enrollment parity constants shared with the Rust suite: exact
    // canonical record bytes, content-addressed slot and authenticated
    // enrollment intent for `enrollmentProof()` at now=1500.
    private static let enrollmentSlot =
        "account-56c546f3fd1e053970806fcbc8baa9ae6f2238e1472430c40aaa748b2b5c5af1-2a48818d6d0bb452f951b44ef1ea3d295e169854b861938678d673aaa124b14d"
    private static let enrollmentRecordBase64 =
        "eyJib2R5Ijp7ImFjY291bnQiOiJlbnJvbGxtZW50LWFjY291bnQiLCJiYWNrZW5kIjoibWFjb3Mta2V5Y2hhaW4iLCJkZXZpY2UiOiJkZXZpY2UiLCJkaWdlc3QiOiJRRUZDUTBSRlJrZElTVXBMVEUxT1QxQlJVbE5VVlZaWFdGbGFXMXhkWGw4PSIsImV4cCI6MjU5MzUwMCwiZmFpbGVkQXR0ZW1wdHMiOjAsImZpbmdlcnByaW50IjoiSUNFaUl5UWxKaWNvS1NvckxDMHVMekF4TWpNME5UWTNPRGs2T3p3OVBqOD0iLCJoaWdoZXN0SWF0IjoxMDAwLCJpYXQiOjEwMDAsImtkZiI6eyJhbGciOiJQQktERjIiLCJka0xlbiI6MzIsImhhc2giOiJTSEEtMjU2IiwiaXRlcmF0aW9ucyI6NjAwMDAwLCJub3JtYWxpemF0aW9uIjoiTkZLQyIsInNhbHQiOiJBQUVDQXdRRkJnY0lDUW9MREEwT0R3PT0iLCJ2ZXJzaW9uIjoxfSwibmV4dEF0dGVtcHRBdCI6MCwib2JzZXJ2ZWRBdCI6MTUwMCwib3JpZ2luIjoiaHR0cHM6Ly9tYW5vcmFtYS54eXoiLCJwYXNzd29yZEdlbmVyYXRpb24iOjEsInNuYXBzaG90R2VuZXJhdGlvbiI6MSwic3RhdGUiOiJhY3RpdmUiLCJ0cnVzdGVkQXQiOjE1MDAsInZlcmlmaWVyIjoiQUFFQ0F3UUZCZ2NJQ1FvTERBME9EeEFSRWhNVUZSWVhHQmthR3h3ZEhoOD0iLCJ2ZXJzaW9uIjoxfSwidGFnIjoiQ0hTaGcvSzJvTFRlbEc1QW92R05ENURrYi9xOGtDQ1p5NXlaYzVENmhCOD0ifQ=="
    private static let enrollmentPendingBase64 =
        "eyJib2R5Ijp7ImtpbmQiOiJlbnJvbGwiLCJuZXdTbG90IjoiYWNjb3VudC01NmM1NDZmM2ZkMWUwNTM5NzA4MDZmY2JjOGJhYTlhZTZmMjIzOGUxNDcyNDMwYzQwYWFhNzQ4YjJiNWM1YWYxLTJhNDg4MThkNmQwYmI0NTJmOTUxYjQ0ZWYxZWEzZDI5NWUxNjk4NTRiODYxOTM4Njc4ZDY3M2FhYTEyNGIxNGQiLCJvbGRTbG90IjoiIiwidmVyc2lvbiI6Mn0sInRhZyI6Ikx5Wm5UV0xXNGh0bERrbjV3WUJvQkRrTUtkRGtHbnMwRUVZV3NleDdNTzQ9In0="

    static func enrollmentProof() -> LibraryLockEnrollmentProof {
        LibraryLockEnrollmentProof(
            account: "enrollment-account",
            origin: "https://manorama.xyz",
            fingerprint: "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=",
            iat: 1000,
            exp: 2000,
            kdf: LibraryLockEnrollmentKdf(
                alg: "PBKDF2",
                dkLen: 32,
                hash: "SHA-256",
                iterations: 600000,
                normalization: "NFKC",
                salt: "AAECAwQFBgcICQoLDA0ODw==",
                version: 1
            ),
            verifier: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
            digest: "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8="
        )
    }

    /// Forge a structurally valid pending intent under the device key —
    /// the Rust suite does the same through its private `encode_pending`;
    /// here the codec is mirrored so the production surface stays closed.
    /// If the core's codec ever changes, these intents stop authenticating
    /// and the forgery tests fail loudly.
    static func forgePendingIntent(kind: String = "update", oldSlot: String, newSlot: String, key: Data, version: UInt64 = 2) -> Data? {
        struct Body: Codable {
            let kind: String
            let newSlot: String
            let oldSlot: String
            let version: UInt64
        }
        struct Pending: Codable {
            let body: Body
            let tag: String
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let body = Body(kind: kind, newSlot: newSlot, oldSlot: oldSlot, version: version)
        guard let bodyBytes = try? encoder.encode(body) else { return nil }
        var message = Data("manorama.library-lock.v1/pending\0".utf8)
        message.append(bodyBytes)
        let tag = Data(HMAC<SHA256>.authenticationCode(
            for: message, using: SymmetricKey(data: key))).base64EncodedString()
        return try? encoder.encode(Pending(body: body, tag: tag))
    }

    /// Forge the pre-release update-only v1 shape, correctly tagged under
    /// the same domain. The versioned kind-bearing codec must still refuse
    /// it: nothing shipped, so there is deliberately no compatibility path.
    static func forgeLegacyUpdateIntent(oldSlot: String, newSlot: String, key: Data) -> Data? {
        struct Body: Codable {
            let newSlot: String
            let oldSlot: String
            let version: UInt64
        }
        struct Pending: Codable {
            let body: Body
            let tag: String
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let body = Body(newSlot: newSlot, oldSlot: oldSlot, version: 1)
        guard let bodyBytes = try? encoder.encode(body) else { return nil }
        var message = Data("manorama.library-lock.v1/pending\0".utf8)
        message.append(bodyBytes)
        let tag = Data(HMAC<SHA256>.authenticationCode(
            for: message, using: SymmetricKey(data: key))).base64EncodedString()
        return try? encoder.encode(Pending(body: body, tag: tag))
    }

    static func run(raw: Data, slot: String, key: Data, check: (String, Bool, String) -> Void) {
        guard let fixture = try? JSONDecoder().decode(NativeBridge.LibraryRecord.self, from: raw),
              let verifierData = Data(base64Encoded: fixture.body.verifier),
              verifierData.count == 32
        else {
            check("lock fixture decodes", false, "canonical vector did not decode")
            return
        }
        let fixtureBody = fixture.body
        let right = Array(verifierData)
        let wrong = [UInt8](repeating: 9, count: 32)

        func freshStore() -> (LibraryLockMemoryStore, String) {
            let store = LibraryLockMemoryStore(key: key)
            store.seed(slot, raw)
            store.seed("active", Data(slot.utf8))
            return (store, slot)
        }
        func pointer(_ store: LibraryLockMemoryStore) -> String? {
            store.slots["active"].flatMap { String(data: $0, encoding: .utf8) }
        }
        func activeBody(_ store: LibraryLockMemoryStore) -> NativeBridge.LibraryRecord.Body? {
            guard let name = pointer(store), let recordRaw = store.slots[name] else { return nil }
            return NativeBridge.LibraryRecord.authenticatedActive(
                recordRaw, key: key, backend: "macos-keychain", device: "device", slot: name)
        }
        func attempt(_ store: LibraryLockMemoryStore, _ expected: String, _ candidate: [UInt8], _ now: UInt64,
                     purpose: LibraryLockAttemptPurpose = .library)
            -> Result<LibraryLockOutcome, LibraryLockError> {
            do {
                return .success(try LibraryLockCore.transition(
                    store: store, expectedSlot: expected,
                    change: .attempt(candidate: candidate, purpose: purpose), now: now))
            } catch let error as LibraryLockError {
                return .failure(error)
            } catch {
                return .failure(.unavailable)
            }
        }
        func mutate(_ store: LibraryLockMemoryStore, _ expected: String, _ change: LibraryLockChange, _ now: UInt64)
            -> Result<LibraryLockOutcome, LibraryLockError> {
            do {
                return .success(try LibraryLockCore.transition(
                    store: store, expectedSlot: expected, change: change, now: now))
            } catch let error as LibraryLockError {
                return .failure(error)
            } catch {
                return .failure(.unavailable)
            }
        }
        func session(_ iat: UInt64, _ exp: UInt64, _ byte: UInt8) -> LibraryLockSessionRebinding {
            LibraryLockSessionRebinding(
                account: "fixture",
                fingerprint: Data(repeating: byte, count: 32).base64EncodedString(), iat: iat, exp: exp)
        }
        func rotationMaterial(_ byte: UInt8) -> (LibraryLockEnrollmentKdf, String, String) {
            (LibraryLockEnrollmentKdf(
                alg: "PBKDF2", dkLen: 32, hash: "SHA-256", iterations: 600000,
                normalization: "NFKC", salt: Data(repeating: byte, count: 16).base64EncodedString(), version: 1),
             Data(repeating: byte + 1, count: 32).base64EncodedString(),
             Data(repeating: byte + 2, count: 32).base64EncodedString())
        }
        func revoke(_ store: LibraryLockMemoryStore, _ expected: String, _ now: UInt64)
            -> Result<LibraryLockOutcome, LibraryLockError> {
            do {
                return .success(try LibraryLockCore.transition(
                    store: store, expectedSlot: expected, change: .revoke, now: now))
            } catch let error as LibraryLockError {
                return .failure(error)
            } catch {
                return .failure(.unavailable)
            }
        }
        func recover(_ store: LibraryLockMemoryStore) -> LibraryLockError? {
            do {
                try LibraryLockCore.recoverPending(store: store)
                return nil
            } catch let error as LibraryLockError {
                return error
            } catch {
                return .unavailable
            }
        }
        func expectError(_ label: String, _ result: Result<LibraryLockOutcome, LibraryLockError>,
                         _ expected: LibraryLockError) {
            switch result {
            case .success(let out): check(label, false, "unexpected success slot=\(out.slot)")
            case .failure(let error): check(label, error == expected, "got \(error)")
            }
        }
        func enrollNoMint(_ store: LibraryLockMemoryStore, _ proof: LibraryLockEnrollmentProof, _ now: UInt64)
            -> Result<LibraryLockEnrollmentOutcome, LibraryLockError> {
            do {
                return .success(try LibraryLockCore.enroll(store: store, proof: proof, now: now, randomBytes: {
                    fatalError("an existing device key must be reused")
                }))
            } catch let error as LibraryLockError {
                return .failure(error)
            } catch {
                return .failure(.unavailable)
            }
        }
        func enrollInjected(_ store: LibraryLockMemoryStore, _ proof: LibraryLockEnrollmentProof,
                            _ now: UInt64, _ bytes: Data)
            -> Result<LibraryLockEnrollmentOutcome, LibraryLockError> {
            do {
                return .success(try LibraryLockCore.enroll(store: store, proof: proof, now: now, randomBytes: { bytes }))
            } catch let error as LibraryLockError {
                return .failure(error)
            } catch {
                return .failure(.unavailable)
            }
        }
        func expectEnrollmentError(_ label: String,
                                   _ result: Result<LibraryLockEnrollmentOutcome, LibraryLockError>,
                                   _ expected: LibraryLockError) {
            switch result {
            case .success(let out): check(label, false, "unexpected success slot=\(out.slot)")
            case .failure(let error): check(label, error == expected, "got \(error)")
            }
        }
        func expectEnrollmentRejected(_ label: String, now: UInt64 = 1500,
                                      expected: LibraryLockError = .invalid,
                                      mutate: (inout LibraryLockEnrollmentProof) -> Void) {
            let store = LibraryLockMemoryStore(key: key)
            // Keep the device key absent: rejection must happen before even
            // the key mint, not merely before the record transaction writes.
            store.key = nil
            var proof = LibraryLockTestSuite.enrollmentProof()
            mutate(&proof)
            expectEnrollmentError(label, enrollInjected(store, proof, now, Data(repeating: 8, count: 32)), expected)
            check("\(label) writes nothing", store.writes == 0 && store.keyWrites == 0 && store.slots.isEmpty, "")
        }

        // 1. A correct attempt commits the deterministic revision — the
        //    slot constant is shared with the Rust suite.
        let (s1, old1) = freshStore()
        switch attempt(s1, old1, right, 100) {
        case .success(let out):
            check("lock attempt commits the parity slot", out.slot == attemptParitySlot, "got \(out.slot)")
            check("lock attempt accepted", out.accepted, "")
            check("lock pointer published", pointer(s1) == out.slot, "")
            check("lock pending cleared", s1.slots["pending"] == nil, "")
            if let body = activeBody(s1) {
                check("lock committed record fields",
                      body.state == "active" && body.failedAttempts == 0 && body.nextAttemptAt == 0
                        && body.observedAt == 100 && body.verifier == fixtureBody.verifier
                        && body.exp == fixtureBody.exp && body.iat == fixtureBody.iat, "")
            } else {
                check("lock committed record authenticates", false, "")
            }
        case .failure(let error):
            check("lock attempt commits", false, "transition threw \(error)")
        }

        // 2. A stale revision is refused without writing anything.
        let (s2, old2) = freshStore()
        guard case .success(let moved) = attempt(s2, old2, right, 100) else {
            check("lock stale setup commits", false, "")
            return
        }
        let before = s2.slots
        expectError("lock stale revision rejected", revoke(s2, old2, 101), .stale)
        check("lock stale revision writes nothing", s2.slots == before, "")
        if case .success(let again) = revoke(s2, moved.slot, 102) {
            check("lock fresh revision still commits", pointer(s2) == again.slot, "")
        } else {
            check("lock fresh revision still commits", false, "revoke failed")
        }

        // 3. Wrong, then a too-early right, then right after the deadline.
        let (s3, old3) = freshStore()
        guard case .success(let failed) = attempt(s3, old3, wrong, 23) else {
            check("lock wrong attempt commits", false, "")
            return
        }
        check("lock wrong attempt not accepted", failed.accepted == false, "")
        if let body = activeBody(s3) {
            check("lock failure counters and backoff",
                  body.failedAttempts == 2 && body.nextAttemptAt == 27 && body.observedAt == 23, "")
        } else {
            check("lock failure record authenticates", false, "")
        }
        expectError("lock early right attempt refused", attempt(s3, failed.slot, right, 26), .invalid)
        switch attempt(s3, failed.slot, right, 27) {
        case .success(let ok):
            check("lock delayed right accepted", ok.accepted, "")
            if let body = activeBody(s3) {
                check("lock success resets counters",
                      body.failedAttempts == 0 && body.nextAttemptAt == 0 && body.observedAt == 27, "")
            } else {
                check("lock success record authenticates", false, "")
            }
        case .failure(let error):
            check("lock delayed right accepted", false, "threw \(error)")
        }

        // 4. Expiry blocks attempts; revoke still commits, preserves
        //    verifier and counters, and a rollback revoke is a no-op.
        let (s4, old4) = freshStore()
        expectError("lock attempt at expiry refused", attempt(s4, old4, right, 1010), .invalid)
        switch revoke(s4, old4, 2000) {
        case .success(let revoked):
            if let body = activeBody(s4) {
                check("lock revoke commits after expiry",
                      body.state == "revoked" && body.observedAt == 2000
                        && body.verifier == fixtureBody.verifier
                        && body.failedAttempts == fixtureBody.failedAttempts
                        && body.nextAttemptAt == fixtureBody.nextAttemptAt
                        && body.exp == fixtureBody.exp && body.iat == fixtureBody.iat, "")
            } else {
                check("lock revoked record authenticates", false, "")
            }
            switch revoke(s4, revoked.slot, 1500) {
            case .success(let noop):
                check("lock rollback revoke is a no-op",
                      noop.slot == revoked.slot && s4.slots["pending"] == nil, "")
            case .failure(let error):
                check("lock rollback revoke is a no-op", false, "threw \(error)")
            }
            expectError("lock Library attempt on revoked refused", attempt(s4, revoked.slot, right, 2001), .invalid)
            switch attempt(s4, revoked.slot, right, 2001, purpose: .hidden) {
            case .success(let hidden):
                check("lock Hidden attempt survives revocation", hidden.accepted, "")
                if let body = activeBody(s4) {
                    check("lock Hidden attempt cannot reactivate",
                          body.state == "revoked" && body.observedAt == 2001
                            && body.verifier == fixtureBody.verifier, "")
                } else {
                    check("lock Hidden revoked record authenticates", false, "")
                }
            case .failure(let error):
                check("lock Hidden attempt survives revocation", false, "threw \(error)")
            }
        case .failure(let error):
            check("lock revoke commits after expiry", false, "threw \(error)")
        }

        // 4b. Hidden reauthentication also outlives offline expiry without
        //     moving that expiry; the Library purpose remains refused.
        let (s4h, old4h) = freshStore()
        switch attempt(s4h, old4h, right, 1010, purpose: .hidden) {
        case .success(let hidden):
            check("lock Hidden attempt accepted after expiry", hidden.accepted, "")
            if let body = activeBody(s4h) {
                check("lock Hidden attempt does not extend expiry",
                      body.state == "active" && body.exp == fixtureBody.exp && body.observedAt == 1010, "")
            } else {
                check("lock Hidden expired record authenticates", false, "")
            }
            expectError("lock Library attempt still refused after expiry",
                        attempt(s4h, hidden.slot, right, 1010), .invalid)
        case .failure(let error):
            check("lock Hidden attempt accepted after expiry", false, "threw \(error)")
        }

        // 4c. Fresh online proof rebinds an active grant without touching
        //     password material or backoff evidence; older issuance is refused.
        let (sr, oldr) = freshStore()
        switch mutate(sr, oldr, .rebind(session: session(20, 1000, 2)), 100) {
        case .success(let rebound):
            if let body = activeBody(sr) {
                check("lock rebind replaces only session",
                      body.state == "active" && body.fingerprint == Data(repeating: 2, count: 32).base64EncodedString()
                        && body.iat == 20 && body.highestIat == 20 && body.exp == 2_592_100
                        && body.trustedAt == 100 && body.observedAt == 100
                        && body.failedAttempts == fixtureBody.failedAttempts
                        && body.nextAttemptAt == fixtureBody.nextAttemptAt
                        && body.digest == fixtureBody.digest && body.verifier == fixtureBody.verifier, "")
                expectError("lock older rebind refused", mutate(sr, rebound.slot, .rebind(session: session(19, 1000, 3)), 101), .invalid)
                var crossAccount = session(20, 1000, 3)
                crossAccount.account = "another-account"
                expectError("lock cross-account rebind refused", mutate(sr, rebound.slot, .rebind(session: crossAccount), 101), .invalid)
            } else {
                check("lock rebound record authenticates", false, "")
            }
        case .failure(let error):
            check("lock rebind commits", false, "threw \(error)")
        }

        // Same-token rebind on day six remains inside the seven-day online
        // proof window, while the separate offline expiry restarts only at
        // trusted native verification time.
        let (sd6, oldd6) = freshStore()
        let daySix = UInt64(10 + 6 * 86_400)
        switch mutate(sd6, oldd6, .rebind(session: session(10, 604_810, 2)), daySix) {
        case .success(let reboundDaySix):
            if let body = activeBody(sd6) {
                check("lock same-token day-six rebind uses trusted time",
                      reboundDaySix.accepted && body.iat == 10 && body.highestIat == 10
                        && body.trustedAt == daySix && body.observedAt == daySix
                        && body.exp == daySix + 2_592_000, "")
            } else {
                check("lock day-six rebound record authenticates", false, "")
            }
        case .failure(let error):
            check("lock same-token day-six rebind commits", false, "threw \(error)")
        }

        // 4d. Reactivation is the sole revoked -> active transition. It
        //     preserves password evidence and recovers forward if interrupted.
        let (sx, oldx) = freshStore()
        expectError("lock reactivation while active refused",
                    mutate(sx, oldx, .reactivate(session: session(20, 1000, 2)), 100), .invalid)
        guard case .success(let revokedX) = revoke(sx, oldx, 500) else {
            check("lock reactivation fixture revokes", false, "")
            return
        }
        switch mutate(sx, revokedX.slot, .reactivate(session: session(20, 1000, 2)), 600) {
        case .success(let reactivated):
            check("lock reactivation commits", reactivated.slot != revokedX.slot, "")
            if let body = activeBody(sx) {
                check("lock reactivation preserves password evidence",
                      body.state == "active" && body.trustedAt == 600 && body.observedAt == 600
                        && body.iat == 20 && body.highestIat == 20
                        && body.failedAttempts == fixtureBody.failedAttempts
                        && body.nextAttemptAt == fixtureBody.nextAttemptAt
                        && body.verifier == fixtureBody.verifier && body.digest == fixtureBody.digest, "")
            } else {
                check("lock reactivated record authenticates", false, "")
            }
        case .failure(let error):
            check("lock reactivation commits", false, "threw \(error)")
        }

        let (sy, oldy) = freshStore()
        guard case .success(let revokedY) = revoke(sy, oldy, 500) else {
            check("lock interrupted reactivation fixture revokes", false, "")
            return
        }
        sy.resetCounters()
        sy.failWriteAt = 3
        _ = mutate(sy, revokedY.slot, .reactivate(session: session(20, 1000, 2)), 600)
        check("lock interrupted reactivation keeps old pointer", pointer(sy) == revokedY.slot, "")
        check("lock interrupted reactivation recovers", recover(sy) == nil, "")
        if let body = activeBody(sy) {
            check("lock recovered reactivation active", body.state == "active" && body.trustedAt == 600, "")
        } else {
            check("lock recovered reactivation authenticates", false, "")
        }
        check("lock reactivation recovery leaves no intent", sy.slots["pending"] == nil, "")

        // 4e. Correct rotation changes verifier, snapshot digest and session
        //     atomically; a wrong candidate is only a persistent failure.
        let (so, oldo) = freshStore()
        let rotationParts = rotationMaterial(2)
        let rotation = LibraryLockPasswordRotation(
            session: session(20, 1000, 2), candidate: right,
            kdf: rotationParts.0, verifier: rotationParts.1, digest: rotationParts.2)
        switch mutate(so, oldo, .rotate(rotation: rotation), 100) {
        case .success(let out):
            check("lock correct rotation accepted", out.accepted, "")
            if let body = activeBody(so) {
                check("lock rotation updates material atomically",
                      body.verifier == rotationParts.1 && body.digest == rotationParts.2
                        && body.kdf.salt == Data(repeating: 2, count: 16).base64EncodedString()
                        && body.passwordGeneration == 2 && body.snapshotGeneration == 2
                        && body.failedAttempts == 0 && body.nextAttemptAt == 0
                        && body.iat == 20 && body.exp == 2_592_100
                        && body.trustedAt == 100 && body.observedAt == 100
                        && body.state == "active", "")
            } else {
                check("lock rotated record authenticates", false, "")
            }
        case .failure(let error):
            check("lock correct rotation accepted", false, "threw \(error)")
        }

        let (sw, oldw) = freshStore()
        let wrongRotation = LibraryLockPasswordRotation(
            session: session(20, 1000, 2), candidate: wrong,
            kdf: rotationParts.0, verifier: rotationParts.1, digest: rotationParts.2)
        switch mutate(sw, oldw, .rotate(rotation: wrongRotation), 100) {
        case .success(let out):
            check("lock wrong rotation not accepted", !out.accepted, "")
            if let body = activeBody(sw) {
                check("lock wrong rotation rotates nothing",
                      body.verifier == fixtureBody.verifier && body.digest == fixtureBody.digest
                        && body.passwordGeneration == 1 && body.snapshotGeneration == 1
                        && body.iat == fixtureBody.iat && body.exp == fixtureBody.exp
                        && body.trustedAt == fixtureBody.trustedAt && body.observedAt == 100
                        && body.failedAttempts == 2 && body.nextAttemptAt == 104, "")
            } else {
                check("lock wrong rotation record authenticates", false, "")
            }
        case .failure(let error):
            check("lock wrong rotation not accepted", false, "threw \(error)")
        }

        let protectedHashForRefresh = "0123456789abcdef0123456789abcdef"
        // 4ea. Password-confirmed refresh moves only rebuilt snapshot
        //      evidence: verifier, KDF and password generation are preserved,
        //      snapshot generation advances, fresh proof applies and blocks clear.
        let (srf, oldrf) = freshStore()
        guard case .success(let refreshBlocked) = mutate(srf, oldrf, .block(idHash: protectedHashForRefresh), 99) else {
            check("lock refresh fixture blocks", false, "")
            return
        }
        let refreshParts = rotationMaterial(7)
        let snapshotRefresh = LibraryLockSnapshotRefresh(
            session: session(20, 1000, 2), candidate: right, digest: refreshParts.2)
        switch mutate(srf, refreshBlocked.slot, .refresh(refresh: snapshotRefresh), 100) {
        case .success(let out):
            check("lock correct refresh accepted", out.accepted, "")
            if let body = activeBody(srf) {
                check("lock refresh replaces only snapshot evidence",
                      body.digest == refreshParts.2 && body.verifier == fixtureBody.verifier
                        && body.kdf.salt == fixtureBody.kdf.salt
                        && body.passwordGeneration == fixtureBody.passwordGeneration
                        && body.snapshotGeneration == fixtureBody.snapshotGeneration + 1
                        && body.blocked == nil && body.failedAttempts == 0 && body.nextAttemptAt == 0
                        && body.iat == 20 && body.exp == 2_592_100
                        && body.trustedAt == 100 && body.observedAt == 100, "")
                let wrongRefreshParts = rotationMaterial(8)
                let wrongRefresh = LibraryLockSnapshotRefresh(
                    session: session(30, 1000, 3), candidate: wrong, digest: wrongRefreshParts.2)
                switch mutate(srf, out.slot, .refresh(refresh: wrongRefresh), 101) {
                case .success(let wrongOut):
                    check("lock wrong refresh not accepted", !wrongOut.accepted, "")
                    if let afterWrong = activeBody(srf) {
                        check("lock wrong refresh moves no snapshot evidence",
                              afterWrong.digest == refreshParts.2 && afterWrong.iat == 20
                                && afterWrong.snapshotGeneration == body.snapshotGeneration
                                && afterWrong.failedAttempts == 1, "")
                    } else {
                        check("lock wrong refresh record authenticates", false, "")
                    }
                    guard case .success(let revokedRefresh) = revoke(srf, wrongOut.slot, 102) else {
                        check("lock refresh revocation fixture commits", false, "")
                        return
                    }
                    let revokedRefreshInput = LibraryLockSnapshotRefresh(
                        session: session(40, 1000, 4), candidate: right, digest: wrongRefreshParts.2)
                    expectError("lock revoked refresh refused",
                                mutate(srf, revokedRefresh.slot, .refresh(refresh: revokedRefreshInput), 103), .invalid)
                case .failure(let error):
                    check("lock wrong refresh not accepted", false, "threw \(error)")
                }
            } else {
                check("lock refreshed record authenticates", false, "")
            }
        case .failure(let error):
            check("lock correct refresh accepted", false, "threw \(error)")
        }

        // 4f. Forgotten-password reset preserves revocation and therefore
        // 4f. Forgotten-password reset preserves revocation and therefore
        //     still cannot itself reopen offline Library access.
        let (sz, oldz) = freshStore()
        guard case .success(let revokedZ) = revoke(sz, oldz, 500) else {
            check("lock reset fixture revokes", false, "")
            return
        }
        let resetParts = rotationMaterial(4)
        let reset = LibraryLockPasswordReset(
            session: session(20, 1000, 2),
            kdf: resetParts.0, verifier: resetParts.1, digest: resetParts.2)
        switch mutate(sz, revokedZ.slot, .reset(reset: reset), 600) {
        case .success(let out):
            check("lock reset commits", out.accepted, "")
            if let body = activeBody(sz) {
                check("lock reset preserves revocation",
                      body.state == "revoked" && body.verifier == resetParts.1 && body.digest == resetParts.2
                        && body.passwordGeneration == 2 && body.snapshotGeneration == 2
                        && body.failedAttempts == 0 && body.nextAttemptAt == 0
                        && body.iat == 20 && body.trustedAt == 600 && body.observedAt == 600, "")
                if let verifier = Data(base64Encoded: body.verifier) {
                    expectError("lock reset does not reactivate Library",
                                attempt(sz, out.slot, Array(verifier), 601), .invalid)
                } else {
                    check("lock reset verifier decodes", false, "")
                }
            } else {
                check("lock reset record authenticates", false, "")
            }
        case .failure(let error):
            check("lock reset commits", false, "threw \(error)")
        }

        // 4g. Mutation protection is additive and authenticated. Rotation,
        //     rebind and reactivation preserve it; only a successful reset
        //     of rebuilt rows clears it.
        let protectedHash = "0123456789abcdef0123456789abcdef"
        let (sb, oldb) = freshStore()
        switch mutate(sb, oldb, .block(idHash: protectedHash), 1) {
        case .success(let blocked):
            if let body = activeBody(sb) {
                check("lock block adds only hash",
                      body.blocked == [protectedHash] && body.state == fixtureBody.state
                        && body.failedAttempts == fixtureBody.failedAttempts
                        && body.nextAttemptAt == fixtureBody.nextAttemptAt
                        && body.verifier == fixtureBody.verifier && body.digest == fixtureBody.digest, "")
            } else {
                check("lock blocked record authenticates", false, "")
            }
            switch mutate(sb, blocked.slot, .block(idHash: protectedHash), 5000) {
            case .success(let repeated):
                check("lock repeated block is byte identical", repeated.slot == blocked.slot, "")
            case .failure(let error):
                check("lock repeated block commits", false, "threw \(error)")
            }
            expectError("lock malformed block hash refused",
                        mutate(sb, blocked.slot, .block(idHash: "not-hex"), 5001), .invalid)

            switch mutate(sb, blocked.slot, .rebind(session: session(20, 1000, 2)), 100) {
            case .success(let rebound):
                check("lock rebind preserves block", activeBody(sb)?.blocked == [protectedHash], "")
                let rotationPartsB = rotationMaterial(2)
                let rotationB = LibraryLockPasswordRotation(
                    session: session(30, 1000, 3), candidate: right,
                    kdf: rotationPartsB.0, verifier: rotationPartsB.1, digest: rotationPartsB.2)
                switch mutate(sb, rebound.slot, .rotate(rotation: rotationB), 102) {
                case .success(let rotated):
                    check("lock rotation preserves block", activeBody(sb)?.blocked == [protectedHash], "")
                    guard case .success(let revokedB) = revoke(sb, rotated.slot, 103) else {
                        check("lock block lifecycle fixture revokes", false, "")
                        return
                    }
                    switch mutate(sb, revokedB.slot, .reactivate(session: session(40, 1000, 4)), 104) {
                    case .success(let reactivated):
                        check("lock reactivation preserves block", activeBody(sb)?.blocked == [protectedHash], "")
                        let resetPartsB = rotationMaterial(5)
                        let resetB = LibraryLockPasswordReset(
                            session: session(50, 1000, 5), kdf: resetPartsB.0,
                            verifier: resetPartsB.1, digest: resetPartsB.2)
                        switch mutate(sb, reactivated.slot, .reset(reset: resetB), 105) {
                        case .success:
                            check("lock reset of rebuilt rows clears block", activeBody(sb)?.blocked == nil, "")
                        case .failure(let error):
                            check("lock reset after block commits", false, "threw \(error)")
                        }
                    case .failure(let error):
                        check("lock reactivation after block commits", false, "threw \(error)")
                    }
                case .failure(let error):
                    check("lock rotation after block commits", false, "threw \(error)")
                }
            case .failure(let error):
                check("lock rebind after block commits", false, "threw \(error)")
            }
        case .failure(let error):
            check("lock block commits", false, "threw \(error)")
        }

        let (so24, old24) = freshStore()
        var slot24 = old24
        var overflowSetup = true
        for index in 0..<24 {
            let hash = String(repeating: String(format: "%02x", index), count: 16)
            switch mutate(so24, slot24, .block(idHash: hash), UInt64(100 + index)) {
            case .success(let out): slot24 = out.slot
            case .failure: overflowSetup = false
            }
        }
        check("lock twenty-four blocks remain individual",
              overflowSetup && activeBody(so24)?.blocked?.count == 24,
              "count=\(String(describing: activeBody(so24)?.blocked?.count))")
        switch mutate(so24, slot24, .block(idHash: String(repeating: "ff", count: 16)), 200) {
        case .success:
            check("lock block overflow collapses to deny-all", activeBody(so24)?.blocked == ["*"], "")
        case .failure(let error):
            check("lock block overflow commits", false, "threw \(error)")
        }

        // 4h. The material wire shape: an absent block list is a missing
        //     key on the bridge — never the JSON null the TypeScript parser
        //     refuses — a present one is a plain array, and the stored
        //     verifier never crosses either way.
        let (swm, oldwm) = freshStore()
        do {
            if let material = try libraryLockMaterial(store: swm) {
                let data = try JSONSerialization.data(withJSONObject: material)
                let wire = try JSONSerialization.jsonObject(with: data) as? [String: Any]
                check("lock material omits the block key entirely when nothing is blocked",
                      wire != nil && wire?.keys.contains("blocked") == false, "")
                check("lock material never carries the verifier",
                      wire != nil && wire?.keys.contains("verifier") == false, "")
            } else {
                check("lock material answers for an enrolled store", false, "")
                check("lock material never carries the verifier", false, "no material")
            }
            guard case .success(let blockedWire) = mutate(swm, oldwm, .block(idHash: protectedHash), 2) else {
                check("lock material wire fixture blocks", false, "")
                return
            }
            _ = blockedWire
            if let material = try libraryLockMaterial(store: swm) {
                let data = try JSONSerialization.data(withJSONObject: material)
                let wire = try JSONSerialization.jsonObject(with: data) as? [String: Any]
                check("lock material carries the block list as a plain array once blocked",
                      (wire?["blocked"] as? [String]) == [protectedHash],
                      "got \(String(describing: wire?["blocked"]))")
                check("lock blocked material never carries the verifier",
                      wire != nil && wire?.keys.contains("verifier") == false, "")
            } else {
                check("lock material answers for a blocked store", false, "")
                check("lock blocked material never carries the verifier", false, "no material")
            }
        } catch {
            check("lock material wire shape proves through the JSON bridge", false, "threw \(error)")
        }

        // 5. An attempt interrupted before the publish recovers forward —
        //    the pending intent bytes are the shared parity constant.
        let (s5, old5) = freshStore()
        s5.failWriteAt = 3
        _ = attempt(s5, old5, right, 100)
        check("lock interrupted attempt keeps old pointer", pointer(s5) == old5, "")
        if let intent = s5.slots["pending"] {
            check("lock pending intent parity", intent == Data(base64Encoded: pendingParityBase64), "")
        } else {
            check("lock pending intent present", false, "")
        }
        check("lock recovery clears intent", recover(s5) == nil, "")
        check("lock recovery publishes new revision",
              pointer(s5) != nil && pointer(s5) != old5, "")
        if let body = activeBody(s5) {
            check("lock recovered record fields",
                  body.observedAt == 100 && body.failedAttempts == 0, "")
        } else {
            check("lock recovered record authenticates", false, "")
        }
        check("lock recovery idempotent", recover(s5) == nil, "")

        // 6a. Repeated attempts leave exactly one record: the retirement
        //     inside finishPublish removes each superseded revision.
        let (s6a, old6a) = freshStore()
        guard case .success(let first) = attempt(s6a, old6a, right, 100),
              case .success(let second) = attempt(s6a, first.slot, right, 101)
        else {
            check("lock repeated attempts commit", false, "")
            return
        }
        check("lock first revision retired", s6a.slots[old6a] == nil && s6a.slots[first.slot] == nil, "")
        check("lock one record after repeated attempts",
              s6a.slots.keys.filter { $0 != "active" && $0 != "pending" }.count == 1
                && s6a.slots[second.slot] != nil, "")
        check("lock repeated attempts leave no intent", s6a.slots["pending"] == nil, "")

        // 6b. Delete order inside finishPublish: the old slot's retirement,
        //     then the intent. Failing the first leaves the publish
        //     landed, the intent present and the old record still on
        //     disk — recovery re-runs the finish.
        let (s6, old6) = freshStore()
        s6.failDeleteAt = 1
        _ = attempt(s6, old6, right, 100)
        let published = pointer(s6)
        check("lock publish landed before retirement failure",
              published != nil && published != old6, "")
        check("lock intent survives retirement failure", s6.slots["pending"] != nil, "")
        check("lock old record survives retirement failure", s6.slots[old6] != nil, "")
        check("lock retirement recovery clears intent", recover(s6) == nil, "")
        check("lock retirement recovery retires old", s6.slots[old6] == nil, "")
        check("lock retirement recovery keeps pointer", pointer(s6) == published, "")
        check("lock retirement recovery leaves one record",
              s6.slots.keys.filter { $0 != "active" && $0 != "pending" }.count == 1, "")

        // 6c. The retirement succeeds but the intent delete fails: the old
        //     slot is already gone. Recovery is the retry-with-old-absent
        //     case — the absence is not an error.
        let (s6c, old6c) = freshStore()
        s6c.failDeleteAt = 2
        _ = attempt(s6c, old6c, right, 100)
        let publishedC = pointer(s6c)
        check("lock old record retired before pending failure", s6c.slots[old6c] == nil, "")
        check("lock intent survives pending failure", s6c.slots["pending"] != nil, "")
        check("lock retry with old absent succeeds", recover(s6c) == nil, "")
        check("lock retry clears intent", s6c.slots["pending"] == nil, "")
        check("lock retry keeps pointer", pointer(s6c) == publishedC, "")

        // 7. Garbage and forged pending intents are corrupt and stay put.
        let (s7, old7) = freshStore()
        s7.seed("pending", Data("not-an-intent".utf8))
        check("lock garbage pending is corrupt", recover(s7) == .corrupt, "")
        check("lock garbage pending preserved", s7.slots["pending"] == Data("not-an-intent".utf8), "")
        s7.slots["pending"] = nil
        s7.failWriteAt = 3
        _ = attempt(s7, old7, right, 100)
        if var intent = s7.slots["pending"], intent.count > 3 {
            intent[intent.count - 3] = intent[intent.count - 3] ^ 1
            s7.seed("pending", intent)
            check("lock forged pending is corrupt", recover(s7) == .corrupt, "")
            check("lock forged pending preserved", s7.slots["pending"] == intent, "")
            check("lock forged pending keeps pointer", pointer(s7) == old7, "")
        } else {
            check("lock interrupted intent present", false, "")
        }
        // A cross-account intent — perfectly authenticated, never valid:
        // the slots' account prefixes differ, so decode fails before any
        // publication or retirement acts on it.
        let alien = NativeBridge.LibraryRecord.slotName(account: "other-account", raw: Data("alien".utf8))
        if let cross = forgePendingIntent(oldSlot: old7, newSlot: alien, key: key) {
            s7.seed("pending", cross)
            check("lock cross-account intent is corrupt", recover(s7) == .corrupt, "")
            check("lock cross-account intent preserved", s7.slots["pending"] == cross, "")
            check("lock cross-account keeps pointer", pointer(s7) == old7, "")
        } else {
            check("lock cross-account forge built", false, "")
        }
        // The pre-release update-only v1 shape has no compatibility path,
        // even with a valid HMAC: only the deliberately versioned
        // kind-bearing schema is read.
        if let legacy = forgeLegacyUpdateIntent(oldSlot: old7, newSlot: attemptParitySlot, key: key) {
            s7.seed("pending", legacy)
            check("lock legacy v1 intent is corrupt", recover(s7) == .corrupt, "")
            check("lock legacy v1 intent preserved", s7.slots["pending"] == legacy, "")
            check("lock legacy v1 keeps pointer", pointer(s7) == old7, "")
        } else {
            check("lock legacy v1 forge built", false, "")
        }
        // Even the kind-bearing shape is exact about its schema version:
        // a correctly tagged version-1 body is not a second accepted dialect.
        if let versioned = forgePendingIntent(oldSlot: old7, newSlot: attemptParitySlot, key: key, version: 1) {
            s7.seed("pending", versioned)
            check("lock kind-bearing v1 intent is corrupt", recover(s7) == .corrupt, "")
            check("lock kind-bearing v1 intent preserved", s7.slots["pending"] == versioned, "")
            check("lock kind-bearing v1 keeps pointer", pointer(s7) == old7, "")
        } else {
            check("lock kind-bearing v1 forge built", false, "")
        }

        // 8. Roll-forward must never resurrect an active record over a
        //    revoked one, and an intent matching neither slot is repair.
        let (s8, old8) = freshStore()
        guard case .success(let revoked8) = revoke(s8, old8, 500) else {
            check("lock revoke setup commits", false, "")
            return
        }
        // The committed revoke retired the fixture revision. Re-seed it —
        // the interrupted-retirement case — so the forged intent's target
        // authenticates and the revoked-state guard is what fires.
        s8.seed(old8, raw)
        if let forged = forgePendingIntent(oldSlot: revoked8.slot, newSlot: old8, key: key) {
            s8.seed("pending", forged)
            check("lock revoked-to-active intent refused", recover(s8) == .repair, "")
            check("lock revoked pointer kept", pointer(s8) == revoked8.slot, "")
            check("lock refused intent preserved", s8.slots["pending"] == forged, "")
        } else {
            check("lock forge intent built", false, "")
        }
        let strangerA = NativeBridge.LibraryRecord.slotName(account: "fixture", raw: Data("stranger-a".utf8))
        let strangerB = NativeBridge.LibraryRecord.slotName(account: "fixture", raw: Data("stranger-b".utf8))
        if let forged2 = forgePendingIntent(oldSlot: strangerA, newSlot: strangerB, key: key) {
            s8.seed("pending", forged2)
            check("lock unmatched intent refused", recover(s8) == .repair, "")
            check("lock unmatched intent preserved", s8.slots["pending"] == forged2, "")
        } else {
            check("lock second forge intent built", false, "")
        }

        // 9. A pending intent blocks every new transition — recovery owns it.
        let (s9, old9) = freshStore()
        s9.seed("pending", Data("interrupt".utf8))
        expectError("lock pending blocks transition", revoke(s9, old9, 50), .pending)
        check("lock pending not cleared by transition", s9.slots["pending"] == Data("interrupt".utf8), "")

        // 10. Enrollment commits the exact canonical bytes and slot shared
        //     with Rust. The injected-randomness seam must never run when a
        //     device key already exists.
        let e1 = LibraryLockMemoryStore(key: key)
        switch enrollNoMint(e1, LibraryLockTestSuite.enrollmentProof(), 1500) {
        case .success(let out):
            check("enrollment commits the parity slot", out.slot == enrollmentSlot, "got \(out.slot)")
            check("enrollment pointer published", pointer(e1) == enrollmentSlot, "")
            check("enrollment pending cleared", e1.slots["pending"] == nil, "")
            check("enrollment key not minted", e1.keyWrites == 0, "")
            check("enrollment record bytes parity",
                  e1.slots[enrollmentSlot] == Data(base64Encoded: enrollmentRecordBase64), "")
            if let recordRaw = e1.slots[enrollmentSlot],
               let body = NativeBridge.LibraryRecord.authenticatedBody(recordRaw, key: key) {
                check("enrollment initial record fields",
                      body.account == "enrollment-account" && body.backend == "macos-keychain"
                        && body.device == "device" && body.state == "active"
                        && body.failedAttempts == 0 && body.nextAttemptAt == 0
                        && body.passwordGeneration == 1 && body.snapshotGeneration == 1
                        && body.highestIat == 1000 && body.trustedAt == 1500 && body.observedAt == 1500, "")
            } else {
                check("enrollment record authenticates", false, "")
            }
        case .failure(let error):
            check("enrollment commits", false, "threw \(error)")
        }

        // A one-second window at the top of the safe-integer range remains
        // valid: the derived comparison horizon is never itself persisted.
        var edgeProof = LibraryLockTestSuite.enrollmentProof()
        edgeProof.iat = 9_007_199_254_740_990
        edgeProof.exp = 9_007_199_254_740_991
        switch enrollNoMint(LibraryLockMemoryStore(key: key), edgeProof, edgeProof.iat) {
        case .success(let edge):
            check("enrollment safe-integer edge commits", !edge.slot.isEmpty, "")
        case .failure(let error):
            check("enrollment safe-integer edge commits", false, "threw \(error)")
        }

        // 11. The injectable vector uses thirty-two distinct byte values,
        //     proving the full width is carried. Production randomness is not
        //     biased by requiring distinct values.
        let e2 = LibraryLockMemoryStore(key: key)
        e2.key = nil
        let injected = Data((0..<32).map { UInt8($0) })
        check("enrollment random vector is 32 distinct bytes", Set(injected).count == 32, "")
        switch enrollInjected(e2, LibraryLockTestSuite.enrollmentProof(), 1500, injected) {
        case .success(let out):
            check("enrollment writes full injected key", e2.keyWrites == 1 && e2.key == injected, "")
            check("enrollment uses minted key", pointer(e2) == out.slot && out.slot != enrollmentSlot, "")
        case .failure(let error):
            check("enrollment mints absent key", false, "threw \(error)")
        }
        let mintWrites = e2.keyWrites
        expectEnrollmentError("enrollment refuses once active exists",
                              enrollInjected(e2, LibraryLockTestSuite.enrollmentProof(), 1500, Data(repeating: 9, count: 32)),
                              .invalid)
        check("enrollment refusal never mints", e2.keyWrites == mintWrites, "")

        // A key write whose readback differs is refused before the first
        // record-transaction slot write; there is no memory fallback.
        let e2readback = LibraryLockMemoryStore(key: key)
        e2readback.key = nil
        e2readback.corruptKeyWrite = true
        expectEnrollmentError("enrollment mismatched key readback refused",
                              enrollInjected(e2readback, LibraryLockTestSuite.enrollmentProof(), 1500, injected),
                              .unavailable)
        check("enrollment key readback mismatch writes no slots",
              e2readback.keyWrites == 1 && e2readback.writes == 0 && e2readback.slots.isEmpty
                && e2readback.key != injected, "")

        // 12. Existing active/pending state — or a lone content-addressed
        //     enrollment record — refuses before any write.
        let (e3active, _) = freshStore()
        let beforeActive = e3active.slots
        expectEnrollmentError("enrollment refuses active pointer",
                              enrollNoMint(e3active, LibraryLockTestSuite.enrollmentProof(), 1500), .invalid)
        check("enrollment active refusal writes nothing",
              e3active.writes == 0 && e3active.keyWrites == 0 && e3active.slots == beforeActive, "")
        let e3pending = LibraryLockMemoryStore(key: key)
        e3pending.seed("pending", Data("interrupt".utf8))
        expectEnrollmentError("enrollment refuses pending intent",
                              enrollNoMint(e3pending, LibraryLockTestSuite.enrollmentProof(), 1500), .pending)
        check("enrollment pending refusal writes nothing",
              e3pending.writes == 0 && e3pending.slots["pending"] == Data("interrupt".utf8), "")
        let lone = LibraryLockMemoryStore(key: key)
        if let record = Data(base64Encoded: enrollmentRecordBase64) {
            lone.seed(enrollmentSlot, record)
        }
        expectEnrollmentError("enrollment refuses lone active record",
                              enrollNoMint(lone, LibraryLockTestSuite.enrollmentProof(), 1500), .invalid)
        check("enrollment lone-record refusal writes nothing",
              lone.writes == 0 && lone.slots["active"] == nil, "")

        // 13. Every invalid field, time relationship, origin or unsafe
        //     integer is rejected before even a device-key write.
        expectEnrollmentRejected("enrollment blank account rejected") { $0.account = " \t" }
        expectEnrollmentRejected("enrollment oversized account rejected") { $0.account = String(repeating: "x", count: 2000) }
        expectEnrollmentRejected("enrollment non-production origin rejected") { $0.origin = "http://manorama.xyz" }
        expectEnrollmentRejected("enrollment wrong KDF algorithm rejected") { $0.kdf.alg = "argon2id" }
        expectEnrollmentRejected("enrollment wrong KDF hash rejected") { $0.kdf.hash = "SHA-512" }
        expectEnrollmentRejected("enrollment wrong KDF normalization rejected") { $0.kdf.normalization = "NFC" }
        expectEnrollmentRejected("enrollment wrong KDF iterations rejected") { $0.kdf.iterations = 1 }
        expectEnrollmentRejected("enrollment wrong KDF length rejected") { $0.kdf.dkLen = 16 }
        expectEnrollmentRejected("enrollment wrong KDF version rejected") { $0.kdf.version = 2 }
        expectEnrollmentRejected("enrollment short salt rejected") { $0.kdf.salt = "AAECAwQFBgcICQoLDA0ODw=" }
        expectEnrollmentRejected("enrollment noncanonical verifier rejected") {
            $0.verifier = $0.verifier.replacingOccurrences(of: "Hh8=", with: "Hh9=")
        }
        expectEnrollmentRejected("enrollment short fingerprint rejected") { $0.fingerprint = "AQ==" }
        expectEnrollmentRejected("enrollment short digest rejected") { $0.digest = "AQ==" }
        expectEnrollmentRejected("enrollment empty window rejected") { $0.exp = $0.iat }
        expectEnrollmentRejected("enrollment overlong window rejected") { $0.exp = $0.iat + 604801 }
        expectEnrollmentRejected("enrollment expiry reached rejected", now: 2000) { _ in }
        expectEnrollmentRejected("enrollment future issuance rejected", now: 999) { _ in }
        expectEnrollmentRejected("enrollment unsafe iat rejected", expected: .overflow) {
            $0.iat = 9_007_199_254_740_992
        }
        expectEnrollmentRejected("enrollment unsafe exp rejected", expected: .overflow) {
            $0.exp = 9_007_199_254_740_992
        }
        expectEnrollmentRejected("enrollment unsafe now rejected", now: 9_007_199_254_740_992, expected: .overflow) { _ in }

        // 14. Crash before staging: before the intent there is nothing to
        //     recover; after the intent but before the record, recovery can
        //     prove no access was possible and clear exactly that intent.
        let e4a = LibraryLockMemoryStore(key: key)
        e4a.failWriteAt = 1
        _ = enrollNoMint(e4a, LibraryLockTestSuite.enrollmentProof(), 1500)
        check("enrollment pre-intent crash leaves no active", e4a.slots["active"] == nil, "")
        check("enrollment pre-intent recovery is empty", recover(e4a) == nil, "")
        e4a.failWriteAt = 0
        if case .success(let retried) = enrollNoMint(e4a, LibraryLockTestSuite.enrollmentProof(), 1500) {
            check("enrollment pre-intent retry reaches parity slot", retried.slot == enrollmentSlot, "")
        } else {
            check("enrollment pre-intent retry commits", false, "")
        }

        let e4 = LibraryLockMemoryStore(key: key)
        e4.failWriteAt = 2
        _ = enrollNoMint(e4, LibraryLockTestSuite.enrollmentProof(), 1500)
        check("enrollment pre-stage crash keeps intent",
              e4.slots["pending"] == Data(base64Encoded: enrollmentPendingBase64), "")
        check("enrollment pre-stage crash has no record", e4.slots[enrollmentSlot] == nil, "")
        check("enrollment pre-stage crash has no active", e4.slots["active"] == nil, "")
        check("enrollment uncommittable intent clears", recover(e4) == nil, "")
        check("enrollment uncommittable cleanup leaves no active", e4.slots["active"] == nil, "")
        check("enrollment cleanup recovery idempotent", recover(e4) == nil, "")
        e4.failWriteAt = 0
        if case .success(let retried) = enrollNoMint(e4, LibraryLockTestSuite.enrollmentProof(), 1500) {
            check("enrollment post-cleanup retry reaches parity slot", retried.slot == enrollmentSlot, "")
        } else {
            check("enrollment post-cleanup retry commits", false, "")
        }

        // 15. Crash after staging before publish rolls forward; crash after
        //     publish before cleanup finishes cleanup. Both recoveries are
        //     idempotent once the intent is gone.
        let e5a = LibraryLockMemoryStore(key: key)
        e5a.failWriteAt = 3
        _ = enrollNoMint(e5a, LibraryLockTestSuite.enrollmentProof(), 1500)
        check("enrollment staged crash keeps record", e5a.slots[enrollmentSlot] != nil, "")
        check("enrollment staged crash has no active", e5a.slots["active"] == nil, "")
        check("enrollment staged recovery rolls forward", recover(e5a) == nil, "")
        check("enrollment staged recovery publishes", pointer(e5a) == enrollmentSlot, "")
        check("enrollment staged recovery clears intent", e5a.slots["pending"] == nil, "")
        check("enrollment staged recovery idempotent", recover(e5a) == nil, "")

        let e5 = LibraryLockMemoryStore(key: key)
        e5.failDeleteAt = 1
        _ = enrollNoMint(e5, LibraryLockTestSuite.enrollmentProof(), 1500)
        check("enrollment publish landed before cleanup failure", pointer(e5) == enrollmentSlot, "")
        check("enrollment intent survives cleanup failure", e5.slots["pending"] != nil, "")
        check("enrollment publish recovery finishes", recover(e5) == nil, "")
        check("enrollment publish recovery clears intent", e5.slots["pending"] == nil, "")
        check("enrollment publish recovery keeps record", e5.slots[enrollmentSlot] != nil, "")
        check("enrollment publish recovery idempotent", recover(e5) == nil, "")

        // 16. Malformed, cross-account or ambiguous enrollment intents are
        //     never reinterpreted, published over or silently cleared.
        let malformedStore = LibraryLockMemoryStore(key: key)
        if let malformed = forgePendingIntent(kind: "enroll", oldSlot: enrollmentSlot,
                                              newSlot: enrollmentSlot, key: key) {
            malformedStore.seed("pending", malformed)
            check("enrollment malformed intent is corrupt", recover(malformedStore) == .corrupt, "")
            check("enrollment malformed intent preserved", malformedStore.slots["pending"] == malformed, "")
        } else {
            check("enrollment malformed forge built", false, "")
        }

        let (crossStore, fixtureSlot) = freshStore()
        if let record = Data(base64Encoded: enrollmentRecordBase64),
           let cross = forgePendingIntent(kind: "enroll", oldSlot: "", newSlot: enrollmentSlot, key: key) {
            crossStore.seed(enrollmentSlot, record)
            crossStore.seed("pending", cross)
            check("enrollment cross-account fixture differs",
                  fixtureSlot.prefix(73) != enrollmentSlot.prefix(73), "")
            check("enrollment cross-account intent is repair", recover(crossStore) == .repair, "")
            check("enrollment cross-account pointer kept", pointer(crossStore) == fixtureSlot, "")
            check("enrollment cross-account intent preserved", crossStore.slots["pending"] == cross, "")
        } else {
            check("enrollment cross-account fixtures built", false, "")
        }

        let ambiguous = LibraryLockMemoryStore(key: key)
        ambiguous.failWriteAt = 2
        _ = enrollNoMint(ambiguous, LibraryLockTestSuite.enrollmentProof(), 1500)
        ambiguous.failWriteAt = 0
        ambiguous.seed(enrollmentSlot, Data("not-the-record".utf8))
        check("enrollment unauthenticated staged bytes are corrupt", recover(ambiguous) == .corrupt, "")
        check("enrollment unauthenticated intent preserved", ambiguous.slots["pending"] != nil, "")
        check("enrollment unauthenticated bytes preserved",
              ambiguous.slots[enrollmentSlot] == Data("not-the-record".utf8), "")
        check("enrollment unauthenticated crash has no active", ambiguous.slots["active"] == nil, "")
    }
}
