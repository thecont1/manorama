  import Foundation
  import CoreML
  import Vision
  import Accelerate
  import CryptoKit

  struct RollEncoder {
    let model: MLModel
    init(_ url: URL) throws { model = try MLModel(contentsOf: url) }
    func printPair(_ image: CGImage) throws -> Data {
      func fit(_ n: Int) throws -> CGContext {
        guard
          let ctx = CGContext(
            data: nil, width: n, height: n, bitsPerComponent: 8, bytesPerRow: n * 4,
            space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { throw SearchError.invalid }
        ctx.setFillColor(gray: 127 / 255.0, alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: n, height: n))
        let scale = min(1, Double(n) / Double(max(image.width, image.height)))
        let w = Int(Double(image.width) * scale)
        let h = Int(Double(image.height) * scale)
        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: (n - w) / 2, y: (n - h) / 2, width: w, height: h))
        return ctx
      }
      let ctx = try fit(224)
      defer { withExtendedLifetime(ctx) {} }
      guard let pixels = ctx.data?.assumingMemoryBound(to: UInt8.self) else {
        throw SearchError.invalid
      }
      let tensor = try MLMultiArray(shape: [1, 3, 224, 224], dataType: .float32)
      let x = tensor.dataPointer.assumingMemoryBound(to: Float.self)
      let mean: [Float] = [0.485, 0.456, 0.406]
      let sd: [Float] = [0.229, 0.224, 0.225]
      for c in 0..<3 {
        for i in 0..<50176 { x[c * 50176 + i] = (Float(pixels[i * 4 + c]) / 255 - mean[c]) / sd[c] }
      }
      let output = try model.prediction(
        from: MLDictionaryFeatureProvider(dictionary: ["pixels": tensor]))
      guard let key = output.featureNames.first,
        let a = output.featureValue(for: key)?.multiArrayValue, a.count == 384,
        let frame = try fit(512).makeImage()
      else { throw SearchError.invalid }
      let req = VNGenerateImageFeaturePrintRequest()
      req.revision = VNGenerateImageFeaturePrintRequestRevision2
      req.imageCropAndScaleOption = .scaleFit
      try VNImageRequestHandler(cgImage: frame).perform([req])
      guard let observation = req.results?.first as? VNFeaturePrintObservation,
        observation.elementCount == 768, observation.elementType == .float
      else { throw SearchError.invalid }
      let d = Retrieval.unit((0..<384).map { a[$0].floatValue })
      let v = Retrieval.unit(
        observation.data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) })
      let pair = d + v
      guard pair.allSatisfy({ $0.isFinite }) else { throw SearchError.invalid }
      return pair.withUnsafeBytes { Data($0) }
    }
  }

  struct RollScopeStore {
    static func validKey(_ key: String) -> Bool {
      key.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil
    }
    private static func file(_ store: RawDumpEventStore, _ stableKey: String) -> URL {
      store.indexURL.deletingLastPathComponent()
        .appendingPathComponent("RollLab/scopes", isDirectory: true)
        .appendingPathComponent(stableKey)
    }
    static func resolve(
      store: RawDumpEventStore, stableKey: String, legacyKey: String?,
      keyExists: (String) throws -> Bool
    ) throws -> String {
      guard validKey(stableKey) else { throw SearchError.invalid }
      let mapping = file(store, stableKey)
      let fm = FileManager.default
      if fm.fileExists(atPath: mapping.path) {
        let text = try String(contentsOf: mapping, encoding: .utf8)
        let prefix = "camera-roll:"
        guard text.hasPrefix(prefix) else { throw SearchError.invalid }
        let key = String(text.dropFirst(prefix.count))
        guard validKey(key) else { throw SearchError.invalid }
        return key
      }
      if try keyExists(stableKey) { return stableKey }
      if let legacyKey, legacyKey != stableKey, validKey(legacyKey), try keyExists(legacyKey) {
        let directory = mapping.deletingLastPathComponent()
        try fm.createDirectory(at: directory, withIntermediateDirectories: true)
        try ("camera-roll:" + legacyKey).write(to: mapping, atomically: true, encoding: .utf8)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: mapping.path)
        return legacyKey
      }
      return stableKey
    }
  }

  // Same MNV1 record, associated data, filename and Keychain namespace as
  // EncryptedVault. Shards bound a 12-photo preparation write. No raw print
  // or plaintext staging file is sent through the renderer.
  struct RollVault {
    let root: URL
    let scope: String
    let key: SymmetricKey
    var room: Int
    var records = [String:Int]()
    // What each file held before the current command. A command that throws
    // reports no records, so anything it left behind would escape the budget.
    private var undo = [String:Data?]()
    private var before: (room: Int, records: [String:Int])?
    mutating func begin() {
      undo.removeAll()
      before = (room,records)
    }
    mutating func rollback() {
      for (entry,old) in undo {
        let file = url(entry)
        if let old {
          try? old.write(to: file, options: .atomic)
          try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        } else { try? FileManager.default.removeItem(at: file) }
      }
      undo.removeAll()
      if let before { room = before.room; records = before.records }
    }
    static func identity(_ root: EventAssetSupport.VerifiedRoot, _ device: String,
      _ id: String, _ owner: String) -> String {
      identity(root.identity, device, id, owner)
    }
    static func identity(_ file: NativeFileIdentity, _ device: String,
      _ id: String, _ owner: String) -> String {
      SHA256.hash(data: Data("\(device):\(id):\(file.device):\(file.inode):\(owner)".utf8))
        .map { String(format: "%02x", $0) }.joined()
    }
    static func encode(_ text: String) -> String {
      Data(text.utf8).base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    static func shard(_ id: String) -> String {
      "prints-" + String(format: "%02x", Array(SHA256.hash(data: Data(id.utf8)))[0])
    }
    func url(_ entry: String) -> URL {
      root.appendingPathComponent("g.\(Self.encode(scope)).e.\(Self.encode(entry)).bin")
    }
    func header(_ count: Int) -> Data {
      var size = UInt32(count).bigEndian
      return Data([0x4d,0x4e,0x56,0x31,1,1,12,16]) + withUnsafeBytes(of: &size) { Data($0) }
    }
    func aad(_ h: Data, _ entry: String) -> Data { h + Data((scope + "\0" + entry).utf8) }
    mutating func read<T:Decodable>(_ entry: String, as type: T.Type) throws -> T? {
      let file = url(entry)
      guard let raw = try NativeBridge.readVaultFileData(at: file) else { return nil }
      guard raw.count >= 40, raw.count < Int(UInt32.max),
        raw.prefix(12) == header(raw.count - 24) else { throw SearchError.invalid }
      let box = try AES.GCM.SealedBox(combined: raw.dropFirst(12))
      let data = try AES.GCM.open(box, using: key, authenticating: aad(raw.prefix(12), entry))
      records[entry] = raw.count
      return try PropertyListDecoder().decode(type, from: data)
    }
    func exists(_ entry: String) -> Bool {
      FileManager.default.fileExists(atPath: url(entry).path)
    }

    mutating func write<T:Encodable>(_ value: T, _ entry: String) throws {
      let data = try PropertyListEncoder().encode(value)
      guard data.count < 16 * 1024 * 1024 else { throw SearchError.invalid }
      let h = header(data.count + 16)
      let sealed = try AES.GCM.seal(data, using: key, authenticating: aad(h,entry))
      guard let combined = sealed.combined else { throw SearchError.invalid }
      let file = url(entry)
      let bytes = h + combined
      if entry != "journal" {
        let old = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        let delta = max(0,bytes.count - old)
        guard delta <= room else { throw SearchError.paused }
        room -= delta
      }
      try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
      if !undo.keys.contains(entry) {
        undo.updateValue(try NativeBridge.readVaultFileData(at: file), forKey: entry)
      }
      try bytes.write(to: file, options: .atomic)
      try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
      records[entry] = bytes.count
    }
  }

  final class RollLab {
    private let lock = NSLock()
    private var token = "", scope = "", stamp: Date?, ids = [String](),
      versions = [String: String]()
    private var checkpoint: Checkpoint?
    private var activeVersions = [String: String]()
    private var encoder: RollEncoder?
    private var index: EventIndex?
    private var trips = [String: Int]()
    private var failed = Set<String>()
    private var bursts = [String: Int]()
    private var shards = [String:[String]]()
    private var times = [String:TimeInterval]()
    private var stacks = [[String]]()
    private let signature = Signature(
      engine: "dino-s14+vision2", revision: "1", preprocessing: "fit512-224", width: 1152)
    struct Book: Codable {
      let id: String, title: String, ids: [String], notes: [String: String]
      let lens: String?, excluded: [String]?, previews: [String]?, seeds: [String]?, area: String?
    }
    struct Journal: Codable {
      var books = [Book]()
      var labels = [String: String]()
      var edits: [StackEdit]?
      var eventGroups: [[String]]?
    }
    struct StackEdit: Codable {
      let groups: [[String]]
      let versions: [String:String]
      let covers: [String]
      let pair: [String]
      let joined: Bool
      let prediction: Bool?
    }
    private var automatic = [[String]]()
    private var retiringImportedFiles = [URL]()
    private var covers = Set<String>()
    private var shadow = [Float]()
    private var disagreements = 0
    // Never serialize the training history or its file versions into WebKit.
    private func publicJournal() throws -> Any {
      var value = journal
      value.edits = nil
      return try encoded(value)
    }
    private func wall() -> [String:Any] {
      ["stacks": stacks, "covers": Array(covers), "canUndo": !(journal.edits ?? []).isEmpty]
    }
    private var journal = Journal()
    private func encoded<T: Encodable>(_ x: T) throws -> Any {
      try JSONSerialization.jsonObject(with: JSONEncoder().encode(x))
    }
    func perform(
      _ args: [String: Any], resolve: @escaping (String) -> (root: EventAssetSupport.VerifiedRoot, relativeID: String)?,
      store: RawDumpEventStore,
      device: String, id: String, vault: inout RollVault
    ) throws -> [String: Any] {
      lock.lock()
      defer { lock.unlock() }
      vault.begin()
      retiringImportedFiles.removeAll()
      do {
        let reply = try execute(args, resolve: resolve, store: store, device: device, id: id, vault: &vault)
        for file in retiringImportedFiles { try? FileManager.default.removeItem(at: file) }
        retiringImportedFiles.removeAll()
        return reply
      } catch {
        retiringImportedFiles.removeAll()
        vault.rollback()
        throw error
      }
    }
    // Written before a Vault clear and kept outside the Vault, so the old
    // evaluation files stay retired even if their first import never finished.
    static func cleared(_ store: RawDumpEventStore) -> URL {
      store.indexURL.deletingLastPathComponent().appendingPathComponent("RollLab/vault-cleared")
    }
    static func retireImport(_ store: RawDumpEventStore) throws {
      let file = cleared(store)
      let fm = FileManager.default
      try fm.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data().write(to: file, options: .atomic)
      let root = file.deletingLastPathComponent()
      for child in try fm.contentsOfDirectory(atPath: root.path) {
        let directory = root.appendingPathComponent(child)
        for name in ["visual.sqlite", "visual.sqlite-journal", "visual.sqlite-shm", "visual.sqlite-wal", "journal.json"] {
          let imported = directory.appendingPathComponent(name)
          if fm.fileExists(atPath: imported.path) { try fm.removeItem(at: imported) }
        }
      }
    }
    private func execute(
      _ args: [String: Any], resolve: @escaping (String) -> (root: EventAssetSupport.VerifiedRoot, relativeID: String)?,
      store: RawDumpEventStore,
      device: String, id: String, vault: inout RollVault
    ) throws -> [String: Any] {
      guard let action = args["action"] as? String, let owner = args["owner"] as? String,
        !owner.isEmpty, owner.count <= 200
      else { throw SearchError.invalid }
      guard let key = args["scopeKey"] as? String,
        RollScopeStore.validKey(key), vault.scope == "camera-roll:" + key else { throw SearchError.stale }
      let directory = store.indexURL.deletingLastPathComponent().appendingPathComponent(
        "RollLab/" + key)
      let marker = directory.appendingPathComponent("vault-imported")
      let file = directory.appendingPathComponent("journal.json")
      let modified = try store.indexURL.resourceValues(forKeys: [.contentModificationDateKey])
        .contentModificationDate
      if action == "open" {
        token = ""
        guard let scan = store.readIndex(), scan.matches(deviceId: device, sourceId: id),
          let url = Bundle.main.url(forResource: "divisions", withExtension: "mp02")
        else { throw SearchError.stale }
        let (visits, places) = try RollPlaces(Data(contentsOf: url, options: .mappedIfSafe)).browse(scan)
        index = scan
        scope = key
        stamp = modified
        failed = []
        trips = [:]
        versions = [:]
        activeVersions = [:]
        bursts = [:]
        ids = scan.events.flatMap { $0.itemIds }
        for item in ids.compactMap({ scan.itemCache[$0] }) {
          let version = "\(item.fileModTime ?? -1):\(item.byteSize ?? 0)"
          versions[item.id] = version
          activeVersions[item.id] = version
        }
        for item in (scan.parked ?? [:]).values {
          versions[item.id] = "\(item.fileModTime ?? -1):\(item.byteSize ?? 0)"
        }
        for (i, v) in visits.enumerated() { for e in v.events { trips[e] = i } }
        times = Dictionary(uniqueKeysWithValues: ids.compactMap { id in
          scan.itemCache[id].map { (id,$0.timestamp.timeIntervalSince1970) }
        })
        ids.sort { a,b in
          times[a] == times[b] ? a < b : (times[a] ?? 0) > (times[b] ?? 0)
        }
        shards = Dictionary(grouping: Array(versions.keys), by: RollVault.shard)
        let fm = FileManager.default
        let migrate = !fm.fileExists(atPath: marker.path)
          && !fm.fileExists(atPath: Self.cleared(store).path)
        var cp = Checkpoint(source:key,signature:signature,rows:[:])
        if migrate, fm.fileExists(atPath: directory.appendingPathComponent("visual.sqlite").path),
          let previous = try PrintStore(directory:directory).load(), previous.signature == signature,
          previous.source == key { cp = previous }
        let pageNames = Set((0...255).map { String(format: "prints-%02x", $0) })
        var loadedPages = [String: Checkpoint]()
        for name in pageNames {
          if let page = try vault.read(name, as: Checkpoint.self),
            page.source == key, page.signature == signature {
            loadedPages[name] = page
            cp.rows.merge(page.rows) { _, newer in newer }
          }
        }
        cp.rows = cp.rows.filter {
          versions[$0.key] == $0.value.version && $0.value.bytes.count == 4608
        }
        var dirtyPages = Set<String>()
        for (name, page) in loadedPages {
          let kept = cp.rows.filter { RollVault.shard($0.key) == name }
          if kept.count != page.rows.count || page.rows.contains(where: { id, row in kept[id]?.version != row.version || kept[id]?.bytes != row.bytes }) {
            dirtyPages.insert(name)
          }
        }
        journal = try vault.read("journal",as:Journal.self) ?? Journal()
        if migrate {
          if vault.records["journal"] == nil, fm.fileExists(atPath:file.path) {
            journal = try JSONDecoder().decode(Journal.self, from:Data(contentsOf:file))
          }
          try savePages(cp, Set(shards.keys), &vault)
          try vault.write(journal,"journal")
          try fm.createDirectory(at:directory,withIntermediateDirectories:true)
          try Data().write(to:marker,options:.atomic)
        } else if !dirtyPages.isEmpty {
          try savePages(cp, dirtyPages, &vault)
        }
        if fm.fileExists(atPath: marker.path) {
          for name in ["visual.sqlite", "visual.sqlite-journal", "visual.sqlite-shm", "visual.sqlite-wal", "journal.json"] {
            let imported = directory.appendingPathComponent(name)
            if fm.fileExists(atPath: imported.path) { retiringImportedFiles.append(imported) }
          }
        }
        checkpoint = cp
        regroup()
        token = UUID().uuidString
        var reply = wall()
        reply["token"] = token
        reply["visits"] = try encoded(visits)
        reply["places"] = try encoded(places)
        reply["journal"] = try publicJournal()
        reply["ready"] = cp.rows.keys.filter { activeVersions[$0] != nil }.count
        reply["total"] = ids.count
        return reply
      }
      guard !token.isEmpty, args["token"] as? String == token, key == scope, stamp == modified,
        let scan = index, checkpoint != nil
      else { throw SearchError.stale }
      func valid(_ ids: [String]) -> Bool { ids.allSatisfy { versions[$0] != nil } }
      let seeds = args["seeds"] as? [String] ?? []
      guard seeds.count <= 20, valid(seeds) else { throw SearchError.invalid }
      switch action {
      case "stack":
        var next = journal
        var edits = next.edits ?? []
        if args["operation"] as? String == "undo" {
          guard !edits.isEmpty else { throw SearchError.invalid }
          edits.removeLast()
        } else {
          edits.append(try change(args))
        }
        next.edits = edits
        try vault.write(next, "journal")
        journal = next
        applyEdits()
        return wall()
      case "stackEvaluation":
        let scored = (journal.edits ?? []).filter { $0.prediction != nil }
        return ["decisions": journal.edits?.count ?? 0, "scored": scored.count,
                "correct": scored.filter { $0.prediction == $0.joined }.count,
                "trained": !shadow.isEmpty, "disagreements": disagreements]
      case "save":
        var next = journal
        if args["deleteBook"] != nil {
          // Deletion is strictly by id and touches nothing else: the book row
          // leaves the journal, and labels, event groups, edits and prints
          // stay exactly as they are. Already absent is success — a retried
          // delete after an interrupted answer must not fail.
          guard let deleteId = args["deleteBook"] as? String, args["book"] == nil,
                UUID(uuidString: deleteId) != nil
          else { throw SearchError.invalid }
          next.books.removeAll { $0.id == deleteId }
        } else if let raw = args["book"] as? [String: Any] {
          let book = try JSONDecoder().decode(
            Book.self, from: JSONSerialization.data(withJSONObject: raw))
          // Membership already in the journal is grandfathered: a folder
          // can be removed altogether, and the collection must not freeze —
          // unable even to lose a note or keep a new photograph — because
          // some of its members are gone from every scan. What a save may
          // never do is introduce an id the book did not already hold.
          let grandfathered = Set(
            (journal.books.first { $0.id == book.id }.map { $0.ids + ($0.seeds ?? []) }) ?? [])
          func validOrHeld(_ ids: [String]) -> Bool {
            ids.allSatisfy { versions[$0] != nil || grandfathered.contains($0) }
          }
          let cleaned = Book(
            id: book.id,
            title: book.title,
            ids: book.ids,
            notes: book.notes,
            lens: book.lens,
            excluded: book.excluded?.filter { versions[$0] != nil },
            previews: book.previews?.filter { versions[$0] != nil },
            seeds: book.seeds,
            area: book.area
          )
          let members = Set(cleaned.ids)
          guard UUID(uuidString: cleaned.id) != nil, !cleaned.title.isEmpty, cleaned.title.count <= 120,
            ["Example", "Discovery"].contains(cleaned.lens ?? "Example"),
            ["all", "near", "trip"].contains(cleaned.area ?? "all"),
            (cleaned.seeds ?? []).count <= 20, validOrHeld(cleaned.seeds ?? []),
            (cleaned.previews ?? []).count <= 6,
            !members.isEmpty, members.count == cleaned.ids.count, validOrHeld(cleaned.ids),
            cleaned.notes.allSatisfy({ members.contains($0.key) && $0.value.count <= 5000 })
          else { throw SearchError.invalid }
          next.books.removeAll { $0.id == cleaned.id }
          next.books.insert(cleaned, at: 0)
        } else if let groups = args["eventGroups"] as? [[String]] {
          let anchors = groups.flatMap { $0 }
          guard groups.allSatisfy({ $0.count >= 2 }), valid(anchors),
                Set(anchors).count == anchors.count else { throw SearchError.invalid }
          // The submission only ever names active anchors — a parked one is
          // invisible to the editor — so its stored group membership would
          // die with every unrelated save. The rule: while its active
          // siblings land in one submitted group, the parked anchor rides
          // along; split across several, it follows the majority of them;
          // untouched, its stored group stands as it was — unless the group
          // had active members enough to merge and none of them are grouped
          // anymore, which is the one shape only an explicit unmerge makes.
          var carried = groups
          var preserved: [[String]] = []
          var attached = Set(anchors)
          for stored in journal.eventGroups ?? [] {
            let inactive = stored.filter { activeVersions[$0] == nil && versions[$0] != nil }
            guard !inactive.isEmpty else { continue }
            let active = stored.filter { activeVersions[$0] != nil }
            let homes = carried.indices.filter { index in
              carried[index].contains { stored.contains($0) }
            }
            if homes.count == 1 {
              let home = homes[0]
              for member in inactive where !attached.contains(member) {
                carried[home].append(member)
                attached.insert(member)
              }
            } else if homes.count > 1 {
              // Majority of active siblings wins; a tie keeps the earliest
              // submitted group, which is the order the editor saved in.
              var home = homes[0]
              var best = -1
              for candidate in homes {
                let count = stored.filter { carried[candidate].contains($0) }.count
                if count > best {
                  best = count
                  home = candidate
                }
              }
              for member in inactive where !attached.contains(member) {
                carried[home].append(member)
                attached.insert(member)
              }
            } else if active.count < 2 {
              preserved.append(stored.filter { !attached.contains($0) })
            }
          }
          next.eventGroups = carried + preserved.filter { $0.count >= 2 }
        } else if let event = args["event"] as? String, trips[event] != nil,
          let label = args["label"] as? String, label.count <= 256
        {
          next.labels[event] = label
        } else {
          throw SearchError.invalid
        }
        try vault.write(next,"journal")
        journal = next
        return ["journal": try publicJournal()]
      case "prepare":
        if encoder == nil {
          guard let url = Bundle.main.url(forResource: "encoder", withExtension: "mlmodelc") else {
            throw SearchError.invalid
          }
          encoder = try RollEncoder(url)
        }
        let seedEvents = scan.events.filter { !Set($0.itemIds).isDisjoint(with: seeds) }.flatMap {
          $0.itemIds
        }
        var changed = Set<String>()
        var attempts = 0
        for item in seeds + seedEvents + ids.reversed()
        where activeVersions[item] != nil && checkpoint!.rows[item] == nil && !failed.contains(item) {
          do {
            let data = try autoreleasepool { () throws -> Data in
              guard let resolved = resolve(item) else { throw SearchError.invalid }
              let member = try EventAssetSupport.reveal(
                root: resolved.root, id: resolved.relativeID, imageExtensions: FolderDumpScanner.imageExtensions)
              guard let handle = member.localHandle(),
                case .ready(let image) = LocalInput.desktop(handle), member.isStillCurrent()
              else { throw SearchError.invalid }
              return try encoder!.printPair(image)
            }
            checkpoint!.rows[item] = PrintRow(version: versions[item]!, bytes: data)
            changed.insert(item)
          } catch { failed.insert(item) }
          attempts += 1
          if attempts >= 12 { break }
        }
        do { try savePages(checkpoint!,Set(changed.map(RollVault.shard)),&vault) }
        catch {
          for item in changed { checkpoint!.rows.removeValue(forKey:item) }
          throw error
        }
        return ["ready": checkpoint!.rows.keys.filter { activeVersions[$0] != nil }.count, "skipped": failed.count, "total": ids.count]
      case "wall":
        regroup()
        return wall()
      case "search":
        let no = args["negative"] as? [String] ?? []
        let omit = args["omit"] as? [String] ?? []
        let positives = args["kept"] as? [String] ?? []
        guard !seeds.isEmpty, no.count <= ids.count, positives.count <= ids.count,
          valid(positives), valid(no), valid(omit), Set(no).isDisjoint(with: positives + seeds) else {
          throw SearchError.invalid
        }
        let rows = checkpoint!.rows
        guard seeds.allSatisfy({ rows[$0] != nil }) else { throw SearchError.paused }
        let area = args["area"] as? String
        var pool = ids
        if area == "trip" {
          let events = scan.events.filter { !Set($0.itemIds).isDisjoint(with: seeds) }
          let wanted = Set(events.compactMap { trips[$0.id] })
          pool = scan.events.filter { e in
            events.contains { $0.id == e.id } || trips[e.id].map { wanted.contains($0) } == true
          }.flatMap { $0.itemIds }
        } else if area == "near" {
          let anchors = seeds.compactMap { scan.itemCache[$0] }
          pool = ids.filter { item in
            guard let a = scan.itemCache[item]?.latitude, let b = scan.itemCache[item]?.longitude
            else { return false }
            return anchors.contains {
              guard let x = $0.latitude, let y = $0.longitude else { return false }
              return GeoMath.haversineKm(a, b, x, y) <= 1
            }
          }
        }
        let exclude = Set((omit + seeds + positives + no).compactMap { bursts[$0] })
        pool = pool.filter { rows[$0] != nil && !exclude.contains(bursts[$0] ?? -1) }
        let engine = args["engine"] as? String
        return ["ids": Self.rank(pool, rows, seeds, no, engine, bursts, kept: positives)]
      default: throw SearchError.invalid
      }
    }
    private func savePages(_ cp:Checkpoint,_ pages:Set<String>,_ vault:inout RollVault) throws {
      for page in pages {
        var slice = Checkpoint(source:cp.source,signature:cp.signature,rows:[:])
        for id in shards[page] ?? [] { slice.rows[id] = cp.rows[id] }
        if slice.rows.isEmpty && !vault.exists(page) { continue }
        try vault.write(slice,page)
      }
    }

    private func regroup() {
      automatic = Self.group(ids,times,checkpoint?.rows ?? [:])
      applyEdits()
    }

    // Each edit freezes only the affected membership. An explicit singleton
    // is a separation, not an invitation to join the same burst on rescan.
    private func change(_ args: [String:Any]) throws -> StackEdit {
      guard let op = args["operation"] as? String, let id = args["id"] as? String,
            let n = bursts[id] else { throw SearchError.invalid }
      let target = stacks[n]
      var groups = [[String]](), pair = [String](), leads = [String]()
      switch op {
      case "merge":
        guard let source = args["source"] as? [String], !source.isEmpty,
              source.count <= ids.count, Set(source).count == source.count,
              source.allSatisfy({ bursts[$0] != nil && bursts[$0] != n })
        else { throw SearchError.invalid }
        let touched = Set(source.compactMap { bursts[$0] })
        let selected = Set(source)
        var merged = target
        for number in touched.sorted() {
          let members = stacks[number]
          if args["individual"] as? Bool == true {
            merged += members.filter(selected.contains)
            let rest = members.filter { !selected.contains($0) }
            if !rest.isEmpty { groups.append(rest) }
          } else { merged += members }
        }
        groups.append(merged)
        pair = [source[0], id]
        // Keep an explicit target cover; otherwise recalculate the middle.
        leads = groups.compactMap { $0.first(where: covers.contains) }
      case "cover", "remove", "ungroup":
        guard target.count > 1 else { throw SearchError.invalid }
        let rest = target.filter { $0 != id }
        if op == "cover" {
          groups = [target]
          leads = [id]
        } else {
          groups = op == "remove" ? [rest, [id]] : target.map { [$0] }
          if op == "remove", rest.count > 1 { leads = rest.filter(covers.contains) }
          pair = [id,rest[0]]
        }
      default: throw SearchError.invalid
      }
      let values = Dictionary(uniqueKeysWithValues: groups.joined().map { ($0, versions[$0]!) })
      return StackEdit(groups: groups, versions: values, covers: leads, pair: pair,
                       joined: op == "merge", prediction: predict(pair))
    }

    private func applyEdits() {
      var assignment = [String:Int]()
      for (n,group) in automatic.enumerated() { for id in group { assignment[id] = n } }
      var key = automatic.count
      covers.removeAll()
      var good = [[Float]](), bad = [[Float]]()
      for edit in journal.edits ?? [] {
        for group in edit.groups {
          for id in group where versions[id] != nil && versions[id] == edit.versions[id] {
            assignment[id] = key
            covers.remove(id)
            if edit.covers.contains(id) { covers.insert(id) }
          }
          key += 1
        }
        if edit.pair.allSatisfy({ versions[$0] == edit.versions[$0] }), let x = features(edit.pair) {
          if edit.joined { good.append(x) } else { bad.append(x) }
        }
      }
      var grouped = [Int:[String]](), order = [Int]()
      for id in ids {
        let k = assignment[id]!
        if grouped[k] == nil { order.append(k) }
        grouped[k, default: []].append(id)
      }
      stacks = order.compactMap { grouped[$0] }
      covers = Set(stacks.filter { $0.count > 1 }.compactMap { $0.first(where: covers.contains) })
      bursts.removeAll(keepingCapacity:true)
      for (n,stack) in stacks.enumerated() { for id in stack { bursts[id]=n } }
      // Observe only. Never feed the learned weights to group(), ranking,
      // or cover selection. Refitting removes every trace of an undone vote.
      shadow = good.isEmpty || bad.isEmpty ? [] : Self.direction(good,bad,6)
      disagreements = 0
      if !shadow.isEmpty {
        for (a,b) in zip(ids,ids.dropFirst()) {
          guard let decision = predict([a,b]) else { continue }
          if decision != (assignment[a] == assignment[b]) { disagreements += 1 }
        }
      }
    }
    private func predict(_ pair: [String]) -> Bool? {
      guard !shadow.isEmpty, let x = features(pair) else { return nil }
      let score = zip(x,shadow).reduce(Float(0)) { $0 + $1.0 * $1.1 }
      return abs(score) < 0.0001 ? nil : score > 0
    }
    private func features(_ pair: [String]) -> [Float]? {
      guard pair.count == 2, let a = checkpoint?.rows[pair[0]], let b = checkpoint?.rows[pair[1]],
            let t = times[pair[0]], let u = times[pair[1]] else { return nil }
      var distance: Float = 0, located: Float = 0
      if let p = index?.itemCache[pair[0]], let q = index?.itemCache[pair[1]],
         let x = p.latitude, let y = p.longitude, let r = q.latitude, let s = q.longitude {
        distance = 1 / (1 + Float(GeoMath.haversineKm(x,y,r,s)) * 10)
        located = 1
      }
      return a.bytes.withUnsafeBytes { lhs in b.bytes.withUnsafeBytes { rhs in
        func dot(_ start:Int, _ length:Int) -> Float {
          var result:Float = 0
          vDSP_dotpr(lhs.bindMemory(to:Float.self).baseAddress! + start, 1,
                     rhs.bindMemory(to:Float.self).baseAddress! + start, 1, &result, vDSP_Length(length))
          return result
        }
        return [dot(0,384), dot(384,768), 1 / (1 + Float(abs(t-u))/60), distance, located, 1]
      }}
    }
    // Compare against the lead, not the previous frame: a slow pan must
    // not chain a whole walk into one photograph. Exact prints can recur
    // much later. Missing prints are always visible in their own right.
    static func group(_ ordered:[String],_ times:[String:TimeInterval],_ rows:[String:PrintRow]) -> [[String]] {
      var groups = [[String]]()
      var exact = [Data:Int]()
      for id in ordered {
        var match:Int?
        if let row=rows[id] {
          match=exact[row.bytes]
          if match == nil,let now=times[id] {
            for n in groups.indices.reversed().prefix(32) {
              let lead=groups[n][0]
              guard let t=times[lead] else {continue}
              let seconds=abs(t-now)
              if seconds>120 {break}
              guard let other=rows[lead] else {continue}
              let same=row.bytes.withUnsafeBytes { a in other.bytes.withUnsafeBytes { b in
                func similarity(_ start:Int,_ width:Int)->Float {
                  var score:Float=0
                  vDSP_dotpr(a.bindMemory(to:Float.self).baseAddress!+start,1,
                    b.bindMemory(to:Float.self).baseAddress!+start,1,&score,vDSP_Length(width))
                  return score
                }
                let dino = similarity(0,384), vision = similarity(384,768)
                // A photographer can spend a minute reconsidering one
                // composition. Allow an exposure shift in either encoder,
                // but neither a shared subject nor a quick shutter alone
                // is enough. Longer gaps still require near-identity.
                if seconds <= 90 {
                  return dino >= 0.72 && vision >= 0.66 && dino + vision >= 1.50
                }
                return dino >= 0.965 && vision >= 0.95
              }}
              if same { match=n; break }
            }
          }
          exact[row.bytes]=match ?? groups.count
        }
        if let match {groups[match].append(id)} else {groups.append([id])}
      }
      return groups
    }

    // Fit a small class-balanced linear model over fixed embeddings. Each
    // class gets one vote, however many more dismissals than keeps there are.
    // Refit from scratch so Undo removes a choice's entire contribution.
    static func direction(_ good:[[Float]],_ bad:[[Float]],_ width:Int)->[Float] {
      var w=[Float](repeating:0,count:width)
      for _ in 0..<16 {
        var delta=w.map { -0.08 * $0 }
        for (samples,sign):([[Float]],Float) in [(good,1),(bad,-1)] where !samples.isEmpty {
          for x in samples {
            var d:Float=0
            vDSP_dotpr(w,1,x,1,&d,vDSP_Length(width))
            var scale=sign / Float(samples.count) / (1+exp(sign*d))
            delta.withUnsafeMutableBufferPointer { buf in
              vDSP_vsma(x,1,&scale,buf.baseAddress!,1,buf.baseAddress!,1,vDSP_Length(width))
            }
          }
        }
        for i in w.indices {w[i]+=delta[i]}
      }
      return Retrieval.unit(w)
    }
    static func rank(
      _ pool: [String], _ rows: [String: PrintRow], _ seeds: [String], _ no: [String],
      _ engine: String?, _ bursts: [String: Int], kept:[String]=[]
    ) -> [String] {
      var fusion = [String: Double]()
      for (offset, width) in [(0, 384), (384, 768)] {
        if (engine == "dino" && offset > 0) || (engine == "vision" && offset == 0) { continue }
        func examples(_ ids:[String])->[[Float]] {
          var seen=Set<String>()
          return ids.compactMap { id in
            guard seen.insert(id).inserted, let row=rows[id] else {return nil}
            return row.bytes.withUnsafeBytes { Array($0.bindMemory(to: Float.self)[offset..<(offset+width)]) }
          }
        }
        let good = examples(seeds)
        let train = examples(seeds+kept)
        let bad = examples(no)
        let learned = bad.isEmpty && train.count<=1 ? nil : direction(train,bad,width)
        var scores = [String: Float]()
        for id in pool {
          scores[id] = rows[id]!.bytes.withUnsafeBytes { raw in
            let vector = raw.bindMemory(to: Float.self).baseAddress! + offset
            func cosine(_ v: [Float]) -> Float {
              v.withUnsafeBufferPointer { buf in
                var result: Float = 0
                vDSP_dotpr(vector, 1, buf.baseAddress!, 1, &result, vDSP_Length(width))
                return result
              }
            }
            let anchor=good.map(cosine).max() ?? 0
            guard let learned else {return anchor}
            return 0.55*anchor + 0.45*cosine(learned)
          }
        }
        let order = pool.sorted { scores[$0] == scores[$1] ? $0 < $1 : scores[$0]! > scores[$1]! }
        var seen = Set<Int>()
        var rank = 0
        for id in order where seen.insert(bursts[id]!).inserted {
          rank += 1
          fusion[id, default: 0] += 1 / Double(60 + rank)
        }
      }
      var seen = Set<Int>()
      return Array(
        fusion.keys.sorted { fusion[$0] == fusion[$1] ? $0 < $1 : fusion[$0]! > fusion[$1]! }.filter
        { seen.insert(bursts[$0]!).inserted }.prefix(24))
    }
  }
