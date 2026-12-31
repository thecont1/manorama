import Foundation
import CryptoKit

// Run against an explicitly provided, local test folder. Only aggregate
// counts may be printed. The test harness supplies an isolated config root.
@main struct RollProbe {
  static func main() throws {
    let root = try EventAssetSupport.openRoot(
      URL(fileURLWithPath: CommandLine.arguments[1]), expected: nil)
    let store = RawDumpEventStore(configDir: Bundle.main.bundleURL)
    let result = try store.scan(
      root: root, deviceId: "probe", sourceId: "roll", label: "Test", force: true)
    let lab = RollLab()
    let scopeKey = RollVault.identity(root,"probe","roll","probe")
    let scope="camera-roll:"+scopeKey
    let vaultRoot=Bundle.main.bundleURL.appendingPathComponent("manorama-vault-v1")
    var vault=RollVault(root:vaultRoot,scope:scope,key:SymmetricKey(size:.bits256),room:256*1024*1024)
    var token = ""
    func command(_ action: String, _ args: [String: Any] = [:]) throws -> [String: Any] {
      try lab.perform(
        args.merging(["action": action, "owner": "probe", "token": token, "scopeKey": scopeKey]) { _, b in b },
        resolve: { id in (root: root, relativeID: id) },
        store: store, device: "probe", id: "roll",vault:&vault)
    }
    vault.room = 0
    let cramped = try command("open")
    token = cramped["token"] as! String
    for page in 0..<256 {
      let shard = "prints-" + String(format: "%02x", page)
      precondition(!FileManager.default.fileExists(atPath: vault.url(shard).path))
    }
    vault.room = 256*1024*1024
    let start = try command("open")
    token = start["token"] as! String
    let items = result.report.clusters.flatMap { $0.itemIds }
    let visits = start["visits"] as! [[String: Any]]
    let places = start["places"] as! [[String: Any]]
    let located = places.flatMap { $0["ids"] as! [String] }
    precondition(!located.isEmpty && Set(located).count == located.count && Set(located).isSubset(of: items))
    for place in places {
      let ids = Set(place["ids"] as! [String])
      let parts = (place["children"] as! [[String: Any]]).flatMap { $0["ids"] as! [String] }
      precondition(Set(parts).isSubset(of: ids) && Set(parts).count == parts.count)
    }
    print("Places", places.count, "located photographs", located.count, "largest groups",
          places.prefix(6).map { ($0["ids"] as! [String]).count })
    precondition(items.count >= 12 && !visits.isEmpty)
    print("Events", result.report.clusters.count, "photos", items.count, "visits", visits.count)
    if let name = ProcessInfo.processInfo.environment["ROLL_PROBE_PLACE"],
       let ids = places.first(where: { $0["name"] as? String == name })?["ids"] as? [String] {
      for i in stride(from: 0, to: ids.count, by: 12) {
        _ = try command("prepare", ["seeds": Array(ids.dropFirst(i).prefix(12))])
      }
      let groups = try command("wall")["stacks"] as! [[String]]
      let visible = Set(ids)
      let counts = groups.map { $0.filter(visible.contains).count }.filter { $0 > 0 }
      precondition(counts.reduce(0,+) == ids.count)
      print("Scoped wall: originals", ids.count, "tiles", counts.count, "stack sizes", counts.filter { $0 > 1 })
      if ProcessInfo.processInfo.environment["ROLL_PROBE_DISTANCES"] == "1", let scan = store.readIndex() {
        let sample = Array(ids.prefix(12))
        let vectors = try sample.map { id in
          try vault.read(RollVault.shard(id), as: Checkpoint.self)?.rows[id]?.bytes.withUnsafeBytes {
            Array($0.bindMemory(to: Float.self))
          }
        }
        for i in sample.indices {
          for j in max(0,i-3)..<i {
            guard let a = vectors[i], let b = vectors[j], let x = scan.itemCache[sample[i]],
              let y = scan.itemCache[sample[j]] else { continue }
            func score(_ range: Range<Int>) -> Int {
              Int((range.reduce(Float(0)) { $0 + a[$1] * b[$1] } * 1000).rounded())
            }
            print("Pair", j+1, i+1, abs(x.timestamp.timeIntervalSince(y.timestamp)), score(0..<384), score(384..<1152))
          }
        }
      }
    }
    let seed = items[0]
    var ready = 0
    for _ in 0..<3 {
      let p = try command("prepare", ["seeds": [seed]])
      ready = p["ready"] as! Int
    }
    precondition(ready >= 12)
    let wall=try command("wall")["stacks"] as! [[String]]
    precondition(wall.flatMap{$0}.count==items.count && Set(wall.flatMap{$0})==Set(items))
    func vector(_ x:Float,_ y:Float)->PrintRow {
      var a=[Float](repeating:0,count:1152)
      a[0]=x;a[384]=x;a[1]=y;a[385]=y
      return PrintRow(version:"test",bytes:a.withUnsafeBytes{Data($0)})
    }
    let testRows=["a":vector(1,0),"b":vector(0.999,0.0447),"c":vector(0,1),"d":vector(1,0)]
    let groups=RollLab.group(["a","b","c","d","e"],["a":400,"b":399,"c":398,"d":1],testRows)
    precondition(groups==[["a","b","d"],["c"],["e"]])
    let sequence = ["a":vector(1,0), "b":vector(0.8,0.6), "c":vector(0.28,0.96)]
    let run = RollLab.group(["a","b","c"],["a":100,"b":75,"c":26],sequence)
    precondition(run == [["a","b"],["c"]]) // b and c match, but a and c do not
    precondition(RollLab.group(["a","b"],["a":100,"b":5],sequence).count == 2)
    var examples=["seed":vector(1,0),"A":vector(0.8,0.6),"B":vector(0.8,-0.6)]
    let dismissals=(0..<60).map { "negative"+String($0) }
    for id in dismissals {examples[id]=vector(0.8,0.6)}
    let order=RollLab.rank(["A","B"],examples,["seed"],dismissals,"hybrid",["A":1,"B":2])
    precondition(order==["B","A"])
    print("Wall coverage, repeated frames, dissimilar burst and 60-dismissal ranking passed")
    for engine in ["dino", "vision", "hybrid"] {
      let ids = try command("search", ["seeds": [seed], "engine": engine])["ids"] as! [String]
      precondition(!ids.isEmpty && !ids.contains(seed) && Set(ids).count == ids.count)
      let next =
        try command(
          "search",
          ["seeds": [seed], "engine": engine, "negative": [ids[0]], "omit": Array(ids.prefix(2))])[
          "ids"] as! [String]
      precondition(Set(next).isDisjoint(with: ids.prefix(2)))
      print(engine, ids.count, "matches, feedback exclusion passed")
    }
    let book: [String: Any] = [
      "id": UUID().uuidString, "title": "Test", "ids": [seed], "notes": [seed: "Test note"],
      "seeds": [seed], "lens": "Discovery", "area": "near", "previews": [items[1]],
      "excluded": [items[2]],
    ]
    _ = try command("save", ["book": book])
    let sealed = try Data(contentsOf:vault.url("journal"))
    precondition(sealed.starts(with:Data("MNV1".utf8)) && sealed.range(of:Data("Test note".utf8))==nil)
    var wrong=RollVault(root:vaultRoot,scope:scope,key:SymmetricKey(size:.bits256),room:0)
    do { _ = try wrong.read("journal",as:RollLab.Journal.self); fatalError("wrong key accepted") } catch {}
    let stableScopeKey = String(repeating: "a", count: 64)
    let legacyScopeKey = String(repeating: "b", count: 64)
    let emptyResolution = try RollScopeStore.resolve(store: store, stableKey: stableScopeKey, legacyKey: legacyScopeKey) { _ in false }
    precondition(emptyResolution == stableScopeKey)
    let adoptedResolution = try RollScopeStore.resolve(store: store, stableKey: stableScopeKey, legacyKey: legacyScopeKey) { $0 == legacyScopeKey }
    precondition(adoptedResolution == legacyScopeKey)
    let mappedResolution = try RollScopeStore.resolve(store: store, stableKey: stableScopeKey, legacyKey: nil) { _ in false }
    precondition(mappedResolution == legacyScopeKey)
    let occupiedScopeKey = String(repeating: "c", count: 64)
    let otherLegacyScopeKey = String(repeating: "d", count: 64)
    let occupiedResolution = try RollScopeStore.resolve(store: store, stableKey: occupiedScopeKey, legacyKey: otherLegacyScopeKey) { _ in true }
    precondition(occupiedResolution == occupiedScopeKey)
    let invalidScopeKey = String(repeating: "e", count: 64)
    let scopeDirectory = store.indexURL.deletingLastPathComponent().appendingPathComponent("RollLab/scopes", isDirectory: true)
    try FileManager.default.createDirectory(at: scopeDirectory, withIntermediateDirectories: true)
    try "not-a-scope".write(to: scopeDirectory.appendingPathComponent(invalidScopeKey), atomically: true, encoding: .utf8)
    do {
      _ = try RollScopeStore.resolve(store: store, stableKey: invalidScopeKey, legacyKey: nil) { _ in false }
      fatalError("invalid scope mapping accepted")
    } catch SearchError.invalid {}
    print("Vault sealing, scope adoption and invalid scope mapping checks passed")
    let reopened = try command("open")
    token = reopened["token"] as! String
    let journal = reopened["journal"] as! [String: Any]
    let restored = (journal["books"] as! [[String: Any]])[0]
    precondition(
      (restored["notes"] as! [String: String])[seed] == "Test note"
        && restored["lens"] as? String == "Discovery"
        && restored["excluded"] as? [String] == [items[2]]
        && restored["previews"] as? [String] == [items[1]]
        && restored["area"] as? String == "near"
        && reopened["ready"] as? Int == ready)
    // Deletion is strictly by id, end to end: it persists across reopening,
    // leaves labels and event groups untouched, succeeds when already absent,
    // and refuses both an invalid id and a combined book edit.
    let deleteId = book["id"] as! String
    do {
      _ = try command("save", ["deleteBook": "not-a-uuid"])
      fatalError("invalid delete id accepted")
    } catch SearchError.invalid {}
    do {
      _ = try command("save", ["deleteBook": deleteId, "book": book])
      fatalError("combined book edit and delete accepted")
    } catch SearchError.invalid {}
    let other: [String: Any] = [
      "id": UUID().uuidString, "title": "Test", "ids": [seed], "notes": [:],
    ]
    _ = try command("save", ["book": other])
    _ = try command("save", ["deleteBook": deleteId])
    let afterDelete = try command("open")
    token = afterDelete["token"] as! String
    let remaining = (afterDelete["journal"] as! [String: Any])["books"] as! [[String: Any]]
    precondition(remaining.count == 1 && remaining[0]["id"] as? String == other["id"] as? String)
    _ = try command("save", ["deleteBook": deleteId])
    let reopenedAfterDelete = try command("open")
    token = reopenedAfterDelete["token"] as! String
    let persisted = (reopenedAfterDelete["journal"] as! [String: Any])["books"] as! [[String: Any]]
    precondition(persisted.count == 1 && persisted[0]["id"] as? String == other["id"] as? String)
    _ = try command("save", ["deleteBook": other["id"] as! String])
    print("Collection deletion by id, invalid-id refusal and persistence passed")
    // The first reopen's session is stale by now — two further opens rotated
    // it — so it is exactly the expired token the staleness check needs.
    token = reopened["token"] as! String
    do {
      _ = try command("search", ["seeds": [seed]])
      fatalError("stale session accepted")
    } catch SearchError.stale {}
    token = reopenedAfterDelete["token"] as! String
    let representatives = wall.compactMap { $0.first }.filter { items.prefix(36).contains($0) }
    precondition(representatives.count >= 3)
    let a = representatives[0], b = representatives[1], c = representatives[2]
    func edit(_ operation:String, _ target:String, _ source:[String] = []) throws -> [String:Any] {
      try command("stack", ["operation":operation, "id":target, "source":source])
    }
    func members(_ value:[String:Any], _ id:String) -> [String] {
      (value["stacks"] as! [[String]]).first { $0.contains(id) }!
    }
    let merged = try edit("merge",a,[b,c])
    precondition(members(merged,a).contains(b) && members(merged,a).contains(c))
    _ = try edit("cover",b)
    let resume = try command("open")
    token = resume["token"] as! String
    precondition((resume["covers"] as! [String]).contains(b) && members(resume,a) == members(merged,a))
    let removed = try edit("remove",c)
    precondition(members(removed,c) == [c] && members(removed,a).contains(b))
    let split = try edit("ungroup",b)
    precondition(members(split,a) == [a] && members(split,b) == [b])
    let stats = try command("stackEvaluation")
    precondition(stats["decisions"] as? Int == 4 && stats["trained"] as? Bool == true)
    _ = try command("save", ["eventGroups":[[a,b]]])
    let saved = try command("open")
    token = saved["token"] as! String
    precondition((saved["journal"] as! [String:Any])["eventGroups"] as? [[String]] == [[a,b]])
    for _ in 0..<4 { _ = try edit("undo",a) }
    let clean = try command("wall")
    let reset = try command("stackEvaluation")
    precondition(reset["trained"] as? Bool == false && reset["decisions"] as? Int == 0)
    precondition(clean["stacks"] as! [[String]] == wall)
    do { _ = try edit("merge",a,["../missing"]); fatalError("unknown source") } catch SearchError.invalid {}
    print("Stack merge, cover, reopen, separation, shadow evaluation and undo passed")

    // A parked anchor keeps its stored event group when an unrelated merge
    // is saved: the submission only ever names active anchors, so the parked
    // one survives by riding along with its active siblings. The parking is
    // index surgery — the row moves out of the active cache — and the index
    // goes back exactly as it was before the remaining phases run.
    let indexBackup = try Data(contentsOf: store.indexURL)
    do {
      var json = try JSONSerialization.jsonObject(with: indexBackup) as! [String: Any]
      var cache = json["itemCache"] as! [String: Any]
      let candidates = items.filter { ![a, b].contains($0) }
      let p = candidates[0], merged1 = candidates[1], merged2 = candidates[2]
      var parkedRows = json["parked"] as? [String: Any] ?? [:]
      parkedRows[p] = cache[p]
      cache.removeValue(forKey: p)
      json["itemCache"] = cache
      json["parked"] = parkedRows
      try JSONSerialization.data(withJSONObject: json).write(to: store.indexURL)
      let parkedOpen = try command("open")
      token = parkedOpen["token"] as! String
      _ = try command("save", ["eventGroups": [[a, b, p]]])
      let grouped = try command("open")
      token = grouped["token"] as! String
      precondition((grouped["journal"] as! [String: Any])["eventGroups"] as? [[String]] == [[a, b, p]])
      _ = try command("save", ["eventGroups": [[a, b], [merged1, merged2]]])
      let afterMerge = try command("open")
      token = afterMerge["token"] as! String
      let groups = (afterMerge["journal"] as! [String: Any])["eventGroups"] as? [[String]]
      precondition(groups?.contains([a, b, p]) == true && groups?.contains([merged1, merged2]) == true,
                   "parked anchor lost its group: \(String(describing: groups))")
    }
    try indexBackup.write(to: store.indexURL)
    let restoredIndex = try command("open")
    token = restoredIndex["token"] as! String
    print("Parked anchor keeps its event group through an unrelated merge")
    do {
      _ = try command("prepare", ["seeds": ["../outside.jpg"]])
      fatalError("invalid id accepted")
    } catch SearchError.invalid {}
    print("Resume, notes, stale session and invalid id checks passed")

    // Replay a first import that runs out of room, then one after a clear.
    let fm = FileManager.default
    let old = store.indexURL.deletingLastPathComponent().appendingPathComponent(
      "RollLab/" + RollVault.identity(root,"probe","roll","probe"))
    func files() throws -> [String:Int] {
      var sizes = [String:Int]()
      for name in try fm.contentsOfDirectory(atPath: vaultRoot.path) {
        sizes[name] = try Data(contentsOf: vaultRoot.appendingPathComponent(name)).count
      }
      return sizes
    }
    var rows = [String:PrintRow]()
    for (entry,_) in try files() where entry.contains(RollVault.encode(scope)) {
      for n in 0..<256 {
        let shard = "prints-" + String(format:"%02x",n)
        if vault.url(shard).lastPathComponent == entry, let page = try vault.read(shard, as: Checkpoint.self) {
          rows.merge(page.rows) { a,_ in a }
        }
      }
    }
    precondition(rows.count == ready)
    let print1 = Signature(engine: "dino-s14+vision2", revision: "1", preprocessing: "fit512-224", width: 1152)
    try PrintStore(directory: old).save(Checkpoint(source: RollVault.identity(root,"probe","roll","probe"),
      signature: print1, rows: rows), changed: nil)
    try JSONEncoder().encode(RollLab.Journal()).write(to: old.appendingPathComponent("journal.json"), options: .atomic)
    try fm.removeItem(at: vaultRoot)
    try fm.createDirectory(at: vaultRoot, withIntermediateDirectories: true)
    try fm.removeItem(at: old.appendingPathComponent("vault-imported"))
    vault.records = [:]
    vault.room = 12_000
    do { _ = try command("open"); fatalError("import ignored the budget") } catch SearchError.paused {}
    let left = try files()
    precondition(left.isEmpty && vault.records.isEmpty && vault.room == 12_000)
    vault.room = 256*1024*1024
    let retried = try command("open")
    precondition(retried["ready"] as? Int == ready)
    precondition(!fm.fileExists(atPath: old.appendingPathComponent("visual.sqlite").path))
    precondition(!fm.fileExists(atPath: old.appendingPathComponent("journal.json").path))
    let counted = Dictionary(uniqueKeysWithValues: vault.records.map { (vault.url($0.key).lastPathComponent,$0.value) })
    let present = try files()
    precondition(present == counted)

    // An import interrupted before its marker, followed by a Vault clear.
    try fm.removeItem(at: old.appendingPathComponent("vault-imported"))
    try PrintStore(directory: old).save(Checkpoint(source: RollVault.identity(root,"probe","roll","probe"),
      signature: print1, rows: rows), changed: nil)
    try JSONEncoder().encode(RollLab.Journal()).write(to: old.appendingPathComponent("journal.json"), options: .atomic)
    try RollLab.retireImport(store)
    precondition(!fm.fileExists(atPath: old.appendingPathComponent("visual.sqlite").path))
    precondition(!fm.fileExists(atPath: old.appendingPathComponent("journal.json").path))
    try fm.removeItem(at: vaultRoot)
    vault.records = [:]
    let erased = try command("open")
    precondition(erased["ready"] as? Int == 0)
    print("Import rollback, retry accounting and clear checks passed")

    // Parked rows are Vault data too: switching their folder off must neither
    // delete their prints nor let an orphan rewrite survive the next open.
    let parkedFixture = Bundle.main.bundleURL.appendingPathComponent("parked-fixture", isDirectory: true)
    try fm.createDirectory(at: parkedFixture, withIntermediateDirectories: true)
    let parkedA = parkedFixture.appendingPathComponent("a", isDirectory: true)
    let parkedB = parkedFixture.appendingPathComponent("b", isDirectory: true)
    try fm.createDirectory(at: parkedA, withIntermediateDirectories: true)
    try fm.createDirectory(at: parkedB, withIntermediateDirectories: true)
    let parkedNames = ["target.jpg", "active-a.jpg", "active-b.jpg", "parked.jpg"]
    for (offset, name) in parkedNames.enumerated() {
      let source = root.url.appendingPathComponent(items[offset])
      let destination = (offset == 3 ? parkedB : parkedA).appendingPathComponent(name)
      if !fm.fileExists(atPath: destination.path) { try fm.copyItem(at: source, to: destination) }
    }
    let activeRoot = try EventAssetSupport.openRoot(parkedA, expected: nil)
    let parkedRoot = try EventAssetSupport.openRoot(parkedB, expected: nil)
    let targetShard = RollVault.shard("target.jpg")
    var parkedNamespace: String?
    for _ in 0..<4096 {
      let candidate = UUID().uuidString.lowercased()
      if RollVault.shard(candidate + "/parked.jpg") == targetShard {
        parkedNamespace = candidate
        break
      }
    }
    guard let parkedNamespace else { fatalError("no test namespace shares the target shard") }
    let parkedID = parkedNamespace + "/parked.jpg"
    let parkedConfig = Bundle.main.bundleURL.appendingPathComponent("parked-config", isDirectory: true)
    let parkedStore = RawDumpEventStore(configDir: parkedConfig)
    let activeSource = RawDumpScanSource(entryId: UUID(), namespace: "", root: activeRoot, label: "active")
    let inactiveSource = RawDumpScanSource(entryId: UUID(), namespace: parkedNamespace, root: parkedRoot, label: "parked")
    _ = try parkedStore.scan(
      sources: [activeSource, inactiveSource], declaredNamespaces: ["", parkedNamespace],
      deviceId: "parked-device", sourceId: "parked-source", label: "parked fixture", force: true)
    let activeOnly = try parkedStore.scan(
      sources: [activeSource], declaredNamespaces: ["", parkedNamespace],
      deviceId: "parked-device", sourceId: "parked-source", label: "parked fixture", force: false)
    precondition(activeOnly.report.metadataReadCount == 0)
    guard let parkedIndex = parkedStore.readIndex(),
          parkedIndex.itemCache[ parkedID ] == nil,
          let parkedMetadata = parkedIndex.parked?[parkedID],
          parkedIndex.itemCache["target.jpg"] != nil else {
      fatalError("parked scan fixture did not move rows as expected")
    }
    let parkedKey = RollVault.identity(activeRoot,"parked-device","parked-source","probe")
    let parkedScope = "camera-roll:" + parkedKey
    let parkedVaultRoot = Bundle.main.bundleURL.appendingPathComponent("parked-vault", isDirectory: true)
    var parkedVault = RollVault(root: parkedVaultRoot, scope: parkedScope, key: SymmetricKey(size: .bits256), room: 256*1024*1024)
    func parkedVersion(_ item: MediaMetadataItem) -> String {
      "\(item.fileModTime ?? -1):\(item.byteSize ?? 0)"
    }
    func blankRow(_ version: String = "unused") -> PrintRow {
      PrintRow(version: version, bytes: Data(repeating: 0, count: 4608))
    }
    let parkedSignature = Signature(engine: "dino-s14+vision2", revision: "1", preprocessing: "fit512-224", width: 1152)
    let seedRow = blankRow(parkedVersion(parkedMetadata))
    try parkedVault.write(
      Checkpoint(source: parkedKey, signature: parkedSignature, rows: [parkedID: seedRow]),
      targetShard)
    let parkedLab = RollLab()
    var parkedToken = ""
    func parkedCommand(_ action: String, _ args: [String: Any] = [:]) throws -> [String: Any] {
      try parkedLab.perform(
        args.merging(["action": action, "owner": "probe", "token": parkedToken, "scopeKey": parkedKey]) { _, new in new },
        resolve: { fullID in fullID.hasPrefix(parkedNamespace + "/") ? nil : (root: activeRoot, relativeID: fullID) },
        store: parkedStore, device: "parked-device", id: "parked-source", vault: &parkedVault)
    }
    let parkedOpen = try parkedCommand("open")
    parkedToken = parkedOpen["token"] as! String
    precondition(parkedOpen["ready"] as? Int == 0 && parkedOpen["total"] as? Int == 3)
    var shardPage = try parkedVault.read(targetShard, as: Checkpoint.self)
    precondition(shardPage?.rows[parkedID]?.version == parkedVersion(parkedMetadata))

    var orphanedRows = shardPage?.rows ?? [:]
    let orphanRow = blankRow(parkedVersion(parkedMetadata))
    orphanedRows["orphan/outside.jpg"] = orphanRow
    try parkedVault.write(Checkpoint(source: parkedKey, signature: parkedSignature, rows: orphanedRows), targetShard)
    let orphanReopen = try parkedCommand("open")
    parkedToken = orphanReopen["token"] as! String
    shardPage = try parkedVault.read(targetShard, as: Checkpoint.self)
    precondition(shardPage?.rows["orphan/outside.jpg"] == nil && shardPage?.rows[parkedID] != nil)

    let unknown = parkedNamespace + "/missing.jpg"
    let parkedBook: [String: Any] = [
      "id": UUID().uuidString, "title": "Parked", "ids": ["target.jpg", parkedID],
      "notes": [parkedID: "still here"], "seeds": ["target.jpg", parkedID],
      "excluded": [unknown], "previews": [unknown], "lens": "Example",
    ]
    _ = try parkedCommand("save", ["book": parkedBook])
    _ = try parkedCommand("save", ["eventGroups": [["active-b.jpg", parkedID]]])
    _ = try parkedCommand("save", ["eventGroups": [["target.jpg", "active-a.jpg"]]])
    let reopenedParked = try parkedCommand("open")
    parkedToken = reopenedParked["token"] as! String
    let parkedJournal = reopenedParked["journal"] as! [String: Any]
    let parkedBooks = parkedJournal["books"] as! [[String: Any]]
    precondition(parkedBooks[0]["ids"] as? [String] == ["target.jpg", parkedID]
      && parkedBooks[0]["seeds"] as? [String] == ["target.jpg", parkedID]
      && (parkedBooks[0]["excluded"] as? [String] ?? []).isEmpty
      && (parkedBooks[0]["previews"] as? [String] ?? []).isEmpty)
    let parkedGroups = Set((parkedJournal["eventGroups"] as! [[String]]).map { Set($0) })
    precondition(parkedGroups.contains(Set(["active-b.jpg", parkedID]))
      && parkedGroups.contains(Set(["target.jpg", "active-a.jpg"])))

    let prepared = try parkedCommand("prepare", ["seeds": ["target.jpg"]])
    precondition((prepared["ready"] as? Int ?? 0) >= 1 && prepared["total"] as? Int == 3)
    shardPage = try parkedVault.read(targetShard, as: Checkpoint.self)
    precondition(shardPage?.rows[parkedID]?.version == parkedVersion(parkedMetadata)
      && shardPage?.rows["target.jpg"] != nil)
    print("Parked print preservation, orphan purge, parked books and event groups passed")
  }
}
