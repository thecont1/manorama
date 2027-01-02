#if CREDENTIAL_PILOT
import CryptoKit
import Foundation

// Signing mediation — the host half of the pause documented in
// docs/credentials-pause-architecture.md. The helper never networks: the
// host owns the session, the challenge and the service, and mediates the
// envelope exchange mid-command over the framed protocol. Transport is
// injected as closures, exactly as in CredentialLookup — the harness speaks
// plain HTTP to the local conformance service, the production path will
// carry enrolment-grade sessions. The frames do not change.
extension CredentialEngine {
    // Frame types mirror crates/durable/src/main.rs exactly. The protocol
    // is transport-agnostic by design; pipes are this surface's transport.
    private static let frameParams: UInt8 = 0x50 // P — host to helper
    private static let framePhoto: UInt8 = 0x44 // D — host to helper
    private static let frameEnvelope: UInt8 = 0x45 // E — helper to host
    private static let frameSignature: UInt8 = 0x53 // S — host to helper
    private static let frameOutput: UInt8 = 0x4F // O — helper to host
    // The output carries the whole signed copy as base64 inside JSON —
    // for the largest admissible photo that is under 192 MiB in frame.
    // A longer frame is a broken peer, not a large photograph.
    private static let frameOutputCap = 192 * 1024 * 1024

    private static func writeFrame(_ handle: FileHandle, _ type: UInt8, _ payload: Data) throws {
        var frame = Data()
        var length = UInt32(payload.count + 1).bigEndian
        frame.append(Data(bytes: &length, count: 4))
        frame.append(type)
        frame.append(payload)
        try handle.write(contentsOf: frame)
    }

    // Exact-length reads, strict type check — the mirror of the helper's
    // own read_frame. A truncated stream or a mistyped frame is protocol
    // failure, never a partial result. The type-discriminating read exists
    // because the exchange has two lawful openings: the pause envelope, or
    // the one output frame of a helper that failed before reaching the
    // pause.
    private static func readAnyFrame(_ handle: FileHandle) throws -> (type: UInt8, payload: Data) {
        func exact(_ count: Int) throws -> Data {
            var data = Data()
            while data.count < count {
                guard let chunk = try handle.read(upToCount: count - data.count), !chunk.isEmpty else {
                    throw CredentialProblem.failed
                }
                data.append(chunk)
            }
            return data
        }
        let head = try exact(4)
        let length = head.reduce(0) { ($0 << 8) | Int($1) }
        guard length >= 1, length <= frameOutputCap else { throw CredentialProblem.failed }
        let body = try exact(length)
        guard let type = body.first else { throw CredentialProblem.failed }
        return (type, body.dropFirst())
    }

    private static func readFrame(_ handle: FileHandle, _ expect: UInt8) throws -> Data {
        let frame = try readAnyFrame(handle)
        guard frame.type == expect else { throw CredentialProblem.failed }
        return frame.payload
    }

    // Sign a sharing copy through the pause. `session` supplies the
    // challenge and certificate chain before the command starts; `exchange`
    // carries the envelope to the service and returns its signature while
    // the helper waits. Neither closure sees the photograph — the envelope
    // carries hashes and metadata only, which is the point of the design.
    static func sign(
        _ url: URL,
        digest: Data,
        bundle: Bundle = .main,
        session: () async throws -> (challenge: String, chain: [String]),
        exchange: (Data) async throws -> Data,
    ) async throws -> Preview {
        let source = try data(url)
        guard Data(SHA256.hash(data: source)) == digest else { throw CredentialProblem.changed }
        let (challenge, chain) = try await session()
        guard let params = try? JSONSerialization.data(withJSONObject: ["challenge": challenge, "chain": chain])
        else { throw CredentialProblem.failed }
        guard let executable = bundle.url(forAuxiliaryExecutable: "manorama-credentials"),
              let models = bundle.resourceURL?.appendingPathComponent("CredentialModels")
        else { throw CredentialProblem.unavailable }
        try Task.checkCancellation()
        let task = Process(), input = Pipe(), output = Pipe()
        // SIGPIPE is suppressed on the descriptor itself, not borrowed from
        // ambient process state: the write end of the helper's stdin cannot
        // raise it no matter what the hosting process has done or will do —
        // an app-wide ignore at startup is somebody else's ordering problem,
        // and the exchange must survive regardless.
        fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        task.executableURL = executable
        task.arguments = ["sign", models.path]
        task.standardInput = input
        task.standardOutput = output
        task.standardError = FileHandle.nullDevice
        task.environment = [:]
        try task.run()
        defer {
            try? input.fileHandleForWriting.close()
            try? output.fileHandleForReading.close()
            if task.isRunning { task.terminate() }
        }
        // Cancellation is cooperative, but a blocked pipe read cannot check a
        // flag — so the handler terminates the helper, which ends the pipes
        // and unwinds the wait below. The helper never outlives the caller.
        return try await withTaskCancellationHandler {
            let writing = input.fileHandleForWriting
            let reading = output.fileHandleForReading
            try writeFrame(writing, frameParams, params)
            try writeFrame(writing, framePhoto, source)
            // The first frame answers one of two questions. Ordinarily it
            // is the pause: the helper freezes the claim, frames the
            // envelope and waits. But a helper that fails before the pause
            // — unreadable parameters, unloadable models — never emits an
            // envelope at all: its one output frame arrives directly, and
            // the error inside it is the truthful answer, not a protocol
            // failure. Success still requires the envelope first; only the
            // error path short-circuits.
            let first = try readAnyFrame(reading)
            var bytes: Data
            if first.type == frameOutput {
                bytes = first.payload
            } else {
                guard first.type == frameEnvelope else { throw CredentialProblem.failed }
                // The exchange closure is the only network in the building,
                // and it never sees the photograph.
                let signature = try await exchange(first.payload)
                try writeFrame(writing, frameSignature, signature)
                try writing.close()
                bytes = try readFrame(reading, frameOutput)
            }
            task.waitUntilExit()
            try Task.checkCancellation()
            guard task.terminationStatus == 0 else { throw CredentialProblem.failed }
            if let error = try? JSONDecoder().decode([String: String].self, from: bytes)["error"] {
                throw CredentialProblem(rawValue: error) ?? .failed
            }
            return try JSONDecoder().decode(Preview.self, from: bytes)
        } onCancel: {
            if task.isRunning { task.terminate() }
        }
    }
}
#endif
