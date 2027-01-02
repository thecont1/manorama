#if CREDENTIAL_PILOT
import AppKit
import SwiftUI
import CryptoKit
import UniformTypeIdentifiers

// No image, file path, identifier, location or signing material goes back to JS.
struct PhotoCheck: Decodable, Sendable {
    let status: String
    let location: Bool
    let complete: Bool
    let eligible: Bool
    let width: Int
    let height: Int

    var title: String {
        switch status {
        case "trusted": return "Signature and photo match"
        case "unlisted": return "Signature matches. Signer not recognised."
        case "identityOffline": return "Couldn’t confirm the signer’s identity"
        case "invalid": return "The credentials didn’t pass verification"
        case "none": return "No embedded credentials found"
        default: return "Couldn’t verify the credentials"
        }
    }
    var detail: String {
        switch status {
        case "trusted": return "The signed record matches this file. It doesn’t prove what happened in the scene."
        case "unlisted": return "The file matches its signed record. This Mac couldn’t confirm who signed it."
        case "identityOffline": return "The file and signature match. An identity check couldn’t finish offline."
        case "invalid": return "An edit or a change to the photo’s details can break the match."
        case "none": return "Some apps remove these records. Their absence doesn’t tell you whether a photo was edited."
        default: return "Try the original file. Nothing was uploaded."
        }
    }
}

enum CredentialProblem: String, Error {
    case format, large, readback, unavailable, changed, failed
    var explanation: String {
        switch self {
        case .format: return "Choose a JPEG photo for this preview."
        case .large: return "This preview supports photos up to 48 megapixels and 128 MB."
        case .readback: return "The hidden code couldn’t be read reliably. No copy was kept."
        case .changed: return "The original changed. Close this review and start again."
        case .unavailable: return "Photo checking isn’t available in this build."
        case .failed: return "Couldn’t check this photo. Try a local copy of the original."
        }
    }
}

enum CredentialEngine {
    // write(2) to a pipe whose reader has closed raises SIGPIPE, and the
    // default action terminates the process — a helper that exits early
    // (invalid input, a missing model file) would take the app with it in
    // the middle of an ordinary write. The signing exchange suppresses the
    // signal on its own descriptor (F_SETNOSIGPIPE — contrary to what this
    // comment once claimed, macOS pipes do carry it, and the loop checks
    // prove it by survival); this trial path's writes predate that
    // mechanism and are not scoped to one descriptor, so here the signal is
    // ignored process-wide. Writes then fail with EPIPE, which FileHandle
    // surfaces as a thrown error the existing handling already maps.
    // Idempotent, and standard practice for any process that writes to
    // pipes or sockets it does not control.
    static func ignoreSigpipe() {
        signal(SIGPIPE, SIG_IGN)
    }

    static func data(_ url: URL) throws -> Data {
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .isSymbolicLinkKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true else { throw CredentialProblem.format }
        guard let size = values.fileSize, size <= 128 * 1024 * 1024 else { throw CredentialProblem.large }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        let bytes = try file.read(upToCount: size + 1) ?? Data()
        guard bytes.count == size else { throw CredentialProblem.changed }
        return bytes
    }

    static func run<T: Decodable>(_ command: String, _ data: Data, as: T.Type,
                                  bundle: Bundle = .main) async throws -> T {
        guard let executable = bundle.url(forAuxiliaryExecutable: "manorama-credentials"),
              let models = bundle.resourceURL?.appendingPathComponent("CredentialModels")
        else { throw CredentialProblem.unavailable }
        try Task.checkCancellation()
        let task = Process(), input = Pipe(), output = Pipe()
        task.executableURL = executable
        task.arguments = [command, models.path]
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
            ignoreSigpipe()
            try input.fileHandleForWriting.write(contentsOf: data)
            try input.fileHandleForWriting.close()
            let bytes = try output.fileHandleForReading.readToEnd() ?? Data()
            task.waitUntilExit()
            try Task.checkCancellation()
            guard task.terminationStatus == 0 else { throw CredentialProblem.failed }
            if let error = try? JSONDecoder().decode([String:String].self, from: bytes)["error"] {
                throw CredentialProblem(rawValue: error) ?? .failed
            }
            return try JSONDecoder().decode(T.self, from: bytes)
        } onCancel: {
            if task.isRunning { task.terminate() }
        }
    }

    struct Preview: Decodable { let jpeg: Data; let recovered: Bool }

    static func inspect(_ url: URL) async throws -> (PhotoCheck, Data) {
        let source = try data(url)
        return (try await run("check", source, as: PhotoCheck.self), Data(SHA256.hash(data: source)))
    }

    static func compare(_ url: URL, digest: Data) async throws -> (Data, Preview) {
        let source = try data(url)
        guard Data(SHA256.hash(data: source)) == digest else { throw CredentialProblem.changed }
        let copy = try await run("trial", source, as: Preview.self)
        return (source, copy)
    }
}

@MainActor
enum CredentialSheet {
    static func pick(in window: NSWindow?) {
        guard let window, window.attachedSheet == nil else { return }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.jpeg]
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Check Photo"
        panel.beginSheetModal(for: window) { result in
            guard result == .OK, let url = panel.url else { return }
            Task { @MainActor in
                _ = await present([url], in: window, sharing: false)
            }
        }
    }

    static func present(_ urls: [URL], in parent: NSWindow, sharing: Bool) async -> Bool {
        guard !urls.isEmpty, parent.attachedSheet == nil else { return false }
        let sheet = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 680, height: 470),
                            styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        sheet.title = sharing ? "Review before sharing" : "Check a photo"
        sheet.contentMinSize = NSSize(width: 540, height: 380)
        sheet.isReleasedWhenClosed = false
        sheet.sharingType = .none
        let review = CredentialReview(urls: urls, sharing: sharing) { [weak sheet, weak parent] in
            if let sheet { parent?.endSheet(sheet) }
        }
        sheet.contentView = NSHostingView(rootView: review)
        return await withCheckedContinuation { continuation in
            parent.beginSheet(sheet) { _ in
                sheet.contentView = nil
                continuation.resume(returning: true)
            }
        }
    }
}

private struct CredentialReview: View {
    let urls: [URL]
    let sharing: Bool
    let close: () -> Void
    @State private var checks: [Int:PhotoCheck] = [:]
    @State private var digests: [Int:Data] = [:]
    @State private var issues: [Int:String] = [:]
    @State private var selected = 0
    @State private var comparison: (NSImage,NSImage)?
    @State private var copyVisible = true
    @State private var fullSize = false
    @State private var preparing = false
    @State private var previewError: String?
    @State private var recovered = false
    @State private var lookupMessage: String?
    @State private var lookup: Task<Void,Never>?
    @State private var inspection: Task<Void,Never>?
    @State private var preparation: Task<Void,Never>?
    @Environment(\.displayScale) private var scale

    private var count: Int { checks.count + issues.count }
    private var locations: Int { checks.values.filter(\.location).count }
    private var selectedName: String { urls[selected].lastPathComponent }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if count < urls.count {
                ProgressView("Checking photo \(count + 1) of \(urls.count) on this Mac",
                             value: Double(count), total: Double(urls.count))
            } else if sharing {
                Text(locations == 0 ? "Review complete" :
                     locations == 1 ? "One photo includes a location" : "\(locations) photos include locations")
                    .font(.headline)
                if !issues.isEmpty { Text("Couldn’t check \(issues.count). These may still contain private details.") }
            }
            if comparison != nil {
                comparisonView
            } else {
                HStack(spacing: 16) {
                    if urls.count > 1 {
                        List(urls.indices, id: \.self, selection: Binding<Int?>(
                            get: { selected }, set: { if let index = $0 { selected = index; previewError = nil } }
                        )) { i in
                            HStack {
                                Text(urls[i].lastPathComponent).lineLimit(1).truncationMode(.middle)
                                Spacer()
                                if checks[i]?.location == true {
                                    Image(systemName: "location.fill").accessibilityLabel("Includes location")
                                } else if issues[i] != nil {
                                    Image(systemName: "questionmark.circle").accessibilityLabel("Not checked")
                                }
                            }.tag(i)
                        }.frame(minWidth: 165, idealWidth: 195, maxWidth: 230)
                        .disabled(preparing)
                    }
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            Text(selectedName).font(.headline).textSelection(.enabled)
                            if let info = checks[selected] {
                                Text(info.title).font(.title3.weight(.medium))
                                Text(info.detail)
                                if !sharing, info.status == "none", let digest = digests[selected] {
                                    Button("Compare with a saved copy…") {
                                        let picker = NSOpenPanel()
                                        picker.allowedContentTypes = [.jpeg]
                                        picker.prompt = "Compare"
                                        guard picker.runModal() == .OK, let reference = picker.url else { return }
                                        let url = urls[selected]
                                        lookupMessage = nil
                                        lookup = Task {
                                            defer { lookup = nil }
                                            do {
                                                lookupMessage = try await CredentialLookup.recover(url, expected: digest, reference: reference)
                                            } catch CredentialProblem.changed {
                                                lookupMessage = CredentialProblem.changed.explanation
                                            } catch {
                                                lookupMessage = "Couldn’t confirm a match. Try a signed sharing copy with a hidden code."
                                            }
                                        }
                                    }.disabled(lookup != nil)
                                    Divider()
                                    Text("Look for a record on creds.im? If a hidden code is readable, only that code is sent. The photo stays here.")
                                    Button("Look up the code") {
                                        let url = urls[selected]
                                        lookupMessage = nil
                                        lookup = Task {
                                            defer { lookup = nil }
                                            do { lookupMessage = try await CredentialLookup.recover(url, expected: digest) }
                                            catch CredentialLookup.Problem.ambiguous {
                                                lookupMessage = "More than one record matches. We can’t tell which belongs to this photo."
                                            } catch CredentialProblem.changed { lookupMessage = CredentialProblem.changed.explanation }
                                            catch { lookupMessage = "Couldn’t verify a record. Check your connection and try again." }
                                        }
                                    }.disabled(lookup != nil)
                                    if lookup != nil { ProgressView("Checking…").controlSize(.small) }
                                    if let lookupMessage { Text(lookupMessage).fontWeight(.medium) }
                                }
                                Divider()
                                if info.location {
                                    Label("Location included", systemImage: "location.fill").font(.headline)
                                    Text("Anyone who gets this file may be able to see where it was taken.")
                                } else if !info.complete {
                                    Text("Some details couldn’t be read. This photo may contain a location.")
                                } else {
                                    Text("No location found in the details checked.")
                                }
                                if sharing {
                                    if info.eligible {
                                        Text("Try a full-size copy with a hidden code and a test signature. The copy stays on this Mac and disappears when you close it.")
                                        Button(preparing ? "Preparing…" : "Compare a sharing copy") { prepare() }
                                            .disabled(preparing || count < urls.count)
                                        if let previewError { Text(previewError) }
                                    } else if info.status != "none" {
                                        Text("Changing this file could break its signature. To keep it private, leave it out of the gallery before sharing.")
                                    } else {
                                        Text("This photo’s colour or format isn’t supported for copies. The original won’t change.")
                                    }
                                }
                            } else if let message = issues[selected] { Text(message) }
                        }.frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
            Divider()
            HStack {
                Text(sharing ? "Nothing uploaded. Originals unchanged." : "The photo stays on this Mac.").foregroundStyle(.secondary)
                Spacer()
                Button(count < urls.count || preparing || lookup != nil ? "Stop" : "Done") {
                    lookup?.cancel()
                    inspection?.cancel()
                    preparation?.cancel()
                    close()
                }.keyboardShortcut(.cancelAction)
            }
        }.padding(20).frame(minWidth: 540, minHeight: 380)
        .onAppear {
            guard inspection == nil else { return }
            inspection = Task {
                defer { inspection = nil }
                for (i,url) in urls.enumerated() {
                    if Task.isCancelled { return }
                    do {
                        let (check,digest) = try await CredentialEngine.inspect(url)
                        if Task.isCancelled { return }  // discard results arriving after cancellation
                        checks[i] = check
                        digests[i] = digest
                    } catch {
                        if Task.isCancelled { return }
                        issues[i] = ((error as? CredentialProblem) ?? .failed).explanation
                    }
                }
            }
        }
        .onDisappear {
            lookup?.cancel()
            inspection?.cancel()
            preparation?.cancel()
        }
    }
    @ViewBuilder private var comparisonView: some View {
        if let (original,copy) = comparison, let info = checks[selected] {
            HStack {
                Picker("View", selection: $copyVisible) {
                    Text("Original").tag(false)
                    Text("Sharing copy").tag(true)
                }.labelsHidden().pickerStyle(.segmented).frame(maxWidth: 255)
                Spacer()
                Toggle("100%", isOn: $fullSize).toggleStyle(.button)
                Button("Back") { comparison = nil }
            }
            GeometryReader { area in
                let w = CGFloat(info.width) / scale, h = CGFloat(info.height) / scale
                let ratio = fullSize ? 1 : min(1, area.size.width / w, area.size.height / h)
                ScrollView([.horizontal,.vertical]) {
                    Image(nsImage: copyVisible ? copy : original).resizable()
                        .frame(width: w * ratio, height: h * ratio)
                        .frame(minWidth: area.size.width, minHeight: area.size.height)
                        .accessibilityLabel(copyVisible ? "Sharing copy" : "Original")
                }
            }
            Text("Test signature and hidden code verified. No location details copied.")
            Text(recovered ? "The code survived a simulated resize and compression."
                 : "The code didn’t survive a simulated resize and compression. Send as a file to preserve it.")
        }
    }
    private func prepare() {
        guard preparation == nil, let digest = digests[selected], checks[selected]?.eligible == true else { return }
        let url = urls[selected]
        preparing = true
        previewError = nil
        preparation = Task {
            defer { preparing = false; preparation = nil }
            do {
                let pair = try await CredentialEngine.compare(url, digest: digest)
                if Task.isCancelled { return }  // discard results arriving after cancellation
                guard let a = NSImage(data: pair.0), let b = NSImage(data: pair.1.jpeg) else { throw CredentialProblem.failed }
                recovered = pair.1.recovered
                copyVisible = true
                fullSize = false
                comparison = (a,b)
            } catch {
                if Task.isCancelled { return }  // cancellation is not an error to show
                previewError = ((error as? CredentialProblem) ?? .failed).explanation
            }
        }
    }
}
#endif
