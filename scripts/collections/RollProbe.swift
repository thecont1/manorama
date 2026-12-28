import Foundation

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
    var token = ""
    func command(_ action: String, _ args: [String: Any] = [:]) throws -> [String: Any] {
      try lab.perform(
        args.merging(["action": action, "owner": "probe", "token": token]) { _, b in b },
        root: root, store: store, device: "probe", id: "roll")
    }
    let start = try command("open")
    token = start["token"] as! String
    let items = result.report.clusters.flatMap { $0.itemIds }
    let visits = start["visits"] as! [[String: Any]]
    precondition(items.count >= 12 && !visits.isEmpty)
    print("Events", result.report.clusters.count, "photos", items.count, "visits", visits.count)
    let seed = items[0]
    var ready = 0
    for _ in 0..<3 {
      let p = try command("prepare", ["seeds": [seed]])
      ready = p["ready"] as! Int
    }
    precondition(ready >= 12)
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
    ]
    _ = try command("save", ["book": book])
    let reopened = try command("open")
    let journal = reopened["journal"] as! [String: Any]
    let restored = (journal["books"] as! [[String: Any]])[0]
    precondition(
      (restored["notes"] as! [String: String])[seed] == "Test note"
        && reopened["ready"] as? Int == ready)
    do {
      _ = try command("search", ["seeds": [seed]])
      fatalError("stale session accepted")
    } catch SearchError.stale {}
    token = reopened["token"] as! String
    do {
      _ = try command("prepare", ["seeds": ["../outside.jpg"]])
      fatalError("invalid id accepted")
    } catch SearchError.invalid {}
    print("Resume, notes, stale session and invalid id checks passed")
  }
}
