import CoreServices
import Foundation
import ImageIO
import Vision

/*
 * The macOS half of the event pipeline: what is remembered between
 * launches, what it costs to remember it, what the page is told, and the
 * one thing that notices when the folder changes underneath.
 *
 * The four pieces live together because they are one argument. The cache
 * exists so a scan is cheap; the cheap status exists so the page can ask
 * whether a cache is worth using without paying for it; the probe exists
 * so the cheap scan can still be right about the one boundary the
 * timestamps cannot settle; the watcher exists so a stale cache is never
 * discovered by the user.
 */

// MARK: - The index store

/// What `get_raw_dump_status` needs from the cache, and nothing else.
struct RawDumpIndexSummary {
    let lastIndexedAt: Date?
    let eventCount: Int
    let screenshotCount: Int
}

/// A scan's answer, plus what it was a scan of.
///
/// `RawDumpScanReport` is the core's type and the core does not know about
/// paths. The root travels beside it rather than inside it, so the shared
/// report stays the shared report.
struct RawDumpScanOutcome {
    let report: RawDumpScanReport
    let rootPath: String
    let roots: [String: String]
    let label: String
    /// Displayed-pixel dimensions keyed by member id, projected from the
    /// same cache the events were clustered from. Ids whose headers never
    /// yielded geometry — cloud stubs, truncated files — are absent rather
    /// than guessed.
    let dimensions: [String: (width: UInt32, height: UInt32)]
    /// Original byte lengths keyed by member id, for truthful copy sizing.
    let byteSizes: [String: UInt64]
}

/// One folder taking part in a scan, with the namespace its item ids carry.
struct RawDumpScanSource {
    let entryId: UUID
    let namespace: String
    let root: EventAssetSupport.VerifiedRoot
    let label: String

    func fullID(_ relativePath: String) -> String {
        namespace.isEmpty ? relativePath : namespace + "/" + relativePath
    }

    static func namespace(of id: String, known: Set<String>) -> String {
        guard let slash = id.firstIndex(of: "/") else { return "" }
        let first = String(id[..<slash])
        return known.contains(first) ? first : ""
    }

    static func relativeID(_ id: String, known: Set<String>) -> String? {
        guard let slash = id.firstIndex(of: "/") else { return id }
        let namespace = String(id[..<slash])
        guard known.contains(namespace) else { return id }
        guard namespace != "", id.count > namespace.count + 1 else { return nil }
        return String(id.dropFirst(namespace.count + 1))
    }
}

/// The shell's memory of the raw dump: `events-index.json`.
///
/// One file in the app's private directory holding the header read of every
/// frame plus the events made from them, at mode 0600 like every other
/// private document here. It is deliberately *not* on the
/// `read_private_file` allowlist: the page asks for what it wants by name,
/// and never gets to read — let alone write — a cache it did not ask for.
///
/// A class with a lock rather than a struct, for one reason: the walk runs
/// on a background queue and the status poll may run there too, and the
/// thing they must not both do is decode a multi-megabyte file in order to
/// answer a number as small as `eventCount`.
final class RawDumpEventStore: @unchecked Sendable {
    let indexURL: URL

    /// How many times the index file has actually been decoded.
    ///
    /// "Status is cheap" is a claim about the *second* call, and a
    /// stopwatch in a test is a flake waiting to happen, so the store keeps
    /// the count the boundary suite asserts on.
    private(set) var summaryDecodes = 0

    private let stateLock = NSLock()
    private let scanLock = NSLock()
    private var memo: Memo?

    /// The memoised numbers, and the file they were read from.
    private struct Memo {
        struct Stamp: Equatable {
            let size: Int64
            let modified: TimeInterval
        }
        let stamp: Stamp?
        let summary: RawDumpIndexSummary
        let index: EventIndex?
    }

    init(configDir: URL) {
        indexURL = configDir.appendingPathComponent("events-index.json")
    }

    // MARK: Status

    /// The cache's three numbers, memoised against the file's size and
    /// modification date.
    ///
    /// A repeated poll is one `stat`, not one decode: the page is allowed
    /// to ask whether anything has changed as often as it likes, and a
    /// 50,000-frame cache is several megabytes of JSON that has not moved.
    func summary() -> RawDumpIndexSummary {
        stateLock.lock()
        defer { stateLock.unlock() }
        let stamp = Self.stamp(of: indexURL)
        if let memo, memo.stamp == stamp {
            return memo.summary
        }
        let index = readIndex()
        let summary = Self.summary(of: index)
        memo = Memo(stamp: stamp, summary: summary, index: index)
        // A missing file is not a decode; the cold answer for "no cache
        // yet" costs nothing.
        if stamp != nil { summaryDecodes += 1 }
        return summary
    }

    /// Adopt the numbers just written, so the first status after a scan is
    /// also free.
    private func remember(_ index: EventIndex) {
        stateLock.lock()
        defer { stateLock.unlock() }
        memo = Memo(stamp: Self.stamp(of: indexURL), summary: Self.summary(of: index), index: index)
    }

    private static func summary(of index: EventIndex?) -> RawDumpIndexSummary {
        RawDumpIndexSummary(
            lastIndexedAt: index?.source.lastIndexedAt,
            eventCount: index?.events.count ?? 0,
            screenshotCount: index?.screenshotItemIds.count ?? 0
        )
    }

    private static func stamp(of url: URL) -> Memo.Stamp? {
        guard let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey]),
              let size = values.fileSize,
              let modified = values.contentModificationDate else { return nil }
        return Memo.Stamp(size: Int64(size), modified: modified.timeIntervalSince1970)
    }


    /// Per-folder membership counts for the macOS status answer, memoised by
    /// the same file stamp as the summary. Several folders make the counts
    /// necessary; they must not turn the status poll back into a decode.
    func itemCountsByNamespace(knownNamespaces: Set<String>) -> [String: Int] {
        _ = summary()
        guard let index = cachedIndex() else { return [:] }
        var counts: [String: Int] = [:]
        for id in index.itemCache.keys {
            counts[RawDumpScanSource.namespace(of: id, known: knownNamespaces), default: 0] += 1
        }
        for id in (index.parked ?? [:]).keys {
            counts[RawDumpScanSource.namespace(of: id, known: knownNamespaces), default: 0] += 1
        }
        return counts
    }

    /// Whether every id is a member of the persisted scan index. Copying is
    /// the one place where syntactic validity is not enough: a renderer may
    /// never turn a well-formed path into authority the scan did not grant.
    func containsIndexedItems(_ ids: [String]) -> Bool {
        stateLock.lock()
        let memoized = memo?.index
        stateLock.unlock()
        guard let index = memoized ?? readIndex() else { return false }
        let members = Set(index.itemCache.keys)
        return ids.allSatisfy { members.contains($0) }
    }

    // MARK: Reading and writing

    /// The cache as it stands on disk, or nil — missing, unreadable, or
    /// written under a schema this build does not know. A cache that cannot
    /// be trusted is a cache that gets rebuilt, never one guessed from.
    func readIndex() -> EventIndex? {
        guard let data = try? Data(contentsOf: indexURL) else { return nil }
        return try? EventIndex.decode(data)
    }

    private func cachedIndex() -> EventIndex? {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard let memo, memo.stamp == Self.stamp(of: indexURL) else { return nil }
        return memo.index
    }

    /// Write at mode 0600, atomically, through the shell's one writer —
    /// `events-index.json` holds every timestamp and coordinate the dump
    /// ever gave up, which is precisely the profile of a private file.
    private func write(_ index: EventIndex) throws {
        let data: Data
        do {
            data = try EventIndex.encode(index)
        } catch {
            throw BridgeError.failed("the event cache could not be encoded")
        }
        do {
            try NativeBridge.write0600(to: indexURL, data: data)
        } catch {
            throw BridgeError.failed("the event cache could not be saved")
        }
    }

    /// Forget the dump entirely. `clear_raw_dump_root` calls this: leaving
    /// a timeline of someone's old dump in the app's private directory
    /// because the user changed their mind is not a thing this app does.
    func deleteIndex() {
        scanLock.lock()
        defer { scanLock.unlock() }
        deleteIndexLocked()
    }

    private func deleteIndexLocked() {
        if FileManager.default.fileExists(atPath: indexURL.path) {
            try? FileManager.default.removeItem(at: indexURL)
        }
        stateLock.lock()
        defer { stateLock.unlock() }
        memo = nil
    }

    // MARK: Scanning

    /// Walk the active dump folders, read what has changed, and cluster one
    /// combined timeline. Serialised: watcher nudges and clicks must not
    /// decode or write the cache in completion order.
    func scan(
        root: URL,
        deviceId: String,
        sourceId: String,
        label: String,
        force: Bool,
        config: ClusteringConfig = ClusteringConfig(),
        onProgress: ((Int, Int) -> Void)? = nil,
        shouldContinue: (() -> Bool)? = nil
    ) throws -> RawDumpScanOutcome {
        try scan(
            root: EventAssetSupport.openRoot(root, expected: nil),
            deviceId: deviceId,
            sourceId: sourceId,
            label: label,
            force: force,
            config: config,
            onProgress: onProgress,
            shouldContinue: shouldContinue
        )
    }

    func scan(
        root: EventAssetSupport.VerifiedRoot,
        deviceId: String,
        sourceId: String,
        label: String,
        force: Bool,
        config: ClusteringConfig = ClusteringConfig(),
        onProgress: ((Int, Int) -> Void)? = nil,
        shouldContinue: (() -> Bool)? = nil
    ) throws -> RawDumpScanOutcome {
        let entryId = UUID(uuidString: sourceId) ?? UUID()
        return try scan(
            sources: [RawDumpScanSource(entryId: entryId, namespace: "", root: root, label: label)],
            declaredNamespaces: [""],
            deviceId: deviceId,
            sourceId: sourceId,
            label: label,
            force: force,
            config: config,
            onProgress: onProgress,
            shouldContinue: shouldContinue
        )
    }

    /// Walk the active dump folders, read what has changed, and cluster one
    /// combined timeline.
    ///
    /// Serialised: a page that refreshes twice — a watcher nudge and a
    /// click — must not decode the dumps twice, and must not write the cache
    /// in whichever order the two walks happened to finish.
    ///
    /// - Throws: when an active root cannot be opened, or the cache cannot be
    ///   saved. A walk failure is never swallowed into an empty timeline.
    func scan(
        sources: [RawDumpScanSource],
        declaredNamespaces: Set<String>,
        deviceId: String,
        sourceId: String,
        label: String,
        force: Bool,
        config: ClusteringConfig = ClusteringConfig(),
        validate: (() throws -> Void)? = nil,
        onProgress: ((Int, Int) -> Void)? = nil,
        shouldContinue: (() -> Bool)? = nil
    ) throws -> RawDumpScanOutcome {
        scanLock.lock()
        defer { scanLock.unlock() }
        guard !sources.isEmpty else { throw BridgeError.failed("no Camera Roll folders are switched on") }
        for source in sources where !source.root.isStillCurrent() {
            throw EventAssetSupportError.reselectionRequired
        }
        var files: [DumpedFile] = []
        var roots: [String: String] = [:]
        for source in sources {
            let found = try FolderDumpScanner.enumerate(root: source.root)
            roots[source.namespace] = source.root.url.path
            if source.namespace.isEmpty {
                files.append(contentsOf: found)
            } else {
                files.append(contentsOf: found.map { file in
                    DumpedFile(
                        url: file.url,
                        relativePath: source.fullID(file.relativePath),
                        modificationDate: file.modificationDate,
                        creationDate: file.creationDate,
                        pixelsAreLocal: file.pixelsAreLocal,
                        byteSize: file.byteSize
                    )
                })
            }
        }
        if sources.count > 1 {
            files.sort { $0.relativePath.localizedStandardCompare($1.relativePath) == .orderedAscending }
        }
        let indexedAt = Date()
        let existing = cachedIndex() ?? readIndex()
        // A fingerprint mismatch is a rebuild, not a merge. The frames in
        // such a cache were read for another device, another anchor, or
        // under a schema that no longer means what it says, and mixing a
        // foreign timeline into this one would produce events about a
        // camera roll nobody has here.
        let compatible = existing?.matches(deviceId: deviceId, sourceId: sourceId) ?? false
        let reusable = !force && compatible
        let configChanged = existing.map { reusable && $0.config != config } ?? false
        let labelChanged = existing.map { reusable && $0.source.label != label } ?? false
        // Events grouped under older rules are regrouped from the headers
        // already here; no photograph is opened again for it.
        let regroup = existing.map { reusable && $0.groupingVersion != EventClusterer.groupingVersion } ?? false
        var base = reusable ? existing! : EventIndex(
            source: EventIndex.SourceFingerprint(
                deviceId: deviceId,
                sourceId: sourceId,
                sourceKind: EventIndex.folderSourceKind,
                label: label,
                lastIndexedAt: indexedAt
            ),
            config: config
        )
        // The knobs are recorded as the ones that produced these events, so
        // the sentence beside a boundary stays true even if the defaults
        // move under a future build.
        base.config = config
        // A folder may have been renamed since the last scan.
        base.source.label = label
        base.groupingVersion = EventClusterer.groupingVersion
        // A forced walk rebuilds the active rows from disk, but it says
        // nothing about a folder the walk cannot see: the cached rows are
        // only ever wrong when the cache itself belongs to another device
        // or anchor, which is what compatible already answers. Seeding
        // both sides from it is also what lets a folder switched off since
        // the last scan park its rows instead of losing them.
        var previous = compatible ? (existing?.itemCache ?? [:]) : [:]
        var parked = compatible ? (existing?.parked ?? [:]) : [:]
        let activeNamespaces = Set(sources.map(\.namespace))
        let inactiveNamespaces = declaredNamespaces.subtracting(activeNamespaces)
        var membershipMoved = false

        for (id, item) in parked {
            let namespace = RawDumpScanSource.namespace(of: id, known: declaredNamespaces)
            if activeNamespaces.contains(namespace) {
                previous[id] = item
                parked.removeValue(forKey: id)
                membershipMoved = true
            } else if !declaredNamespaces.contains(namespace) {
                parked.removeValue(forKey: id)
                membershipMoved = true
            }
        }
        for (id, item) in previous {
            let namespace = RawDumpScanSource.namespace(of: id, known: declaredNamespaces)
            if inactiveNamespaces.contains(namespace) {
                parked[id] = item
                previous.removeValue(forKey: id)
                membershipMoved = true
            } else if !declaredNamespaces.contains(namespace) {
                previous.removeValue(forKey: id)
                membershipMoved = true
            }
        }

        // A vanished file leaves the cache and the screenshot list, but only
        // when its owning folder was actually walked; parked rows are memory,
        // not evidence that an offline drive is empty.
        let present = Set(files.map(\.relativePath))
        let absent = previous.keys.filter { !present.contains($0) }
        if !absent.isEmpty {
            for id in absent { previous.removeValue(forKey: id) }
            membershipMoved = true
        }
        var cache = previous
        if force {
            cache = [:]
            membershipMoved = true
        }
        var metadataBase = base
        metadataBase.itemCache = cache
        let pending = files.filter { file in
            force || cache[file.relativePath] == nil
                || metadataBase.needsMetadataRead(id: file.relativePath, fileModTime: file.modificationDate?.timeIntervalSince1970)
        }
        let records = try FolderDumpScanner.ingestMany(pending, onProgress: onProgress, shouldContinue: shouldContinue)
        var headersRead = 0
        for (file, record) in zip(pending, records) {
            if record.headerWasOpened { headersRead += 1 }
            if let item = record.item {
                cache[file.relativePath] = item
            } else {
                // A frame with no time at all has no row: an event cannot
                // be built around a guess.
                cache.removeValue(forKey: file.relativePath)
            }
        }
        for (id, item) in cache {
            let namespace = RawDumpScanSource.namespace(of: id, known: declaredNamespaces)
            if inactiveNamespaces.contains(namespace) {
                parked[id] = item
                cache.removeValue(forKey: id)
                membershipMoved = true
            }
        }
        if parked.isEmpty { parked = [:] }

        func outcome(for index: EventIndex, reads: Int) -> RawDumpScanOutcome {
            var dimensions: [String: (width: UInt32, height: UInt32)] = [:]
            var byteSizes: [String: UInt64] = [:]
            for (id, item) in index.itemCache {
                if let width = item.width, let height = item.height {
                    dimensions[id] = (width, height)
                }
                if let size = item.byteSize { byteSizes[id] = size }
            }
            let bare = roots[""]
            let rootPath = bare ?? sources.first.map { roots[$0.namespace] ?? $0.root.url.path } ?? ""
            return RawDumpScanOutcome(
                report: RawDumpScanReport(
                    clusters: index.events,
                    screenshotCount: index.screenshotItemIds.count,
                    metadataReadCount: reads,
                    eventCount: index.events.count,
                    lastIndexedAt: index.source.lastIndexedAt
                ),
                rootPath: rootPath,
                roots: roots,
                label: label,
                dimensions: dimensions,
                byteSizes: byteSizes
            )
        }
        let changed = force || !reusable || configChanged || labelChanged || regroup || membershipMoved || !pending.isEmpty
        if !changed, let existing {
            for source in sources where !source.root.isStillCurrent() {
                throw EventAssetSupportError.reselectionRequired
            }
            try validate?()
            return outcome(for: existing, reads: 0)
        }

        // Clustering always runs over the whole active cached timeline. Half
        // a walk's frames cannot say whether a session ended, and the pass is
        // microseconds for tens of thousands of rows.
        let resolvers = Dictionary(uniqueKeysWithValues: sources.map { ($0.namespace, $0.root.url) })
        let result = EventClusterer(
            sourceId: sourceId,
            config: config,
            probe: VisionBoundaryProbe { id in
                let namespace = RawDumpScanSource.namespace(of: id, known: declaredNamespaces)
                guard let root = resolvers[namespace],
                      let relative = RawDumpScanSource.relativeID(id, known: declaredNamespaces) else { return nil }
                return root.appendingPathComponent(relative)
            }
        ).cluster(Array(cache.values))
        for source in sources where !source.root.isStillCurrent() {
            throw EventAssetSupportError.reselectionRequired
        }
        try validate?()
        var next = base.applying(result, itemCache: cache, indexedAt: indexedAt)
        next.parked = parked.isEmpty ? nil : parked
        try write(next)
        do {
            for source in sources where !source.root.isStillCurrent() {
                throw EventAssetSupportError.reselectionRequired
            }
        } catch {
            // The walk's answer cannot be trusted against a root that moved
            // underneath it, but the answer that was here before it can:
            // put it back rather than throwing every folder's cache away
            // with the partial write.
            if let existing {
                try? write(existing)
                // The memo may still hold this scan's write — a status
                // poll that landed inside it memoizes what it reads — so
                // the next read must answer from the restored file, not
                // from memory of the index that was just rolled back.
                stateLock.lock()
                memo = nil
                stateLock.unlock()
            } else {
                deleteIndexLocked()
            }
            throw error
        }
        remember(next)
        return outcome(for: next, reads: headersRead)
    }

    /// Remove one folder's active and parked rows inside the scan lock, so a
    /// walk already in flight cannot finish later and restore them.
    func pruneNamespaces(_ namespaces: Set<String>, known: Set<String>) throws {
        scanLock.lock()
        defer { scanLock.unlock() }
        guard var index = cachedIndex() ?? readIndex() else { return }
        func owner(of id: String) -> String {
            guard let slash = id.firstIndex(of: "/") else { return "" }
            let first = String(id[..<slash])
            return known.contains(first) || namespaces.contains(first) ? first : ""
        }
        index.itemCache = index.itemCache.filter { !namespaces.contains(owner(of: $0.key)) }
        if var parked = index.parked {
            parked = parked.filter { !namespaces.contains(owner(of: $0.key)) }
            index.parked = parked.isEmpty ? nil : parked
        }
        index.screenshotItemIds = index.screenshotItemIds.filter { !namespaces.contains(owner(of: $0)) }
        index.events = index.events.compactMap { event in
            let itemIds = event.itemIds.filter { !namespaces.contains(owner(of: $0)) }
            guard !itemIds.isEmpty else { return nil }
            let subDays = event.subDays?.compactMap { day -> EventDayGroup? in
                let dayIds = day.itemIds.filter { !namespaces.contains(owner(of: $0)) }
                guard !dayIds.isEmpty else { return nil }
                return EventDayGroup(id: day.id, date: day.date, itemIds: dayIds)
            }
            return EventCluster(
                id: event.id,
                startDate: event.startDate,
                endDate: event.endDate,
                isMultiDay: event.isMultiDay,
                coverItemId: itemIds.contains(event.coverItemId) ? event.coverItemId : itemIds[0],
                itemIds: itemIds,
                subDays: subDays?.isEmpty == false ? subDays : nil
            )
        }
        index.groupingVersion = nil
        // No `try?` — a write that fails leaves the removed namespace on
        // disk, and a memo stamped anyway would hide that until restart.
        // The caller learns the failure and the next attempt retries.
        try write(index)
        remember(index)
    }

}

// MARK: - The wire

/// The bridge's raw-dump replies, built in one place.
///
/// The index stores seconds — `EventIndex`'s own date strategy, shared with
/// iOS — and the contract carries milliseconds. That multiplication
/// happens here and nowhere else on this platform: a command that formats a
/// date by hand is a command that will quietly disagree with its own cache.
enum RawDumpWire {
    static func millis(_ date: Date) -> Int64 {
        Int64((date.timeIntervalSince1970 * 1000).rounded())
    }

    static func pick(label: String, itemCount: Int, rootPath: String) -> [String: Any] {
        ["label": label, "itemCount": itemCount, "rootPath": rootPath]
    }

    static func status(_ status: RawDumpStatus) -> [String: Any] {
        var reply: [String: Any] = [
            "configured": status.configured,
            "label": status.label ?? NSNull(),
            "isAvailable": status.isAvailable,
            "lastIndexedAt": status.lastIndexedAt.map(millis) ?? NSNull(),
            "eventCount": status.eventCount,
        ]
        if let folders = status.folders {
            reply["folders"] = folders.map { folder in
                var row: [String: Any] = [
                    "id": folder.id,
                    "label": folder.label,
                    "location": folder.location,
                    "selected": folder.selected,
                    "isAvailable": folder.isAvailable,
                    "needsReselection": folder.needsReselection,
                    "itemCount": folder.itemCount,
                ]
                if let namespace = folder.namespace { row["namespace"] = namespace }
                if let path = folder.path { row["path"] = path }
                return row
            }
        }
        return reply
    }

    static func scan(_ outcome: RawDumpScanOutcome) -> [String: Any] {
        var dimensions: [String: Any] = [:]
        for (id, entry) in outcome.dimensions {
            dimensions[id] = ["width": Int(entry.width), "height": Int(entry.height)]
        }
        var byteSizes: [String: Any] = [:]
        for (id, size) in outcome.byteSizes { byteSizes[id] = size }
        return [
            "clusters": outcome.report.clusters.map(cluster),
            "screenshotCount": outcome.report.screenshotCount,
            // Device-local and never sent anywhere: the viewer needs the
            // root to ask the shell's own media handler for an original,
            // and the handler re-checks every request against the grant.
            "rootPath": outcome.rootPath,
            "roots": outcome.roots,
            "dimensions": dimensions,
            "byteSizes": byteSizes,
        ]
    }

    static func cluster(_ cluster: EventCluster) -> [String: Any] {
        [
            "id": cluster.id,
            "startDate": millis(cluster.startDate),
            "endDate": millis(cluster.endDate),
            "isMultiDay": cluster.isMultiDay,
            "coverItemId": cluster.coverItemId,
            "itemIds": cluster.itemIds,
            // Null rather than absent for a one-day event: the core makes
            // `subDays` present exactly when `isMultiDay`, and a page that
            // has to test for the key is a page that will forget to.
            "subDays": cluster.subDays.map { days in days.map(subDay) } ?? NSNull(),
        ]
    }

    private static func subDay(_ day: EventDayGroup) -> [String: Any] {
        ["id": day.id, "date": millis(day.date), "itemIds": day.itemIds]
    }
}

// MARK: - Pass 4's tie-breaker

/// What two photographs look like, asked of the OS's own feature print.
///
/// The clusterer calls this only inside the ambiguous band the plan defines
/// — a gap long enough to be a new errand, too close and too short to be
/// sure — so a scan pays for a handful of thumbnails rather than for the
/// dump. Every failure answers `nil`, meaning "no opinion", and no opinion
/// keeps a session together: a frame the cloud has not delivered is not
/// evidence that the user stopped doing something.
///
/// The 512-pixel image this builds exists for microseconds, inside this
/// type. It is never written, never kept and never drawn, so invariants 2
/// and 13 — do not re-encode a source, do not render a bitmap larger than
/// its own pixels — are not in play here: a model input is neither the
/// user's photograph nor a rendered one.
final class VisionBoundaryProbe: VisualBoundaryProbe, @unchecked Sendable {
    private let urlForID: (String) -> URL?
    private let lock = NSLock()
    /// Per scan, keyed by item id, held by the instance the scan owns. The
    /// same boundary frame is asked about twice — it is the second half of
    /// one comparison and the first half of the next — and a print costs a
    /// real decode, so the answer is kept for the rest of the walk. A nil
    /// is cached too: a placeholder that refused once is not going to
    /// cooperate two comparisons later, and asking again is the bug.
    ///
    /// Locked, because the core promises nothing about which thread asks.
    /// A torn read here would split someone's afternoon into two events.
    private var prints: [String: VNFeaturePrintObservation?] = [:]

    init(root: URL) {
        self.urlForID = { root.appendingPathComponent($0) }
    }

    init(urlForID: @escaping (String) -> URL?) {
        self.urlForID = urlForID
    }

    func visualDistance(between first: MediaMetadataItem, and second: MediaMetadataItem) -> Double? {
        guard let left = featurePrint(for: first), let right = featurePrint(for: second) else { return nil }
        // This SDK declares the out-parameter as `Float`. Widening to the
        // Double the config's threshold is written in loses nothing a
        // perceptual band was ever precise about.
        var distance: Float = 0
        do {
            try left.computeDistance(&distance, to: right)
        } catch {
            return nil
        }
        guard distance.isFinite else { return nil }
        return Double(distance)
    }

    private func featurePrint(for item: MediaMetadataItem) -> VNFeaturePrintObservation? {
        lock.lock()
        defer { lock.unlock() }
        if let cached = prints[item.id] { return cached }
        let computed = compute(item)
        prints[item.id] = computed
        return computed
    }

    private func compute(_ item: MediaMetadataItem) -> VNFeaturePrintObservation? {
        guard let url = urlForID(item.id) else { return nil }
        guard FolderDumpScanner.pixelsAreLocal(at: url) else { return nil }
        guard let source = CGImageSourceCreateWithURL(url as CFURL, FolderDumpScanner.headerOnlyOptions) else { return nil }
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, Self.thumbnailOptions) else { return nil }
        let request = VNGenerateImageFeaturePrintRequest()
        let handler = VNImageRequestHandler(cgImage: image, options: [:])
        do {
            try handler.perform([request])
        } catch {
            return nil
        }
        guard let observation = request.results?.first as? VNFeaturePrintObservation,
              !observation.data.isEmpty else { return nil }
        return observation
    }

    /// Why each option is here.
    ///
    ///  - `CreateThumbnailFromImageAlways`: many camera JPEGs carry a
    ///    160-pixel EXIF thumbnail whose framing is not the photograph's,
    ///    and two embedded thumbnails from two different cameras are not a
    ///    comparison of two scenes.
    ///  - `CreateThumbnailWithTransform`: a portrait frame compared
    ///    sideways looks like a different scene, which is the opposite of
    ///    the caution this pass exists to add.
    ///  - `ShouldCache` false: nothing downstream wants the bitmap, and
    ///    asking ImageIO to keep one per frame is how a scan turns into a
    ///    memory problem.
    ///  - 512 pixels: the feature print normalises its input anyway, and a
    ///    larger thumbnail is decode time bought for nothing.
    private static let thumbnailOptions: CFDictionary = [
        kCGImageSourceShouldCache: false,
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: 512,
    ] as CFDictionary
}

// MARK: - The nudge

/// FSEvents on the dump root, and nothing else.
///
/// The watcher never scans, never opens a file and never decides that an
/// event has changed. It says "the folder is not what the cache says", the
/// page decides whether to offer a re-scan, and the scan is the thing that
/// reads headers. A watcher that indexed on its own would turn a background
/// Drive sync into a background crawl of the user's disk at the exact
/// moment they least expect it.
///
/// All state is confined to one serial queue, which is why there is no
/// lock here: the C trampoline runs on it, and `start` and `stop` arrive
/// through it synchronously, so a callback that lands while the main thread
/// is inside `start` is simply ordered after it.
final class RawDumpWatcher: @unchecked Sendable {
    /// How long the OS may group changes into. Two seconds is long enough
    /// that a sync landing four hundred files is a handful of callbacks
    /// rather than four hundred, and short enough that the page hears about
    /// a copy while the user is still looking at it.
    private let coalescing: TimeInterval
    /// How quiet the folder has to stay before the nudge is passed on. The
    /// latency above batches at the OS's pace; this waits for the copying
    /// to actually stop, so one drag of a year of photographs is one event.
    private let quietPeriod: TimeInterval
    private let queue: DispatchQueue
    private var stream: FSEventStreamRef?
    /// The context the stream was created with — a +1 on this object, and
    /// the reason the trampoline's pointer is still valid when it fires.
    private var streamInfo: UnsafeMutableRawPointer?
    private var watchedPaths: [String] = []
    private var onChange: (@Sendable () -> Void)?
    private var nudge: DispatchWorkItem?

    init(coalescing: TimeInterval = 2.0, quietPeriod: TimeInterval = 1.5) {
        self.coalescing = coalescing
        self.quietPeriod = quietPeriod
        self.queue = DispatchQueue(label: "in.thecontrarian.manorama.raw-dump-watch")
    }

    /// The root under watch, or nil. Read through the queue so the boundary
    /// suite can see what the last `start` or `stop` actually did.
    var watchedRoot: String? {
        queue.sync { watchedPaths.first }
    }

    var watchedRoots: [String] {
        queue.sync { watchedPaths }
    }

    /// Watch `root`, replacing any previous root. Asking twice about the
    /// same path leaves the stream alone and refreshes the callback, so a
    /// re-pick that lands on the same folder with a new page behind it
    /// still nudges the new page.
    func start(root: URL, onChange: @escaping @Sendable () -> Void) {
        start(roots: [root], onChange: onChange)
    }

    func start(roots: [URL], onChange: @escaping @Sendable () -> Void) {
        let paths = roots.map { $0.standardizedFileURL.path }
        queue.sync {
            if watchedPaths == paths, stream != nil {
                self.onChange = onChange
                return
            }
            stopLocked()
            var context = FSEventStreamContext(version: 0, info: nil, retain: nil, release: nil, copyDescription: nil)
            // Retained here and released in `stopLocked`. A stream that
            // could outlive its watcher by one runloop turn would hand the
            // trampoline a dangling pointer, and that crash would arrive as
            // a filesystem notification — nowhere near the code that caused
            // it.
            let info = Unmanaged.passRetained(self).toOpaque()
            context.info = info
            guard let stream = FSEventStreamCreate(
                kCFAllocatorDefault,
                rawDumpStreamCallback,
                &context,
                paths as CFArray,
                FSEventStreamEventId(kFSEventStreamEventIdSinceNow),
                coalescing,
                FSEventStreamCreateFlags(kFSEventStreamCreateFlagNone)
            ) else {
                Unmanaged<RawDumpWatcher>.fromOpaque(info).release()
                return
            }
            FSEventStreamSetDispatchQueue(stream, queue)
            guard FSEventStreamStart(stream) else {
                FSEventStreamInvalidate(stream)
                FSEventStreamRelease(stream)
                Unmanaged<RawDumpWatcher>.fromOpaque(info).release()
                return
            }
            self.stream = stream
            self.streamInfo = info
            self.watchedPaths = paths
            self.onChange = onChange
        }
    }

    func stop() {
        queue.sync { stopLocked() }
    }

    /// Queue-confined teardown, called from `stop` and from a re-`start`,
    /// and from nothing else. There is deliberately no `deinit` doing this:
    /// the stream holds the reference that keeps the object alive, so the
    /// last one is usually dropped by a block running on this queue, and a
    /// `queue.sync` from a deinit would be a deadlock dressed as cleanup.
    private func stopLocked() {
        nudge?.cancel()
        nudge = nil
        onChange = nil
        watchedPaths = []
        if let stream {
            FSEventStreamStop(stream)
            // Detaching the queue blocks until any callback in flight has
            // returned, which is what makes releasing the context below a
            // teardown rather than a race with the trampoline.
            FSEventStreamSetDispatchQueue(stream, nil)
            FSEventStreamInvalidate(stream)
            FSEventStreamRelease(stream)
            self.stream = nil
        }
        if let info = streamInfo {
            streamInfo = nil
            Unmanaged<RawDumpWatcher>.fromOpaque(info).release()
        }
    }

    /// The trampoline's destination: push the nudge back, so a burst of
    /// callbacks is one event for the page. Runs on the watch queue.
    fileprivate func noteActivity() {
        nudge?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            /* No queue hop here, on purpose: `asyncAfter(execute:)` runs
             * this block ON the watch queue, so a `queue.sync` from inside
             * it is a synchronous dispatch onto the queue that is already
             * running this very block. libdispatch traps that as a
             * deadlock rather than hanging, so the whole app dies with a
             * SIGTRAP — and it dies on a filesystem notification, several
             * seconds after anything anyone typed. The state being touched
             * is queue-confined already, which is exactly what makes
             * reading it here safe without the hop. */
            self.nudge = nil
            let handler = self.onChange
            // Async, not sync: a page in the middle of a navigation
            // must be able to stall its own UI, but it must not be able
            // to stall the watch queue.
            DispatchQueue.main.async { handler?() }
        }
        nudge = work
        queue.asyncAfter(deadline: .now() + quietPeriod, execute: work)
    }
}

/// The FSEvents trampoline. A `@convention(c)` function can capture
/// nothing, so the watcher reaches it through the stream's context.
private func rawDumpStreamCallback(
    streamRef: ConstFSEventStreamRef,
    clientCallBackInfo: UnsafeMutableRawPointer?,
    numEvents: Int,
    eventPaths: UnsafeMutableRawPointer,
    eventFlags: UnsafePointer<FSEventStreamEventFlags>,
    eventIds: UnsafePointer<FSEventStreamEventId>
) {
    guard let clientCallBackInfo else { return }
    Unmanaged<RawDumpWatcher>
        .fromOpaque(clientCallBackInfo)
        .takeUnretainedValue()
        .noteActivity()
}
