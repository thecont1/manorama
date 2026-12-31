import Darwin
import Foundation

/// The object a raw-dump declaration refers to, independent of its pathname.
///
/// A bookmark preserves the grant, not the identity of the directory that
/// happens to occupy the resolved path today. Persisting both numbers lets
/// every raw-dump boundary reject a replacement before it is trusted.
struct NativeFileIdentity: Codable, Hashable {
    let device: UInt64
    let inode: UInt64

    init(device: UInt64, inode: UInt64) {
        self.device = device
        self.inode = inode
    }

    init?(_ metadata: stat) {
        self.device = UInt64(bitPattern: Int64(metadata.st_dev))
        self.inode = metadata.st_ino
    }

    init?(directoryAt url: URL) {
        var metadata = stat()
        guard url.path.withCString({ lstat($0, &metadata) }) == 0,
              metadata.st_mode & S_IFMT == S_IFDIR else { return nil }
        self.init(metadata)
    }

    func matches(_ metadata: stat) -> Bool {
        device == UInt64(bitPattern: Int64(metadata.st_dev)) && inode == metadata.st_ino
    }
}

/// The folders the media handler answers for.
///
/// The set changes when the user picks a folder — rarely. The media
/// handler asks about it for every photograph it serves — constantly.
/// So the list is computed once, on the main actor, and read from
/// whichever thread the request arrived on. Computing it per request meant
/// re-reading `roots.json` and re-resolving a security-scoped bookmark
/// for every single image, which is what a photograph gallery should
/// never be paying for.
final class GrantedRoots: @unchecked Sendable {
    private let lock = NSLock()
    private var roots: [URL] = []

    /// Replace the whole set.
    func replace(_ next: [URL]) {
        lock.lock()
        roots = next
        lock.unlock()
    }

    /// The roots as they stand right now.
    func all() -> [URL] {
        lock.lock()
        defer { lock.unlock() }
        return roots
    }
}

/// The durable record of which folders the user has granted access to.
///
/// Stored as JSON under Application Support, one entry per folder, each
/// carrying its security-scoped bookmark. The bookmark is the grant; the
/// path beside it is a convenience for display only and is re-derived from
/// the bookmark whenever it resolves.
///
/// Nothing here is a path the app trusts for access. Access is always
/// requested through `startAccessingSecurityScopedResource()` on a URL
/// resolved from the bookmark — the same rule the Tauri shell enforces
/// with its picker-provenance file, but with the system's own token
/// instead of a self-issued one.
final class FolderStore: ObservableObject {
    /// One remembered folder.
    struct Entry: Codable, Identifiable, Hashable {
        var id: UUID
        var name: String
        /// Bookmark data — base64 in JSON.
        var bookmark: String
        /// Whether the folder is still reachable. Recomputed on load.
        var isAvailable: Bool = true
        /// The source kind, kept so the UI can label it without re-stat'ing.
        var sourceKind: String = "folder"
        /// Whether this folder is part of the raw dump the events page
        /// groups into events. Several entries may carry it on macOS.
        var isRawDump: Bool = false
        /// Device and inode of the directory actually chosen as the dump.
        /// Nil is a legacy declaration and is never treated as trusted.
        var rawDumpRootIdentity: NativeFileIdentity? = nil
        /// Whether this declared folder currently contributes to scans.
        var rawDumpSelected: Bool = true
        /// Empty for the original bare ids; otherwise this entry's UUID,
        /// lowercased. Removed declarations keep it so existing ids stay stable.
        var rawDumpNamespace: String? = nil
        /// The volume UUID the pinned identity was last seen on.
        var rawDumpVolume: String? = nil
        /// The identity behind the original bare scope, fixed once assigned.
        var rollScopeIdentity: NativeFileIdentity? = nil

        /// The memberwise initialiser, written out because the custom
        /// `init(from:)` below takes the synthesised one away, and
        /// `add(folder:)` needs it.
        init(
            id: UUID,
            name: String,
            bookmark: String,
            isAvailable: Bool = true,
            sourceKind: String = "folder",
            isRawDump: Bool = false,
            rawDumpRootIdentity: NativeFileIdentity? = nil,
            rawDumpSelected: Bool = true,
            rawDumpNamespace: String? = nil,
            rawDumpVolume: String? = nil,
            rollScopeIdentity: NativeFileIdentity? = nil
        ) {
            self.id = id
            self.name = name
            self.bookmark = bookmark
            self.isAvailable = isAvailable
            self.sourceKind = sourceKind
            self.isRawDump = isRawDump
            self.rawDumpRootIdentity = rawDumpRootIdentity
            self.rawDumpSelected = rawDumpSelected
            self.rawDumpNamespace = rawDumpNamespace
            self.rawDumpVolume = rawDumpVolume
            self.rollScopeIdentity = rollScopeIdentity
        }

        private enum CodingKeys: String, CodingKey {
            case id, name, bookmark, isAvailable, sourceKind, isRawDump, rawDumpRootIdentity
            case rawDumpSelected, rawDumpNamespace, rawDumpVolume, rollScopeIdentity
        }

        /*
         * Explicit decoding, and it is not a style choice.
         *
         * `load()` decodes with `try?`, so a single missing key is not an
         * error the user can be shown — it is every folder grant in the
         * file vanishing on launch, with the library empty and nothing
         * said about why. `isRawDump` is exactly such a key: the
         * `folders.json` written before this feature has no such field,
         * and the synthesised decoder asks for a non-optional property by
         * name whatever default it carries. So every field that has a
         * default is read with `decodeIfPresent` and answered with its own
         * default, and the boundary suite proves it against a hand-written
         * legacy file rather than against this type's encoder.
         */
        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            id = try container.decode(UUID.self, forKey: .id)
            name = try container.decode(String.self, forKey: .name)
            bookmark = try container.decode(String.self, forKey: .bookmark)
            isAvailable = try container.decodeIfPresent(Bool.self, forKey: .isAvailable) ?? true
            sourceKind = try container.decodeIfPresent(String.self, forKey: .sourceKind) ?? "folder"
            isRawDump = try container.decodeIfPresent(Bool.self, forKey: .isRawDump) ?? false
            rawDumpRootIdentity = try container.decodeIfPresent(NativeFileIdentity.self, forKey: .rawDumpRootIdentity)
            rawDumpSelected = try container.decodeIfPresent(Bool.self, forKey: .rawDumpSelected) ?? true
            rawDumpNamespace = try container.decodeIfPresent(String.self, forKey: .rawDumpNamespace)
            rawDumpVolume = try container.decodeIfPresent(String.self, forKey: .rawDumpVolume)
            rollScopeIdentity = try container.decodeIfPresent(NativeFileIdentity.self, forKey: .rollScopeIdentity)
        }
    }

    @Published private(set) var entries: [Entry] = []

    private let fileURL: URL

    init(fileURL: URL? = nil, configDir: URL? = nil) {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        let defaultDir = configDir ?? base.appendingPathComponent("in.thecontrarian.manorama.desktop", isDirectory: true)
        try? FileManager.default.createDirectory(at: defaultDir, withIntermediateDirectories: true)
        let targetURL = fileURL ?? defaultDir.appendingPathComponent("folders.json")
        self.fileURL = targetURL

        // Migrate legacy `in.thecontrarian.manorama.mac/folders.json` when using the default store location.
        if fileURL == nil, !FileManager.default.fileExists(atPath: targetURL.path) {
            let legacyURL = base
                .appendingPathComponent("in.thecontrarian.manorama.mac", isDirectory: true)
                .appendingPathComponent("folders.json")
            if FileManager.default.fileExists(atPath: legacyURL.path) {
                try? FileManager.default.copyItem(at: legacyURL, to: targetURL)
                try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: targetURL.path)
            }
        }
        load()
    }

    // MARK: - Persistence

    private func load() {
        guard let data = try? Data(contentsOf: fileURL) else { return }
        let decoder = JSONDecoder()
        guard var decoded = try? decoder.decode([Entry].self, from: data) else { return }
        // Availability is runtime truth, not stored truth: a folder can be
        // ejected while the app is closed.
        var migrated = false
        for index in decoded.indices {
            decoded[index].isAvailable = resolve(decoded[index]) != nil
            guard decoded[index].isRawDump, decoded[index].rawDumpNamespace == nil else { continue }
            if decoded.contains(where: { $0.rawDumpNamespace == "" }) {
                decoded[index].rawDumpNamespace = decoded[index].id.uuidString.lowercased()
            } else {
                decoded[index].rawDumpNamespace = ""
                if decoded[index].rollScopeIdentity == nil {
                    decoded[index].rollScopeIdentity = decoded[index].rawDumpRootIdentity
                }
            }
            migrated = true
        }
        entries = decoded
        if migrated { save() }
    }

    private func save() {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(entries) else { return }
        let parent = fileURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        let tmp = parent.appendingPathComponent(".\(fileURL.lastPathComponent).tmp")
        try? data.write(to: tmp, options: [.atomic])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmp.path)
        if FileManager.default.fileExists(atPath: fileURL.path) {
            _ = try? FileManager.default.replaceItemAt(fileURL, withItemAt: tmp)
        } else {
            try? FileManager.default.moveItem(at: tmp, to: fileURL)
        }
    }

    // MARK: - Access

    /// Resolve an entry to a live scoped URL.
    ///
    /// Returns nil when the bookmark no longer resolves — the folder moved
    /// and macOS could not follow it, or the grant was revoked.
    ///
    /// This is a pure read, and it stays one: `resolve` is called from the
    /// media handler's queue for every photograph the shell serves, so a
    /// write in here would mutate published state off the main thread.
    /// Stale bookmarks are renewed by `renewStaleBookmarks()`.
    func resolve(_ entry: Entry) -> URL? {
        guard let data = Data(base64Encoded: entry.bookmark) else { return nil }
        // A raw dump answers its own availability question, so resolving
        // one must never spin a drive up for it; a gallery keeps the older
        // behaviour of letting the system mount what the owner asked to see.
        guard let (url, _) = ScopedFolder.resolve(data, withoutMounting: entry.isRawDump) else { return nil }
        return url
    }

    /// Renew the bookmarks of folders that have moved.
    ///
    /// A stale bookmark still resolves — the folder works — but macOS
    /// charges for resolving it on every later launch. The renewal is a
    /// write, so it happens here, in one pass, rather than inside `resolve`.
    func renewStaleBookmarks() {
        var changed = false
        for index in entries.indices {
            guard let data = Data(base64Encoded: entries[index].bookmark),
                  let (url, stale) = ScopedFolder.resolve(data, withoutMounting: entries[index].isRawDump),
                  stale,
                  let fresh = try? ScopedFolder.makeBookmark(for: url) else { continue }
            entries[index].bookmark = fresh.base64EncodedString()
            changed = true
        }
        if changed { save() }
    }

    /// Entries with a scope already opened this process. `startAccessing`
    /// consumes a kernel resource and must be balanced; re-taking a scope
    /// on every launch, remount, and dedupe check stacks unbalanced starts
    /// on the same root, so open scopes are tracked per entry instead.
    private var openScopes: [UUID: URL] = [:]

    /// Open a security scope for an entry — once, not per call. The caller
    /// must balance a granted scope with `stopAccessingSecurityScopedResource()`.
    ///
    /// `startAccessing` returning false is not fatal — an unsandboxed app
    /// already has access to a user-chosen path, and the system reports
    /// false when no scope is needed.
    func startAccess(_ entry: Entry) -> URL? {
        guard let url = resolve(entry) else { return nil }
        if let open = openScopes[entry.id] {
            if open.standardizedFileURL == url.standardizedFileURL { return open }
            stopAccess(entry.id)
        }
        if url.startAccessingSecurityScopedResource() {
            openScopes[entry.id] = url
        }
        return url
    }

    /// Release one entry's security scope when its volume is going away.
    /// Keeping the scope across an unmount makes the entry look open forever,
    /// so the next mount would never re-take the access the kernel expects.
    func stopAccess(_ id: UUID) {
        guard let url = openScopes.removeValue(forKey: id) else { return }
        url.stopAccessingSecurityScopedResource()
    }

    /// Test-visible bookkeeping for the balanced-scope invariant above.
    func hasOpenScope(_ id: UUID) -> Bool {
        openScopes[id] != nil
    }

    /// Add a folder the user just picked in an `NSOpenPanel` (or backfilled
    /// from a picker-provenance root). Deduplicates if the same path is
    /// already remembered.
    func add(folder url: URL) -> Entry? {
        let wanted = url.standardizedFileURL
        for existing in entries {
            if let resolved = resolve(existing), resolved.standardizedFileURL == wanted {
                _ = startAccess(existing)
                return existing
            }
        }
        guard let bookmark = try? ScopedFolder.makeBookmark(for: url) else { return nil }
        let entry = Entry(
            id: UUID(),
            name: url.lastPathComponent.isEmpty ? "Folder" : url.lastPathComponent,
            bookmark: bookmark.base64EncodedString(),
            isAvailable: true,
            sourceKind: LocalScanner.classify(root: url).rawValue
        )
        entries.append(entry)
        save()
        return entry
    }

    func remove(_ entry: Entry) {
        entries.removeAll { $0.id == entry.id }
        save()
    }

    /// Re-check every entry after a mount change or a rescan.
    func refreshAvailability() {
        renewStaleBookmarks()
        for index in entries.indices {
            entries[index].isAvailable = resolve(entries[index]) != nil
        }
    }

    /// Resolve every entry, returning only the live ones.
    func availableFolders() -> [(entry: Entry, url: URL)] {
        entries.compactMap { entry in
            resolve(entry).map { (entry, $0) }
        }
    }

    /// Every granted root, resolved.
    ///
    /// The bridge needs this to decide whether a path the page named is one
    /// the user actually granted. A root that no longer resolves is not
    /// granted, so it is not listed.
    func grantedRoots() -> [URL] {
        entries.compactMap { resolve($0) }
    }

    /// Take the security scope for a root the user has already chosen.
    ///
    /// The path is only a lookup key: the grant is the bookmark, and a path
    /// that matches no bookmark grants nothing. Returns the scoped URL when
    /// the root was known.
    @discardableResult
    func grantIfKnown(_ path: String) -> URL? {
        let wanted = URL(fileURLWithPath: path).standardizedFileURL
        for entry in entries {
            guard let url = resolve(entry),
                  url.standardizedFileURL == wanted else { continue }
            _ = startAccess(entry)
            return url
        }
        return nil
    }

    // MARK: - The raw dump

    /// The trusted raw-dump declarations.
    ///
    /// Older files can carry `isRawDump` without an identity. They remain
    /// visible as declarations in `entries`, but require a fresh pick rather
    /// than becoming an authority merely because the old JSON said so.
    var rawDumpEntries: [Entry] {
        entries.filter { $0.isRawDump }
    }

    /// The first active-compatible declaration, kept for callers that still
    /// need one representative root.
    var rawDumpEntry: Entry? {
        rawDumpEntries.first { $0.rawDumpRootIdentity != nil }
    }

    /// The entry owning the original bare namespace, declared or removed.
    /// Its UUID remains the constant source id for existing indexes and vaults.
    var rawDumpAnchor: Entry? {
        entries.first { $0.rawDumpNamespace == "" }
    }

    /// Declare one verified folder as part of the raw dump. Re-picking a
    /// declaration re-pins it; other declarations are left alone.
    ///
    /// The identity comes from the object pinned when the user picked it, not
    /// from a later pathname lookup. Returns false for an unknown entry.
    @discardableResult
    func markRawDump(_ id: UUID, identity: NativeFileIdentity, volume: String? = nil) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return false }
        if entries[index].rawDumpNamespace == nil {
            if entries.contains(where: { $0.rawDumpNamespace == "" }) {
                entries[index].rawDumpNamespace = entries[index].id.uuidString.lowercased()
            } else {
                entries[index].rawDumpNamespace = ""
                entries[index].rollScopeIdentity = identity
            }
        }
        if entries[index].rawDumpNamespace == "", entries[index].rollScopeIdentity == nil {
            entries[index].rollScopeIdentity = identity
        }
        entries[index].isRawDump = true
        entries[index].rawDumpRootIdentity = identity
        entries[index].rawDumpVolume = volume ?? entries[index].rawDumpVolume
        entries[index].rawDumpSelected = true
        save()
        return true
    }

    /// Re-pin an entry after a remount or an explicit reselection.
    @discardableResult
    func repinRawDump(_ id: UUID, identity: NativeFileIdentity, volume: String? = nil) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return false }
        entries[index].rawDumpRootIdentity = identity
        if let volume { entries[index].rawDumpVolume = volume }
        save()
        return true
    }

    @discardableResult
    func setRawDumpSelected(_ id: UUID, selected: Bool) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id && $0.isRawDump }) else { return false }
        entries[index].rawDumpSelected = selected
        save()
        return true
    }

    /// Remove one declaration while keeping the folder grant and namespace.
    @discardableResult
    func clearRawDumpMark(_ id: UUID) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return false }
        entries[index].isRawDump = false
        entries[index].rawDumpSelected = true
        save()
        return true
    }

    /// Clearing the dump declaration does not revoke folder grants or the
    /// namespaces existing item ids already depend on.
    func clearRawDumpMark() {
        guard entries.contains(where: \.isRawDump) else { return }
        for index in entries.indices {
            entries[index].isRawDump = false
            entries[index].rawDumpSelected = true
        }
        save()
    }

}
