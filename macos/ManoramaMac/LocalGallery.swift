import Foundation

/// A folder the user granted access to, remembered across launches.
///
/// The Mac's answer to "re-open the folder you picked last week" is a
/// **security-scoped bookmark** — a token the system issues when the user
/// picks a folder, which survives relaunch and re-grants access even under
/// the App Sandbox. The Tauri shell instead records the *path* in
/// `roots.json` and re-grants the runtime scope, which only works because
/// that app is not sandboxed: under the sandbox a plain path grants nothing.
///
/// This type is the boundary seam. It stores the bookmark, resolves it on
/// launch, and hands out a scoped URL whose access must be balanced by
/// `stopAccessingSecurityScopedResource()`.
struct ScopedFolder: Identifiable, Hashable {
    let id: UUID
    let name: String
    let url: URL
    /// The bookmark data — the only durable record of the grant.
    let bookmark: Data

    /// Resolve a bookmark to a live, security-scoped URL.
    ///
    /// `stale` comes back true when the folder has moved since the
    /// bookmark was made; the bookmark itself is still usable, and the
    /// caller should re-save the fresh one so the next launch is quiet.
    static func resolve(_ bookmark: Data, withoutMounting: Bool = false) -> (url: URL, stale: Bool)? {
        var stale = false
        var options: URL.BookmarkResolutionOptions = [.withSecurityScope]
        if withoutMounting { options.insert(.withoutMounting) }
        guard let url = try? URL(
            resolvingBookmarkData: bookmark,
            options: options,
            relativeTo: nil,
            bookmarkDataIsStale: &stale
        ) else { return nil }
        return (url, stale)
    }

    /// Ask the system for a bookmark for a URL the user just picked.
    static func makeBookmark(for url: URL) throws -> Data {
        try url.bookmarkData(
            options: [.withSecurityScope],
            includingResourceValuesForKeys: nil,
            relativeTo: nil
        )
    }
}

/// One gallery's metadata, derived from a folder at scan time.
struct LocalGallery: Identifiable, Hashable {
    let id: UUID
    let title: String
    /// Count of media files found — metadata only, never the bytes.
    let itemCount: Int
    /// Where the gallery came from: a folder on the Mac or a mounted card.
    let sourceKind: SourceKind

    enum SourceKind: String, Hashable {
        case folder
        case card

        var label: String { self == .card ? "Memory card" : "Folder on this Mac" }
    }
}

/// The native scanner — the Swift counterpart of `desktop/lib/local-scan.ts`.
///
/// Gallery roots never recurse; only a separately declared raw dump does.
enum LocalScanner {
    /// Formats the viewer can decode in a WKWebView. RAW and TIFF are out
    /// of scope for the same reason they are out of scope in the Tauri
    /// shell: listing a format the renderer cannot decode produces a dead
    /// frame.
    static let imageExtensions: Set<String> = [
        "jpg", "jpeg", "png", "webp", "avif", "heic", "heif",
    ]

    /// One referenced original. The path never leaves the device.
    struct Item: Hashable {
        /// Relative path inside the root — the stable id across rescans.
        let id: String
        let name: String
        let url: URL
    }

    static func isImageName(_ name: String) -> Bool {
        guard !name.hasPrefix(".") else { return false }
        let ext = (name as NSString).pathExtension.lowercased()
        return imageExtensions.contains(ext)
    }

    /// The same maximum a desktop scan applies — the constant itself lives
    /// in `packages/core/imagesource.ts` as `MAX_GALLERY_ITEMS` (1000), and
    /// this mirror exists because Swift cannot import it. Change one, change
    /// the other.
    static let maxGalleryItems = 1000

    /// What a scan found: the items that made the cap, and whether more
    /// were left out — the same contract `desktop/lib/local-scan.ts`
    /// reports as `truncated`.
    struct Result {
        let items: [Item]
        /// Uncapped match count, when the cap cut anything.
        let truncated: Int?
    }

    static func scan(root: URL) -> Result {
        var collected: [Item] = []

        guard let entries = try? FileManager.default.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) else { return Result(items: [], truncated: nil) }

        for entry in entries {
            let values = try? entry.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey])
            if values?.isRegularFile == true, isImageName(entry.lastPathComponent) {
                collected.append(Item(id: entry.lastPathComponent, name: entry.lastPathComponent, url: entry))
            }
        }

        // One deterministic order: relative path, natural collation, so a
        // rescan preserves positions for surviving files — and the cap cuts
        // the tail of that order, never an arbitrary subset.
        let sorted = collected.sorted { $0.id.localizedStandardCompare($1.id) == .orderedAscending }
        let truncated = sorted.count > maxGalleryItems ? sorted.count : nil
        return Result(items: Array(sorted.prefix(maxGalleryItems)), truncated: truncated)
    }

    /// A card is a mount under /Volumes that is not the boot volume.
    static func classify(root: URL) -> LocalGallery.SourceKind {
        let volumes = URL(fileURLWithPath: "/Volumes")
        let parent = root.deletingLastPathComponent()
        guard parent.path.hasPrefix(volumes.path) else { return .folder }
        return .card
    }
}
