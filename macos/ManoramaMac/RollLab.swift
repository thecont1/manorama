#if ROLL_LAB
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

  final class RollLab {
    private let lock = NSLock()
    private var token = "", scope = "", stamp: Date?, ids = [String](),
      versions = [String: String]()
    private var checkpoint: Checkpoint?
    private var encoder: RollEncoder?
    private var index: EventIndex?
    private var trips = [String: Int]()
    private var failed = Set<String>()
    private var bursts = [String: Int]()
    private let signature = Signature(
      engine: "dino-s14+vision2", revision: "1", preprocessing: "fit512-224", width: 1152)
    struct Book: Codable {
      let id: String, title: String, ids: [String], notes: [String: String]
    }
    struct Journal: Codable {
      var books = [Book]()
      var labels = [String: String]()
    }
    private var journal = Journal()
    private func encoded<T: Encodable>(_ x: T) throws -> Any {
      try JSONSerialization.jsonObject(with: JSONEncoder().encode(x))
    }
    func perform(
      _ args: [String: Any], root: EventAssetSupport.VerifiedRoot, store: RawDumpEventStore,
      device: String, id: String
    ) throws -> [String: Any] {
      lock.lock()
      defer { lock.unlock() }
      guard let action = args["action"] as? String, let owner = args["owner"] as? String,
        !owner.isEmpty, owner.count <= 200, root.isStillCurrent()
      else { throw SearchError.invalid }
      let key = SHA256.hash(
        data: Data("\(device):\(id):\(root.identity.device):\(root.identity.inode):\(owner)".utf8)
      ).map { String(format: "%02x", $0) }.joined()
      let directory = store.indexURL.deletingLastPathComponent().appendingPathComponent(
        "RollLab/" + key)
      let db = PrintStore(directory: directory)
      let file = directory.appendingPathComponent("journal.json")
      let modified = try store.indexURL.resourceValues(forKeys: [.contentModificationDateKey])
        .contentModificationDate
      if action == "open" {
        token = ""
        guard let scan = store.readIndex(), scan.matches(deviceId: device, sourceId: id),
          let url = Bundle.main.url(forResource: "divisions", withExtension: "mp02")
        else { throw SearchError.stale }
        let visits = try RollPlaces(Data(contentsOf: url, options: .mappedIfSafe)).visits(scan)
        index = scan
        scope = key
        stamp = modified
        failed = []
        trips = [:]
        versions = [:]
        bursts = [:]
        ids = scan.events.flatMap { $0.itemIds }
        var last: Date?
        var burst = 0
        for item in ids.compactMap({ scan.itemCache[$0] }).sorted(by: {
          $0.timestamp < $1.timestamp
        }) {
          versions[item.id] = "\(item.fileModTime ?? -1):\(item.byteSize ?? 0)"
          if last == nil || item.timestamp.timeIntervalSince(last!) > 3 { burst += 1 }
          bursts[item.id] = burst
          last = item.timestamp
        }
        for (i, v) in visits.enumerated() { for e in v.events { trips[e] = i } }
        var cp = try db.load() ?? Checkpoint(source: key, signature: signature, rows: [:])
        if cp.signature != signature || cp.source != key {
          cp = Checkpoint(source: key, signature: signature, rows: [:])
        }
        let cachedCount = cp.rows.count
        cp.rows = cp.rows.filter {
          versions[$0.key] == $0.value.version && $0.value.bytes.count == 4608
        }
        if cachedCount == 0 || cachedCount != cp.rows.count { try db.save(cp, changed: nil) }
        checkpoint = cp
        journal =
          FileManager.default.fileExists(atPath: file.path)
          ? try JSONDecoder().decode(Journal.self, from: Data(contentsOf: file)) : Journal()
        token = UUID().uuidString
        return [
          "token": token, "visits": try encoded(visits), "journal": try encoded(journal),
          "ready": cp.rows.count, "total": ids.count,
        ]
      }
      guard !token.isEmpty, args["token"] as? String == token, key == scope, stamp == modified,
        let scan = index, checkpoint != nil
      else { throw SearchError.stale }
      func valid(_ ids: [String]) -> Bool { ids.allSatisfy { versions[$0] != nil } }
      let seeds = args["seeds"] as? [String] ?? []
      guard seeds.count <= 20, valid(seeds) else { throw SearchError.invalid }
      switch action {
      case "save":
        var next = journal
        if let raw = args["book"] as? [String: Any] {
          let book = try JSONDecoder().decode(
            Book.self, from: JSONSerialization.data(withJSONObject: raw))
          let members = Set(book.ids)
          guard UUID(uuidString: book.id) != nil, !book.title.isEmpty, book.title.count <= 120,
            !members.isEmpty, members.count == book.ids.count, valid(book.ids),
            book.notes.allSatisfy({ members.contains($0.key) && $0.value.count <= 5000 })
          else { throw SearchError.invalid }
          next.books.removeAll { $0.id == book.id }
          next.books.insert(book, at: 0)
        } else if let event = args["event"] as? String, trips[event] != nil,
          let label = args["label"] as? String, label.count <= 256
        {
          next.labels[event] = label
        } else {
          throw SearchError.invalid
        }
        try JSONEncoder().encode(next).write(to: file, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        journal = next
        return ["journal": try encoded(journal)]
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
        where checkpoint!.rows[item] == nil && !failed.contains(item) {
          do {
            let data = try autoreleasepool { () throws -> Data in
              let member = try EventAssetSupport.reveal(
                root: root, id: item, imageExtensions: FolderDumpScanner.imageExtensions)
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
        try db.save(checkpoint!, changed: changed)
        return ["ready": checkpoint!.rows.count, "skipped": failed.count, "total": ids.count]
      case "search":
        let no = args["negative"] as? [String] ?? []
        let omit = args["omit"] as? [String] ?? []
        guard !seeds.isEmpty, no.count <= 40, valid(no), valid(omit) else {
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
        let exclude = Set((omit + seeds + no).compactMap { bursts[$0] })
        pool = pool.filter { rows[$0] != nil && !exclude.contains(bursts[$0] ?? -1) }
        let engine = args["engine"] as? String
        return ["ids": Self.rank(pool, rows, seeds, no, engine, bursts)]
      default: throw SearchError.invalid
      }
    }
    static func rank(
      _ pool: [String], _ rows: [String: PrintRow], _ seeds: [String], _ no: [String],
      _ engine: String?, _ bursts: [String: Int]
    ) -> [String] {
      var fusion = [String: Double]()
      for (offset, width) in [(0, 384), (384, 768)] {
        if (engine == "dino" && offset > 0) || (engine == "vision" && offset == 0) { continue }
        let good = seeds.compactMap { rows[$0]?.vector }
        let bad = no.compactMap { rows[$0]?.vector }
        var scores = [String: Float]()
        for id in pool {
          scores[id] = rows[id]!.bytes.withUnsafeBytes { raw in
            let vector = raw.bindMemory(to: Float.self).baseAddress! + offset
            func cosine(_ v: [Float]) -> Float {
              v.withUnsafeBufferPointer { buf in
                var result: Float = 0
                vDSP_dotpr(vector, 1, buf.baseAddress! + offset, 1, &result, vDSP_Length(width))
                return result
              }
            }
            return (good.map(cosine).max() ?? 0) - 0.25 * max(0, bad.map(cosine).max() ?? 0)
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
#endif
