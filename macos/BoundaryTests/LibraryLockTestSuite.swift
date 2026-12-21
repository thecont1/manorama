import CryptoKit
import Foundation

/// The Swift mirror of the Rust `library_transition` test module: the same
/// shared vector, the same in-memory boundary with write/delete fault
/// injection, and the same parity constants — so a divergence between the
/// two cores fails here, not in production. No credential store is touched.
final class LibraryLockMemoryStore: LibraryLockStore {
    let key: Data
    let device: String
    let backend: String
    var slots: [String: Data] = [:]
    private(set) var writes = 0
    private(set) var deletes = 0
    var failWriteAt = 0
    var failDeleteAt = 0

    init(key: Data, device: String = "device", backend: String = "macos-keychain") {
        self.key = key
        self.device = device
        self.backend = backend
    }

    func seed(_ slot: String, _ bytes: Data) { slots[slot] = bytes }

    func macKey() throws -> Data {
        guard key.count == 32 else { throw LibraryLockError.corrupt }
        return key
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
        "eyJib2R5Ijp7Im5ld1Nsb3QiOiJhY2NvdW50LWYxNmQwNWVjNmIyOTI0OGQyYzYxYWRiMWU5MjYzZjc4ZTRmN2JhY2UxYjk1NTAxNGEyZDE3ODcyY2ZlNDA2NGQtY2YyNDQ5N2QwMzVhZmExNTVjMTFjOTc1N2IyMTM2YmQ2YmM3ZTBkNjk3ZjJkZmU3ZjdhZTA4N2QyNDA0Y2NlMyIsIm9sZFNsb3QiOiJhY2NvdW50LWYxNmQwNWVjNmIyOTI0OGQyYzYxYWRiMWU5MjYzZjc4ZTRmN2JhY2UxYjk1NTAxNGEyZDE3ODcyY2ZlNDA2NGQtYjgzYWFmNzU5NDI1YWZiMTJlZGE1ZjI0M2VhZWZiMDViZjNiNzhkNTI0ZjI5NTk1ZDcyY2Y4YTdjNzIxNTg1OSIsInZlcnNpb24iOjF9LCJ0YWciOiJoODh5NkRUcTQzaFA0cE80QkVwN2VpOXNyMVZRYTE1bVpBeXhZMG41S0tZPSJ9"

    /// Forge a structurally valid pending intent under the device key —
    /// the Rust suite does the same through its private `encode_pending`;
    /// here the codec is mirrored so the production surface stays closed.
    /// If the core's codec ever changes, these intents stop authenticating
    /// and the forgery tests fail loudly.
    static func forgePendingIntent(oldSlot: String, newSlot: String, key: Data) -> Data? {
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
        func attempt(_ store: LibraryLockMemoryStore, _ expected: String, _ candidate: [UInt8], _ now: UInt64)
            -> Result<LibraryLockOutcome, LibraryLockError> {
            do {
                return .success(try LibraryLockCore.transition(
                    store: store, expectedSlot: expected,
                    change: .attempt(candidate: candidate), now: now))
            } catch let error as LibraryLockError {
                return .failure(error)
            } catch {
                return .failure(.unavailable)
            }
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
            expectError("lock attempt on revoked refused", attempt(s4, revoked.slot, right, 2001), .invalid)
        case .failure(let error):
            check("lock revoke commits after expiry", false, "threw \(error)")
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
    }
}
