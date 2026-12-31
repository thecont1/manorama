import AppKit
import CryptoKit
import ApplicationServices
import Carbon.HIToolbox
import Foundation
import ImageIO
import LocalAuthentication
import Security
import WebKit

/// The flat filename extensions the local scanner and the ownership probe
/// agree on — one constant so neither surface can quietly admit a file the
/// other would never have scanned.
fileprivate let localGalleryImageExtensions: Set<String> = ["jpg", "jpeg", "png", "webp", "avif", "heic", "heif"]


/// The explicit, one-item-at-a-time migration of pre-access-group keychain
/// copies into the shared store. Every keychain operation is an injected
/// closure, so the engine itself is testable without a genuine Keychain:
/// the production closures live on the bridge, the isolated suite's over
/// in-memory tables. The rules are the owner's consent contract — an
/// inventory counts names without ever reading values, one explicit step
/// migrates at most one item insert-only and proves it by read-back, a
/// refusal or any uncertain state throws with nothing removed, and no
/// pending legacy entry ever has a replacement minted for it.
enum VaultMigration {
    struct Operations {
        var legacyNames: () throws -> [String]
        var sharedExists: (String) throws -> Bool
        var readShared: (String) throws -> String?
        var readLegacyInteractive: (String) throws -> String?
        /// Insert-only: true when the value was written, false when a
        /// shared copy already exists. Never overwrites.
        var addShared: (String, String) throws -> Bool
        /// Whether this Mac still has something for the key to open. A key
        /// left behind by copies that are gone is not worth a prompt.
        var protects: (String) -> Bool = { _ in true }
    }

    /// The strict filter: exactly the vault and gallery key namespaces.
    /// The device identity, the registry and anything merely resembling
    /// a key name stay out — the migration never touches them.
    static func eligible(_ name: String) -> Bool {
        name.hasPrefix("manorama-vault-key-v1:") || name.hasPrefix("manorama.gallery-key.v1.")
    }

    /// The part of a vault key's name its files carry, or nil for a name
    /// that is not a vault key's: `<prefix>:<scope>` opens `g.<scope>.e.*`.
    static func vaultScope(_ name: String) -> String? {
        let prefix = "manorama-vault-key-v1:"
        return name.hasPrefix(prefix) ? String(name.dropFirst(prefix.count)) : nil
    }

    /// The scopes with files under the vault root. A root that does not
    /// exist holds none; one that cannot be listed answers nil, so nothing
    /// is ever dismissed on a guess.
    static func storedScopes(in root: URL) -> Set<String>? {
        guard let files = try? FileManager.default.contentsOfDirectory(atPath: root.path) else {
            // Foundation says "no such file" for a root behind a folder it may
            // not read, too. Only the system's own error tells them apart.
            var info = stat()
            return lstat(root.path, &info) != 0 && errno == ENOENT ? [] : nil
        }
        return Set(files.compactMap { file in
            let parts = file.split(separator: ".", omittingEmptySubsequences: false)
            return parts.count >= 5 && parts[0] == "g" && parts[2] == "e" ? String(parts[1]) : nil
        })
    }

    /// The pending inventory: eligible legacy names with no shared copy
    /// yet and something left to open, in canonical order. Any refusal propagates — uncertainty must
    /// never read as an empty inventory.
    static func pending(ops: Operations) throws -> [String] {
        var names: [String] = []
        for name in try ops.legacyNames() where eligible(name) && ops.protects(name) {
            if try ops.sharedExists(name) { continue }
            names.append(name)
        }
        return names.sorted()
    }

    /// One explicit step: migrate at most one pending item. The legacy
    /// value read is the consent moment and happens before any write; the
    /// insert is insert-only and proven by a byte-identical read-back. An
    /// already identical shared copy counts as migrated without a write;
    /// a conflicting one throws with both sides untouched. The legacy
    /// copy is never removed here.
    static func migrateNext(ops: Operations) throws -> Bool {
        guard let name = try pending(ops: ops).first else { return false }
        guard let value = try ops.readLegacyInteractive(name) else {
            throw BridgeError.failed("the legacy copy the inventory named could not be read")
        }
        let inserted = try ops.addShared(name, value)
        guard let readback = try ops.readShared(name), readback == value else {
            throw BridgeError.failed(inserted
                ? "the migrated copy could not be verified"
                : "a different shared copy already exists")
        }
        return true
    }
}

/// The native shell's implementation of the desktop bundle's runtime API.
///
/// The Library is the desktop bundle, unchanged, and that bundle is written
/// against Tauri's runtime. Tauri's JavaScript surface is thin — every
/// machine-touching call goes through `invoke` — so the shell answers the
/// same commands here and the app's code stays exactly one implementation.
///
/// The rules the Tauri build already follows are kept:
///
/// - the renderer never supplies a path that is not inside a root the user
///   picked, and
/// The write gate for `offline-library.json`. Accepts exactly the canonical
/// shapes the desktop writer emits — a raw canonical v1 AES-GCM envelope, a
/// v3 wrapper carrying the authenticated non-title index, or a v2 transition
/// container pairing two payloads — and nothing else. Every shape is proven
/// by reconstructing the canonical string byte for byte: key order, the
/// absence of extra keys and the lack of decorative whitespace are all part
/// of the form, so a parse-and-reserialize comparison is the validation,
/// not a convenience. Mirrors `desktop/lib/offline-snapshot.ts` and the
/// Tauri lane's `valid_snapshot`.
enum OfflineSnapshotValidator {
    /// The one escaping the embedded payload strings can ever need: the
    /// canonical payloads are ASCII JSON without control characters, so a
    /// writer-produced document never exercises more than quote and
    /// backslash. Anything else fails closed.
    private static func jsonEscaped(_ value: String) -> String {
        var out = ""
        for scalar in value.unicodeScalars {
            if scalar == "\"" { out += "\\\"" }
            else if scalar == "\\" { out += "\\\\" }
            else { out.unicodeScalars.append(scalar) }
        }
        return out
    }

    private static func object(_ text: String) -> [String: Any]? {
        guard let parsed = try? JSONSerialization.jsonObject(with: Data(text.utf8)),
              let object = parsed as? [String: Any] else { return nil }
        return object
    }

    /// An integer-valued, non-boolean NSNumber — JSONSerialization bridges
    /// both `3` and `true` to NSNumber, and only the first is a row count.
    private static func plainInteger(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let double = number.doubleValue
        guard double == double.rounded(), double >= 0, double <= 9007199254740991 else { return nil }
        return number.intValue
    }

    private static func isLowerHex(_ value: String, count: Int) -> Bool {
        value.count == count && value.allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }
    }

    static func validEnvelopeV1(_ text: String) -> Bool {
        struct Envelope: Decodable { let version: Int; let nonce, ciphertext: String }
        guard let value = try? JSONDecoder().decode(Envelope.self, from: Data(text.utf8)),
              value.version == 1, let iv = Data(base64Encoded: value.nonce), iv.count == 12,
              let bytes = Data(base64Encoded: value.ciphertext), bytes.count >= 16,
              text == "{\"version\":1,\"nonce\":\"\(iv.base64EncodedString())\",\"ciphertext\":\"\(bytes.base64EncodedString())\"}" else {
            return false
        }
        return true
    }

    static func validWrapperV3(_ text: String) -> Bool {
        guard let wrapper = object(text),
              Set(wrapper.keys).isSubset(of: ["version", "rowCount", "index", "envelope"]),
              plainInteger(wrapper["version"]) == 3,
              let index = wrapper["index"] as? [[String: Any]],
              let envelope = wrapper["envelope"] as? String else { return false }
        let hasCount = wrapper.keys.contains("rowCount")
        var rowCount: Int? = nil
        if hasCount {
            guard let count = plainInteger(wrapper["rowCount"]), count >= index.count else { return false }
            rowCount = count
        }
        var previous = ""
        var canonicalEntries: [String] = []
        for entry in index {
            guard Set(entry.keys) == ["idHash", "proofHash"],
                  let idHash = entry["idHash"] as? String, isLowerHex(idHash, count: 32),
                  let proofHash = entry["proofHash"] as? String, isLowerHex(proofHash, count: 64),
                  idHash > previous else { return false }
            previous = idHash
            canonicalEntries.append("{\"idHash\":\"\(idHash)\",\"proofHash\":\"\(proofHash)\"}")
        }
        guard validEnvelopeV1(envelope) else { return false }
        var canonical = "{\"version\":3,"
        if let rowCount { canonical += "\"rowCount\":\(rowCount)," }
        canonical += "\"index\":[\(canonicalEntries.joined(separator: ","))],\"envelope\":\"\(jsonEscaped(envelope))\"}"
        return canonical == text
    }

    /// One payload inside a v2 transition container: a raw canonical v1
    /// envelope or a canonical v3 wrapper — never another container.
    private static func validPayload(_ text: String) -> Bool {
        validEnvelopeV1(text) || validWrapperV3(text)
    }

    static func validContainerV2(_ text: String) -> Bool {
        guard let container = object(text),
              Set(container.keys) == ["version", "current", "previous"],
              plainInteger(container["version"]) == 2,
              let current = container["current"] as? String,
              let previous = container["previous"] as? String,
              current != previous,
              validPayload(current), validPayload(previous) else { return false }
        let canonical = "{\"version\":2,\"current\":\"\(jsonEscaped(current))\",\"previous\":\"\(jsonEscaped(previous))\"}"
        return canonical == text
    }

    static func valid(_ text: String) -> Bool {
        validEnvelopeV1(text) || validWrapperV3(text) || validContainerV2(text)
    }
}

/// Rate limiting for scan progress emissions. The final count always gets
/// through; intermediate chunks are capped at roughly ten a second.
private final class ScanProgressGate {
    private let lock = NSLock()
    private var last = Date.distantPast

    func emit(done: Int, total: Int, send: (Int, Int) -> Void) {
        lock.lock()
        let now = Date()
        if done != total && now.timeIntervalSince(last) < 0.1 {
            lock.unlock()
            return
        }
        last = now
        lock.unlock()
        send(done, total)
    }
}

/// The target one contextual choice menu needs while `popUp` is blocking:
/// the chosen row is known by the time the call returns, with no delegate
/// or run-loop state escaping the menu.
private final class ChoiceMenuSelection: NSObject {
    var chosen: Int?

    @objc func choose(_ sender: NSMenuItem) {
        chosen = sender.tag
    }
}

/// - the private files are a fixed allowlist, not a general write primitive.
///
/// The vault's storage and its keys live here rather than in JavaScript:
/// ciphertext without the Keychain keys is dead bytes, which is what keeps a
/// saved gallery viewable only inside this app.
@MainActor
final class NativeBridge {
    /// The live webview, so an answer can be handed back to the page.
    weak var webView: WKWebView?

    /// The roots the user has granted, and the picker that asks for more.
    private let folderStore: FolderStore

    /// Where the app's private documents and the vault live.
    ///
    /// The same directory the Tauri build uses, deliberately: the session,
    /// the local catalogue and the vault are one app's state, and a user who
    /// signs in once and saves a gallery offline should find both in the
    /// other shell.
    private let configDir: URL

    /// The vault's ciphertext root.
    private let vaultRoot: URL

    /// The Keychain service the per-gallery keys live under.
    /// An isolated run keeps its own: its config directory is thrown away,
    /// and its keys must not outlive it among the owner's, where every one
    /// of them would later ask for the Mac password.
    private nonisolated static let keychainService = isIsolatedConfig
        ? "in.thecontrarian.manorama.vault.isolated"
        : "in.thecontrarian.manorama.vault"

    /// Legacy keys something asked for this launch and was refused. They are
    /// wanted, whether or not a file here still names them, so the migration
    /// offers them.
    private var wantedLegacyKeys: Set<String> = []

    /// The shared access group profiled builds carry in their
    /// `keychain-access-groups` entitlement. Items in the data-protection
    /// keychain under this group are readable by any binary signed by team
    /// 373K7W3LKU with the entitlement — App Store today, a Developer ID
    /// build once a profile is embedded — with no per-item prompt. Direct
    /// builds carry no profile, cannot carry the restricted entitlement at
    /// all, and land in the legacy store instead. The name is deliberately
    /// not derived from the bundle id: the same entitlements file signs
    /// test bundles whose CFBundleIdentifier differs, and a bundle-id-
    /// derived group would lose them custody.
    private nonisolated static let keychainAccessGroup = "373K7W3LKU.manorama.shared"

    /// The one supported way to forbid keychain interaction.
    /// `kSecUseAuthenticationUISkip` is documented for SecItemCopyMatching
    /// alone — it silently skips protected items, making existence probes
    /// unsafe and SecItemAdd invalid — so every noninteractive query
    /// carries a context that simply cannot interact instead. A protected
    /// item then refuses with errSecInteractionNotAllowed rather than
    /// vanishing, and a refusal can never read as absence.
    /// Launched with `--config` the app is an isolated test fixture: no
    /// real Keychain inventory or migration is ever attempted for it.
    private nonisolated static let isIsolatedConfig = CommandLine.arguments.contains("--config")

    private nonisolated static func noninteractiveContext() -> LAContext {
        let context = LAContext()
        context.interactionNotAllowed = true
        return context
    }

    /// The private documents the renderer may read and write.
    ///
    /// A fixed allowlist, never a caller-supplied path — the same list the
    /// Tauri build keeps.
    private static let privateFiles: Set<String> = ["session.json", "catalogue.json", "providers.json", "library-prefs.json", "device.json", "offline-library.json"]

    /// The logical prefix the vault's own paths carry.
    nonisolated private static let vaultDirName = "manorama-vault-v1"

    /// Maximum size of `vault-debug.log` before rotation — matches `VAULT_LOG_MAX_BYTES` in `src-tauri/src/lib.rs`.
    nonisolated static let vaultLogMaxBytes = 512 * 1024

    /// The label this Mac reports to the account.
    private let deviceLabel: String
    /// The device identity a test run supplies instead of touching the Keychain.
    private let seededDeviceId: String?
    /// The folder a test run hands back instead of asking for one.
    private var seededPickPath: String?
    /// Whether this launch was seeded with `--seed-folder`.
    let hasSeededFolder: Bool
    /// Whether this launch was seeded with `--seed-drop`.
    let hasSeededDrop: Bool
    /// The directories a `--seed-drop` run drops once the page is ready.
    private var seededDropPaths: [String]?

    /// The dump's cached timeline — the shell owns this file, the page does
    /// not get to read it. See `RawDumpEventStore`.
    private let rawDumpStore: RawDumpEventStore
    private let rollLab = RollLab()
    /// Descriptor-backed event capabilities, shared with the scheme handler.
    let eventAssetRegistry = EventAssetRegistry()
    /// The filesystem watch on the dump root. A nudge, never a scan.
    private let rawDumpWatcher = RawDumpWatcher()
    private let rawDumpRevisionLock = NSLock()
    private var rawDumpConfigurationRevision = 0
    private var rawDumpResolvedPaths: [UUID: String] = [:]
    private var volumeObservers: [NSObjectProtocol] = []
    private(set) var libraryOnline = false
    private struct EventAssetSource {
        let entry: FolderStore.Entry
        let root: EventAssetSupport.VerifiedRoot
        var namespace: String { entry.rawDumpNamespace ?? "" }
    }
    private struct ActiveRawDumpSources {
        let sources: [EventAssetSource]
        let declaredNamespaces: Set<String>

        var activeNamespaces: Set<String> { Set(sources.map(\.namespace)) }

        func resolve(_ id: String) -> (source: EventAssetSource, relativeID: String)? {
            guard let first = id.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false).first else { return nil }
            let namespace = String(first)
            if declaredNamespaces.contains(namespace) {
                guard let source = sources.first(where: { $0.namespace == namespace }),
                      id.count > namespace.count + 1 else { return nil }
                return (source, String(id.dropFirst(namespace.count + 1)))
            }
            guard let source = sources.first(where: { $0.namespace == "" }) else { return nil }
            return (source, id)
        }
    }
    /// The folder a test run hands back instead of asking for a dump root,
    /// consumed once — the same seam `seededPickPath` is for the gallery
    /// picker, kept separate because a launch can be seeded with both.
    private var seededRawDumpPickPath: String?
    /// Whether this launch was seeded with `--seed-raw-dump`.
    let hasSeededRawDump: Bool
    /// How many live listeners the page has under each event name.
    ///
    /// The raw-dump nudge needs this and the folder events do not, and the
    /// difference is worth the field: a drop that lands before the page has
    /// subscribed is a drop nobody will ever see, so the drop events wait
    /// for the flag its subscription sets. A nudge is not a handoff — the
    /// page can ask `get_raw_dump_status` at any moment — so waiting for
    /// the *drop* flag instead would strand every nudge on a page that has
    /// no reason to ever set it.
    private var pageListeners: [String: Int] = [:]

    /// A dropped directory held for the page's commit or discard. `url`
    /// is the path the page names — the lookup key; `scoped` is the URL
    /// the security scope was actually started on (the dragged URL for a
    /// real drop, a bookmark-resolved one for a seeded path).
    private struct PendingDrop {
        let url: URL
        let scoped: URL
        /// Whether THIS scope was started here — balanced on release.
        let started: Bool
    }
    /// Dropped directories awaiting commit — scoped for reading and
    /// thumbnails but never bookmarked, so an abandoned sheet cannot
    /// become a durable grant. Expires on its own after ten minutes.
    private var pendingDrops: [PendingDrop] = []
    private var pendingDropExpiry: DispatchWorkItem?
    /// The sequence that identifies the current drop — every drop bumps it
    /// and the event carries it, so the page echoes it back on commit and a
    /// commit for a replaced drop can be refused rather than allowed to
    /// spend the pending set its successor now owns.
    private var pendingDropSeq = 0
    private static let pendingDropTTL: TimeInterval = 10 * 60
    private static let maxPendingDrops = 50

    /// The cached picker-approved roots, and the lock that guards them.
    private var cachedRoots: [String]?
    private let rootsLock = NSLock()

    /// The folders the user has granted, shared with the media handler.
    private let grantedRoots: GrantedRoots

    /// Ephemeral loopback HTTP server for Google Drive installed-app OAuth.
    private let oauthLoopback = OAuthLoopbackServer()

    /// In-app purchase — Visionary Annual through the RevenueCat project
    /// the iOS build already uses. See Billing.swift.
    private let billing = Billing()

    /// The account-auth sheet — App Review's macOS design rule keeps
    /// authentication inside the app. ASWebAuthenticationSession does not
    /// qualify on macOS: it hands the page to the default browser, the
    /// exact symptom guideline 4.0.0 names. The sheet is a WKWebView
    /// window whose navigation delegate intercepts the provider's
    /// redirect to this app's scheme and feeds it to deliverDeepLink —
    /// the same path an OS deep link takes.
    private var authSheet: AuthSheetController?

    /// The auth sheet's own persistent store. Earlier builds ran the sheet
    /// in the default store, so sign-out has two duties: empty this store,
    /// and domain-scrub the auth records the legacy shared store still holds.
    private let authWebsiteDataStore: WKWebsiteDataStore
    private let legacyWebsiteDataStore: WKWebsiteDataStore

    /// The in-flight native Sign in with Apple — Apple's own system
    /// sheet, preferred over the web sheet whenever the provider is
    /// apple. The system does not retain the controller; the bridge
    /// holds it until its completion fires.
    private var appleSignIn: AppleSignInController?

    /// Custom-scheme deep links (`in.thecontrarian.manorama.desktop://...`) received by the app.
    private var currentDeepLinks: [String] = []
    /// URLs buffered for get_current whose live emit has not yet confirmed —
    /// the read-once call must skip them so a racing read cannot deliver
    /// the same link the emit is about to land.
    private var inFlightDeepLinks: Set<String> = []
    /// Whether this document has installed its listeners and read the launch URLs.
    private var pageReadyForDeepLinks = false

    /// State for `plugin:http|fetch*` (Proton Drive and MEGA native transports).
    private struct PendingHttpRequest {
        let request: URLRequest
        let allowRedirects: Bool
    }
    /// Answers `willPerformHTTPRedirection` with nil so a `maxRedirections: 0`
    /// request sees the 3xx itself — the page's hop validator inspects
    /// Location headers rather than trusting a followed chain.
    private final class RedirectRefuser: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest,
                        completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
    private let redirectRefuser = RedirectRefuser()
    private struct StoredHttpResponse {
        let data: Data
        var offset: Int
    }
    private var nextHttpRid: Int = 1000
    private var pendingHttpRequests: [Int: PendingHttpRequest] = [:]
    private var inflightHttpTasks: [Int: Task<(Data, URLResponse), Error>] = [:]
    private var storedHttpResponses: [Int: StoredHttpResponse] = [:]
    private static let httpChunkBytes = 256 * 1024

    init(
        folderStore: FolderStore,
        grantedRoots: GrantedRoots,
        configDir: URL? = nil,
        seededFolder: String? = nil,
        seededRawDumpPath: String? = nil,
        seededDeviceId: String? = nil,
        authWebsiteDataStore: WKWebsiteDataStore? = nil,
        legacyWebsiteDataStore: WKWebsiteDataStore? = nil
    ) {
        self.folderStore = folderStore
        self.grantedRoots = grantedRoots
        let resolved = configDir ?? Self.defaultConfigDir()
        self.configDir = resolved
        self.vaultRoot = resolved.appendingPathComponent(Self.vaultDirName, isDirectory: true)
        self.deviceLabel = Self.resolveDeviceLabel()
        self.seededDeviceId = seededDeviceId
        self.rawDumpStore = RawDumpEventStore(configDir: resolved)
        self.authWebsiteDataStore = authWebsiteDataStore ?? AuthWebsiteData.persistentStore()
        self.legacyWebsiteDataStore = legacyWebsiteDataStore ?? WKWebsiteDataStore.default()

        // `--seed-raw-dump <path>` answers the dump picker the way
        // `--seed-folder` answers the gallery picker. Assigned here, before
        // any instance method is called, because Swift requires every
        // stored property to be settled first — the grant that uses these
        // values happens further down, beside the seed-folder one.
        let seededRawDump = seededRawDumpPath ?? Self.seededRawDump
        self.seededRawDumpPickPath = seededRawDump
        self.hasSeededRawDump = seededRawDump != nil

        // `--seed-drop <a,b,c>` replays a folder drop once the page is
        // ready — the same pending/commit pipeline a real drag runs,
        // minus the AppKit callbacks. Initialised before the seed-folder
        // block below, which calls an instance method and so needs every
        // stored property settled first.
        if let seeded = Self.seededDrop {
            seededDropPaths = seeded
            hasSeededDrop = true
        } else {
            seededDropPaths = nil
            hasSeededDrop = false
        }

        // `--seed-folder <path>` both answers the picker and tells the app
        // to add that folder at launch. Bookmark it immediately in the
        // folder store so the grant is recorded on disk before the page
        // finishes its async session check.
        if let seeded = seededFolder ?? ({
            let arguments = CommandLine.arguments
            guard let index = arguments.firstIndex(of: "--seed-folder"), index + 1 < arguments.count else { return nil }
            return arguments[index + 1]
        }()) {
            seededPickPath = seeded
            hasSeededFolder = true
            let url = URL(fileURLWithPath: seeded)
            _ = folderStore.add(folder: url)
            recordGalleryRoot(url.path)
        } else {
            hasSeededFolder = false
        }

        // The seeded dump is granted exactly as a picked one is — bookmark,
        // scope, `roots.json` — and then marked, which is the only thing
        // that makes it the events page's source rather than another
        // folder in the library.
        if let seeded = seededRawDump {
            let url = URL(fileURLWithPath: seeded)
            if (try? validateRawDumpCandidate(url)) != nil,
               let pickedRoot = try? EventAssetSupport.openRoot(url, expected: nil),
               let entry = folderStore.add(folder: url),
               let scopedURL = folderStore.startAccess(entry),
               let scopedRoot = try? EventAssetSupport.openRoot(scopedURL, expected: pickedRoot.identity),
               folderStore.markRawDump(entry.id, identity: scopedRoot.identity, volume: volumeUUID(for: scopedURL)) {
                recordGalleryRoot(url.path)
            }
        }
        for entry in folderStore.rawDumpEntries {
            if let url = folderStore.resolve(entry)?.standardizedFileURL {
                rawDumpResolvedPaths[entry.id] = url.path
            }
        }
        let volumeCenter = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didMountNotification, NSWorkspace.didUnmountNotification, NSWorkspace.willUnmountNotification] {
            volumeObservers.append(volumeCenter.addObserver(forName: name, object: nil, queue: .main) { [weak self] notification in
                MainActor.assumeIsolated { self?.rawDumpVolumeNotification(notification) }
            })
        }
    }


    deinit {
        for observer in volumeObservers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    }

    /// Matches `src-tauri/src/lib.rs` `device_label()`:
    /// `scutil --get ComputerName` → `hostname` (stripping `.local`) → `"This Mac"`.
    static func resolveDeviceLabel() -> String {
        func run(_ executable: String, _ args: [String]) -> String? {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: executable)
            process.arguments = args
            let pipe = Pipe()
            process.standardOutput = pipe
            process.standardError = FileHandle.nullDevice
            do {
                try process.run()
                process.waitUntilExit()
                guard process.terminationStatus == 0 else { return nil }
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                guard let output = String(data: data, encoding: .utf8)?
                    .trimmingCharacters(in: .whitespacesAndNewlines),
                      !output.isEmpty else { return nil }
                return output
            } catch {
                return nil
            }
        }
        if let name = run("/usr/sbin/scutil", ["--get", "ComputerName"]) {
            return name
        }
        if let host = run("/bin/hostname", []) {
            let cleaned = host.hasSuffix(".local")
                ? String(host.dropLast(".local".count))
                : host
            if !cleaned.isEmpty {
                return cleaned
            }
        }
        return "This Mac"
    }

    /// The folder a test run asked to be added, if any.
    static var seededFolder: String? {
        let arguments = CommandLine.arguments
        guard let index = arguments.firstIndex(of: "--seed-folder"), index + 1 < arguments.count else { return nil }
        return arguments[index + 1]
    }

    /// The folders a test run asks to be dropped, comma-separated.
    static var seededDrop: [String]? {
        let arguments = CommandLine.arguments
        guard let index = arguments.firstIndex(of: "--seed-drop"), index + 1 < arguments.count else { return nil }
        let paths = arguments[index + 1].split(separator: ",").map(String.init).filter { !$0.isEmpty }
        return paths.isEmpty ? nil : paths
    }

    /// The raw dump folder a test run asked to be configured, if any.
    ///
    /// `--seed-raw-dump <path>`, read the same way `--seed-folder` is, so
    /// the events page's whole flow — grant, walk, cache, cluster, answer —
    /// can be exercised from a script without a human at the file dialog.
    static var seededRawDump: String? {
        let arguments = CommandLine.arguments
        guard let index = arguments.firstIndex(of: "--seed-raw-dump"), index + 1 < arguments.count else { return nil }
        return arguments[index + 1]
    }

    /// The app's private directory — the Tauri build's, so the two shells
    /// share one account, one catalogue and one vault.
    static func defaultConfigDir() -> URL {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        return support.appendingPathComponent("in.thecontrarian.manorama.desktop", isDirectory: true)
    }

    // MARK: - Deep links

    /// A closed or replaced document has lost its listeners. Keep undelivered
    /// URLs for the replacement's read-once get_current call.
    func resetDeepLinkReadiness() {
        pageReadyForDeepLinks = false
        // An emit into a dead document can never confirm — release the
        // in-flight marks so the replacement's get_current can read them.
        inFlightDeepLinks.removeAll()
    }

    /// Buffer until the document is listening; a live delivery is never replayed.
    func deliverDeepLink(_ urlString: String) {
        Trace.log("deliverDeepLink ready=\(pageReadyForDeepLinks) host=\(URL(string: urlString)?.host ?? urlString)")
        guard pageReadyForDeepLinks, let webView else {
            if !currentDeepLinks.contains(urlString) {
                currentDeepLinks.append(urlString)
            }
            return
        }
        guard let data = try? JSONSerialization.data(withJSONObject: [urlString]),
              let arrayJson = String(data: data, encoding: .utf8),
              // Top-level fragments need the flag — a bare String throws
              // without it, and a thrown single literal used to take the
              // array emit down with it.
              let singleData = try? JSONSerialization.data(withJSONObject: urlString, options: [.fragmentsAllowed]),
              let singleJson = String(data: singleData, encoding: .utf8) else { return }
        // The URL joins the read-once buffer before the emit so a document
        // replacement mid-flight still finds it — but marked in-flight, so
        // a get_current that races the emit does not hand the page the same
        // URL twice. __manoramaShellEmit && (...) reports undefined — not
        // an error — so the script answers a Bool, and the completion runs
        // on the main actor where assumeIsolated keeps the bookkeeping
        // synchronous.
        if !currentDeepLinks.contains(urlString) {
            currentDeepLinks.append(urlString)
        }
        inFlightDeepLinks.insert(urlString)
        let script = """
        window.__manoramaShellEmit ? (
          window.__manoramaShellEmit("deep-link://new-url", \(arrayJson)),
          window.__manoramaShellEmit("manorama://deep-link", \(singleJson)),
          true
        ) : false;
        """
        webView.evaluateJavaScript(script) { [weak self] result, error in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.inFlightDeepLinks.remove(urlString)
                if error == nil, result as? Bool == true {
                    self.currentDeepLinks.removeAll { $0 == urlString }
                } else {
                    Trace.log("deep-link delivery unconfirmed — buffered for get_current (\(error?.localizedDescription ?? "no listener"))")
                }
            }
        }
    }

    // MARK: - Account auth

    /// Runs an account-auth URL in the in-app sheet — the only
    /// presentation that keeps sign-in inside the app on macOS.
    ///
    /// The provider flow ends by redirecting to this app's registered
    /// scheme; the sheet's navigation delegate hands that URL to
    /// deliverDeepLink, the same path an OS deep link would have taken,
    /// so the page's exchange never learns which door the URL came
    /// through. Closing the sheet is the user's own cancel — the page's
    /// in-memory PKCE verifier simply goes unused.
    ///
    /// Returns false only when the Library window is not there to anchor
    /// the sheet — the caller then keeps the system-browser open rather
    /// than stranding sign-in.
    private func openAuthSheet(_ url: URL) -> Bool {
        guard let parent = webView?.window else { return false }
        if let sheet = authSheet, !sheet.isFinished {
            sheet.load(url)
            return true
        }
        authSheet = AuthSheetController(url: url, parent: parent, title: Self.authSheetTitle(for: url), websiteDataStore: authWebsiteDataStore) { [weak self] callback in
            guard let self else { return }
            self.authSheet = nil
            if let callback {
                self.deliverDeepLink(callback.absoluteString)
            }
        }
        Trace.log("auth sheet opened \(url.host ?? "")\(url.path)")
        return true
    }

    /// What the sheet's titlebar says — the provider when the path names
    /// one, and Connect rather than Sign in for the `?link=` flow.
    private static func authSheetTitle(for url: URL) -> String {
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        if query.contains(where: { $0.name == "link" }) { return "Connect account" }
        let parts = url.path.split(separator: "/")
        guard parts.count == 2 else { return "Sign in" }
        return "Sign in with \(String(parts[1]).capitalized)"
    }

    /// Sign-out is account-wide in the page, so the sheet's remembered
    /// provider identities must die with it. The dedicated store can be
    /// emptied outright; the legacy shared store gets only the auth domains.
    private func forgetProviderAuthSession() async {
        authSheet?.cancel()
        authSheet = nil
        await AuthWebsiteData.removeAllData(from: authWebsiteDataStore)
        await AuthWebsiteData.removeSignInData(from: legacyWebsiteDataStore)
    }

    // MARK: - Native Sign in with Apple

    /// Runs Apple's own system sign-in for an `/auth/apple` URL. The web
    /// layer is untouched: the same beginDesktopSignIn click reaches here,
    /// and the server exchange mints the same desktop handoff the web
    /// callback would have — fed to deliverDeepLink, the page's PKCE
    /// exchange completes exactly as before.
    ///
    /// Returns false when the flow cannot even start (no window, no
    /// challenge in the URL) — the caller then uses the web sheet, which
    /// is also where the completion sends first-time sign-ins, whose
    /// interstitial owns account creation.
    private func runNativeAppleSignIn(_ url: URL, parent: NSWindow) -> Bool {
        guard appleSignIn == nil,
              let challenge = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "code_challenge" })?.value,
              !challenge.isEmpty,
              let scheme = url.scheme, let host = url.host else { return false }
        var origin = "\(scheme)://\(host)"
        if let port = url.port { origin += ":\(port)" }
        let nonce = UUID().uuidString
        let controller = AppleSignInController(anchor: parent, nonce: nonce) { [weak self] outcome in
            guard let self else { return }
            self.appleSignIn = nil
            switch outcome {
            case .cancelled:
                // The user's own dismissal — the in-memory verifier simply
                // goes unused, exactly like closing the web sheet.
                break
            case .failed:
                Trace.log("native apple sign-in failed — falling back to the web sheet")
                _ = self.openAuthSheet(url)
            case .success(let credential):
                Task { await self.exchangeNativeApple(credential: credential, nonce: nonce, challenge: challenge, origin: origin, fallbackURL: url) }
            }
        }
        appleSignIn = controller
        controller.start()
        Trace.log("native apple sign-in started")
        return true
    }


    /// Posts the credential to the server's native exchange and feeds the
    /// minted handoff to the deep-link path. Any failure — an unknown
    /// identity included — falls back to the web sheet, whose flow owns
    /// first-time sign-in and recovery. The trace records which step
    /// failed: a server refuse carries its status, a network failure its
    /// error, since the two have opposite owners.
    private func exchangeNativeApple(credential: AppleSignInController.Credential, nonce: String, challenge: String, origin: String, fallbackURL: URL) async {
        guard let endpoint = URL(string: "\(origin)/api/auth/native/apple") else { return }
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "identityToken": credential.identityToken,
            "nonce": nonce,
            "codeChallenge": challenge,
        ]
        if let fullName = credential.fullName { body["fullName"] = fullName }
        if let email = credential.email { body["email"] = email }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? -1
            if status == 200,
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let handoff = json["handoffToken"] as? String {
                Trace.log("native apple sign-in exchanged")
                deliverDeepLink("in.thecontrarian.manorama.desktop://auth/callback?handoff=\(handoff)")
                return
            }
            Trace.log("native apple exchange refused status=\(status) — falling back to the web sheet")
        } catch {
            Trace.log("native apple exchange network error \(error.localizedDescription) — falling back to the web sheet")
        }
        _ = openAuthSheet(fallbackURL)
    }

    // MARK: - The channel

    /// Answer one command from the page.
    ///
    /// The command runs off the main actor where it touches the disk: a
    /// vault record is megabytes, and the window must not stall while one
    /// is written. The picker is the exception — a panel has to be on the
    /// main thread.
    func handle(_ body: [String: Any]) {
        guard let type = body["type"] as? String, type == "invoke" else { return }
        guard let id = body["id"] as? Int else { return }
        let cmd = body["cmd"] as? String ?? ""
        let args = body["args"] as? [String: Any] ?? [:]
        let headers = body["headers"] as? [String: String] ?? [:]

        Task { [weak self] in
            guard let self else { return }
            do {
                let value = try await self.run(cmd, args: args, headers: headers)
                Trace.log("invoke \(cmd) → ok")
                self.reply(id: id, ok: true, value: value)
            } catch {
                Trace.log("invoke \(cmd) → error \(error.localizedDescription)")
                self.reply(id: id, ok: false, error: error.localizedDescription)
            }
        }
    }

    /// Hand the answer back to the page.
    private func reply(id: Int, ok: Bool, value: Any? = nil, error: String? = nil) {
        let payload = InvokeReplyEncoding.payload(id: id, ok: ok, value: value, error: error)
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.__manoramaShellSettle && window.__manoramaShellSettle(\(json));")
    }

    // MARK: - Commands

    /// Run one command. The names are Tauri's, so the bundle needs no fork.
    private func run(_ cmd: String, args: [String: Any], headers: [String: String]) async throws -> Any? {
        switch cmd {
        case "library_online":
            let wasOffline = !libraryOnline
            libraryOnline = args["online"] as? Bool == true
            if !libraryOnline {
                releaseAllPendingDrops()
                rawDumpWatcher.stop()
                for entry in folderStore.rawDumpEntries { eventAssetRegistry.revokeSource(entry.id) }
                grantedRoots.replace([])
            } else if wasOffline, seededDropPaths?.isEmpty == false {
                // The seeded drop waited out the locked surface — now that
                // verification landed it replays through the real pipeline.
                receiveSeededDrop()
            }
            return nil
        case "device_label":
            return deviceLabel
        /// Matches `src-tauri/src/lib.rs` `device_kind()`: the generic
        /// platform family only — never the model, the name or a serial.
        case "device_kind":
            return "mac"
        case "device_id":
            return try stableDeviceId()

        case "read_private_file":
            let name = try privateName(args)
            return try readPrivateFile(name)
        case "write_private_file":
            let name = try privateName(args)
            guard let contents = args["contents"] as? String else {
                throw BridgeError.badArguments("write_private_file needs contents")
            }
            try writePrivateFile(name, contents: contents)
            return nil
        case "delete_private_file":
            let name = try privateName(args)
            try deletePrivateFile(name)
            return nil

        case "pick_gallery_root":
            return try pickGalleryRoot()
        case "register_saved_gallery_roots":
            try registerSavedGalleryRoots()
            return nil
        case "commit_dropped_roots":
            return try commitDroppedRoots(args)
        case "discard_dropped_roots":
            try discardDroppedRoots(args)
            return nil
        case "probe_local_gallery_root":
            return try await probeLocalGalleryRoot(args)

        case "pick_raw_dump_root":
            return try await pickRawDumpRoot()
        case "get_raw_dump_status":
            return await rawDumpStatus()
        case "scan_raw_dump_events":
            return try await scanRawDumpEvents(args)
        case "roll_lab_retire_import":
            try RollLab.retireImport(rawDumpStore)
            return nil
        case "roll_lab":
            let active = try activeRawDumpSources()
            guard !active.sources.isEmpty else { throw SearchError.stale }
            let device = try stableDeviceId()
            guard let anchor = folderStore.rawDumpAnchor ?? folderStore.rawDumpEntries.first,
                  let scopeIdentity = anchor.rollScopeIdentity ?? anchor.rawDumpRootIdentity else { throw SearchError.stale }
            let id = anchor.id.uuidString
            guard let owner=args["owner"] as? String, !owner.isEmpty, owner.count<=200 else { throw SearchError.invalid }
            let stableKey = RollVault.identity(scopeIdentity,device,id,owner)
            var key = stableKey
            var legacyKey: String?
            if args["action"] as? String == "open",
               let legacyOwner = args["legacyOwner"] as? String,
               !legacyOwner.isEmpty, legacyOwner.count<=200, legacyOwner != owner {
                legacyKey = RollVault.identity(scopeIdentity,device,id,legacyOwner)
            }
            key = try RollScopeStore.resolve(store: rawDumpStore, stableKey: stableKey, legacyKey: legacyKey) { candidate in
                let scope = "camera-roll:" + candidate
                let account = "manorama-vault-key-v1:" + RollVault.encode(scope)
                return try keychainGet(account) != nil
            }
            let scope="camera-roll:" + key
            let account="manorama-vault-key-v1:" + RollVault.encode(scope)
            let secret: SymmetricKey
            if let existing = try keychainGet(account) {
                guard let bytes=Data(base64Encoded:existing),bytes.count==32 else { throw SearchError.invalid }
                secret=SymmetricKey(data:bytes)
            } else {
                guard args["action"] as? String=="open",
                      VaultMigration.storedScopes(in:vaultRoot)?.contains(RollVault.encode(scope)) == false
                else { throw SearchError.stale }
                secret=SymmetricKey(size:.bits256)
                try keychainSet(account,secret.withUnsafeBytes { Data($0).base64EncodedString() })
            }
            let storage = vaultRoot
            var labArgs = args
            labArgs["scopeKey"] = key
            let result = try await offMain {
                var vault=RollVault(root:storage,scope:scope,key:secret,room:args["room"] as? Int ?? Int.max)
                var reply = try self.rollLab.perform(labArgs, resolve: { fullID in active.resolve(fullID).map { (root: $0.source.root, relativeID: $0.relativeID) } }, store: self.rawDumpStore, device: device, id: id,vault:&vault)
                reply["vaultScope"]=scope
                reply["records"]=vault.records
                return reply
            }
            if args["action"] as? String == "prepare" {
                try confirmEventAssetSources(active)
            }
            return result
        case "set_raw_dump_folder":
            try setRawDumpFolder(args)
            return nil
        case "remove_raw_dump_folder":
            try await removeRawDumpFolder(args)
            return nil
        case "clear_raw_dump_root":
            await clearRawDumpRoot()
            return nil
        case "get_event_asset_image":
            return try await getEventAssetImage(args)
        case "reveal_event_asset":
            return try await revealEventAsset(args)
        case "copy_event_assets":
            return try await copyEventAssets(args)
        case "rotate_event_asset":
            return try await rotateEventAsset(args)

        case "auth_forget_provider_session":
            await forgetProviderAuthSession()
            return nil

        case "plugin:opener|open_url":
            guard let raw = args["url"] as? String,
                  let url = NativeCapabilities.isAllowedOpenerURL(raw) else {
                throw BridgeError.failed("URL is not allowed by opener capability")
            }
            // Account auth stays inside the app — App Review 4.0.0
            // rejects a sign-in that hands the user to the default
            // browser. Apple gets the native system sheet when it can
            // start; everything else — and any native failure — uses the
            // in-app web sheet, which intercepts the provider's redirect
            // to our scheme and returns it through deliverDeepLink, the
            // same path an OS-opened deep link takes.
            if NativeCapabilities.isAccountAuthURL(url) {
                let isApple = url.path.split(separator: "/").last == "apple"
                let isLink = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                    .queryItems?.contains(where: { $0.name == "link" }) == true
                if isApple, !isLink, let parent = webView?.window,
                   runNativeAppleSignIn(url, parent: parent) {
                    return nil
                }
                if openAuthSheet(url) {
                    return nil
                }
            }
            guard NSWorkspace.shared.open(url) else {
                throw BridgeError.failed("The system browser could not open that URL")
            }
            return nil

        case "reveal_gallery_root":
            guard let raw = args["path"] as? String, !raw.isEmpty else {
                throw BridgeError.badArguments("reveal_gallery_root needs path")
            }
            try revealGalleryRoot(raw)
            return nil

        case "share_post":
            return try sharePost(args)

        case "show_choice_menu":
            return try await showChoiceMenu(args)

        case "plugin:deep-link|get_current":
            // installDesktopAuth awaits both deep-link subscriptions before
            // this call. Unrelated event listeners do not make a page ready.
            pageReadyForDeepLinks = true
            // Read-once: a handoff that failed (no in-memory verifier, an
            // expired token) must not replay its error on every launch.
            // In-flight URLs stay buffered — their live emit may still
            // land, and handing them out here would deliver the link twice.
            let buffered = currentDeepLinks.filter { !inFlightDeepLinks.contains($0) }
            currentDeepLinks.removeAll { !inFlightDeepLinks.contains($0) }
            return buffered.isEmpty ? NSNull() : buffered

        case "plugin:event|listen":
            if let event = args["event"] as? String {
                pageListeners[event, default: 0] += 1
            }
            return args["handler"] as? Int ?? 0
        case "plugin:event|unlisten":
            // The web layer's `listen` hands back one event id per event
            // however many handlers hide behind it, so an unlisten retires
            // the name. That is the conservative direction: a nudge sent to
            // nobody is one wasted poll, while a nudge skipped because a
            // listener was retired early is an event nobody mentions.
            if let event = args["event"] as? String {
                pageListeners.removeValue(forKey: event)
            }
            return nil
        case "plugin:event|emit", "plugin:event|emit_to":
            return nil

        case "plugin:window|start_dragging":
            if let window = webView?.window, let event = NSApp.currentEvent {
                window.performDrag(with: event)
            }
            return nil

        case "billing_configure":
            return billing.configure(
                apiKey: args["apiKey"] as? String ?? "",
                appUserId: args["appUserId"] as? String ?? ""
            )
        case "billing_unconfigure":
            billing.unconfigure()
            return nil
        case "billing_offering":
            return try await billing.annualOffering()
        case "billing_purchase":
            return try await billing.purchaseAnnual()
        case "billing_restore":
            return try await billing.restore()
        case "billing_status":
            return try await billing.status()

        case "oauth_loopback_begin":
            return Int(try oauthLoopback.begin())
        case "oauth_loopback_cancel":
            oauthLoopback.cancel()
            return nil
        case "oauth_loopback_finish":
            return try await oauthLoopback.finish()

        case "plugin:http|fetch":
            return try httpFetchPrepare(args)
        case "plugin:http|fetch_send":
            return try await httpFetchSend(args)
        case "plugin:http|fetch_read_body":
            return try httpFetchReadBody(args)
        case "plugin:http|fetch_cancel":
            httpFetchCancel(args)
            return nil
        case "plugin:http|fetch_cancel_body":
            httpFetchCancelBody(args)
            return nil

        case "plugin:fs|exists":
            let path = try grantedPath(args)
            return FileManager.default.fileExists(atPath: path.path)
        case "plugin:fs|read_dir":
            return try await readDir(args)
        case "plugin:fs|read_file":
            return try await readFile(args)
        #if CREDENTIAL_PILOT
        case "review_credentials":
            guard let paths = args["paths"] as? [String], !paths.isEmpty,
                  let parent = webView?.window else { return false }
            let urls = try paths.map { try grantedPath(["path": $0]) }
            return await CredentialSheet.present(urls, in: parent, sharing: true)
        #endif
        case "read_file_range":
            return try await readFileRange(args)

        case "vault_read":
            let path = try vaultPath(args["path"] as? String ?? "")
            let data = try await offMain { try Self.readVaultFileData(at: path) }
            guard let data else { return NSNull() }
            return ["__bytes": data.base64EncodedString()]
        case "vault_write":
            let path = try vaultPath(headers["x-vault-path"] ?? "")
            guard let bytes = decodeBytes(args) else {
                throw BridgeError.badArguments("vault_write needs bytes")
            }
            try await offMain { try self.writeVaultFile(path, bytes: bytes) }
            return nil
        case "vault_move":
            let from = try vaultPath(args["from"] as? String ?? "")
            let to = try vaultPath(args["to"] as? String ?? "")
            try await offMain {
                try FileManager.default.createDirectory(at: to.deletingLastPathComponent(), withIntermediateDirectories: true)
                if FileManager.default.fileExists(atPath: to.path) {
                    try FileManager.default.removeItem(at: to)
                }
                try FileManager.default.moveItem(at: from, to: to)
            }
            return nil
        case "vault_remove":
            let path = try vaultPath(args["path"] as? String ?? "")
            try await offMain {
                if FileManager.default.fileExists(atPath: path.path) {
                    try FileManager.default.removeItem(at: path)
                }
                // A resolved delete is not proof of deletion.
                if FileManager.default.fileExists(atPath: path.path) {
                    throw BridgeError.failed("the vault record survived the delete")
                }
            }
            return nil
        case "vault_list":
            return try await offMain { try self.listVault() }
        case "vault_log":
            let line = args["line"] as? String ?? ""
            try await offMain { try self.appendVaultLog(line) }
            return nil

        case "library_lock_inventory":
            func readSlot(_ slot: String) throws -> Data? {
                var query = Self.sharedQuery(slot)
                query[kSecAttrService as String] = "manorama.library-lock.v1"
                query[kSecReturnData as String] = true
                var result: CFTypeRef?
                switch SecItemCopyMatching(query as CFDictionary, &result) {
                case errSecSuccess:
                    guard let bytes = result as? Data else { throw BridgeError.failed("Secure storage unavailable") }
                    return bytes
                case errSecItemNotFound: return nil
                default: throw BridgeError.failed("Secure storage unavailable")
                }
            }
            switch try (readSlot("device-mac"), readSlot("active"), readSlot("pending")) {
            case (nil, nil, nil): return "absent"
            // A minted key with neither a record pointer nor a pending
            // transaction is the remnant of an enrollment that failed before
            // its intent write — a state enrollment itself accepts,
            // distinguished here from genuine corruption so the app can offer
            // setup rather than only repair. Byte-compatible with the Tauri
            // lane's inventory answer.
            case (_?, nil, nil): return "key-only"
            case let (key?, pointer?, nil):
                guard pointer.count == 137, let slot = String(data: pointer, encoding: .utf8),
                      slot.range(of: "^account-[0-9a-f]{64}-[0-9a-f]{64}$", options: .regularExpression) != nil,
                      let raw = try readSlot(slot) else { return "repair" }
                let (device, status) = keychainReadShared(Self.deviceIdAccount)
                if status == errSecItemNotFound { return "repair" }
                guard status == errSecSuccess, let device else { throw BridgeError.failed("Secure storage unavailable") }
                return LibraryRecord.valid(raw, key: key, device: device, slot: slot) ? "protected" : "repair"
            default: return "repair"
            }
        case "library_lock_material":
            do {
                if let material = try libraryLockMaterial(store: KeychainLibraryLockStore()) { return material }
                return NSNull()
            } catch { throw libraryLockBridgeError(error) }
        case "library_lock_enroll":
            do {
                let proof = try libraryLockEnrollmentProof(args)
                let outcome = try LibraryLockCore.enroll(
                    store: KeychainLibraryLockStore(), proof: proof, now: libraryLockNow())
                return ["slot": outcome.slot]
            } catch { throw libraryLockBridgeError(error) }
        case "library_lock_attempt":
            do {
                guard let expectedSlot = args["expectedSlot"] as? String,
                      let encoded = args["candidate"] as? String,
                      let candidateData = Data(base64Encoded: encoded),
                      candidateData.count == 32,
                      candidateData.base64EncodedString() == encoded
                else { throw LibraryLockError.invalid }
                let outcome = try LibraryLockCore.transition(
                    store: KeychainLibraryLockStore(), expectedSlot: expectedSlot,
                    change: .attempt(candidate: [UInt8](candidateData), purpose: .library), now: libraryLockNow())
                return ["slot": outcome.slot, "accepted": outcome.accepted]
            } catch { throw libraryLockBridgeError(error) }
        case "library_lock_verify_password":
            do {
                guard let expectedSlot = args["expectedSlot"] as? String,
                      let encoded = args["candidate"] as? String,
                      let candidateData = Data(base64Encoded: encoded),
                      candidateData.count == 32,
                      candidateData.base64EncodedString() == encoded
                else { throw LibraryLockError.invalid }
                let outcome = try LibraryLockCore.transition(
                    store: KeychainLibraryLockStore(), expectedSlot: expectedSlot,
                    change: .attempt(candidate: [UInt8](candidateData), purpose: .hidden), now: libraryLockNow())
                return ["slot": outcome.slot, "accepted": outcome.accepted]
            } catch { throw libraryLockBridgeError(error) }
        case "library_lock_rebind":
            do {
                guard let expectedSlot = args["expectedSlot"] as? String else { throw LibraryLockError.invalid }
                let session = try libraryLockSession(args["session"], label: "session")
                let outcome = try LibraryLockCore.transition(
                    store: KeychainLibraryLockStore(), expectedSlot: expectedSlot,
                    change: .rebind(session: session), now: libraryLockNow())
                return ["slot": outcome.slot, "accepted": outcome.accepted]
            } catch { throw libraryLockBridgeError(error) }
        case "library_lock_reactivate":
            do {
                guard let expectedSlot = args["expectedSlot"] as? String else { throw LibraryLockError.invalid }
                let session = try libraryLockSession(args["session"], label: "session")
                let outcome = try LibraryLockCore.transition(
                    store: KeychainLibraryLockStore(), expectedSlot: expectedSlot,
                    change: .reactivate(session: session), now: libraryLockNow())
                return ["slot": outcome.slot, "accepted": outcome.accepted]
            } catch { throw libraryLockBridgeError(error) }
        case "library_lock_rotate_password":
            do {
                guard let expectedSlot = args["expectedSlot"] as? String else { throw LibraryLockError.invalid }
                let rotation = try libraryLockRotation(args["rotation"])
                let outcome = try LibraryLockCore.transition(
                    store: KeychainLibraryLockStore(), expectedSlot: expectedSlot,
                    change: .rotate(rotation: rotation), now: libraryLockNow())
                return ["slot": outcome.slot, "accepted": outcome.accepted]
            } catch { throw libraryLockBridgeError(error) }
        case "library_lock_refresh":
            do {
                guard let expectedSlot = args["expectedSlot"] as? String else { throw LibraryLockError.invalid }
                let refresh = try libraryLockRefresh(args["refresh"])
                let outcome = try LibraryLockCore.transition(
                    store: KeychainLibraryLockStore(), expectedSlot: expectedSlot,
                    change: .refresh(refresh: refresh), now: libraryLockNow())
                return ["slot": outcome.slot, "accepted": outcome.accepted]
            } catch { throw libraryLockBridgeError(error) }
        case "library_lock_block":
            do {
                guard let expectedSlot = args["expectedSlot"] as? String,
                      let idHash = args["idHash"] as? String,
                      idHash.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil
                else { throw LibraryLockError.invalid }
                let outcome = try LibraryLockCore.transition(
                    store: KeychainLibraryLockStore(), expectedSlot: expectedSlot,
                    change: .block(idHash: idHash), now: libraryLockNow())
                return ["slot": outcome.slot, "accepted": outcome.accepted]
            } catch { throw libraryLockBridgeError(error) }
        case "library_lock_reset_password":
            do {
                guard let expectedSlot = args["expectedSlot"] as? String else { throw LibraryLockError.invalid }
                let reset = try libraryLockReset(args["reset"])
                let outcome = try LibraryLockCore.transition(
                    store: KeychainLibraryLockStore(), expectedSlot: expectedSlot,
                    change: .reset(reset: reset), now: libraryLockNow())
                return ["slot": outcome.slot, "accepted": outcome.accepted]
            } catch { throw libraryLockBridgeError(error) }
        case "library_lock_revoke":
            do {
                guard let expectedSlot = args["expectedSlot"] as? String else { throw LibraryLockError.invalid }
                let outcome = try LibraryLockCore.transition(
                    store: KeychainLibraryLockStore(), expectedSlot: expectedSlot,
                    change: .revoke, now: libraryLockNow())
                return ["slot": outcome.slot, "accepted": outcome.accepted]
            } catch { throw libraryLockBridgeError(error) }
        case "library_lock_recover":
            do {
                try LibraryLockCore.recoverPending(store: KeychainLibraryLockStore())
                return nil
            } catch { throw libraryLockBridgeError(error) }
        case "vault_migration_status":
            // Counts only — never names, never values. Isolated fixtures
            // and direct builds have no migration to report: the former by
            // isolation, the latter because the shared store the migration
            // copies into does not exist for them.
            guard !Self.isIsolatedConfig else {
                throw BridgeError.failed("keychain migration is unavailable in an isolated configuration")
            }
            return ["remaining": try VaultMigration.pending(ops: migrationOperations()).count]
        case "vault_migrate_next":
            // One item per explicit request — the Settings action loops
            // this command with a Stop affordance between steps, and the
            // first refusal ends the loop by throwing here.
            guard !Self.isIsolatedConfig else {
                throw BridgeError.failed("keychain migration is unavailable in an isolated configuration")
            }
            let migrated = try VaultMigration.migrateNext(ops: migrationOperations())
            return ["migrated": migrated, "remaining": try VaultMigration.pending(ops: migrationOperations()).count]
        case "vault_key_selftest":
            return libraryKeychainProbe()
        case "vault_key_get_strict":
            let name = args["name"] as? String ?? ""
            let (value, status) = keychainReadShared(name)
            if status == errSecItemNotFound {
                // Strict absence is only ever a verified answer: a pending
                // legacy copy means the key EXISTS, and reporting nil would
                // send the vault down a re-mint or missing-copy path that
                // strands the very bytes the key protects.
                if VaultMigration.eligible(name),
                   try legacyExistsNoninteractive(name) {
                    wantedLegacyKeys.insert(name)
                    throw BridgeError.failed("An older saved copy needs keychain migration first — open Settings to migrate it")
                }
                return nil
            }
            guard status == errSecSuccess, let value else { throw BridgeError.failed("Secure storage unavailable") }
            return value
        case "vault_key_get":
            return try keychainGet(args["name"] as? String ?? "")
        case "vault_key_set":
            guard let name = args["name"] as? String, let value = args["value"] as? String else {
                throw BridgeError.badArguments("vault_key_set needs a name and a value")
            }
            try keychainSet(name, value)
            return nil
        case "vault_key_remove":
            try keychainRemove(args["name"] as? String ?? "")
            return nil

        default:
            throw BridgeError.failed("the native shell does not implement \(cmd)")
        }
    }

    // MARK: - Native HTTP transport (`plugin:http|*`)

    private func httpFetchPrepare(_ args: [String: Any]) throws -> Int {
        guard let config = args["clientConfig"] as? [String: Any],
              let rawURL = config["url"] as? String,
              let url = NativeCapabilities.isAllowedHttpURL(rawURL) else {
            throw BridgeError.failed("URL is not allowed by http capability scope")
        }
        var request = URLRequest(url: url)
        request.httpMethod = (config["method"] as? String) ?? "GET"
        if let timeoutMs = config["connectTimeout"] as? Double, timeoutMs > 0 {
            request.timeoutInterval = timeoutMs / 1000.0
        }
        if let headers = config["headers"] as? [[Any]] {
            for pair in headers where pair.count >= 2 {
                if let name = pair[0] as? String, let value = pair[1] as? String {
                    request.setValue(value, forHTTPHeaderField: name)
                }
            }
        }
        if let bodyBytes = config["data"] as? [Int] {
            request.httpBody = Data(bodyBytes.map { UInt8(truncatingIfNeeded: $0) })
        } else if let bodyBytes = config["data"] as? [UInt8] {
            request.httpBody = Data(bodyBytes)
        } else if let encoded = (config["data"] as? [String: Any])?["__bytes"] as? String,
                  let decoded = Data(base64Encoded: encoded) {
            request.httpBody = decoded
        }
        let allowRedirects = (config["maxRedirections"] as? Int) != 0
        let rid = nextHttpRid
        nextHttpRid += 1
        pendingHttpRequests[rid] = PendingHttpRequest(request: request, allowRedirects: allowRedirects)
        return rid
    }

    private func httpFetchSend(_ args: [String: Any]) async throws -> [String: Any] {
        guard let rid = args["rid"] as? Int,
              let pending = pendingHttpRequests.removeValue(forKey: rid) else {
            throw BridgeError.badArguments("Invalid http request rid")
        }
        let refuser = pending.allowRedirects ? nil : redirectRefuser
        let task = Task<(Data, URLResponse), Error> {
            try await URLSession.shared.data(for: pending.request, delegate: refuser)
        }
        inflightHttpTasks[rid] = task
        defer { inflightHttpTasks.removeValue(forKey: rid) }

        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await task.value
        } catch {
            Trace.log("plugin:http|fetch_send \(pending.request.url?.host ?? "?") — \(error.localizedDescription)")
            throw error
        }
        guard let http = response as? HTTPURLResponse else {
            throw BridgeError.failed("Invalid HTTP response")
        }
        var headerPairs: [[String]] = []
        for (key, value) in http.allHeaderFields {
            if let k = key as? String, let v = value as? String {
                headerPairs.append([k, v])
            }
        }
        let responseRid = nextHttpRid
        nextHttpRid += 1
        storedHttpResponses[responseRid] = StoredHttpResponse(data: data, offset: 0)
        return [
            "status": http.statusCode,
            "statusText": HTTPURLResponse.localizedString(forStatusCode: http.statusCode),
            "url": (http.url ?? pending.request.url!).absoluteString,
            "headers": headerPairs,
            "rid": responseRid,
        ]
    }

    private func httpFetchReadBody(_ args: [String: Any]) throws -> [String: Any] {
        guard let rid = args["rid"] as? Int,
              var stored = storedHttpResponses[rid] else {
            // Already closed or empty: return EOF marker [1].
            return ["__bytes": Data([1]).base64EncodedString()]
        }
        if stored.offset >= stored.data.count {
            storedHttpResponses.removeValue(forKey: rid)
            return ["__bytes": Data([1]).base64EncodedString()]
        }
        let end = min(stored.offset + Self.httpChunkBytes, stored.data.count)
        var chunk = Data(stored.data[stored.offset..<end])
        chunk.append(0) // Trailing 0 indicates a data chunk in @tauri-apps/plugin-http
        stored.offset = end
        storedHttpResponses[rid] = stored
        return ["__bytes": chunk.base64EncodedString()]
    }

    private func httpFetchCancel(_ args: [String: Any]) {
        guard let rid = args["rid"] as? Int else { return }
        pendingHttpRequests.removeValue(forKey: rid)
        inflightHttpTasks.removeValue(forKey: rid)?.cancel()
    }

    private func httpFetchCancelBody(_ args: [String: Any]) {
        guard let rid = args["rid"] as? Int else { return }
        storedHttpResponses.removeValue(forKey: rid)
    }

    // MARK: - Private documents & atomic 0600 writer

    /// Atomic write at mode 0600 — shared by private files and `roots.json`,
    /// matching `write_0600` in `src-tauri/src/private_store.rs`.
    nonisolated static func write0600(to url: URL, data: Data) throws {
        let dir = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let tmp = dir.appendingPathComponent(".\(url.lastPathComponent).tmp")
        try data.write(to: tmp, options: [.atomic])
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmp.path)
        if FileManager.default.fileExists(atPath: url.path) {
            _ = try FileManager.default.replaceItemAt(url, withItemAt: tmp)
        } else {
            try FileManager.default.moveItem(at: tmp, to: url)
        }
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    private func privateName(_ args: [String: Any]) throws -> String {
        guard let name = args["name"] as? String, Self.privateFiles.contains(name) else {
            throw BridgeError.failed("unknown private file")
        }
        return name
    }

    private func readPrivateFile(_ name: String) throws -> String? {
        let url = configDir.appendingPathComponent(name)
        do { return try String(contentsOf: url, encoding: .utf8) }
        catch CocoaError.fileReadNoSuchFile { return nil }
    }

    private func writePrivateFile(_ name: String, contents: String) throws {
        if name == "offline-library.json" {
            guard OfflineSnapshotValidator.valid(contents) else {
                throw BridgeError.failed("Invalid Library snapshot envelope")
            }
        }
        if name == "catalogue.json" {
            for root in try catalogueRoots(contents) {
                try requireGalleryRoot(root)
            }
        }
        let url = configDir.appendingPathComponent(name)
        try Self.write0600(to: url, data: Data(contents.utf8))
    }

    private func catalogueRoots(_ contents: String) throws -> [URL] {
        let catalogue = try JSONSerialization.jsonObject(with: Data(contents.utf8)) as? [String: Any]
        let galleries = catalogue?["galleries"] as? [[String: Any]] ?? []
        return galleries.compactMap { gallery in
            // A scan-referenced record owns no folder: its rootPath is a
            // creation-time hint — the dump itself, since the photographs
            // live there — never a filesystem root the guard could collide
            // with. Counting it would reject every catalogue write carrying
            // a linked gallery.
            if (gallery["reference"] as? [String: Any])?["kind"] as? String == "event-scan" { return nil }
            return (gallery["rootPath"] as? String).map { URL(fileURLWithPath: $0) }
        }
    }

    private func requireGalleryRoot(_ url: URL) throws {
        let wanted = url.resolvingExistingSymlinksInPath().standardizedFileURL.path
        for entry in folderStore.entries where entry.isRawDump {
            guard let dump = folderStore.resolve(entry) else { continue }
            if wanted == dump.resolvingExistingSymlinksInPath().standardizedFileURL.path {
                throw BridgeError.failed("that folder is the camera-roll dump; remove it before adding it as a gallery")
            }
        }
    }

    private func requireRawDumpRoot(_ url: URL) throws {
        guard let contents = try readPrivateFile("catalogue.json") else { return }
        let wanted = url.resolvingExistingSymlinksInPath().path
        if try catalogueRoots(contents).contains(where: { $0.resolvingExistingSymlinksInPath().path == wanted }) {
            throw BridgeError.failed("that folder is a gallery root; remove the gallery before declaring it as the camera-roll dump")
        }
    }

    private func deletePrivateFile(_ name: String) throws {
        let url = configDir.appendingPathComponent(name)
        if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }

    // MARK: - Folder grants

    /// Ask the user for a folder and remember the grant.
    @MainActor
    private func pickGalleryRoot() throws -> String? {
        // A test hook: `--seed-folder <path>` answers the picker with that
        // path instead of showing a panel, so the app's own add flow can be
        // exercised end to end without a human at the file dialog. The grant
        // is still made the same way — the path is recorded and bookmarked
        // exactly as a picked folder is.
        if let seeded = seededPickPath {
            seededPickPath = nil
            let url = URL(fileURLWithPath: seeded)
            try requireGalleryRoot(url)
            guard folderStore.add(folder: url) != nil else {
                throw BridgeError.failed("that folder could not be remembered for access")
            }
            recordGalleryRoot(url.path)
            return url.path
        }
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "Add"
        panel.message = "Choose a folder of photographs to view in place."

        guard panel.runModal() == .OK, let url = panel.url else { return nil }
        try requireGalleryRoot(url)
        guard folderStore.add(folder: url) != nil else {
            throw BridgeError.failed("that folder could not be remembered for access")
        }
        // The path is the catalogue's record of what the user chose; the
        // grant itself is the bookmark, which only this binary can resolve.
        recordGalleryRoot(url.path)
        return url.path
    }

    /// Re-open the scopes for the roots the user has already chosen.
    ///
    /// Security scopes are runtime state and reset when the app restarts, so
    /// every launch has to take them again. The renderer cannot forge an
    /// entry here: the list comes from the picker-approved roots, never from
    /// the page. If a root in `roots.json` was picked in the Tauri shell and
    /// does not yet have a bookmark in `FolderStore`, backfill one while the
    /// directory is reachable on disk.
    func registerSavedGalleryRoots() throws {
        let roots = savedGalleryRoots()
        for root in roots {
            if folderStore.grantIfKnown(root) == nil {
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(atPath: root, isDirectory: &isDir), isDir.boolValue {
                    if let entry = folderStore.add(folder: URL(fileURLWithPath: root)) {
                        _ = folderStore.startAccess(entry)
                    }
                }
            }
        }
        // Only live, bookmark-resolved roots enter `grantedRoots` — a vanished
        // or unmounted directory in `roots.json` does not grant access.
        rebuildGrantedRoots()
        onRootsChanged?()
    }

    // MARK: - Drag-and-drop folder grants

    /// The granted set is the store's bookmarks plus any pending drop
    /// scopes — one formula, so a call site cannot refresh the committed
    /// half and silently drop the pending one.
    func rebuildGrantedRoots() {
        grantedRoots.replace(folderStore.grantedRoots() + pendingDrops.map(\.scoped))
        syncRawDumpWatch()
    }

    /// A file drag is hovering the window — counts only, nothing scoped.
    func folderDragEnter(folders: Int, files: Int) {
        guard libraryOnline else { return }
        emitFolderEvent("manorama://folder-drag-enter", ["folders": folders, "files": files])
    }

    func folderDragLeave() {
        emitFolderEvent("manorama://folder-drag-leave", [:])
    }

    /// The drop itself: the previous uncommitted set goes first, then each
    /// directory is scoped pending — never bookmarked, so nothing here can
    /// become a durable grant by accident.
    func receiveDrop(urls: [URL], files: Int) {
        guard libraryOnline else { return }
        releaseAllPendingDrops()
        var kept: [PendingDrop] = []
        var seen = Set<String>()
        for url in urls {
            guard kept.count < Self.maxPendingDrops else { break }
            guard let pending = pendingDrop(for: url) else { continue }
            let key = pending.scoped.resolvingExistingSymlinksInPath().standardizedFileURL.path
            guard !seen.contains(key) else {
                release(pending)
                continue
            }
            seen.insert(key)
            kept.append(pending)
        }
        pendingDrops = kept
        pendingDropSeq += 1
        armPendingDropExpiry()
        rebuildGrantedRoots()
        emitFolderEvent("manorama://folders-dropped", [
            "paths": kept.map { $0.url.path },
            "files": files,
            "drop": pendingDropSeq,
        ])
    }

    /// `--seed-drop` replays the drop pipeline once the page is ready —
    /// every step except the AppKit drag callbacks is the real one.
    func receiveSeededDrop() {
        guard let paths = seededDropPaths, !paths.isEmpty else { return }
        // A seed racing the signed-out surface is not a discard: the paths
        // stay pending and dispatch when verification lands. Ordinary drops
        // keep their own locked-out guard inside receiveDrop — this only
        // governs the seed the launch arguments asked for.
        guard libraryOnline else { return }
        seededDropPaths = nil
        receiveDrop(urls: paths.map { URL(fileURLWithPath: $0) }, files: 0)
    }

    /// Scope one dragged URL for pending access, or nil when it is not a
    /// usable directory. A real drag answers `resourceValues` inside the
    /// drag promise; a seeded path may need its ephemeral bookmark before
    /// the sandbox lets us even look.
    private func pendingDrop(for url: URL) -> PendingDrop? {
        let usable = Self.droppedDirectoryStatus(url)
        if usable == false { return nil }
        if usable == true, url.startAccessingSecurityScopedResource() {
            return PendingDrop(url: url, scoped: url, started: true)
        }
        // Either the sandbox hid the metadata (a seeded path — no drag
        // promise) or the dragged URL refused a direct scope. An ephemeral
        // bookmark is the remaining way in; it lives in memory only and is
        // never written to folders.json, so the pending set still cannot
        // outlive its commit or discard.
        var bookmarkStale = false
        guard let bookmark = try? url.bookmarkData(options: [.withSecurityScope], includingResourceValuesForKeys: nil, relativeTo: nil),
              let scoped = try? URL(resolvingBookmarkData: bookmark, options: [.withSecurityScope], relativeTo: nil, bookmarkDataIsStale: &bookmarkStale),
              scoped.startAccessingSecurityScopedResource() else {
            // A dragged directory whose scope simply would not start still
            // gets a pending row — reads fail honestly as 'unreadable'.
            return usable == true ? PendingDrop(url: url, scoped: url, started: false) : nil
        }
        guard Self.droppedDirectoryStatus(scoped) == true else {
            scoped.stopAccessingSecurityScopedResource()
            return nil
        }
        return PendingDrop(url: url, scoped: scoped, started: true)
    }

    /// Whether a dragged URL is a usable drop directory — a real directory,
    /// not a package. Nil when the sandbox will not even answer metadata
    /// (a path with no drag promise and no scope yet).
    private static func droppedDirectoryStatus(_ url: URL) -> Bool? {
        guard let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isPackageKey]),
              let isDirectory = values.isDirectory else { return nil }
        return isDirectory && values.isPackage != true
    }

    /// The page's Add: each named path that is still pending becomes a
    /// real grant — the same `folderStore.add` + `recordGalleryRoot` a
    /// picked folder takes — and leaves the pending set. Paths are lookup
    /// keys only; anything not pending grants nothing.
    private func commitDroppedRoots(_ args: [String: Any]) throws -> [String] {
        guard let raw = args["paths"] as? [String] else {
            throw BridgeError.badArguments("commit_dropped_roots needs paths")
        }
        // The page echoes the drop's sequence — a commit for a replaced
        // drop must not spend the pending set its successor now owns.
        if let seq = args["drop"] as? Int, seq != pendingDropSeq {
            throw BridgeError.failed("the drop was replaced")
        }
        let wanted = Set(raw.map { URL(fileURLWithPath: $0).standardizedFileURL.path })
        for pending in pendingDrops where wanted.contains(pending.url.standardizedFileURL.path) {
            try requireGalleryRoot(pending.url)
        }
        var committed: [String] = []
        var remaining: [PendingDrop] = []
        for pending in pendingDrops {
            guard wanted.contains(pending.url.standardizedFileURL.path) else {
                remaining.append(pending)
                continue
            }
            guard let entry = folderStore.add(folder: pending.url) else {
                // Could not be bookmarked — leave it pending so the page's
                // discard or the expiry collects the scope.
                remaining.append(pending)
                continue
            }
            _ = folderStore.startAccess(entry)
            if pending.started { pending.scoped.stopAccessingSecurityScopedResource() }
            // The grant is durable now — the same recordGalleryRoot a
            // picked folder writes, roots.json included.
            recordGalleryRoot(pending.url.path)
            committed.append(pending.url.path)
        }
        pendingDrops = remaining
        armPendingDropExpiry()
        rebuildGrantedRoots()
        return committed
    }

    /// Release pending scopes — the named ones, or all of them when the
    /// page sends no `paths`. Roots already committed in FolderStore are
    /// never touched: only the pending set lives here.
    private func discardDroppedRoots(_ args: [String: Any]) throws {
        if let raw = args["paths"] as? [String] {
            let wanted = Set(raw.map { URL(fileURLWithPath: $0).standardizedFileURL.path })
            for pending in pendingDrops where wanted.contains(pending.url.standardizedFileURL.path) {
                release(pending)
            }
            pendingDrops.removeAll { wanted.contains($0.url.standardizedFileURL.path) }
        } else {
            releaseAllPendingDrops()
        }
        armPendingDropExpiry()
        rebuildGrantedRoots()
    }

    private func release(_ pending: PendingDrop) {
        if pending.started { pending.scoped.stopAccessingSecurityScopedResource() }
    }

    /// Stop every pending scope and empty the set — the shell's own
    /// cleanup for a replaced drop, a discard-all, and expiry.
    private func releaseAllPendingDrops() {
        for pending in pendingDrops { release(pending) }
        pendingDrops.removeAll()
        pendingDropExpiry?.cancel()
        pendingDropExpiry = nil
    }

    /// An abandoned sheet must not hold security scopes forever — the
    /// pending set expires on its own after ten minutes.
    private func armPendingDropExpiry() {
        pendingDropExpiry?.cancel()
        guard !pendingDrops.isEmpty else { pendingDropExpiry = nil; return }
        let work = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated { self?.expirePendingDrops() }
        }
        pendingDropExpiry = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.pendingDropTTL, execute: work)
    }

    private func expirePendingDrops() {
        Trace.log("pending drop scopes expired")
        releaseAllPendingDrops()
        rebuildGrantedRoots()
    }

    /// Folder-drag events reach the page through the same shell emitter
    /// deep links use, with one addition: a seeded drop can land before
    /// the page's listener mounts, so delivery retries until the page arms
    /// `__manoramaFolderDropArmed` (set by the drop subscription) or the
    /// retries run out.
    private func emitFolderEvent(_ event: String, _ payload: [String: Any]) {
        emitShellEvent(event, payload, armed: "window.__manoramaFolderDropArmed === true")
    }

    /// The shape every shell-originated event shares: hand the payload to
    /// the page's emitter, and retry twice a second until the page is ready
    /// for it or the retries run out.
    ///
    /// `armed` is the JS that says the page can take this event *now*. The
    /// drop events test the flag their own subscription sets, because a
    /// dropped folder that lands before the page is listening is a drop
    /// nobody ever sees. An event the page can always ask again about needs
    /// a weaker gate, and passes `true`.
    private func emitShellEvent(_ event: String, _ payload: [String: Any], armed: String) {
        guard let webView,
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        let script = """
        (function(){
          var payload = \(json);
          var deliver = function(){
            if (window.__manoramaShellEmit && \(armed)) {
              window.__manoramaShellEmit("\(event)", payload);
              return true;
            }
            return false;
          };
          if (deliver()) return;
          var tries = 0;
          var timer = setInterval(function(){ tries += 1; if (deliver() || tries > 40) clearInterval(timer); }, 250);
        })();
        """
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    // MARK: - Raw dump event clustering

    /// The event name the page subscribes to for "the dump changed".
    /// Emitted by the filesystem watcher; nothing else emits it.
    static let rawDumpChangedEvent = "manorama://raw-dump-changed"
    static let rawDumpProgressEvent = "manorama://raw-dump-progress"

    /*
     * The four commands the events page is built on.
     *
     * The grant reuses the gallery's own machinery — bookmark,
     * `roots.json`, `rebuildGrantedRoots` — so `LocalSchemeHandler` serves
     * an event's photographs with no changes and a dump is never a second
     * kind of access. The scan reuses the shell's own off-main helper,
     * because walking a camera backup is exactly the work a window must
     * not do. What is new is only the walk and its cache, and neither
     * leaves this machine: no path, timestamp, coordinate or thumbnail in
     * this section is ever handed to anything that could put it on a
     * network.
     */

    private func canonicalComponents(_ url: URL) -> [String] {
        url.standardizedFileURL.resolvingSymlinksInPath().standardizedFileURL.pathComponents
    }

    private func volumeUUID(for url: URL) -> String? {
        (try? url.resourceValues(forKeys: [.volumeUUIDStringKey]))?.volumeUUIDString
    }

    private func validateRawDumpCandidate(_ url: URL) throws {
        try requireRawDumpRoot(url)
        let candidate = canonicalComponents(url)
        for entry in folderStore.rawDumpEntries {
            guard let existing = folderStore.resolve(entry),
                  existing.standardizedFileURL != url.standardizedFileURL else { continue }
            let parts = canonicalComponents(existing)
            if parts == candidate {
                throw BridgeError.failed("that folder is already included in \(entry.name)")
            }
            if candidate.count > parts.count, candidate.starts(with: parts) {
                throw BridgeError.failed("that folder is already included in \(entry.name)")
            }
            if parts.count > candidate.count, parts.starts(with: candidate) {
                throw BridgeError.failed("that folder contains \(entry.name); remove it first")
            }
        }
    }

    /// Ask for another dump folder.
    ///
    /// Picking one already declared re-pins it; picking a new one adds it
    /// rather than replacing the roll. The count comes back with the grant
    /// because the page shows it in the same breath — "Found 41,902
    /// photographs" — and a page that had to scan to know what it had just
    /// picked would have to show a spinner in the middle of a picker's own
    /// confirmation.
    private func pickRawDumpRoot() async throws -> [String: Any]? {
        let picked: URL?
        if let seeded = seededRawDumpPickPath {
            // A test hook, answered once, exactly as `--seed-folder`
            // answers the gallery picker: the grant below is made the same
            // way a picked folder's is, so the flow under test is the real
            // one with the panel removed.
            seededRawDumpPickPath = nil
            picked = URL(fileURLWithPath: seeded)
        } else {
            let panel = NSOpenPanel()
            panel.canChooseFiles = false
            panel.canChooseDirectories = true
            panel.allowsMultipleSelection = false
            panel.prompt = "Choose"
            panel.message = "Choose a folder of photographs for Camera Roll. Manorama groups it into events on this Mac only: nothing is uploaded, and no photograph is copied or re-encoded."
            picked = panel.runModal() == .OK ? panel.url : nil
        }
        guard let url = picked else { return nil }
        try validateRawDumpCandidate(url)
        let pickedRoot: EventAssetSupport.VerifiedRoot
        do {
            pickedRoot = try EventAssetSupport.openRoot(url, expected: nil)
        } catch let error as EventAssetSupportError {
            throw eventAssetBridgeError(error)
        }
        guard let entry = folderStore.add(folder: url) else {
            throw BridgeError.failed("that folder could not be remembered for access")
        }
        let priorIdentity = entry.rawDumpRootIdentity
        guard let scopedURL = folderStore.startAccess(entry) else {
            throw BridgeError.failed("that folder could not be pinned as a Camera Roll folder")
        }
        let scopedRoot: EventAssetSupport.VerifiedRoot
        do {
            scopedRoot = try EventAssetSupport.openRoot(scopedURL, expected: pickedRoot.identity)
        } catch let error as EventAssetSupportError {
            throw eventAssetBridgeError(error)
        }
        guard folderStore.markRawDump(entry.id, identity: scopedRoot.identity, volume: volumeUUID(for: scopedURL)) else {
            throw BridgeError.failed("that folder could not be pinned as a Camera Roll folder")
        }
        // A re-picked folder answering to a different identity is a
        // different folder: rows cached under its namespace describe the
        // one that was, and reusing them would dress strangers in its ids.
        if let priorIdentity, priorIdentity != scopedRoot.identity,
           // A folder with a prior identity was marked before, and marking
           // is what assigns the namespace — so it is never nil here, and
           // guessing the bare one would prune another folder's rows.
           let namespace = entry.rawDumpNamespace {
            let known = Set(folderStore.rawDumpEntries.compactMap(\.rawDumpNamespace))
            try await offMain { try self.rawDumpStore.pruneNamespaces([namespace], known: known) }
        }
        bumpRawDumpConfiguration()
        // The path is the catalogue's record of what the user chose; the
        // grant itself is the bookmark, which only this binary can resolve.
        recordGalleryRoot(url.path)
        guard let source = try openRawDumpSource(entry.id) else {
            throw BridgeError.failed("that folder could not be opened as a Camera Roll folder")
        }
        // Enumerating a whole backup is filesystem work with a directory
        // walk's appetite, and it has no business on the main actor.
        let count: Int
        do {
            count = try await offMain { try FolderDumpScanner.countImages(root: source.root) }
            try confirmEventAssetRoot(source)
        } catch let error as EventAssetSupportError {
            throw eventAssetBridgeError(error)
        }
        syncRawDumpWatch()
        return RawDumpWire.pick(label: entry.name, itemCount: count, rootPath: url.path)
    }

    private func displayLocation(for entry: FolderStore.Entry) -> String {
        guard let url = folderStore.resolve(entry) else { return entry.name }
        // The folder's own path, not its parent: "Camera Roll — ~/Desktop"
        // reads as though Desktop itself were the dump, because the name
        // does not obviously complete the path. The owner misread it that
        // way on the first real add, so the row spells the folder out.
        let path = url.path
        let home = getpwuid(getuid()).pointee.pw_dir.map { String(cString: $0) } ?? NSHomeDirectory()
        if path == home { return "~" }
        if path.hasPrefix(home + "/") { return "~" + path.dropFirst(home.count) }
        return path
    }

    /// The cheap question: what is declared, switched on, reachable, and
    /// last learned.
    ///
    /// It never throws for "not configured" — that is a state the page has
    /// to render, not a failure — and it opens no photograph, so it is safe
    /// to call on every mount. Opening one bad folder never hides the
    /// others. The summary is memoised against the index file's size and
    /// date; the read that could take a frame is the one that decodes a
    /// multi-megabyte cache, and it happens once.
    private func rawDumpStatus() async -> [String: Any] {
        let declared = folderStore.rawDumpEntries
        guard !declared.isEmpty else {
            return RawDumpWire.status(RawDumpStatus(
                configured: false,
                label: nil,
                isAvailable: false,
                lastIndexedAt: nil,
                eventCount: 0,
                folders: []
            ))
        }
        // FolderStore is main-actor state: the count pass reads the
        // namespaces captured here, not the store itself, off the actor.
        let namespaces = Set(declared.compactMap(\.rawDumpNamespace))
        let counts = (try? await offMain { self.rawDumpStore.itemCountsByNamespace(knownNamespaces: namespaces) }) ?? [:]
        var folders: [RawDumpFolderStatus] = []
        var anyActive = false
        for entry in declared {
            var available = false
            var reselection = false
            var currentPath: String?
            if entry.rawDumpRootIdentity != nil {
                do {
                    if let source = try openRawDumpSource(entry.id) {
                        available = true
                        currentPath = source.root.url.path
                    }
                } catch let error as EventAssetSupportError {
                    if case .reselectionRequired = error { reselection = true }
                } catch {}
            } else {
                reselection = true
            }
            if available && entry.rawDumpSelected { anyActive = true }
            let namespace = entry.rawDumpNamespace ?? ""
            folders.append(RawDumpFolderStatus(
                id: entry.id.uuidString,
                label: entry.name,
                location: displayLocation(for: entry),
                selected: entry.rawDumpSelected,
                isAvailable: available,
                needsReselection: reselection,
                itemCount: counts[namespace] ?? 0,
                namespace: namespace,
                path: currentPath
            ))
        }
        let summary = try? await offMain { self.rawDumpSummary() }
        let label = declared.count == 1 ? declared[0].name : "\(declared.count) folders"
        return RawDumpWire.status(RawDumpStatus(
            configured: true,
            label: label,
            isAvailable: anyActive,
            lastIndexedAt: summary?.lastIndexedAt,
            eventCount: summary?.eventCount ?? 0,
            folders: folders
        ))
    }

    /// Group every active dump folder into one timeline.
    ///
    /// The identities that fingerprint the cache are resolved *before* the
    /// walk, on the main actor, in front of the user's Keychain: a denied
    /// keychain must fail the command plainly rather than write a cache
    /// under an identity the next launch cannot reproduce.
    private func scanRawDumpEvents(_ args: [String: Any]) async throws -> [String: Any] {
        let declared = folderStore.rawDumpEntries
        guard !declared.isEmpty else {
            throw BridgeError.failed("no raw dump folder is configured")
        }
        let active = try activeRawDumpSources()
        guard !active.sources.isEmpty else {
            throw BridgeError.failed("no Camera Roll folders are switched on and connected")
        }
        let deviceId = try stableDeviceId()
        guard let sourceEntry = folderStore.rawDumpAnchor ?? declared.first else {
            throw BridgeError.failed("no raw dump folder is configured")
        }
        let sourceId = sourceEntry.id.uuidString
        let label = declared.count == 1 ? declared[0].name : "\(declared.count) folders"
        let force = (args["force"] as? Bool) ?? false
        let revision = rawDumpRevision()
        let scanSources = active.sources.map {
            RawDumpScanSource(entryId: $0.entry.id, namespace: $0.namespace, root: $0.root, label: $0.entry.name)
        }
        let declaredNamespaces = active.declaredNamespaces
        let progressGate = ScanProgressGate()
        let outcome: RawDumpScanOutcome
        do {
            outcome = try await offMain {
                try self.rawDumpScan(
                    sources: scanSources,
                    declaredNamespaces: declaredNamespaces,
                    deviceId: deviceId,
                    sourceId: sourceId,
                    label: label,
                    force: force,
                    validate: {
                        // A clear, removal or retoggle during the walk must
                        // not hand the old configuration's members back as a
                        // finished scan.
                        if self.rawDumpRevision() != revision {
                            throw BridgeError.failed("Camera Roll folders changed during the scan")
                        }
                    },
                    onProgress: { done, total in
                        guard total > 0 else { return }
                        progressGate.emit(done: done, total: total) { done, total in
                            Task { @MainActor [self] in
                                self.emitRawDumpProgress(done: done, total: total)
                            }
                        }
                    },
                    shouldContinue: { self.rawDumpRevision() == revision }
                )
            }
            try confirmEventAssetSources(active)
        } catch let error as EventAssetSupportError {
            throw eventAssetBridgeError(error)
        }
        // A scan run without a pick — a relaunch, a folder re-mounted — is
        // the second chance the shell gets to notice it should be watching.
        syncRawDumpWatch()
        return RawDumpWire.scan(outcome)
    }

    private func rawDumpRevision() -> Int {
        rawDumpRevisionLock.lock()
        defer { rawDumpRevisionLock.unlock() }
        return rawDumpConfigurationRevision
    }

    private func bumpRawDumpConfiguration() {
        rawDumpRevisionLock.lock()
        rawDumpConfigurationRevision += 1
        rawDumpRevisionLock.unlock()
    }

    private func setRawDumpFolder(_ args: [String: Any]) throws {
        guard let raw = args["id"] as? String, let id = UUID(uuidString: raw),
              let selected = args["selected"] as? Bool else {
            throw BridgeError.badArguments("set_raw_dump_folder needs id and selected")
        }
        guard folderStore.rawDumpEntries.contains(where: { $0.id == id }) else {
            throw BridgeError.badArguments("set_raw_dump_folder id is not a declared Camera Roll folder")
        }
        folderStore.setRawDumpSelected(id, selected: selected)
        bumpRawDumpConfiguration()
        if !selected { eventAssetRegistry.revokeSource(id) }
        syncRawDumpWatch()
    }

    private func removeRawDumpFolder(_ args: [String: Any]) async throws {
        guard let raw = args["id"] as? String, let id = UUID(uuidString: raw) else {
            throw BridgeError.badArguments("remove_raw_dump_folder needs id")
        }
        guard let entry = folderStore.rawDumpEntries.first(where: { $0.id == id }) else {
            throw BridgeError.badArguments("remove_raw_dump_folder id is not a declared Camera Roll folder")
        }
        // The revision bump comes first: it is the signal that kills
        // in-flight scans, and those must die promptly rather than finish
        // ahead of the removal. A bump is a bare in-memory increment with
        // nothing to undo, so even when the prune below fails and the
        // removal never completes, the only cost is a scan that will
        // simply run again.
        bumpRawDumpConfiguration()
        // Prune before the declaration clears: a write that fails now
        // throws with the folder still declared, so the removal the owner
        // saw fail can simply be retried — the ordering is what keeps the
        // cleanup retryable rather than half-done.
        let namespace = entry.rawDumpNamespace ?? ""
        let remaining = folderStore.rawDumpEntries.filter { $0.id != entry.id }
        let known = Set(remaining.compactMap(\.rawDumpNamespace))
        try await offMain {
            if remaining.isEmpty {
                self.rawDumpStore.deleteIndex()
            } else {
                try self.rawDumpStore.pruneNamespaces([namespace], known: known)
            }
        }
        folderStore.clearRawDumpMark(id)
        eventAssetRegistry.revokeSource(id)
        syncRawDumpWatch()
    }

    /// Clearing every declaration retires the combined cache, not the folder grants.
    private func clearRawDumpRoot() async {
        let entries = folderStore.rawDumpEntries
        folderStore.clearRawDumpMark()
        bumpRawDumpConfiguration()
        for entry in entries { eventAssetRegistry.revokeSource(entry.id) }
        try? await offMain { self.rawDumpStore.deleteIndex() }
        // A folder picked while the deletion was off the actor is a live
        // declaration now — reconcile rather than blindly standing down.
        syncRawDumpWatch()
    }

    /// The store call, out of the main actor's way.
    nonisolated private func rawDumpScan(
        sources: [RawDumpScanSource],
        declaredNamespaces: Set<String>,
        deviceId: String,
        sourceId: String,
        label: String,
        force: Bool,
        validate: @escaping () throws -> Void,
        onProgress: ((Int, Int) -> Void)? = nil,
        shouldContinue: (() -> Bool)? = nil
    ) throws -> RawDumpScanOutcome {
        try rawDumpStore.scan(
            sources: sources,
            declaredNamespaces: declaredNamespaces,
            deviceId: deviceId,
            sourceId: sourceId,
            label: label,
            force: force,
            validate: validate,
            onProgress: onProgress,
            shouldContinue: shouldContinue
        )
    }

    private func openRawDumpSource(_ id: UUID) throws -> EventAssetSource? {
        guard let entry = folderStore.entries.first(where: { $0.id == id && $0.isRawDump }),
              let expected = entry.rawDumpRootIdentity else { return nil }
        guard let url = folderStore.startAccess(entry) else { return nil }
        rawDumpResolvedPaths[entry.id] = url.standardizedFileURL.path
        do {
            let root = try EventAssetSupport.openRoot(url, expected: expected)
            if entry.rawDumpVolume == nil, let volume = volumeUUID(for: url) {
                folderStore.repinRawDump(entry.id, identity: expected, volume: volume)
            }
            guard let current = folderStore.entries.first(where: { $0.id == entry.id }) else { return nil }
            return EventAssetSource(entry: current, root: root)
        } catch let error as EventAssetSupportError {
            guard case .reselectionRequired = error else { throw error }
            guard let currentIdentity = NativeFileIdentity(directoryAt: url.resolvingSymlinksInPath()),
                  currentIdentity.inode == expected.inode,
                  let volume = volumeUUID(for: url),
                  volume == entry.rawDumpVolume else { throw error }
            folderStore.repinRawDump(entry.id, identity: currentIdentity, volume: volume)
            let root = try EventAssetSupport.openRoot(url, expected: currentIdentity)
            guard let current = folderStore.entries.first(where: { $0.id == entry.id }) else { return nil }
            return EventAssetSource(entry: current, root: root)
        }
    }

    private func activeRawDumpSources() throws -> ActiveRawDumpSources {
        let declared = folderStore.rawDumpEntries
        let namespaces = Set(declared.compactMap(\.rawDumpNamespace))
        var sources: [EventAssetSource] = []
        for entry in declared where entry.rawDumpSelected {
            if let source = try? openRawDumpSource(entry.id) { sources.append(source) }
        }
        return ActiveRawDumpSources(sources: sources, declaredNamespaces: namespaces)
    }

    /// The status read, out of the main actor's way.
    nonisolated private func rawDumpSummary() -> RawDumpIndexSummary {
        rawDumpStore.summary()
    }

    /// Opaque capabilities for event originals. The renderer supplies scan
    /// ids, never paths; each URL retains a verified native member, leases
    /// are issued under the folder that owns each id, and the declarations
    /// and their bookmarks remain the source authority.
    private func getEventAssetImage(_ args: [String: Any]) async throws -> [String: Any] {
        let request: EventAssetSupport.Request
        do {
            request = try EventAssetSupport.Request.parse(
                args, imageExtensions: FolderDumpScanner.imageExtensions
            )
        } catch let error as EventAssetSupportError {
            throw eventAssetBridgeError(error)
        }
        let active = try activeRawDumpSources()
        var grouped: [UUID: (source: EventAssetSource, pairs: [(full: String, relative: String)])] = [:]
        var states: [String: EventAssetSupport.Item] = [:]
        for id in request.ids {
            guard let resolved = active.resolve(id) else {
                states[id] = EventAssetSupport.Item(id: id, url: nil, width: 0, height: 0, state: .missing)
                continue
            }
            grouped[resolved.source.entry.id, default: (resolved.source, [])].pairs.append((id, resolved.relativeID))
        }
        try? await offMain {
            for group in grouped.values {
                do {
                    let inner = EventAssetSupport.Request(
                        ids: group.pairs.map(\.relative),
                        purpose: request.purpose,
                        imageExtensions: request.imageExtensions
                    )
                    let found = try EventAssetSupport.items(
                        root: group.source.root,
                        request: inner,
                        pixelsAreLocal: FolderDumpScanner.pixelsAreLocal(at:),
                        registry: self.eventAssetRegistry,
                        sourceID: group.source.entry.id
                    )
                    for (pair, item) in zip(group.pairs, found) {
                        states[pair.full] = EventAssetSupport.Item(
                            id: pair.full,
                            url: item.url,
                            width: item.width,
                            height: item.height,
                            state: item.state
                        )
                    }
                } catch {
                    for pair in group.pairs {
                        states[pair.full] = EventAssetSupport.Item(id: pair.full, url: nil, width: 0, height: 0, state: .missing)
                    }
                }
            }
        }
        // A clear, removal or replacement during the reads must not hand
        // the old source's members back under the changed declaration. A
        // source that fails that check answers missing for its own ids;
        // the other folders' matches remain usable.
        for group in grouped.values {
            do {
                try confirmEventAssetRoot(group.source)
            } catch {
                for pair in group.pairs {
                    states[pair.full] = EventAssetSupport.Item(id: pair.full, url: nil, width: 0, height: 0, state: .missing)
                }
            }
        }
        return ["items": request.ids.compactMap { states[$0]?.wireValue }]
    }

    /// Reveal only a declared dump member. Placeholders are metadata and may
    /// be selected in Finder without opening their bytes.
    private func revealEventAsset(_ args: [String: Any]) async throws -> Any? {
        let id: String
        do {
            id = try EventAssetSupport.Request.parseRevealID(
                args, imageExtensions: FolderDumpScanner.imageExtensions
            )
        } catch let error as EventAssetSupportError {
            throw eventAssetBridgeError(error)
        }
        let active = try activeRawDumpSources()
        guard let resolved = active.resolve(id) else {
            throw BridgeError.failed("the photograph is in a Camera Roll folder that is not connected")
        }
        let member: EventAssetSupport.VerifiedMember
        do {
            member = try await offMain {
                try EventAssetSupport.reveal(
                    root: resolved.source.root,
                    id: resolved.relativeID,
                    imageExtensions: FolderDumpScanner.imageExtensions
                )
            }
        } catch let error as EventAssetSupportError {
            throw eventAssetBridgeError(error)
        }
        do {
            try EventAssetSupport.reveal(member, confirmSource: {
                try self.confirmEventAssetRoot(resolved.source)
            }, select: { path, parent in
                NSWorkspace.shared.selectFile(path, inFileViewerRootedAtPath: parent)
            })
        } catch let error as EventAssetSupportError {
            throw eventAssetBridgeError(error)
        }
        return nil
    }

    /// Copy picked originals byte-exact into a new gallery folder inside a
    /// destination parent the user granted through the folder picker. Every
    /// id is authorized against the scan index — the same boundary the
    /// lease path uses — and the parent path is only a lookup key: a path
    /// that matches no bookmark grants nothing.
    private func rotateEventAsset(_ args: [String: Any]) async throws -> [String: Any] {
        guard let id = args["id"] as? String,
              EventAssetSupport.validID(id, imageExtensions: FolderDumpScanner.imageExtensions) else {
            throw BridgeError.badArguments("rotate_event_asset needs a valid id")
        }
        // Rotation writes inside the raw dump — the only write that exists —
        // so the scan-index boundary holds exactly as it does for copies:
        // an id the scan does not know is not this shell's photograph to turn.
        guard rawDumpStore.containsIndexedItems([id]) else {
            throw BridgeError.failed("rotate_event_asset id is outside the scan index")
        }
        let active = try activeRawDumpSources()
        guard let resolved = active.resolve(id) else {
            throw BridgeError.failed("the photograph is in a Camera Roll folder that is not connected")
        }
        do {
            try await offMain {
                try EventAssetSupport.rotate(
                    root: resolved.source.root,
                    id: resolved.relativeID,
                    imageExtensions: FolderDumpScanner.imageExtensions
                )
            }
            try confirmEventAssetRoot(resolved.source)
        } catch let error as EventAssetSupportError {
            throw eventAssetBridgeError(error)
        }
        return ["rotated": true]
    }

    private func copyEventAssets(_ args: [String: Any]) async throws -> [String: Any] {
        guard let ids = args["ids"] as? [String], !ids.isEmpty, ids.count <= 5000,
              Set(ids).count == ids.count,
              ids.allSatisfy({ EventAssetSupport.validID($0, imageExtensions: FolderDumpScanner.imageExtensions) }) else {
            throw BridgeError.badArguments("copy_event_assets needs 1 to 5000 unique valid ids")
        }
        guard let parentPath = args["parentPath"] as? String, !parentPath.isEmpty else {
            throw BridgeError.badArguments("copy_event_assets needs parentPath")
        }
        guard let folderName = args["folderName"] as? String, !folderName.isEmpty,
              folderName.utf8.count <= 255, !folderName.contains("/"), !folderName.contains("\\"),
              folderName != ".", folderName != ".." else {
            throw BridgeError.badArguments("copy_event_assets needs a plain folderName")
        }
        guard rawDumpStore.containsIndexedItems(ids) else {
            throw BridgeError.failed("copy_event_assets id is outside the scan index")
        }
        let active = try activeRawDumpSources()
        guard ids.allSatisfy({ active.resolve($0) != nil }) else {
            throw BridgeError.failed("copy_event_assets id is in a Camera Roll folder that is not connected")
        }
        // Only the folders these ids came from answer for the copy: an
        // unrelated drive leaving mid-copy must not fail it.
        let usedSources = Set(ids.compactMap { active.resolve($0)?.source.entry.id })
        // The destination parent must be a root the user actually granted —
        // paths are lookup keys, bookmarks are grants.
        guard let parentURL = folderStore.grantIfKnown(parentPath) else {
            throw BridgeError.failed("the destination folder is not a granted library folder")
        }
        // Extraction leaves every haystack byte-for-byte untouched. A
        // destination at or inside a declared dump would make the copy itself
        // a source mutation and contaminate the next scan.
        let canonicalParent = parentURL.standardizedFileURL.resolvingSymlinksInPath().standardizedFileURL.path
        for entry in folderStore.rawDumpEntries {
            guard let url = folderStore.resolve(entry) else { continue }
            let canonicalDump = url.standardizedFileURL.resolvingSymlinksInPath().standardizedFileURL.path
            if canonicalParent == canonicalDump || canonicalParent.hasPrefix(canonicalDump + "/") {
                throw BridgeError.failed("the destination folder cannot be inside a Camera Roll folder")
            }
        }
        guard let first = active.sources.first else {
            throw BridgeError.failed("no Camera Roll folders are switched on and connected")
        }
        let outcome: EventAssetSupport.CopyOutcome
        do {
            outcome = try await offMain {
                try EventAssetSupport.copy(
                    root: first.root,
                    ids: ids,
                    imageExtensions: FolderDumpScanner.imageExtensions,
                    destinationParent: parentURL,
                    folderName: folderName,
                    authorizeMember: { fullID in
                        guard let resolved = active.resolve(fullID) else { throw EventAssetSupportError.missing }
                        return try EventAssetSupport.reveal(
                            root: resolved.source.root,
                            id: resolved.relativeID,
                            imageExtensions: FolderDumpScanner.imageExtensions
                        )
                    }
                )
            }
            do {
                for source in active.sources where usedSources.contains(source.entry.id) {
                    try confirmEventAssetRoot(source)
                }
            } catch {
                // The copy cannot be vouched for against a root that moved:
                // the gallery this operation owned leaves with the failure.
                try? FileManager.default.removeItem(atPath: outcome.rootPath)
                throw error
            }
        } catch let error as EventAssetSupportError {
            throw eventAssetBridgeError(error)
        }
        return [
            "rootPath": outcome.rootPath,
            "copied": outcome.copied,
            "failed": outcome.failed,
            "renamed": outcome.renamed,
        ]
    }

    private func confirmEventAssetRoot(_ source: EventAssetSource) throws {
        guard let current = folderStore.entries.first(where: { $0.id == source.entry.id && $0.isRawDump }),
              current.rawDumpSelected,
              current.rawDumpRootIdentity == source.root.identity,
              source.root.isStillCurrent() else {
            throw BridgeError.failed("A Camera Roll folder changed during asset read")
        }
    }

    private func confirmEventAssetSources(_ active: ActiveRawDumpSources) throws {
        for source in active.sources { try confirmEventAssetRoot(source) }
    }

    private func invalidateRawDump(_ sourceID: UUID) {
        eventAssetRegistry.revokeSource(sourceID)
        syncRawDumpWatch()
    }

    private func isRootReplacement(_ error: Error) -> Bool {
        guard let eventError = error as? EventAssetSupportError else { return false }
        if case .reselectionRequired = eventError { return true }
        return false
    }

    private func eventAssetBridgeError(_ error: EventAssetSupportError) -> BridgeError {
        switch error {
        case .badArguments(let why): return .badArguments(why)
        default: return .failed(error.localizedDescription)
        }
    }

    private func rawDumpEntry(_ entry: FolderStore.Entry, onVolume volumeURL: URL) -> Bool {
        let volumePath = volumeURL.standardizedFileURL.path
        if let url = folderStore.resolve(entry)?.standardizedFileURL {
            let path = url.path
            if path == volumePath || path.hasPrefix(volumePath + "/") {
                rawDumpResolvedPaths[entry.id] = path
                return true
            }
        }
        guard let path = rawDumpResolvedPaths[entry.id] else { return false }
        return path == volumePath || path.hasPrefix(volumePath + "/")
    }

    /// Bring the watch in line with what the store says, from the places the
    /// shell notices its folders changed: launch, a pick, a scan, a volume
    /// event, a toggle or a removal. Going through here rather than only
    /// through the dump's own commands means a folder that leaves the roll
    /// cannot leave a stream running against it behind.
    private func syncRawDumpWatch(excludingVolume volumeURL: URL? = nil) {
        // Signed out means no watcher at all — checked before anything
        // about the source, so neither a scan completion nor a roots sync
        // can restart a stream against the locked surface.
        guard libraryOnline else { rawDumpWatcher.stop(); return }
        let urls: [URL] = folderStore.rawDumpEntries.filter(\.rawDumpSelected).compactMap { entry in
            if let volumeURL, rawDumpEntry(entry, onVolume: volumeURL) { return nil }
            if !entry.isAvailable { return nil }
            guard let url = folderStore.resolve(entry)?.standardizedFileURL else { return nil }
            rawDumpResolvedPaths[entry.id] = url.path
            return url
        }
        guard !urls.isEmpty else { rawDumpWatcher.stop(); return }
        rawDumpWatcher.start(roots: urls) { [weak self] in
            MainActor.assumeIsolated {
                self?.rawDumpChanged(reason: "filesystem")
            }
        }
    }

    private func rawDumpVolumeNotification(_ notification: Notification) {
        let volumeURL = notification.userInfo?[NSWorkspace.volumeURLUserInfoKey] as? URL
        if notification.name == NSWorkspace.willUnmountNotification {
            guard let volumeURL else { return }
            for entry in folderStore.rawDumpEntries where rawDumpEntry(entry, onVolume: volumeURL) {
                eventAssetRegistry.revokeSource(entry.id)
                folderStore.stopAccess(entry.id)
            }
            syncRawDumpWatch(excludingVolume: volumeURL)
            return
        }
        rawDumpVolumesChanged(volumeURL: volumeURL, unmounting: notification.name == NSWorkspace.didUnmountNotification)
    }

    private func rawDumpVolumesChanged(volumeURL: URL?, unmounting: Bool) {
        let declared = folderStore.rawDumpEntries
        guard !declared.isEmpty else { return }
        let before = Dictionary(uniqueKeysWithValues: declared.map { ($0.id, $0.isAvailable) })
        folderStore.refreshAvailability()
        let current = folderStore.rawDumpEntries
        let availabilityChanged = current.contains { before[$0.id] != $0.isAvailable }
        let volumeEntries = volumeURL.map { url in current.filter { rawDumpEntry($0, onVolume: url) } } ?? []
        guard availabilityChanged || !volumeEntries.isEmpty else { return }
        if unmounting {
            for entry in volumeEntries {
                eventAssetRegistry.revokeSource(entry.id)
                folderStore.stopAccess(entry.id)
            }
        }
        syncRawDumpWatch(excludingVolume: unmounting ? volumeURL : nil)
        rawDumpChanged(reason: "volumes")
    }

    /// Scan progress is a transient progress report, not a filesystem-change
    /// nudge: only a page already listening for it receives the count.
    private func emitRawDumpProgress(done: Int, total: Int) {
        guard webView != nil else { return }
        guard pageListeners[Self.rawDumpProgressEvent, default: 0] > 0 else { return }
        emitShellEvent(Self.rawDumpProgressEvent, ["done": done, "total": total], armed: "true")
    }

    /// The watcher's nudge. It scans nothing and decides nothing: it says
    /// the folders are no longer necessarily what the cache describes, and
    /// the page chooses whether to refresh.
    ///
    /// The retry shape is the drop events', and what it waits for is not.
    /// An events page has no reason ever to set the drop flag, so a nudge
    /// gated on it would time out on exactly the page that needs it. This
    /// one waits for a listener under the event's own name, which the page's
    /// `listen` call reports.
    private func rawDumpChanged(reason: String = "filesystem") {
        guard webView != nil else { return }
        guard pageListeners[Self.rawDumpChangedEvent, default: 0] > 0 else {
            Trace.log("raw dump changed, page not subscribed — dropped")
            return
        }
        // The gate above is the readiness test, so the emitter is all that
        // is left to wait for.
        emitShellEvent(Self.rawDumpChangedEvent, ["reason": reason], armed: "true")
    }

    /// The first root the dump watch is armed on, kept for existing tests.
    ///
    /// Not used by the app: it exists so the boundary suite can prove a
    /// `clear_raw_dump_root` stopped watching, which is a promise this file
    /// makes and nothing else can check.
    var rawDumpWatchedRoot: String? {
        rawDumpWatcher.watchedRoot
    }

    var rawDumpWatchedRoots: [String] {
        rawDumpWatcher.watchedRoots
    }

    /// Pop the shared choice menu as a real Mac menu. The page speaks CSS
    /// pixels; the web view speaks points scaled by pageZoom × magnification.
    static func choiceMenuPoint(cssX x: Double, cssY y: Double, scale: CGFloat, boundsHeight: CGFloat, isFlipped: Bool) -> NSPoint {
        // WKWebView is flipped, so its y axis already runs top-down like the
        // DOM's; only an unflipped host would need the inversion.
        NSPoint(
            x: CGFloat(x) * scale,
            y: isFlipped ? CGFloat(y) * scale : boundsHeight - CGFloat(y) * scale
        )
    }

    private func showChoiceMenu(_ args: [String: Any]) async throws -> Int? {
        guard let rawItems = args["items"] as? [Any], (1...40).contains(rawItems.count),
              let x = args["x"] as? Double, x.isFinite,
              let y = args["y"] as? Double, y.isFinite else {
            throw BridgeError.badArguments("show_choice_menu needs items, x and y")
        }
        var labels: [String?] = []
        var selectable = 0
        for raw in rawItems {
            if raw is NSNull {
                labels.append(nil)
                continue
            }
            guard let label = raw as? String, label.count <= 200 else {
                throw BridgeError.badArguments("show_choice_menu items must be labels or separators")
            }
            labels.append(label)
            selectable += 1
        }
        guard selectable > 0 else {
            throw BridgeError.badArguments("show_choice_menu needs a selectable item")
        }
        guard let view = webView else { return nil }
        let scale = max(view.pageZoom * view.magnification, 0.01)
        let point = NativeBridge.choiceMenuPoint(
            cssX: x, cssY: y, scale: scale,
            boundsHeight: view.bounds.height, isFlipped: view.isFlipped
        )
        return await withCheckedContinuation { continuation in
            DispatchQueue.main.async { [weak self] in
                guard self != nil, let view = self?.webView, view.window != nil else {
                    continuation.resume(returning: nil)
                    return
                }
                let menu = NSMenu()
                menu.autoenablesItems = false
                let target = ChoiceMenuSelection()
                for (index, label) in labels.enumerated() {
                    if let label {
                        let item = NSMenuItem(title: label, action: #selector(ChoiceMenuSelection.choose(_:)), keyEquivalent: "")
                        item.target = target
                        item.tag = index
                        menu.addItem(item)
                    } else {
                        menu.addItem(.separator())
                    }
                }
                menu.popUp(positioning: nil, at: point, in: view)
                continuation.resume(returning: target.chosen)
            }
        }
    }

    /// Open a granted root in Finder ("Open folder" on a gallery card).
    ///
    /// The path must be a picker-granted root or inside one — the same
    /// boundary the media handler enforces — so the renderer can only ever
    /// reveal folders the user already granted. Finder does the display;
    /// the app reads nothing, so no security scope needs taking here.
    private func revealGalleryRoot(_ raw: String) throws {
        let wanted = URL(fileURLWithPath: raw).standardizedFileURL
        let inside = grantedRoots.all().contains { root in
            let base = root.standardizedFileURL.path
            let prefix = base.hasSuffix("/") ? base : base + "/"
            return wanted.path == base || wanted.path.hasPrefix(prefix)
        }
        guard inside else { throw BridgeError.failed("That folder is not a granted gallery root") }
        guard NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: wanted.path) else {
            throw BridgeError.failed("Finder could not open that folder")
        }
    }

    /// "Post to X": stage the prepared photographs where the OS can reach
    /// them, then open the X composer.
    ///
    /// X on the Mac is a website, not a sharing service — there is no
    /// activity sheet to hand files to. The photographs go on the
    /// pasteboard as file URLs and the composer opens in the browser; a
    /// paste attaches them to the post. They are staged in the temporary
    /// directory, are never a saved copy, and the previous post's staging
    /// is swept on every call — what is on the clipboard is always the
    /// latest set.
    private func sharePost(_ args: [String: Any]) throws -> Any? {
        guard let files = args["files"] as? [[String: Any]], !files.isEmpty else {
            throw BridgeError.badArguments("share_post needs files")
        }
        let text = args["text"] as? String ?? ""

        let temporary = FileManager.default.temporaryDirectory
        let folder = temporary.appendingPathComponent(
            "manorama-post-\(UUID().uuidString)", isDirectory: true
        )
        // The previous post's staging is removed only after the new files
        // are on the clipboard — the pasteboard keeps pointing at files
        // that exist if this call fails halfway.
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

            var urls: [URL] = []
            for file in files {
                guard let name = file["name"] as? String, !name.isEmpty, !name.contains("/"),
                      let data = file["data"] as? String,
                      let bytes = Data(base64Encoded: data) else {
                    throw BridgeError.badArguments("share_post files need name and data")
                }
                let url = folder.appendingPathComponent(name)
                try bytes.write(to: url)
                urls.append(url)
            }

            let pasteboard = NSPasteboard.general
            pasteboard.clearContents()
            guard pasteboard.writeObjects(urls as [NSURL]) else {
                throw BridgeError.failed("The photographs could not be put on the clipboard")
            }
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
        if let stale = try? FileManager.default.contentsOfDirectory(
            at: temporary, includingPropertiesForKeys: nil
        ) {
            for url in stale where url.lastPathComponent.hasPrefix("manorama-post-") && url != folder {
                try? FileManager.default.removeItem(at: url)
            }
        }
        var parts = URLComponents(string: "https://x.com/intent/post")!
        parts.queryItems = [URLQueryItem(name: "text", value: text)]
        guard let intent = parts.url, NSWorkspace.shared.open(intent) else {
            throw BridgeError.failed("The X composer could not be opened")
        }
        attemptPostPaste(into: intent)
        return "The photographs are on your clipboard — paste them into the post."
    }

    /// One-time guard for the Accessibility prompt — asked once ever, so a
    /// denial is a silent fall back to the manual paste, not a nag.
    private static let postPastePromptedKey = "post-to-x-ax-prompted"

    /// Best-effort automatic paste: an Accessibility-trusted app may press
    /// ⌘V in the browser for the owner. Trust is asked for exactly once;
    /// without it, or when the browser cannot be resolved, this returns and
    /// the draft's own first line teaches the paste by hand.
    private func attemptPostPaste(into intent: URL) {
        guard AXIsProcessTrusted() else {
            guard !UserDefaults.standard.bool(forKey: Self.postPastePromptedKey) else { return }
            UserDefaults.standard.set(true, forKey: Self.postPastePromptedKey)
            _ = AXIsProcessTrustedWithOptions(
                ["AXTrustedCheckOptionPrompt": true] as CFDictionary
            )
            return
        }
        guard let browser = NSWorkspace.shared.urlForApplication(toOpen: intent),
              let bundleID = Bundle(url: browser)?.bundleIdentifier else { return }
        Task { [weak self] in
            await self?.pasteWhenComposerReady(bundleID)
        }
    }

    /// There is no way to watch the composer's text field take focus — the
    /// intent page focuses it as the page hydrates. Holding until the
    /// browser owns the front, then a breath for the page, is the honest
    /// approximation; posting into a browser that lost the front would be
    /// worse than not posting at all.
    private func pasteWhenComposerReady(_ bundleID: String) async {
        let deadline = Date().addingTimeInterval(6)
        while NSWorkspace.shared.frontmostApplication?.bundleIdentifier != bundleID,
              Date() < deadline {
            try? await Task.sleep(nanoseconds: 150_000_000)
        }
        guard NSWorkspace.shared.frontmostApplication?.bundleIdentifier == bundleID else { return }
        try? await Task.sleep(nanoseconds: 2_500_000_000)
        guard NSWorkspace.shared.frontmostApplication?.bundleIdentifier == bundleID else { return }
        let source = CGEventSource(stateID: .hidSystemState)
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(kVK_ANSI_V), keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(kVK_ANSI_V), keyDown: false) else { return }
        down.flags = .maskCommand
        up.flags = .maskCommand
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
    }

    /// The picker-approved roots, as paths.
    ///
    /// Cached: the fs plugin asks about the roots for every path it is
    /// handed, and re-reading `roots.json` for each one is a cost the app
    /// does not need to pay. The cache is dropped when a root is recorded.
    func savedGalleryRoots() -> [String] {
        rootsLock.lock()
        defer { rootsLock.unlock() }
        if let cached = cachedRoots { return cached }
        let url = configDir.appendingPathComponent("roots.json")
        guard let data = try? Data(contentsOf: url),
              let roots = try? JSONSerialization.jsonObject(with: data) as? [String] else {
            cachedRoots = []
            return []
        }
        cachedRoots = roots
        return roots
    }

    /// Told when the granted roots change, so the shell can refresh what
    /// the media handler answers for.
    var onRootsChanged: (() -> Void)?

    /// Record a picker-approved root at mode 0600.
    func recordGalleryRoot(_ root: String) {
        var roots = savedGalleryRoots()
        if !roots.contains(root) {
            roots.append(root)
            if let data = try? JSONSerialization.data(withJSONObject: roots) {
                let url = configDir.appendingPathComponent("roots.json")
                try? Self.write0600(to: url, data: data)
            }
            rootsLock.lock()
            cachedRoots = roots
            rootsLock.unlock()
        }
        // The page scans the folder it has just picked, so the grant has to
        // be in place now — not when the shell's refresh lands.
        rebuildGrantedRoots()
        onRootsChanged?()
    }

    /// A path the renderer asked for, checked against the granted roots.
    ///
    /// The renderer may name a path, but never a path outside a root the
    /// user picked — the same rule the Tauri build's fs scopes enforce.
    private func grantedPath(_ args: [String: Any]) throws -> URL {
        guard let raw = args["path"] as? String else {
            throw BridgeError.badArguments("a path is required")
        }
        let url = URL(fileURLWithPath: raw).resolvingExistingSymlinksInPath()
        for root in grantedRoots.all() {
            let resolved = root.resolvingExistingSymlinksInPath()
            let rootParts = resolved.pathComponents
            let parts = url.pathComponents
            if parts.count >= rootParts.count, parts.starts(with: rootParts) { return url }
        }
        throw BridgeError.failed("that path is outside every folder you have granted")
    }

    /// Metadata-only proof for one committed local gallery root.
    ///
    /// The page's path is only a lookup key. It must be both durable picker
    /// provenance (`roots.json`) and a live granted root before the shell
    /// even opens it. The proof itself is descriptor-pinned device/inode
    /// metadata in committed scan order — never bytes, bookmarks, handles or
    /// descendants outside the approved directory.
    private func probeLocalGalleryRoot(_ args: [String: Any]) async throws -> [String: Any] {
        guard let raw = args["path"] as? String else {
            throw BridgeError.badArguments("probe_local_gallery_root needs a path")
        }
        guard let itemIds = args["itemIds"] as? [String] else {
            throw BridgeError.badArguments("probe_local_gallery_root needs itemIds")
        }
        let canonical = URL(fileURLWithPath: raw).resolvingExistingSymlinksInPath().standardizedFileURL.path
        try requireGalleryRoot(URL(fileURLWithPath: raw))
        let durable = savedGalleryRoots().contains {
            URL(fileURLWithPath: $0).resolvingExistingSymlinksInPath().standardizedFileURL.path == canonical
        }
        let live = grantedRoots.all().contains {
            $0.resolvingExistingSymlinksInPath().standardizedFileURL.path == canonical
        }
        guard durable && live else {
            throw BridgeError.failed("local gallery probe path is outside the granted roots")
        }
        return try await offMain {
            try LocalGalleryOwnershipProbe.probe(rootPath: raw, itemIds: itemIds)
        }
    }

    private func readDir(_ args: [String: Any]) async throws -> [[String: Any]] {
        let url = try grantedPath(args)
        // Directory enumeration plus a header probe per image is real I/O
        // — a large folder must not stall the window while it lists.
        return try await offMain {
            let entries = try FileManager.default.contentsOfDirectory(
                at: url,
                includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey],
                options: [.skipsHiddenFiles]
            )
            return entries.map { entry in
                let values = try? entry.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey])
                var record: [String: Any] = [
                    "name": entry.lastPathComponent,
                    "isDirectory": values?.isDirectory ?? false,
                    "isFile": values?.isRegularFile ?? false,
                    "isSymlink": values?.isSymbolicLink ?? false,
                ]
                if values?.isRegularFile == true, let dims = Self.imageDimensions(entry) {
                    record["width"] = dims.width
                    record["height"] = dims.height
                }
                return record
            }
        }
    }

    /// The extensions the renderer's scanner picks up — probing anything
    /// else is wasted ImageIO work on a directory listing.
    private static let imageExtensions = localGalleryImageExtensions

    /// Displayed pixel dims read from the file's header — ImageIO answers
    /// without decoding the image, so a directory listing stays cheap.
    /// Orientations 5–8 swap the pair, the same rule the web bundle's
    /// `displayedImageDimensions` applies, so the box a frame reserves
    /// matches what the browser draws.
    private static func imageDimensions(_ url: URL) -> (width: Int, height: Int)? {
        guard imageExtensions.contains(url.pathExtension.lowercased()),
              let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any],
              let width = (properties[kCGImagePropertyPixelWidth as String] as? NSNumber)?.intValue,
              let height = (properties[kCGImagePropertyPixelHeight as String] as? NSNumber)?.intValue,
              width > 0, height > 0
        else { return nil }
        let orientation = (properties[kCGImagePropertyOrientation as String] as? NSNumber)?.intValue ?? 1
        return orientation >= 5 ? (height, width) : (width, height)
    }

    private func readFile(_ args: [String: Any]) async throws -> [String: Any] {
        let url = try grantedPath(args)
        let data = try await offMain { try Data(contentsOf: url, options: [.mappedIfSafe]) }
        return ["__bytes": data.base64EncodedString()]
    }

    /// A bounded window of a granted file — the embedded-metadata probe asks
    /// for a few hundred KB at a time and must never pull whole photographs
    /// into the webview. Reading past EOF answers with whatever is left,
    /// possibly nothing.
    private static let maxRangeBytes = 4 * 1024 * 1024

    private func readFileRange(_ args: [String: Any]) async throws -> [String: Any] {
        let url = try grantedPath(args)
        guard let start = args["start"] as? Int, let length = args["length"] as? Int else {
            throw BridgeError.badArguments("read_file_range needs start and length")
        }
        guard start >= 0, length > 0, length <= Self.maxRangeBytes else {
            throw BridgeError.badArguments("read_file_range bounds are start >= 0 and 0 < length <= 4 MiB")
        }
        let data = try await offMain { () throws -> Data in
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            try handle.seek(toOffset: UInt64(start))
            // read(upToCount:) throws where the legacy readData(ofLength:)
            // raised an NSException — a mid-range I/O error must surface as
            // a thrown error, never as a crash. Nil is plain EOF: an empty
            // window, exactly what reading past the end answers.
            return try handle.read(upToCount: length) ?? Data()
        }
        return ["__bytes": data.base64EncodedString()]
    }

    // MARK: - The vault

    /// A vault path, checked against the vault root.
    ///
    /// The path arrives from the page, so it is never trusted: it must carry
    /// the vault's own prefix and must not climb out of the root.
    nonisolated private func vaultPath(_ logical: String) throws -> URL {
        let prefix = "\(Self.vaultDirName)/"
        guard logical.hasPrefix(prefix) else {
            throw BridgeError.failed("that is not a vault path")
        }
        let relative = String(logical.dropFirst(prefix.count))
        guard !relative.isEmpty, !relative.contains("\\") else {
            throw BridgeError.failed("that vault path escapes the vault")
        }
        let components = relative.split(separator: "/", omittingEmptySubsequences: false)
        guard !components.isEmpty,
              !components.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) else {
            throw BridgeError.failed("that vault path escapes the vault")
        }
        let root = vaultRoot.standardizedFileURL.resolvingSymlinksInPath()
        let candidate = vaultRoot.appendingPathComponent(relative)
            .standardizedFileURL.resolvingSymlinksInPath()
        let rootParts = root.pathComponents
        let parts = candidate.pathComponents
        guard parts.count >= rootParts.count, parts.starts(with: rootParts) else {
            throw BridgeError.failed("that vault path escapes the vault")
        }
        return candidate
    }

    /// `nil` is exactly absence, matching the Tauri lane's NotFound empty
    /// answer. Permission, IO and format failures remain errors so a damaged
    /// vault never masquerades as an empty one.
    nonisolated static func readVaultFileData(at url: URL) throws -> Data? {
        do { return try Data(contentsOf: url) }
        catch CocoaError.fileReadNoSuchFile { return nil }
    }

    nonisolated private func writeVaultFile(_ url: URL, bytes: Data) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try bytes.write(to: url, options: [.atomic])
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    /// Every file under the vault root, with its logical path and size.
    ///
    /// A missing root is an empty walk, not an error — a fresh vault reports
    /// zero files.
    nonisolated private func listVault() throws -> [[String: Any]] {
        var files: [[String: Any]] = []
        let root = vaultRoot
        guard FileManager.default.fileExists(atPath: root.path) else { return files }
        guard let enumerator = FileManager.default.enumerator(
            at: root,
            includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) else { return files }
        for case let url as URL in enumerator {
            let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            guard values?.isRegularFile == true else { continue }
            let relative = url.path.replacingOccurrences(of: root.path + "/", with: "")
            files.append([
                "path": "\(Self.vaultDirName)/\(relative)",
                "bytes": values?.fileSize ?? 0,
            ])
        }
        return files
    }

    /// Matches `vault_log` in `src-tauri/src/lib.rs`: removes any legacy
    /// `vault-debug.log` outside the vault root, rotates past 512 KB, and
    /// keeps mode `0600`.
    nonisolated func appendVaultLog(_ line: String) throws {
        let legacy = configDir.appendingPathComponent("vault-debug.log")
        if FileManager.default.fileExists(atPath: legacy.path) {
            try? FileManager.default.removeItem(at: legacy)
        }
        let target = vaultRoot.appendingPathComponent("vault-debug.log")
        try FileManager.default.createDirectory(at: vaultRoot, withIntermediateDirectories: true)
        let size = (try? FileManager.default.attributesOfItem(atPath: target.path)[.size] as? Int) ?? 0
        let oversized = size > Self.vaultLogMaxBytes
        let millis = Int64(Date().timeIntervalSince1970 * 1000)
        var text = ""
        if oversized {
            text += "\(millis) vault-debug.log rotated past \(Self.vaultLogMaxBytes) bytes\n"
        }
        text += "\(millis) \(line)\n"
        if !oversized, let handle = try? FileHandle(forWritingTo: target) {
            handle.seekToEndOfFile()
            handle.write(Data(text.utf8))
            try? handle.close()
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
        } else {
            try Self.write0600(to: target, data: Data(text.utf8))
        }
    }

    // MARK: - The Keychain

    /// The identity a synced row names. A random UUID minted once and kept
    /// in the shared Keychain — the same place vault keys live — so it
    /// survives the catalogue resets and reinstalls that were proven to
    /// orphan synced rows as mirrors that can never render. It is not a
    /// serial, MAC address or hardware UUID: the privacy rule `device_label`
    /// documents stays true.
    fileprivate nonisolated static let deviceIdAccount = "device-id"

    private func stableDeviceId() throws -> String {
        if let seededDeviceId, !seededDeviceId.isEmpty { return seededDeviceId }
        if let existing = try keychainGet(Self.deviceIdAccount) {
            guard !existing.isEmpty else { throw BridgeError.failed("Invalid device identity") }
            return existing
        }
        let minted = UUID().uuidString.lowercased()
        try keychainSet(Self.deviceIdAccount, minted)
        return minted
    }

    // No WebView command accepts a key, signs a payload, or returns the MAC key.
    // The typed canonical round trip also rejects duplicate and unknown fields.
    struct LibraryRecord: Codable {
        struct KDF: Codable {
            let alg, hash, normalization, salt: String
            let dkLen, iterations, version: UInt64
        }
        struct Body: Codable {
            var account, backend, device, digest, fingerprint, origin, state, verifier: String
            var exp, failedAttempts, highestIat, iat, nextAttemptAt, observedAt: UInt64
            var passwordGeneration, snapshotGeneration, trustedAt, version: UInt64
            var kdf: KDF
            /// Authenticated mutation-protection evidence: stable-id hashes
            /// denied from offline evidence, or the deny-all wildcard. Omitted
            /// entirely when absent — never an empty array.
            var blocked: [String]? = nil
        }
        let body: Body
        let tag: String

        /// Decode, canonically re-encode, verify the record-domain HMAC and
        /// check every field invariant — everything `valid` checks except
        /// the backend/device/slot binding, which the caller supplies.
        static func authenticatedBody(_ raw: Data, key: Data) -> Body? {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            guard key.count == 32, raw.count <= 2400,
                  let record = try? JSONDecoder().decode(Self.self, from: raw),
                  (try? encoder.encode(record)) == raw,
                  let tag = Data(base64Encoded: record.tag), tag.base64EncodedString() == record.tag,
                  let bytes = try? encoder.encode(record.body) else { return nil }
            var message = Data("manorama.library-lock.v1/record\0".utf8)
            message.append(bytes)
            guard HMAC<SHA256>.isValidAuthenticationCode(tag, authenticating: message, using: SymmetricKey(data: key))
            else { return nil }
            func binary(_ value: String, _ length: Int) -> Bool {
                guard let data = Data(base64Encoded: value) else { return false }
                return data.count == length && data.base64EncodedString() == value
            }
            let b = record.body
            let k = b.kdf
            let times = [b.exp, b.failedAttempts, b.nextAttemptAt, b.observedAt, b.passwordGeneration, b.snapshotGeneration]
            guard times.allSatisfy({ $0 <= 9_007_199_254_740_991 }),
                  b.version == 1, k.version == 1, k.alg == "PBKDF2", k.hash == "SHA-256",
                  k.iterations == 600000, k.dkLen == 32, k.normalization == "NFKC",
                  binary(k.salt, 16), binary(b.verifier, 32), binary(b.digest, 32), binary(b.fingerprint, 32),
                  !b.account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  !b.device.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  b.origin == "https://manorama.xyz", b.state == "active" || b.state == "revoked",
                  b.highestIat == b.iat, b.iat < b.exp,
                  // Legacy records carry the seven-day online window; current
                  // ones derive the thirty-day offline grant from trustedAt.
                  (b.exp <= b.iat + 604800 || b.exp == offlineGrantExpiry(b.trustedAt)),
                  b.iat <= b.trustedAt, b.trustedAt <= b.observedAt,
                  validBlockedList(b.blocked),
                  b.passwordGeneration > 0, b.snapshotGeneration > 0 else { return nil }
            return record.body
        }

        /// `authenticatedBody` plus the binding checks: this backend, this
        /// device and the slot the bytes actually hash to.
        static func authenticatedActive(_ raw: Data, key: Data, backend: String, device: String, slot: String) -> Body? {
            guard let body = authenticatedBody(raw, key: key),
                  body.backend == backend, body.device == device,
                  slotName(account: body.account, raw: raw) == slot else { return nil }
            return body
        }

        /// The content-addressed slot name: account hash + record hash.
        static func slotName(account: String, raw: Data) -> String {
            func hex(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
            return "account-" + hex(Data(account.utf8)) + "-" + hex(raw)
        }

        static func valid(_ raw: Data, key: Data, device: String, slot: String) -> Bool {
            guard let body = authenticatedBody(raw, key: key) else { return false }
            return body.backend == "macos-keychain" && body.device == device && !device.isEmpty
                && slot == slotName(account: body.account, raw: raw)
        }
    }

    // Do not use the legacy fallback or migration path for a lock probe.
    private func libraryKeychainProbe() -> [String: Any] {
        var query = Self.sharedQuery("probe-" + UUID().uuidString)
        query[kSecAttrService as String] = "manorama.library-lock.v1"
        var nonce = Data(count: 32)
        let random = nonce.withUnsafeMutableBytes { (bytes: UnsafeMutableRawBufferPointer) in
            SecRandomCopyBytes(kSecRandomDefault, 32, bytes.baseAddress!)
        }
        var success = false
        if random == errSecSuccess {
            var insert = query
            insert[kSecValueData as String] = nonce
            insert[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            let added = SecItemAdd(insert as CFDictionary, nil)
            var read = query
            read[kSecReturnData as String] = true
            var item: CFTypeRef?
            let status = SecItemCopyMatching(read as CFDictionary, &item)
            let deleted = SecItemDelete(query as CFDictionary)
            let absent = SecItemCopyMatching(read as CFDictionary, nil)
            success = added == errSecSuccess && status == errSecSuccess && (item as? Data) == nonce
                && deleted == errSecSuccess && absent == errSecItemNotFound
        }
        var result: [String: Any] = ["backend": "macos-keychain", "durable": success, "reason": NSNull()]
        if !success { result["reason"] = "Secure storage unavailable" }
        return result
    }

    /// The item identity every keychain operation against `name` shares.
    /// On its own it is also the *legacy* query — verbatim the shape
    /// pre-access-group builds ran against the file-based login keychain,
    /// where each item's ACL is bound to the creating binary's signature.
    /// Adding the data-protection + access-group keys turns it into the
    /// shared query (see `sharedQuery`).
    private func legacyQuery(_ name: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keychainService,
            kSecAttrAccount as String: name,
        ]
    }

    /// The shared-custody query: the data-protection keychain plus the
    /// team's shared access group, so every build signed by team 373K7W3LKU
    /// carrying the entitlement resolves the same item with no OS prompt.
    /// Static and nonisolated so the library-lock store adapter — which
    /// overrides only the service — builds the identical item identity.
    fileprivate nonisolated static func sharedQuery(_ name: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keychainService,
            kSecAttrAccount as String: name,
            kSecUseDataProtectionKeychain as String: true,
            kSecAttrAccessGroup as String: Self.keychainAccessGroup,
        ]
    }

    /// A read against the shared store that preserves its OSStatus, so a
    /// refusal is distinguishable from a confirmed absence.
    private func keychainReadShared(_ name: String) -> (value: String?, status: OSStatus) {
        var query = Self.sharedQuery(name)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data,
              let value = String(data: data, encoding: .utf8) else {
            return (nil, status)
        }
        return (value, status)
    }

    /// A read against the legacy file-based store only — verbatim the
    /// query the old builds ran, so items an older signature wrote are
    /// still found. A dismissed ACL prompt is not a missing key.
    private func keychainGetLegacy(_ name: String) throws -> String? {
        var query = legacyQuery(name)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data,
              let value = String(data: data, encoding: .utf8) else {
            throw BridgeError.failed("Secure storage unavailable")
        }
        return value
    }

    /// Read a vault key or the device id. The shared store is asked
    /// first; a *confirmed absence* — or a build that does not carry the
    /// access-group entitlement at all, where every shared query is
    /// refused — falls back to the legacy login keychain, where items
    /// written before the access group existed still live under an ACL
    /// bound to the old binary's signature. Any other refusal propagates:
    /// an operational failure is not a missing key, and answering from
    /// the wrong store would lie. A legacy hit is migrated on the spot —
    /// the one prompt that ACL forces on first read is the last the item
    /// ever shows, after which every team-signed build shares custody.
    private func keychainGet(_ name: String) throws -> String? {
        let (value, status) = keychainReadShared(name)
        if status == errSecSuccess, let value { return value }
        guard status == errSecItemNotFound || status == errSecMissingEntitlement else {
            throw BridgeError.failed("the keychain refused the read")
        }
        // A confirmed shared absence on a PROFILED build — the shared query
        // resolved, so the entitlement is present — ends the read for the
        // migration-eligible names. Their legacy copies belong to foreign
        // signatures whose per-item prompt is the explicit migration's
        // consent moment, never an ordinary launch's surprise. The read
        // reports absence only when the legacy store verifiably agrees;
        // a pending copy refuses actionably instead. Names outside the
        // filter — the device identity, the registry — keep the legacy
        // fallback exactly as before, and direct builds, whose shared
        // query is refused for want of the entitlement, keep it wholesale.
        if status == errSecItemNotFound, VaultMigration.eligible(name) {
            if try legacyExistsNoninteractive(name) {
                wantedLegacyKeys.insert(name)
                throw BridgeError.failed("An older saved copy needs keychain migration first — open Settings to migrate it")
            }
            return nil
        }
        guard let value = try keychainGetLegacy(name) else { return nil }
        // Migrate custody: the shared copy is written before the legacy
        // item is touched, so a failed write can never strand the key —
        // a write that fails simply retries on the next read.
        do {
            try keychainSet(name, value)
        } catch {
            Trace.log("keychain migration of \(name) deferred — the write was refused")
        }
        return value
    }

    /// Write into `store` (a query dict already carrying the access-group
    /// keys or not) — update-then-insert. The raw status comes back so a
    /// missing entitlement is distinguishable from an operational refusal.
    private func keychainWrite(_ query: [String: Any], _ value: String) -> OSStatus {
        let attributes: [String: Any] = [
            kSecValueData as String: Data(value.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var insert = query
            insert.merge(attributes) { current, _ in current }
            return SecItemAdd(insert as CFDictionary, nil)
        }
        return status
    }

    /// `keychainWrite` with user interaction forbidden: where a foreign
    /// signature's ACL would force a consent prompt the operation instead
    /// fails with `errSecInteractionNotAllowed`, which callers swallow as
    /// the best-effort miss it is. Routine writes must never prompt — the
    /// only consent moment is the explicit migration.
    private func keychainWriteNoninteractive(_ query: [String: Any], _ value: String) -> OSStatus {
        var silent = query
        silent[kSecUseAuthenticationContext as String] = Self.noninteractiveContext()
        let attributes: [String: Any] = [
            kSecValueData as String: Data(value.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        let status = SecItemUpdate(silent as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var insert = silent
            insert.merge(attributes) { current, _ in current }
            return SecItemAdd(insert as CFDictionary, nil)
        }
        return status
    }

    /// Metadata-only existence probe against the legacy store: attribute
    /// bytes are asked for — never secret bytes — and interaction is
    /// forbidden, so the answer never costs a prompt. Any refusal or
    /// interaction requirement is an error rather than a guess —
    /// uncertainty must never read as absence.
    private func legacyExistsNoninteractive(_ name: String) throws -> Bool {
        var query = legacyQuery(name)
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecReturnAttributes as String] = true
        query[kSecUseAuthenticationContext as String] = Self.noninteractiveContext()
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return false }
        if status == errSecSuccess { return true }
        throw BridgeError.failed("the keychain refused the read")
    }

    /// The production keychain operations behind the migration engine.
    /// Inventory is attribute-only and interaction-free; the one interactive
    /// piece — the legacy value read — runs only inside `migrateNext`, which
    /// only ever runs at the owner's explicit request.
    private func migrationOperations() -> VaultMigration.Operations {
        let stored = VaultMigration.storedScopes(in: vaultRoot)
        let wanted = wantedLegacyKeys
        return VaultMigration.Operations(
            legacyNames: {
                var query: [String: Any] = [
                    kSecClass as String: kSecClassGenericPassword,
                    kSecAttrService as String: Self.keychainService,
                    kSecReturnAttributes as String: true,
                    kSecMatchLimit as String: kSecMatchLimitAll,
                    kSecUseAuthenticationContext as String: Self.noninteractiveContext(),
                ]
                var item: CFTypeRef?
                let status = SecItemCopyMatching(query as CFDictionary, &item)
                if status == errSecItemNotFound { return [] }
                guard status == errSecSuccess, let rows = item as? [[String: Any]] else {
                    throw BridgeError.failed("the keychain refused the inventory")
                }
                var names: [String] = []
                for row in rows {
                    if let account = row[kSecAttrAccount as String] as? String { names.append(account) }
                }
                return names
            },
            sharedExists: { name in
                var query = Self.sharedQuery(name)
                query[kSecMatchLimit as String] = kSecMatchLimitOne
                query[kSecReturnAttributes as String] = true
                query[kSecUseAuthenticationContext as String] = Self.noninteractiveContext()
                var item: CFTypeRef?
                let status = SecItemCopyMatching(query as CFDictionary, &item)
                if status == errSecItemNotFound { return false }
                if status == errSecSuccess { return true }
                throw BridgeError.failed("the keychain refused the read")
            },
            readShared: { name in
                var query = Self.sharedQuery(name)
                query[kSecReturnData as String] = true
                query[kSecMatchLimit as String] = kSecMatchLimitOne
                query[kSecUseAuthenticationContext as String] = Self.noninteractiveContext()
                var item: CFTypeRef?
                let status = SecItemCopyMatching(query as CFDictionary, &item)
                if status == errSecItemNotFound { return nil }
                guard status == errSecSuccess, let data = item as? Data,
                      let value = String(data: data, encoding: .utf8) else {
                    throw BridgeError.failed("the keychain refused the read")
                }
                return value
            },
            readLegacyInteractive: { name in
                // The one prompt the owner consented to when they asked for
                // this migration step — no UI suppression here.
                let query = [
                    kSecClass as String: kSecClassGenericPassword,
                    kSecAttrService as String: Self.keychainService,
                    kSecAttrAccount as String: name,
                    kSecReturnData as String: true,
                    kSecMatchLimit as String: kSecMatchLimitOne,
                ] as [String: Any]
                var item: CFTypeRef?
                let status = SecItemCopyMatching(query as CFDictionary, &item)
                if status == errSecItemNotFound { return nil }
                // The owner's own Cancel is a decline, not a fault — the
                // migration loop stops as refused rather than failed, and
                // the distinction is exactly this status in so many words.
                if status == errSecUserCanceled {
                    throw BridgeError.failed("the owner declined the keychain prompt")
                }
                guard status == errSecSuccess, let data = item as? Data,
                      let value = String(data: data, encoding: .utf8) else {
                    throw BridgeError.failed("the legacy copy could not be read")
                }
                return value
            },
            addShared: { name, value in
                var insert = Self.sharedQuery(name)
                insert[kSecValueData as String] = Data(value.utf8)
                insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
                insert[kSecUseAuthenticationContext as String] = Self.noninteractiveContext()
                let status = SecItemAdd(insert as CFDictionary, nil)
                if status == errSecDuplicateItem { return false }
                guard status == errSecSuccess else {
                    throw BridgeError.failed("the shared keychain refused the write")
                }
                return true
            },
            protects: { name in
                guard let scope = VaultMigration.vaultScope(name), let stored else { return true }
                return stored.contains(scope) || wanted.contains(name)
            }
        )
    }

    /// The account sync key (manorama.vault-key.v1) currently follows the
    /// gallery keys' AfterFirstUnlock policy, not the Library lock's device-only
    /// policy. Any change must account for both the shared item and the legacy
    /// copy, including direct builds that rely on the legacy store alone.
    private func keychainSet(_ name: String, _ value: String) throws {
        let shared = keychainWrite(Self.sharedQuery(name), value)
        if shared == errSecSuccess {
            // Keep the file-based copy in sync rather than sweeping it:
            // the Tauri shell's keyring store reads the legacy keychain
            // only, so a delete would strand its custody of the same key.
            // Best-effort — the shared store is already authoritative,
            // and a denied legacy write costs the Tauri leg nothing the
            // old world did not already cost it. The write is the silent
            // kind: updating an item a foreign signature owns would force
            // a prompt, and items like that are the migration inventory's
            // own now — routine dual-writes never ask.
            _ = keychainWriteNoninteractive(legacyQuery(name), value)
            return
        }
        // Only a build without the access-group entitlement may fall back
        // to the file store. Any other refusal means the shared store
        // declined a query the entitlement says is valid — and reporting
        // success for a value the shared read on this same build will not
        // answer hides a real fault, so it propagates instead.
        guard shared == errSecMissingEntitlement else {
            throw BridgeError.failed("the shared keychain refused the write")
        }
        guard keychainWrite(legacyQuery(name), value) == errSecSuccess else {
            throw BridgeError.failed("the keychain refused the write")
        }
    }

    /// The legacy store's verbatim answer to a read probe — removal
    /// verification's status check, where a denied read must never
    /// collapse into "absent".
    private func keychainProbeLegacy(_ name: String) -> OSStatus {
        var query = legacyQuery(name)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        var item: CFTypeRef?
        return SecItemCopyMatching(query as CFDictionary, &item)
    }

    private func keychainRemove(_ name: String) throws {
        // Best-effort in the shared store — a missing-entitlement delete
        // answers the same miss an absent item would, and the throwing
        // probe below is what separates a refused read from a confirmed
        // absence.
        SecItemDelete(Self.sharedQuery(name) as CFDictionary)
        // The legacy delete's status matters: its per-item ACL can refuse,
        // and a refusal leaves the item behind. Anything but success or a
        // clean miss fails here rather than guessing at the verify.
        let legacyDelete = SecItemDelete(legacyQuery(name) as CFDictionary)
        guard legacyDelete == errSecSuccess || legacyDelete == errSecItemNotFound else {
            throw BridgeError.failed("the keychain refused the delete")
        }
        // A resolved delete is not proof of deletion — and the item is
        // only gone when NEITHER store still holds it. keychainGet is
        // deliberately not used here: its migration path would copy a
        // surviving legacy item straight back into the shared store. The
        // probes are the status-checking kind — the nil-on-denial readers
        // would call a refused read a removal. A missing entitlement is
        // the one refusal that skips verification: a build without the
        // group can neither delete nor read the shared store, and the
        // legacy verdict below is the only one it can give.
        switch keychainReadShared(name).status {
        case errSecSuccess:
            throw BridgeError.failed("the key survived the delete")
        case errSecItemNotFound, errSecMissingEntitlement:
            break
        default:
            throw BridgeError.failed("the keychain refused the read")
        }
        switch keychainProbeLegacy(name) {
        case errSecSuccess:
            throw BridgeError.failed("the key survived the delete")
        case errSecItemNotFound:
            break
        default:
            throw BridgeError.failed("the keychain refused the read")
        }
    }

    // MARK: - Bytes

    /// The bytes a command's arguments carried, if any.
    private func decodeBytes(_ args: [String: Any]) -> Data? {
        guard let encoded = args["__bytes"] as? String else { return nil }
        return Data(base64Encoded: encoded)
    }
}

// MARK: - Library lock transaction

/// Strict failures for the lock store — the Swift mirror of the Rust
/// `LockError`. No case carries record contents or key material.
/// The thirty-day offline grant, derived from the trusted native time of the
/// last successful online verification — never from the token's issuance.
fileprivate func offlineGrantExpiry(_ trustedAt: UInt64) -> UInt64 {
    let maxSafe: UInt64 = 9_007_199_254_740_991
    let (sum, overflow) = trustedAt.addingReportingOverflow(2_592_000)
    return overflow || sum > maxSafe ? maxSafe : sum
}

/// The authenticated block list shape: absent, the deny-all wildcard alone,
/// or one to twenty-four unique lowercase 32-hex-character stable-id hash
/// prefixes in strict ascending order.
fileprivate func validBlockedList(_ blocked: [String]?) -> Bool {
    guard let values = blocked else { return true }
    if values.count == 1 && values[0] == "*" { return true }
    if values.isEmpty || values.count > 24 { return false }
    var previous: String? = nil
    for value in values {
        let valid = value.count == 32 && value.allSatisfy { $0.isASCII && ($0.isNumber || ("a"..."f").contains($0)) }
        if !valid { return false }
        if let before = previous, !(before < value) { return false }
        previous = value
    }
    return true
}

enum LibraryLockError: Error, Equatable {
    case unavailable, absent, corrupt, stale, pending, invalid, repair, overflow
}

/// What one password verification may be used for. The verifier is shared
/// by design, but only a Library attempt may satisfy the expiring offline
/// grant; Hidden-gallery reauthentication remains valid after that grant
/// expires or is revoked and can never itself reactivate it.
enum LibraryLockAttemptPurpose {
    case library, hidden
}

/// A newly verified session binding. The existing authenticated record is
/// still the account binding; carrying the account here lets the native core
/// refuse cross-account proof rather than trusting the caller's comparison.
struct LibraryLockSessionRebinding {
    var account: String
    var fingerprint: String
    var iat: UInt64
    var exp: UInt64
}

/// Authenticated password rotation. The candidate proves possession of the
/// old verifier in the same atomic transition that installs the new KDF,
/// verifier and snapshot digest; a wrong candidate is an ordinary persistent
/// failure and rotates nothing.
struct LibraryLockPasswordRotation {
    var session: LibraryLockSessionRebinding
    var candidate: [UInt8]
    var kdf: LibraryLockEnrollmentKdf
    var verifier: String
    var digest: String
}

/// Password-confirmed refresh of the encrypted snapshot digest. The same
/// password verifier and KDF stay in place; only the snapshot generation,
/// digest, session binding and mutation-protection state move.
struct LibraryLockSnapshotRefresh {
    var session: LibraryLockSessionRebinding
    var candidate: [UInt8]
    var digest: String
}

/// Forgotten-password reset after fresh online proof for the same account.
/// The session binding is carried into the same transaction so the reset
/// cannot be replayed against an older issuance. The record's active or
/// revoked state is preserved exactly.
struct LibraryLockPasswordReset {
    var session: LibraryLockSessionRebinding
    var kdf: LibraryLockEnrollmentKdf
    var verifier: String
    var digest: String
}

/// The mutation a caller asks the record to undergo.
enum LibraryLockChange {
    /// A password-verification attempt; `candidate` is the derived 32-byte
    /// verifier candidate, compared in constant time and never persisted.
    case attempt(candidate: [UInt8], purpose: LibraryLockAttemptPurpose)
    /// Replace the session binding for the same account while the grant is
    /// active. This is the approved fresh-sign-in exception.
    case rebind(session: LibraryLockSessionRebinding)
    /// Explicitly re-enable offline access after revocation using a newly
    /// verified same-account session.
    case reactivate(session: LibraryLockSessionRebinding)
    /// Rotate password verifier and encrypted snapshot material while
    /// preserving the record's active/revoked state.
    case rotate(rotation: LibraryLockPasswordRotation)
    /// Reset a forgotten password after fresh online proof, preserving the
    /// record's active/revoked state.
    case reset(reset: LibraryLockPasswordReset)
    /// Replace rebuilt snapshot evidence after password confirmation while
    /// preserving the password verifier and KDF exactly.
    case refresh(refresh: LibraryLockSnapshotRefresh)
    /// Revoke the offline grant; commits even after expiry or clock
    /// rollback and preserves the verifier and failure counters.
    case revoke
    /// Add one stable-gallery-id hash to the authenticated mutation block
    /// list. The transition is additive only and preserves every other
    /// authenticated fact, including active/revoked state.
    case block(idHash: String)
}

/// The fixed v1 password-KDF parameters carried by enrollment proof
/// material. They are inputs only so the proof can be checked as presented;
/// enrollment accepts exactly the authenticated v1 parameters and never
/// treats them as configurable.
struct LibraryLockEnrollmentKdf {
    var alg: String
    var dkLen: UInt64
    var hash: String
    var iterations: UInt64
    var normalization: String
    var salt: String
    var version: UInt64
}

/// The validated proof material needed for the initial v1 record. This is
/// deliberately only account/proof data: backend, device, lifecycle state,
/// counters, generations and the trusted/observed timestamps are supplied by
/// native code, never by the caller. `iat` and `exp` are part of the proof;
/// the transaction's separate `now` becomes both native timestamps.
struct LibraryLockEnrollmentProof {
    var account: String
    var origin: String
    var fingerprint: String
    var iat: UInt64
    var exp: UInt64
    var kdf: LibraryLockEnrollmentKdf
    var verifier: String
    var digest: String
}

/// What a committed transition leaves behind — the content-addressed
/// revision the active pointer now names (the slot embeds the record
/// hash), plus the verifier result for an attempt, always true for a
/// committed revocation.
struct LibraryLockOutcome {
    let slot: String
    let accepted: Bool
}

/// What a committed enrollment leaves behind. There is no verifier result:
/// enrollment writes the initial record but does not authenticate a password
/// attempt.
struct LibraryLockEnrollmentOutcome {
    let slot: String
}

/// The serialized native storage boundary — the Swift mirror of the Rust
/// `LockStore`. Reads distinguish confirmed absence from refusal; writes
/// are durable on return; nothing mints, migrates or deletes credentials
/// outside the names it is given.
protocol LibraryLockStore {
    func macKey() throws -> Data
    /// Persist a minted 32-byte device MAC key in the native store. This is
    /// never a memory or file fallback; the transaction core reads the value
    /// back and refuses the enrollment unless the bytes round-trip exactly.
    func writeMacKey(_ key: Data) throws
    func deviceID() throws -> String
    var backend: String { get }
    func readSlot(_ slot: String) throws -> Data?
    func writeSlot(_ slot: String, bytes: Data) throws
    func deleteSlot(_ slot: String) throws
}

/// The transaction core — `enroll`, `transition` and `recoverPending` are
/// the exact logical API the Rust `library_transition` module implements,
/// serialized behind one lock so a pending intent is never observed
/// half-written. The pre-release pending schema deliberately moved to
/// version 2 to authenticate an enroll/update kind; nothing has shipped,
/// so there is no compatibility path for the older update-only bytes.
/// Nothing here is reachable from the renderer: mutation IPC waits for
/// the authorized lifecycle.
enum LibraryLockCore {
    private static let serial = NSLock()
    private static let pendingDomain = Data("manorama.library-lock.v1/pending\0".utf8)
    private static let recordDomain = Data("manorama.library-lock.v1/record\0".utf8)
    private static let maxSafe: UInt64 = 9_007_199_254_740_991
    private static let pendingMax = 1200
    private static let slotLength = 137

    private static func canonicalEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return encoder
    }

    private static func binary(_ value: String, _ length: Int) -> Bool {
        guard let data = Data(base64Encoded: value) else { return false }
        return data.count == length && data.base64EncodedString() == value
    }

    private static func validKdf(_ kdf: LibraryLockEnrollmentKdf) -> Bool {
        kdf.version == 1 && kdf.alg == "PBKDF2" && kdf.hash == "SHA-256"
            && kdf.normalization == "NFKC" && kdf.iterations == 600000
            && kdf.dkLen == 32 && binary(kdf.salt, 16)
    }

    private static func validatePasswordMaterial(
        _ kdf: LibraryLockEnrollmentKdf, verifier: String, digest: String
    ) throws {
        guard validKdf(kdf), binary(verifier, 32), binary(digest, 32)
        else { throw LibraryLockError.invalid }
    }

    private static func validateSession(_ session: LibraryLockSessionRebinding, now: UInt64) throws {
        guard session.iat <= maxSafe, session.exp <= maxSafe, now <= maxSafe else {
            throw LibraryLockError.overflow
        }
        guard !session.account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              binary(session.fingerprint, 32), session.iat < session.exp
        else { throw LibraryLockError.invalid }
        let (latestExp, overflowed) = session.iat.addingReportingOverflow(604800)
        guard !overflowed else { throw LibraryLockError.overflow }
        guard session.exp <= latestExp, now < session.exp, session.iat <= now else {
            throw LibraryLockError.invalid
        }
    }

    private static func applySession(
        _ body: inout NativeBridge.LibraryRecord.Body,
        _ session: LibraryLockSessionRebinding,
        now: UInt64
    ) {
        body.fingerprint = session.fingerprint
        body.iat = session.iat
        body.highestIat = session.iat
        body.trustedAt = now
        body.exp = offlineGrantExpiry(now)
        body.observedAt = now
    }

    private static func applyFailedAttempt(
        _ body: inout NativeBridge.LibraryRecord.Body,
        old: NativeBridge.LibraryRecord.Body,
        now: UInt64
    ) throws {
        let (count, overflow) = old.failedAttempts.addingReportingOverflow(1)
        guard !overflow, count <= maxSafe else { throw LibraryLockError.overflow }
        // min(2^count, 60) seconds, all in checked arithmetic.
        let delay: UInt64 = count >= 6 ? 60 : (UInt64(1) << count)
        let (next, overflowed) = now.addingReportingOverflow(delay)
        guard !overflowed, next <= maxSafe else { throw LibraryLockError.overflow }
        body.failedAttempts = count
        body.nextAttemptAt = next
    }

    private static func storedVerifier(_ body: NativeBridge.LibraryRecord.Body) throws -> Data {
        guard let verifier = Data(base64Encoded: body.verifier), verifier.count == 32
        else { throw LibraryLockError.corrupt }
        return verifier
    }

    private static func recordKdf(_ kdf: LibraryLockEnrollmentKdf) -> NativeBridge.LibraryRecord.KDF {
        NativeBridge.LibraryRecord.KDF(
            alg: kdf.alg,
            hash: kdf.hash,
            normalization: kdf.normalization,
            salt: kdf.salt,
            dkLen: kdf.dkLen,
            iterations: kdf.iterations,
            version: kdf.version
        )
    }

    private static func incrementGeneration(_ value: UInt64) throws -> UInt64 {
        let (next, overflow) = value.addingReportingOverflow(1)
        guard !overflow, next <= maxSafe else { throw LibraryLockError.overflow }
        return next
    }

    /// Strictly validate proof material before any write — including the
    /// possible device-key write — may occur. This mirrors the authenticated
    /// v1 record gate rather than broadening it: fixed KDF parameters,
    /// canonical fixed-length base64, the production origin and the one-week
    /// grant window.
    private static func validateEnrollment(_ proof: LibraryLockEnrollmentProof, now: UInt64) throws {
        try validatePasswordMaterial(proof.kdf, verifier: proof.verifier, digest: proof.digest)
        try validateSession(LibraryLockSessionRebinding(
            account: proof.account, fingerprint: proof.fingerprint, iat: proof.iat, exp: proof.exp), now: now)
        guard !proof.account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              proof.origin == "https://manorama.xyz"
        else { throw LibraryLockError.invalid }
    }

    private static func osRandomKey() throws -> Data {
        var bytes = Data(count: 32)
        let status = bytes.withUnsafeMutableBytes { (buffer: UnsafeMutableRawBufferPointer) in
            guard let base = buffer.baseAddress else { return errSecParam }
            return SecRandomCopyBytes(kSecRandomDefault, 32, base)
        }
        guard status == errSecSuccess else { throw LibraryLockError.unavailable }
        return bytes
    }

    /// Use the existing device MAC key, or mint exactly one while the store
    /// is known to have neither an active pointer nor a pending transaction.
    /// The write is durable only after a fresh read returns the identical 32
    /// bytes; there is no memory or file fallback.
    private static func enrollmentMacKey<S: LibraryLockStore>(
        store: S, randomBytes: () throws -> Data
    ) throws -> Data {
        do {
            let existing = try store.macKey()
            guard existing.count == 32 else { throw LibraryLockError.corrupt }
            return existing
        } catch LibraryLockError.absent {
            let minted = try randomBytes()
            guard minted.count == 32 else { throw LibraryLockError.corrupt }
            try store.writeMacKey(minted)
            let readback = try store.macKey()
            guard readback.count == 32, readback == minted else { throw LibraryLockError.unavailable }
            return minted
        }
    }

    /// Commit the initial authenticated record. `now` is the native
    /// transaction clock in seconds since the Unix epoch, not proof input:
    /// it becomes both `trustedAt` and `observedAt`. Backend and device come
    /// from the store; state, counters and generations are fixed by the core.
    static func enroll<S: LibraryLockStore>(
        store: S, proof: LibraryLockEnrollmentProof, now: UInt64
    ) throws -> LibraryLockEnrollmentOutcome {
        try enroll(store: store, proof: proof, now: now, randomBytes: osRandomKey)
    }

    /// The randomness-injectable internal seam used by the in-memory parity
    /// tests. Production enrollment uses `SecRandomCopyBytes` above; no part
    /// of this seam is reachable from the renderer.
    static func enroll<S: LibraryLockStore>(
        store: S, proof: LibraryLockEnrollmentProof, now: UInt64,
        randomBytes: () throws -> Data
    ) throws -> LibraryLockEnrollmentOutcome {
        serial.lock()
        defer { serial.unlock() }
        try validateEnrollment(proof, now: now)

        // A pending transaction belongs to recovery. Any active pointer —
        // even malformed bytes — means enrollment is no longer the first
        // write and must refuse rather than replace or reinterpret it.
        if try store.readSlot("pending") != nil { throw LibraryLockError.pending }
        if try store.readSlot("active") != nil { throw LibraryLockError.invalid }

        let device = try store.deviceID()
        guard !device.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw LibraryLockError.corrupt
        }
        let backend = store.backend

        let recordKdfValue = recordKdf(proof.kdf)
        let body = NativeBridge.LibraryRecord.Body(
            account: proof.account,
            backend: backend,
            device: device,
            digest: proof.digest,
            fingerprint: proof.fingerprint,
            origin: proof.origin,
            state: "active",
            verifier: proof.verifier,
            exp: offlineGrantExpiry(now),
            failedAttempts: 0,
            highestIat: proof.iat,
            iat: proof.iat,
            nextAttemptAt: 0,
            observedAt: now,
            passwordGeneration: 1,
            snapshotGeneration: 1,
            trustedAt: now,
            version: 1,
            kdf: recordKdfValue
        )

        let encoder = canonicalEncoder()
        // Prove the key-independent canonical record shape before the first
        // write of any kind. The all-zero key never leaves memory and is not
        // a fallback: a real HMAC key is required below before staging. This
        // catches oversized or otherwise unencodable v1 records without
        // minting a device key for input that could never enroll.
        let validationKey = Data(repeating: 0, count: 32)
        guard let validationBodyBytes = try? encoder.encode(body) else {
            throw LibraryLockError.unavailable
        }
        var validationMessage = recordDomain
        validationMessage.append(validationBodyBytes)
        let validationTag = Data(HMAC<SHA256>.authenticationCode(
            for: validationMessage, using: SymmetricKey(data: validationKey))).base64EncodedString()
        guard let validationRaw = try? encoder.encode(
            NativeBridge.LibraryRecord(body: body, tag: validationTag)),
              NativeBridge.LibraryRecord.authenticatedBody(validationRaw, key: validationKey) != nil
        else { throw LibraryLockError.invalid }

        let key = try enrollmentMacKey(store: store, randomBytes: randomBytes)
        guard let bodyBytes = try? encoder.encode(body) else { throw LibraryLockError.unavailable }
        var message = recordDomain
        message.append(bodyBytes)
        let tag = Data(HMAC<SHA256>.authenticationCode(
            for: message, using: SymmetricKey(data: key))).base64EncodedString()
        guard let raw = try? encoder.encode(NativeBridge.LibraryRecord(body: body, tag: tag)),
              // The generated bytes must pass the same authenticatedBody
              // gate every stored record passes before anything is staged —
              // a self-check, not a trust assumption.
              NativeBridge.LibraryRecord.authenticatedBody(raw, key: key) != nil
        else { throw LibraryLockError.corrupt }
        let newSlot = NativeBridge.LibraryRecord.slotName(account: body.account, raw: raw)

        // A valid enrollment can never leave its record behind without either
        // the active pointer or the pending intent: the intent is written
        // first and cleanup happens only after publish. Finding the
        // content-addressed record in an otherwise empty store is therefore
        // not a retry case; it is evidence of tampering or an externally
        // removed pointer, so refuse.
        if try store.readSlot(newSlot) != nil { throw LibraryLockError.invalid }

        // Enrollment writes the authenticated intent before the record. If
        // the stage never happens, recovery can prove no access was granted
        // (no active pointer, no staged record) and clear exactly this intent.
        let intent = try encodePending(.enroll, "", newSlot, key: key)
        try store.writeSlot("pending", bytes: intent)
        try verifySlot(store, "pending", intent)
        try stage(store, newSlot, raw)
        let pointerBytes = Data(newSlot.utf8)
        try store.writeSlot("active", bytes: pointerBytes)
        try verifySlot(store, "active", pointerBytes)
        try finishEnrollmentPublish(store, new: newSlot)
        return LibraryLockEnrollmentOutcome(slot: newSlot)
    }

    /// Commit one authenticated transition against the current record.
    /// `expectedSlot` is the compare-and-swap revision; `now` is seconds
    /// since the Unix epoch supplied by the caller — the core never reads
    /// a clock. Device, backend and the MAC key come from the store.
    static func transition<S: LibraryLockStore>(
        store: S, expectedSlot: String, change: LibraryLockChange, now: UInt64
    ) throws -> LibraryLockOutcome {
        serial.lock()
        defer { serial.unlock() }
        let key = try store.macKey()
        guard key.count == 32 else { throw LibraryLockError.corrupt }
        let device = try store.deviceID()
        let backend = store.backend

        // An unfinished intent must be resolved before any new mutation.
        if try store.readSlot("pending") != nil { throw LibraryLockError.pending }
        guard let activeBytes = try store.readSlot("active") else { throw LibraryLockError.absent }
        let pointer = try pointerSlot(activeBytes)
        guard pointer == expectedSlot else { throw LibraryLockError.stale }
        guard let raw = try store.readSlot(pointer),
              let old = NativeBridge.LibraryRecord.authenticatedActive(
                  raw, key: key, backend: backend, device: device, slot: pointer)
        else { throw LibraryLockError.corrupt }

        guard now <= maxSafe else { throw LibraryLockError.overflow }
        var newBody = old
        var accepted = true
        switch change {
        case .attempt(let candidate, let purpose):
            // Clock rollback and the persistent deadline apply to both
            // prompts. The expiring offline grant applies only to a Library
            // attempt: Hidden reauthentication is the same password but not
            // a way back into offline viewing after expiry or revocation.
            guard now >= old.observedAt, now >= old.nextAttemptAt
            else { throw LibraryLockError.invalid }
            if purpose == .library {
                guard old.state == "active", now < old.exp else { throw LibraryLockError.invalid }
            }
            guard candidate.count == 32 else { throw LibraryLockError.corrupt }
            let verifier = try storedVerifier(old)
            accepted = constantTimeEqual(candidate, verifier)
            newBody.observedAt = now
            if accepted {
                newBody.failedAttempts = 0
                newBody.nextAttemptAt = 0
            } else {
                try applyFailedAttempt(&newBody, old: old, now: now)
            }
        case .rebind(let session):
            // Fresh server proof may replace the binding of an active grant.
            // It never revives a revoked grant and never rewinds issuance or
            // the observed clock; throttling is irrelevant because this is
            // not a password attempt.
            guard old.state == "active", now >= old.observedAt else { throw LibraryLockError.invalid }
            try validateSession(session, now: now)
            guard session.account == old.account, session.iat >= old.highestIat
            else { throw LibraryLockError.invalid }
            applySession(&newBody, session, now: now)
        case .reactivate(let session):
            // Explicit online reactivation is the one revoked -> active
            // transition. It requires fresh same-account proof in the same
            // transaction; Hidden verification has no path here.
            guard old.state == "revoked", now >= old.observedAt else { throw LibraryLockError.invalid }
            try validateSession(session, now: now)
            guard session.account == old.account, session.iat >= old.highestIat
            else { throw LibraryLockError.invalid }
            newBody.state = "active"
            applySession(&newBody, session, now: now)
        case .rotate(let rotation):
            // Rotation is itself a password attempt, so rollback and the
            // persistent deadline apply. A wrong candidate only increments
            // the ordinary counter: no session binding, verifier, digest or
            // generation moves. A correct one installs the fresh online
            // binding and rotation atomically while preserving active or
            // revoked state exactly.
            guard now >= old.observedAt, now >= old.nextAttemptAt else { throw LibraryLockError.invalid }
            try validateSession(rotation.session, now: now)
            guard rotation.session.account == old.account, rotation.session.iat >= old.highestIat
            else { throw LibraryLockError.invalid }
            try validatePasswordMaterial(rotation.kdf, verifier: rotation.verifier, digest: rotation.digest)
            guard rotation.candidate.count == 32 else { throw LibraryLockError.corrupt }
            let verifier = try storedVerifier(old)
            accepted = constantTimeEqual(rotation.candidate, verifier)
            newBody.observedAt = now
            if accepted {
                applySession(&newBody, rotation.session, now: now)
                newBody.failedAttempts = 0
                newBody.nextAttemptAt = 0
                newBody.kdf = recordKdf(rotation.kdf)
                newBody.verifier = rotation.verifier
                newBody.digest = rotation.digest
                newBody.passwordGeneration = try incrementGeneration(old.passwordGeneration)
                newBody.snapshotGeneration = try incrementGeneration(old.snapshotGeneration)
            } else {
                try applyFailedAttempt(&newBody, old: old, now: now)
            }
        case .reset(let reset):
            // Forgotten-password reset is the deliberate escape from the
            // attempt counter, but only with fresh same-account proof in the
            // same transaction. It preserves active/revoked state: reset of
            // the password never itself re-enables offline viewing.
            guard now >= old.observedAt else { throw LibraryLockError.invalid }
            try validateSession(reset.session, now: now)
            guard reset.session.account == old.account, reset.session.iat >= old.highestIat
            else { throw LibraryLockError.invalid }
            try validatePasswordMaterial(reset.kdf, verifier: reset.verifier, digest: reset.digest)
            applySession(&newBody, reset.session, now: now)
            newBody.failedAttempts = 0
            newBody.nextAttemptAt = 0
            newBody.kdf = recordKdf(reset.kdf)
            newBody.verifier = reset.verifier
            newBody.digest = reset.digest
            // A successful reset commits rows rebuilt from current online
            // evidence, so prior mutation blocks no longer apply to them.
            newBody.blocked = nil
            newBody.passwordGeneration = try incrementGeneration(old.passwordGeneration)
            newBody.snapshotGeneration = try incrementGeneration(old.snapshotGeneration)
        case .refresh(let refresh):
            // Refresh is itself a password attempt with rotation's rollback,
            // throttle and monotonicity rules, but it is valid only while the
            // offline grant is active. A correct candidate installs rebuilt
            // snapshot evidence without touching password material.
            guard old.state == "active", now >= old.observedAt, now >= old.nextAttemptAt
            else { throw LibraryLockError.invalid }
            try validateSession(refresh.session, now: now)
            guard refresh.session.account == old.account, refresh.session.iat >= old.highestIat
            else { throw LibraryLockError.invalid }
            guard binary(refresh.digest, 32) else { throw LibraryLockError.invalid }
            guard refresh.candidate.count == 32 else { throw LibraryLockError.corrupt }
            let refreshVerifier = try storedVerifier(old)
            accepted = constantTimeEqual(refresh.candidate, refreshVerifier)
            newBody.observedAt = now
            if accepted {
                applySession(&newBody, refresh.session, now: now)
                newBody.failedAttempts = 0
                newBody.nextAttemptAt = 0
                newBody.digest = refresh.digest
                newBody.blocked = nil
                newBody.snapshotGeneration = try incrementGeneration(old.snapshotGeneration)
            } else {
                try applyFailedAttempt(&newBody, old: old, now: now)
            }
        case .revoke:
            // No state, expiry or clock gate: revocation must always land.
            // Verifier and counters are preserved byte for byte.
            newBody.state = "revoked"
            newBody.observedAt = max(now, old.observedAt)
        case .block(let idHash):
            // Protection must land whenever the credential store is writable,
            // including after expiry or rollback. It only adds evidence-denial
            // state; nothing else about the grant changes.
            guard idHash.count == 32,
                  idHash.allSatisfy({ $0.isASCII && ($0.isNumber || ("a"..."f").contains($0)) })
            else { throw LibraryLockError.invalid }
            let existing = newBody.blocked ?? []
            let already = existing == ["*"] || existing.contains(idHash)
            if !already {
                if existing.count >= 24 {
                    newBody.blocked = ["*"]
                } else {
                    newBody.blocked = (existing + [idHash]).sorted()
                }
                newBody.observedAt = max(now, old.observedAt)
            }
        }

        let encoder = canonicalEncoder()
        guard let bodyBytes = try? encoder.encode(newBody) else { throw LibraryLockError.unavailable }
        var message = recordDomain
        message.append(bodyBytes)
        let tag = Data(HMAC<SHA256>.authenticationCode(
            for: message, using: SymmetricKey(data: key))).base64EncodedString()
        guard let newRaw = try? encoder.encode(NativeBridge.LibraryRecord(body: newBody, tag: tag)),
              // The generated bytes must pass the same authenticatedBody
              // gate every stored record passes — a self-check, not a
              // trust assumption.
              NativeBridge.LibraryRecord.authenticatedBody(newRaw, key: key) != nil
        else { throw LibraryLockError.corrupt }
        // A byte-identical result needs no transaction at all.
        if newRaw == raw {
            return LibraryLockOutcome(slot: pointer, accepted: accepted)
        }
        let newSlot = NativeBridge.LibraryRecord.slotName(account: newBody.account, raw: newRaw)

        try stage(store, newSlot, newRaw)
        let intent = try encodePending(.update, pointer, newSlot, key: key)
        try store.writeSlot("pending", bytes: intent)
        try verifySlot(store, "pending", intent)
        let pointerBytes = Data(newSlot.utf8)
        try store.writeSlot("active", bytes: pointerBytes)
        try verifySlot(store, "active", pointerBytes)
        try finishPublish(store, old: pointer, new: newSlot)
        return LibraryLockOutcome(slot: newSlot, accepted: accepted)
    }

    /// Finish or refuse an interrupted transaction. Rolls forward only a
    /// fully authenticated pending intent whose kind and slots are coherent
    /// with the current pointer; anything else is left for the repair path.
    static func recoverPending<S: LibraryLockStore>(store: S) throws {
        serial.lock()
        defer { serial.unlock() }
        guard let raw = try store.readSlot("pending") else { return }
        let key = try store.macKey()
        guard key.count == 32 else { throw LibraryLockError.corrupt }
        let device = try store.deviceID()
        let backend = store.backend
        let pending = try decodePending(raw, key: key)
        switch pending.kind {
        case .update:
            try recoverUpdate(store: store, key: key, backend: backend, device: device, pending: pending)
        case .enroll:
            try recoverEnrollment(store: store, key: key, backend: backend, device: device, pending: pending)
        }
    }

    private static func sameKdf(
        _ left: NativeBridge.LibraryRecord.KDF,
        _ right: NativeBridge.LibraryRecord.KDF
    ) -> Bool {
        left.alg == right.alg && left.dkLen == right.dkLen && left.hash == right.hash
            && left.iterations == right.iterations && left.normalization == right.normalization
            && left.salt == right.salt && left.version == right.version
    }

    /// The only revoked -> active shape recovery may roll forward: exactly
    /// the reactivation transition's effects. Password material, generations
    /// and counters are unchanged; the fresh session binding is monotonic;
    /// and the trusted/observed native times move together and never back.
    private static func validReactivation(
        _ old: NativeBridge.LibraryRecord.Body,
        _ new: NativeBridge.LibraryRecord.Body
    ) -> Bool {
        old.state == "revoked" && new.state == "active"
            && new.trustedAt == new.observedAt
            && new.observedAt >= old.observedAt
            && new.iat >= old.highestIat
            && new.account == old.account
            && new.backend == old.backend
            && new.blocked == old.blocked
            && new.device == old.device
            && new.origin == old.origin
            && new.digest == old.digest
            && new.verifier == old.verifier
            && sameKdf(new.kdf, old.kdf)
            && new.failedAttempts == old.failedAttempts
            && new.nextAttemptAt == old.nextAttemptAt
            && new.passwordGeneration == old.passwordGeneration
            && new.snapshotGeneration == old.snapshotGeneration
            && new.version == old.version
    }

    /// The update recovery path, unchanged by enrollment: the intent's old
    /// or new slot must be the current pointer before anything moves.
    private static func recoverUpdate<S: LibraryLockStore>(
        store: S, key: Data, backend: String, device: String, pending: PendingBody
    ) throws {
        guard let activeBytes = try store.readSlot("active") else { throw LibraryLockError.repair }
        let pointer: String
        do {
            pointer = try pointerSlot(activeBytes)
        } catch {
            throw LibraryLockError.repair
        }
        guard pointer == pending.oldSlot || pointer == pending.newSlot else {
            throw LibraryLockError.repair
        }

        // The staged target must still authenticate under this device,
        // this backend and its own content address before it can publish.
        guard let target = try store.readSlot(pending.newSlot) else { throw LibraryLockError.repair }
        guard let newBody = NativeBridge.LibraryRecord.authenticatedActive(
            target, key: key, backend: backend, device: device, slot: pending.newSlot)
        else { throw LibraryLockError.corrupt }

        if pointer == pending.oldSlot {
            guard let oldRaw = try store.readSlot(pending.oldSlot) else { throw LibraryLockError.repair }
            guard let oldBody = NativeBridge.LibraryRecord.authenticatedActive(
                oldRaw, key: key, backend: backend, device: device, slot: pending.oldSlot)
            else { throw LibraryLockError.corrupt }
            // Reactivation is the single legitimate revoked -> active
            // intent, and only in exactly the pinned transition shape.
            if oldBody.state == "revoked" && newBody.state != "revoked"
                && !validReactivation(oldBody, newBody) {
                throw LibraryLockError.repair
            }
            let published = Data(pending.newSlot.utf8)
            try store.writeSlot("active", bytes: published)
            try verifySlot(store, "active", published)
        }
        // pointer == pending.newSlot: the publish already landed; only the
        // retirement and intent cleanup were interrupted. Either way the
        // same finish runs: the old slot is retired exactly once and an
        // absent one is the retried case, never an error.

        try finishPublish(store, old: pending.oldSlot, new: pending.newSlot)
    }

    /// Verify that the enrollment intent's content-addressed target is
    /// present and is exactly the kind of record enrollment may publish:
    /// authenticated, bound to this device/backend, and still active.
    private static func authenticEnrollmentTarget<S: LibraryLockStore>(
        store: S, key: Data, backend: String, device: String, slot: String
    ) throws -> Bool {
        guard let raw = try store.readSlot(slot) else { return false }
        guard let body = NativeBridge.LibraryRecord.authenticatedActive(
            raw, key: key, backend: backend, device: device, slot: slot)
        else { throw LibraryLockError.corrupt }
        guard body.state == "active" else { throw LibraryLockError.repair }
        return true
    }

    /// Recover an interrupted enrollment. The active pointer is the evidence
    /// that access could have been granted, so the only intent this path may
    /// clear without publishing is one with neither a pointer nor a staged
    /// record. Anything ambiguous stays exactly where it is for repair.
    private static func recoverEnrollment<S: LibraryLockStore>(
        store: S, key: Data, backend: String, device: String, pending: PendingBody
    ) throws {
        let targetPresent = try authenticEnrollmentTarget(
            store: store, key: key, backend: backend, device: device, slot: pending.newSlot)
        if let activeBytes = try store.readSlot("active") {
            let pointer: String
            do {
                pointer = try pointerSlot(activeBytes)
            } catch {
                throw LibraryLockError.repair
            }
            guard pointer == pending.newSlot, targetPresent else {
                // A different active record may belong to another account,
                // and a dangling published pointer is not proof of a healthy
                // enrollment. Neither state is safe to rewrite or clean away.
                throw LibraryLockError.repair
            }
            // pointer == new: publish already happened, so only the intent
            // cleanup was interrupted.
        } else if targetPresent {
            // The record staged and authenticated but the publish never
            // landed. Roll forward, then finish the same cleanup.
            let published = Data(pending.newSlot.utf8)
            try store.writeSlot("active", bytes: published)
            try verifySlot(store, "active", published)
        } else {
            // The intent was written before staging, so no active pointer
            // plus no staged record proves access could never have been
            // granted. Remove only the enrollment intent — no slots.
            try store.deleteSlot("pending")
            guard try store.readSlot("pending") == nil else { throw LibraryLockError.unavailable }
            return
        }
        try finishEnrollmentPublish(store, new: pending.newSlot)
    }

    // MARK: Pending intent codec

    private enum PendingKind: String, Codable {
        case enroll, update
    }

    private struct PendingBody: Codable {
        // The sorted-key canonical order is kind,newSlot,oldSlot,version —
        // exactly the Rust declaration order.
        let kind: PendingKind
        let newSlot: String
        let oldSlot: String
        let version: UInt64
    }

    private struct Pending: Codable {
        let body: PendingBody
        let tag: String
    }

    /// Decode and authenticate a pending intent. Any failure is `corrupt`
    /// and the intent stays in place — a half-trusted intent is a repair
    /// state, never something to guess at.
    private static func decodePending(_ raw: Data, key: Data) throws -> PendingBody {
        let encoder = canonicalEncoder()
        guard raw.count <= pendingMax,
              let pending = try? JSONDecoder().decode(Pending.self, from: raw),
              (try? encoder.encode(pending)) == raw,
              let tag = Data(base64Encoded: pending.tag), tag.count == 32,
              tag.base64EncodedString() == pending.tag,
              let bodyBytes = try? encoder.encode(pending.body)
        else { throw LibraryLockError.corrupt }
        var message = pendingDomain
        message.append(bodyBytes)
        guard HMAC<SHA256>.isValidAuthenticationCode(
            tag, authenticating: message, using: SymmetricKey(data: key))
        else { throw LibraryLockError.corrupt }
        let body = pending.body
        guard body.version == 2, slotNameOK(body.newSlot) else {
            throw LibraryLockError.corrupt
        }
        switch body.kind {
        case .enroll:
            // Enrollment has no old revision to retire. The empty old slot
            // is explicit canonical padding in the pre-release schema,
            // authenticated like every other byte rather than an optional
            // encoding branch.
            guard body.oldSlot.isEmpty else { throw LibraryLockError.corrupt }
        case .update:
            // Distinct valid slots bound to the same account — the first 73
            // bytes are `account-<64 lowercase hex>-`. A cross-account intent
            // is corrupt before anything publishes or retires on its word.
            // (Validated slots are ASCII, so the character prefix is the byte
            // prefix.)
            guard slotNameOK(body.oldSlot), body.oldSlot != body.newSlot,
                  body.oldSlot.prefix(73) == body.newSlot.prefix(73)
            else { throw LibraryLockError.corrupt }
        }
        return body
    }

    private static func encodePending(_ kind: PendingKind, _ oldSlot: String, _ newSlot: String, key: Data) throws -> Data {
        let body = PendingBody(kind: kind, newSlot: newSlot, oldSlot: oldSlot, version: 2)
        let encoder = canonicalEncoder()
        guard let bodyBytes = try? encoder.encode(body) else { throw LibraryLockError.unavailable }
        var message = pendingDomain
        message.append(bodyBytes)
        let tag = Data(HMAC<SHA256>.authenticationCode(
            for: message, using: SymmetricKey(data: key))).base64EncodedString()
        guard let raw = try? encoder.encode(Pending(body: body, tag: tag)) else {
            throw LibraryLockError.unavailable
        }
        return raw
    }

    // MARK: Slot helpers

    /// `account-<64 lowercase hex>-<64 lowercase hex>` — the only shape a
    /// slot name may take, whether it arrives as a pointer or inside a
    /// pending intent.
    static func slotNameOK(_ slot: String) -> Bool {
        let b = Array(slot.utf8)
        guard b.count == slotLength, slot.hasPrefix("account-") else { return false }
        func hex(_ range: ArraySlice<UInt8>) -> Bool {
            range.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
        }
        return hex(b[8..<72]) && b[72] == 45 && hex(b[73..<137])
    }

    static func pointerSlot(_ raw: Data) throws -> String {
        guard let text = String(data: raw, encoding: .utf8), slotNameOK(text) else {
            throw LibraryLockError.corrupt
        }
        return text
    }

    /// Fixed-length constant-time equality for the 32-byte verifier
    /// candidate — both sides are exactly 32 bytes by the time this runs.
    private static func constantTimeEqual(_ candidate: [UInt8], _ verifier: Data) -> Bool {
        var diff: UInt8 = 0
        for i in 0..<32 { diff |= candidate[i] ^ verifier[i] }
        return diff == 0
    }

    /// Write-once staging: an existing slot must already hold these exact
    /// bytes — content addressing makes any other payload a collision,
    /// never an overwrite.
    private static func stage<S: LibraryLockStore>(_ store: S, _ slot: String, _ raw: Data) throws {
        if let existing = try store.readSlot(slot) {
            guard existing == raw else { throw LibraryLockError.corrupt }
            return
        }
        try store.writeSlot(slot, bytes: raw)
        try verifySlot(store, slot, raw)
    }

    private static func verifySlot<S: LibraryLockStore>(_ store: S, _ slot: String, _ expected: Data) throws {
        guard let bytes = try store.readSlot(slot), bytes == expected else {
            throw LibraryLockError.unavailable
        }
    }

    /// Finish a published enrollment. There is deliberately no old-slot
    /// step: enrollment has no predecessor, and the only removal it may
    /// perform is the authenticated pending intent itself.
    private static func finishEnrollmentPublish<S: LibraryLockStore>(_ store: S, new: String) throws {
        try verifySlot(store, "active", Data(new.utf8))
        guard slotNameOK(new) else { throw LibraryLockError.repair }
        try store.deleteSlot("pending")
        guard try store.readSlot("pending") == nil else { throw LibraryLockError.unavailable }
    }

    /// Finish a published transaction: retire the exact old slot the
    /// authenticated intent names — never anything else — then clear the
    /// intent. `active` must name `new` when this runs: a pointer that
    /// differs means the publish never landed or something else moved it,
    /// and nothing is retired. Both slots must be valid, distinct and
    /// bound to the same account — the intent codec enforces the same
    /// shape, so a violation here is a repair state, never a deletion. An
    /// absent old slot is a retry of an interrupted retirement, not an
    /// error.
    private static func finishPublish<S: LibraryLockStore>(_ store: S, old: String, new: String) throws {
        try verifySlot(store, "active", Data(new.utf8))
        guard old != new, slotNameOK(old), slotNameOK(new),
              old.prefix(73) == new.prefix(73)
        else { throw LibraryLockError.repair }
        if try store.readSlot(old) != nil {
            try store.deleteSlot(old)
        }
        guard try store.readSlot(old) == nil else { throw LibraryLockError.unavailable }
        try store.deleteSlot("pending")
        guard try store.readSlot("pending") == nil else { throw LibraryLockError.unavailable }
    }
}

/// The production adapter: the data-protection keychain under the
/// `manorama.library-lock.v1` service — the same store and query shape
/// `library_lock_inventory` reads, with writes and deletes added. It exists
/// so the transaction core is real, not a sketch; no command reaches it.
struct KeychainLibraryLockStore: LibraryLockStore {
    var backend: String { "macos-keychain" }

    func macKey() throws -> Data {
        guard let data = try readSlot("device-mac") else { throw LibraryLockError.absent }
        guard data.count == 32 else { throw LibraryLockError.corrupt }
        return data
    }

    func writeMacKey(_ key: Data) throws {
        guard key.count == 32 else { throw LibraryLockError.corrupt }
        try writeSlot("device-mac", bytes: key)
    }

    func deviceID() throws -> String {
        // The device identity lives under the vault service, read through
        // the same shared query `library_lock_inventory` uses — shared
        // store only, no legacy fallback and no mint-on-read.
        var query = NativeBridge.sharedQuery(NativeBridge.deviceIdAccount)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        switch SecItemCopyMatching(query as CFDictionary, &item) {
        case errSecSuccess:
            guard let data = item as? Data,
                  let value = String(data: data, encoding: .utf8),
                  !value.isEmpty
            else { throw LibraryLockError.corrupt }
            return value
        case errSecItemNotFound:
            throw LibraryLockError.absent
        default:
            throw LibraryLockError.unavailable
        }
    }

    func readSlot(_ slot: String) throws -> Data? {
        var query = NativeBridge.sharedQuery(slot)
        query[kSecAttrService as String] = "manorama.library-lock.v1"
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        switch SecItemCopyMatching(query as CFDictionary, &item) {
        case errSecSuccess:
            guard let data = item as? Data else { throw LibraryLockError.unavailable }
            return data
        case errSecItemNotFound:
            return nil
        default:
            throw LibraryLockError.unavailable
        }
    }

    func writeSlot(_ slot: String, bytes: Data) throws {
        var query = NativeBridge.sharedQuery(slot)
        query[kSecAttrService as String] = "manorama.library-lock.v1"
        let attributes: [String: Any] = [
            kSecValueData as String: bytes,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw LibraryLockError.unavailable }
        var insert = query
        insert.merge(attributes) { current, _ in current }
        guard SecItemAdd(insert as CFDictionary, nil) == errSecSuccess else {
            throw LibraryLockError.unavailable
        }
    }

    func deleteSlot(_ slot: String) throws {
        var query = NativeBridge.sharedQuery(slot)
        query[kSecAttrService as String] = "manorama.library-lock.v1"
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw LibraryLockError.unavailable
        }
    }
}

// MARK: - Library lock IPC helpers

/// Native command errors use one stable machine-readable prefix. Parse and
/// argument errors that are already bridge errors pass through unchanged;
/// unexpected failures collapse to the same operational refusal — never a
/// record field, key byte or OS error string.
private func libraryLockBridgeError(_ error: Error) -> Error {
    if let bridge = error as? BridgeError { return bridge }
    guard let lock = error as? LibraryLockError else {
        return BridgeError.failed("library-lock-unavailable")
    }
    let kind: String
    switch lock {
    case .unavailable: kind = "unavailable"
    case .absent: kind = "absent"
    case .corrupt: kind = "corrupt"
    case .stale: kind = "stale"
    case .pending: kind = "pending"
    case .invalid: kind = "invalid"
    case .repair: kind = "repair"
    case .overflow: kind = "overflow"
    }
    return BridgeError.failed("library-lock-\(kind)")
}

private func libraryLockNow() throws -> UInt64 {
    let now = Date().timeIntervalSince1970
    guard now.isFinite, now >= 0, now <= 9_007_199_254_740_991 else {
        throw LibraryLockError.overflow
    }
    return UInt64(now.rounded(.down))
}

private func libraryLockRequireKeys(_ record: [String: Any], _ expected: Set<String>, _ label: String) throws {
    guard record.count == expected.count, record.keys.allSatisfy({ expected.contains($0) }) else {
        throw BridgeError.badArguments("\(label) has invalid fields")
    }
}

private func libraryLockString(_ value: Any?, _ label: String) throws -> String {
    guard let value = value as? String else {
        throw BridgeError.badArguments("\(label) must be a string")
    }
    return value
}

/// JavaScript integers arrive as NSNumber. Reject booleans, fractions,
/// infinities and anything outside the exact-integer range before converting.
/// The boolean test must go by the CoreFoundation type tag, not `is Bool`:
/// Swift's NSNumber-to-Bool cast is value-based, so the legitimate integers
/// 0 and 1 cast as booleans and would be refused — enrollment's kdf version
/// is always exactly 1. CFBoolean carries a distinct type tag a CFNumber
/// never shares, whatever its value; JavaScript booleans bridge to that tag.
private func libraryLockUInt(_ value: Any?, _ label: String) throws -> UInt64 {
    guard let number = value as? NSNumber,
          CFGetTypeID(number) == CFNumberGetTypeID() else {
        throw BridgeError.badArguments("\(label) must be an integer")
    }
    let double = number.doubleValue
    guard double.isFinite, double >= 0, double.rounded(.towardZero) == double,
          double <= 9_007_199_254_740_991 else {
        throw BridgeError.badArguments("\(label) must be an integer")
    }
    return UInt64(double)
}

private func libraryLockKdf(_ value: Any?, label: String) throws -> LibraryLockEnrollmentKdf {
    guard let kdf = value as? [String: Any] else {
        throw BridgeError.badArguments("\(label) must be an object")
    }
    try libraryLockRequireKeys(
        kdf, ["alg", "dkLen", "hash", "iterations", "normalization", "salt", "version"], label)
    return LibraryLockEnrollmentKdf(
        alg: try libraryLockString(kdf["alg"], "\(label).alg"),
        dkLen: try libraryLockUInt(kdf["dkLen"], "\(label).dkLen"),
        hash: try libraryLockString(kdf["hash"], "\(label).hash"),
        iterations: try libraryLockUInt(kdf["iterations"], "\(label).iterations"),
        normalization: try libraryLockString(kdf["normalization"], "\(label).normalization"),
        salt: try libraryLockString(kdf["salt"], "\(label).salt"),
        version: try libraryLockUInt(kdf["version"], "\(label).version"))
}

private func libraryLockSession(_ value: Any?, label: String) throws -> LibraryLockSessionRebinding {
    guard let session = value as? [String: Any] else {
        throw BridgeError.badArguments("\(label) must be an object")
    }
    try libraryLockRequireKeys(session, ["account", "fingerprint", "iat", "exp"], label)
    return LibraryLockSessionRebinding(
        account: try libraryLockString(session["account"], "\(label).account"),
        fingerprint: try libraryLockString(session["fingerprint"], "\(label).fingerprint"),
        iat: try libraryLockUInt(session["iat"], "\(label).iat"),
        exp: try libraryLockUInt(session["exp"], "\(label).exp"))
}

private func libraryLockCandidate(_ value: Any?, label: String) throws -> [UInt8] {
    guard let encoded = value as? String,
          let data = Data(base64Encoded: encoded),
          data.count == 32,
          data.base64EncodedString() == encoded
    else { throw LibraryLockError.invalid }
    return [UInt8](data)
}

private func libraryLockRotation(_ value: Any?) throws -> LibraryLockPasswordRotation {
    guard let rotation = value as? [String: Any] else {
        throw BridgeError.badArguments("rotation must be an object")
    }
    try libraryLockRequireKeys(rotation, ["session", "candidate", "kdf", "verifier", "digest"], "rotation")
    return LibraryLockPasswordRotation(
        session: try libraryLockSession(rotation["session"], label: "rotation.session"),
        candidate: try libraryLockCandidate(rotation["candidate"], label: "rotation.candidate"),
        kdf: try libraryLockKdf(rotation["kdf"], label: "rotation.kdf"),
        verifier: try libraryLockString(rotation["verifier"], "rotation.verifier"),
        digest: try libraryLockString(rotation["digest"], "rotation.digest"))
}

private func libraryLockRefresh(_ value: Any?) throws -> LibraryLockSnapshotRefresh {
    guard let refresh = value as? [String: Any] else {
        throw BridgeError.badArguments("refresh must be an object")
    }
    try libraryLockRequireKeys(refresh, ["session", "candidate", "digest"], "refresh")
    return LibraryLockSnapshotRefresh(
        session: try libraryLockSession(refresh["session"], label: "refresh.session"),
        candidate: try libraryLockCandidate(refresh["candidate"], label: "refresh.candidate"),
        digest: try libraryLockString(refresh["digest"], "refresh.digest"))
}

private func libraryLockReset(_ value: Any?) throws -> LibraryLockPasswordReset {
    guard let reset = value as? [String: Any] else {
        throw BridgeError.badArguments("reset must be an object")
    }
    try libraryLockRequireKeys(reset, ["session", "kdf", "verifier", "digest"], "reset")
    return LibraryLockPasswordReset(
        session: try libraryLockSession(reset["session"], label: "reset.session"),
        kdf: try libraryLockKdf(reset["kdf"], label: "reset.kdf"),
        verifier: try libraryLockString(reset["verifier"], "reset.verifier"),
        digest: try libraryLockString(reset["digest"], "reset.digest"))
}

private func libraryLockEnrollmentProof(_ args: [String: Any]) throws -> LibraryLockEnrollmentProof {
    guard let proof = args["proof"] as? [String: Any] else {
        throw BridgeError.badArguments("library_lock_enroll needs proof")
    }
    try libraryLockRequireKeys(
        proof, ["account", "origin", "fingerprint", "iat", "exp", "kdf", "verifier", "digest"], "proof")
    let parsedKdf = try libraryLockKdf(proof["kdf"], label: "proof.kdf")
    return LibraryLockEnrollmentProof(
        account: try libraryLockString(proof["account"], "proof.account"),
        origin: try libraryLockString(proof["origin"], "proof.origin"),
        fingerprint: try libraryLockString(proof["fingerprint"], "proof.fingerprint"),
        iat: try libraryLockUInt(proof["iat"], "proof.iat"),
        exp: try libraryLockUInt(proof["exp"], "proof.exp"),
        kdf: parsedKdf,
        verifier: try libraryLockString(proof["verifier"], "proof.verifier"),
        digest: try libraryLockString(proof["digest"], "proof.digest"))
}

/// Authenticated non-secret record material for the unlock flow. Confirmed
/// absence is nil; pending/corrupt/refused states are errors. The stored
/// verifier deliberately has no key in the answer.
// Internal rather than file-private so the boundary fixture can prove the
// wire shape — in particular that an absent block list is a missing key,
// never the null the TypeScript parser refuses.
func libraryLockMaterial<S: LibraryLockStore>(store: S) throws -> [String: Any]? {
    if try store.readSlot("pending") != nil { throw LibraryLockError.pending }
    guard let pointer = try store.readSlot("active") else { return nil }
    let slot = try LibraryLockCore.pointerSlot(pointer)
    guard let raw = try store.readSlot(slot) else { throw LibraryLockError.corrupt }
    let key = try store.macKey()
    let device = try store.deviceID()
    guard let body = NativeBridge.LibraryRecord.authenticatedActive(
        raw, key: key, backend: store.backend, device: device, slot: slot)
    else { throw LibraryLockError.corrupt }
    var answer: [String: Any] = [
        "slot": slot,
        "account": body.account,
        "backend": body.backend,
        "device": body.device,
        "origin": body.origin,
        "state": body.state,
        "digest": body.digest,
        "fingerprint": body.fingerprint,
        "iat": body.iat,
        "highestIat": body.highestIat,
        "exp": body.exp,
        "trustedAt": body.trustedAt,
        "observedAt": body.observedAt,
        "failedAttempts": body.failedAttempts,
        "nextAttemptAt": body.nextAttemptAt,
        "passwordGeneration": body.passwordGeneration,
        "snapshotGeneration": body.snapshotGeneration,
        "kdf": [
            "alg": body.kdf.alg,
            "dkLen": body.kdf.dkLen,
            "hash": body.kdf.hash,
            "iterations": body.kdf.iterations,
            "normalization": body.kdf.normalization,
            "salt": body.kdf.salt,
            "version": body.kdf.version,
        ],
    ]
    if let blocked = body.blocked { answer["blocked"] = blocked }
    return answer
}

/// The website-data scope an account-auth flow may leave behind.
///
/// The sheet's dedicated store keeps provider state out of the Library's
/// default store. Builds before that separation shared the default store,
/// so sign-out still carries a domain allowlist for the legacy records:
/// Dropbox, Google and Apple own the remembered provider identity, while
/// manorama's own auth cookies bind the OAuth callback and the session the
/// sheet was signing in.
enum AuthWebsiteData {
    private static let storeIdentifier = UUID(uuidString: "6C3A1C27-7D48-4D54-8D50-0C7E6A62D0C3")!
    private static let signInDomains = ["apple.com", "dropbox.com", "google.com", "manorama.xyz"]

    @MainActor
    static func persistentStore() -> WKWebsiteDataStore {
        WKWebsiteDataStore(forIdentifier: storeIdentifier)
    }

    /// Data records are grouped by their public-suffix domain, so a cookie
    /// written for `accounts.google.com` can surface as `google.com`.
    /// Accept exact or child records only — `evil-dropbox.com` and
    /// `dropbox.com.evil` are both outside the scope.
    nonisolated static func isSignInRecord(_ displayName: String) -> Bool {
        let host = displayName
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
        guard !host.isEmpty else { return false }
        return signInDomains.contains { host == $0 || host.hasSuffix(".\($0)") }
    }

    /// The dedicated store exists only for account-auth sheets, so every
    /// record in it is remembered auth state. This is deliberately broader
    /// than the provider list: a future auth-flow domain must not survive
    /// sign-out merely because the allowlist has not heard of it yet.
    @MainActor
    static func removeAllData(from store: WKWebsiteDataStore) async {
        let types = WKWebsiteDataStore.allWebsiteDataTypes()
        let records = await store.dataRecords(ofTypes: types)
        guard !records.isEmpty else { return }
        await store.removeData(ofTypes: types, for: records)
    }

    @MainActor
    static func removeSignInData(from store: WKWebsiteDataStore) async {
        let types = WKWebsiteDataStore.allWebsiteDataTypes()
        let records = await store.dataRecords(ofTypes: types)
        let stale = records.filter { isSignInRecord($0.displayName) }
        guard !stale.isEmpty else { return }
        await store.removeData(ofTypes: types, for: stale)
    }
}

/// The in-app window account auth runs in.
///
/// App Review 4.0.0 (macOS) keeps sign-in inside the app, and
/// ASWebAuthenticationSession does not do that on macOS — it hands the
/// page to the default browser, the exact symptom the guideline names.
/// This sheet is a plain WKWebView window instead: the provider's web
/// flow renders inside it, and the final redirect to this app's
/// registered scheme is intercepted in decidePolicyFor and handed to the
/// bridge's deep-link path.
///
/// The class stays nonisolated like ViewerCoordinator — WebKit and
/// AppKit call its delegates on the main thread, and the completion is
/// typed @MainActor so the bridge hears it synchronously.
private final class AuthSheetController: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    /// This app's own scheme — the destination every auth flow ends on.
    private static let callbackScheme = "in.thecontrarian.manorama.desktop"

    private let window: NSWindow
    private let webView: WKWebView
    private let backButton: NSButton
    private let forwardButton: NSButton
    private let reloadButton: NSButton
    /// Called once, with the callback URL — nil when the user closed the
    /// sheet first. @MainActor so the bridge can settle state directly.
    private var onFinish: (@MainActor (URL?) -> Void)?
    private var finished = false

    init(url: URL, parent: NSWindow, title: String, websiteDataStore: WKWebsiteDataStore, onFinish: @escaping @MainActor (URL?) -> Void) {
        self.onFinish = onFinish
        let size = NSSize(width: 980, height: 720)
        window = NSWindow(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.titled, .closable, .resizable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.title = title
        window.isReleasedWhenClosed = false
        window.contentMinSize = NSSize(width: 520, height: 420)

        // A slim header above the page: auth flows are linear, but error
        // pages offer "try again" links and a web view with no chrome
        // would strand the user on one.
        let header = NSView(frame: NSRect(x: 0, y: size.height - 34, width: size.width, height: 34))
        header.autoresizingMask = [.width, .minYMargin]
        backButton = Self.navButton("chevron.left", action: #selector(goBack))
        forwardButton = Self.navButton("chevron.right", action: #selector(goForward))
        reloadButton = Self.navButton("arrow.clockwise", action: #selector(reloadPage))
        backButton.frame = NSRect(x: 10, y: 7, width: 20, height: 20)
        forwardButton.frame = NSRect(x: 34, y: 7, width: 20, height: 20)
        reloadButton.frame = NSRect(x: 58, y: 7, width: 20, height: 20)
        header.addSubview(backButton)
        header.addSubview(forwardButton)
        header.addSubview(reloadButton)
        window.contentView?.addSubview(header)

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = websiteDataStore
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: size.width, height: size.height - 34),
                            configuration: configuration)
        webView.autoresizingMask = [.width, .height]
        window.contentView?.addSubview(webView)

        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        backButton.target = self
        forwardButton.target = self
        reloadButton.target = self
        window.delegate = self

        parent.addChildWindow(window, ordered: .above)
        // Centre on the Library window rather than the screen.
        window.setFrameOrigin(NSPoint(
            x: parent.frame.midX - size.width / 2,
            y: parent.frame.midY - size.height / 2
        ))
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(webView)
        webView.load(URLRequest(url: url))
        updateNavButtons()
    }

    /// A second auth request while the sheet is up reuses it — the new
    /// provider's page simply replaces whatever was on screen.
    func load(_ url: URL) {
        guard !finished else { return }
        window.makeKeyAndOrderFront(nil)
        webView.load(URLRequest(url: url))
    }

    var isFinished: Bool { finished }

    /// Account sign-out owns every auth surface, including one the user
    /// left open beside the Library. Closing through finish keeps the
    /// completion single-fire exactly like the window's own close button.
    func cancel() {
        finish(with: nil)
    }

    private static func navButton(_ symbol: String, action: Selector) -> NSButton {
        let button = NSButton(
            image: NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
                ?? NSImage(),
            target: nil,
            action: action
        )
        button.bezelStyle = .toolbar
        button.isBordered = false
        button.imageScaling = .scaleProportionallyDown
        button.contentTintColor = .secondaryLabelColor
        return button
    }

    @objc private func goBack() { webView.goBack() }
    @objc private func goForward() { webView.goForward() }
    @objc private func reloadPage() { webView.reload() }

    private func updateNavButtons() {
        backButton.isEnabled = webView.canGoBack
        forwardButton.isEnabled = webView.canGoForward
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        // The provider's redirect back to this app's scheme is the
        // callback — stop the load and hand the URL to the deep-link path.
        if url.scheme?.lowercased() == Self.callbackScheme {
            decisionHandler(.cancel)
            finish(with: url)
            return
        }
        // Outbound links on auth pages (help, legal, provider pickers)
        // belong to the user's browser — a page that navigates itself
        // somewhere it cannot return from would strand the flow, and the
        // opener scope still decides what may leave at all. Subframes are
        // left alone: consent and ad iframes navigate constantly and none
        // of them is the user's intent.
        let mainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if mainFrame {
            let scheme = url.scheme?.lowercased() ?? ""
            let inline = ["https", "http", "about", "blob", "data"].contains(scheme)
            if !inline {
                decisionHandler(.cancel)
                if NativeCapabilities.isAllowedOpenerURL(url.absoluteString) != nil {
                    NSWorkspace.shared.open(url)
                }
                return
            }
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        updateNavButtons()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        updateNavButtons()
    }

    // MARK: WKUIDelegate — links that want a new window

    /// target=_blank and window.open stay inside the sheet — an auth page
    /// that pops a provider chooser must not lose the flow to Safari.
    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url,
           (navigationAction.request.httpMethod ?? "GET").uppercased() == "GET" {
            self.webView.load(URLRequest(url: url))
        }
        return nil
    }

    // MARK: NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        finish(with: nil)
    }

    // MARK: finish

    /// Close once and report — the callback URL on success, nil on cancel.
    /// Both delegate paths funnel here so a close during a navigation
    /// cannot report twice.
    private func finish(with url: URL?) {
        guard !finished else { return }
        finished = true
        let callback = onFinish
        onFinish = nil
        window.delegate = nil
        window.close()
        if let callback {
            MainActor.assumeIsolated { callback(url) }
        }
    }
}

/// Descriptor-pinned device/inode proof for one local gallery. POSIX only —
/// the Windows and Linux shells implement the same wire shape in Rust.
/// O_EVTONLY is deliberate: the proof can fstat a member without holding a
/// readable data descriptor or asking a dataless file to materialize.
private enum LocalGalleryOwnershipProbe {
    private struct Identity: Equatable {
        let device: UInt64
        let inode: UInt64

        init(_ value: stat) {
            device = UInt64(bitPattern: Int64(value.st_dev))
            inode = UInt64(value.st_ino)
        }

        var wire: [String: Any] {
            ["device": String(device), "inode": String(inode)]
        }
    }

    private static func unavailable(_ what: String = "Local gallery") -> BridgeError {
        .failed("\(what) is unavailable")
    }

    private static func dataless(_ value: stat) -> Bool {
        // sys/stat.h: SF_DATALESS — a cloud-backed placeholder whose bytes
        // are not local. Identity alone must never attest one as offline media.
        (value.st_flags & 0x40000000) != 0
    }

    private static func pathIdentity(_ path: String) throws -> Identity {
        var value = stat()
        guard lstat(path, &value) == 0 else { throw unavailable() }
        guard (value.st_mode & S_IFMT) == S_IFDIR, !dataless(value) else { throw unavailable() }
        return Identity(value)
    }

    private static func descriptorIdentity(_ descriptor: Int32) throws -> (stat, Identity) {
        var value = stat()
        guard fstat(descriptor, &value) == 0 else { throw unavailable() }
        return (value, Identity(value))
    }

    private static func validMemberName(_ id: String) -> Bool {
        guard !id.isEmpty, id.utf8.count <= 1024,
              !id.hasPrefix("."), !id.contains("/"), !id.contains("\\"),
              !id.unicodeScalars.contains(where: { scalar in
                  CharacterSet.controlCharacters.contains(scalar) || scalar.value == 0x7f
              })
        else { return false }
        let ext = (id as NSString).pathExtension.lowercased()
        return !ext.isEmpty && localGalleryImageExtensions.contains(ext)
    }

    static func probe(rootPath: String, itemIds: [String]) throws -> [String: Any] {
        guard itemIds.count <= 1000 else {
            throw BridgeError.failed("Invalid local gallery proof request")
        }
        var seen = Set<String>()
        for id in itemIds where !(validMemberName(id) && seen.insert(id).inserted) {
            throw BridgeError.failed("Invalid local gallery proof request")
        }

        let first = try pathIdentity(rootPath)
        let descriptor = rootPath.withCString { open($0, O_EVTONLY | O_NOFOLLOW | O_DIRECTORY) }
        guard descriptor >= 0 else { throw unavailable() }
        defer { close(descriptor) }
        let (rootMode, opened) = try descriptorIdentity(descriptor)
        guard (rootMode.st_mode & S_IFMT) == S_IFDIR, !dataless(rootMode), opened == first,
              try pathIdentity(rootPath) == opened else {
            throw BridgeError.failed("Local gallery changed while it was being proved")
        }

        var items: [[String: Any]] = []
        items.reserveCapacity(itemIds.count)
        for id in itemIds {
            let itemDescriptor = id.withCString { openat(descriptor, $0, O_EVTONLY | O_NOFOLLOW) }
            guard itemDescriptor >= 0 else { throw unavailable("Local gallery item") }
            defer { close(itemDescriptor) }
            let (itemMode, identity) = try descriptorIdentity(itemDescriptor)
            guard (itemMode.st_mode & S_IFMT) == S_IFREG, !dataless(itemMode) else {
                throw unavailable("Local gallery item")
            }
            items.append([
                "id": id,
                "device": String(identity.device),
                "inode": String(identity.inode),
            ])
        }

        let (_, finalIdentity) = try descriptorIdentity(descriptor)
        guard finalIdentity == opened, try pathIdentity(rootPath) == opened else {
            throw BridgeError.failed("Local gallery changed while it was being proved")
        }
        return ["root": opened.wire, "items": items]
    }
}

/// Run a blocking piece of work off the main actor.
///
/// The window must never stall while a vault record — megabytes of
/// ciphertext — is read or written.
private func offMain<T>(_ work: @escaping () throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
        DispatchQueue.global(qos: .userInitiated).async {
            do { continuation.resume(returning: try work()) }
            catch { continuation.resume(throwing: error) }
        }
    }
}

/// A command the shell could not carry out.
enum BridgeError: LocalizedError {
    case badArguments(String)
    case failed(String)

    var errorDescription: String? {
        switch self {
        case .badArguments(let why): return why
        case .failed(let why): return why
        }
    }
}
