#if ROLL_LAB
  import Foundation
  import CryptoKit

  // MP02: read only the pinned, decompressed development pack. Parent indices,
  // not spelling, distinguish namesakes and determine familiarity.
  struct RollPlaces {
    struct Point {
      let lat, lon: Double
      let kind, parent: Int
      let name: String
    }
    let points: [Point]
    let dataClass: [Int]
    init(_ data: Data) throws {
      guard
        SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined()
          == "ac932443f7c7e76e17dc99d2ca07347147d249e7fbfea4a09cbc998ef7d5473b"
      else { throw SearchError.invalid }
      var i = 44
      func varint() -> Int {
        var x = 0
        var s = 0
        while true {
          let b = data[i]
          i += 1
          x |= Int(b & 127) << s
          if b < 128 { return x }
          s += 7
        }
      }
      func word(_ offset: Int) -> Int {
        data.withUnsafeBytes { Int($0.loadUnaligned(fromByteOffset: offset, as: Int32.self)) }
      }
      let n = word(20)
      let lon = 44 + word(24)
      let kind = lon + 4 * n
      var latitude = -9_000_000
      let lat = (0..<n).map { _ in
        latitude += varint()
        return Double(latitude) / 100000
      }
      dataClass = (0..<n).map { Int(data[kind + $0] >> 3) }
      i = kind + n
      let parents = (0..<n).map { j in
        let z = varint()
        return z == 0 ? -1 : j + (z % 2 == 0 ? z / 2 : -(z + 1) / 2)
      }
      let names = String(decoding: data[i...], as: UTF8.self).components(separatedBy: "\n")
      guard names.count == n else { throw SearchError.invalid }
      points = (0..<n).map { j in
        Point(
          lat: lat[j], lon: Double(word(lon + 4 * j)) / 100000, kind: Int(data[kind + j] & 7),
          parent: parents[j], name: names[j])
      }
    }
    func lookup(_ a: Double, _ b: Double) -> [Int] {
      var low = 0
      var high = points.count
      while low < high {
        let mid = (low + high) / 2
        if points[mid].lat < a - 0.37 { low = mid + 1 } else { high = mid }
      }
      var hood = (-1, 1.0)
      var city = (-1, 40.0)
      let scale = cos(a * .pi / 180)
      for i in low..<points.count {
        let p = points[i]
        if p.lat > a + 0.37 { break }
        let dx = abs(p.lon - b)
        if p.kind > 3 || min(dx, 360 - dx) * scale > 0.38 { continue }
        let d = GeoMath.haversineKm(a, b, p.lat, p.lon)
        if p.kind == 0 {
          let cls = dataClass[i]
          if d < city.1 && (d <= 3 || (1...3).contains(cls)) { city = (i, d) }
        } else if d < hood.1 {
          hood = (i, d)
        }
      }
      var j = hood.0 < 0 ? city.0 : hood.0
      var path = [Int]()
      while j >= 0 && path.count < 12 {
        path.append(j)
        j = points[j].parent
      }
      let loc = path.filter { points[$0].kind == 0 }
      let root = loc.last ?? -1
      let district =
        loc.first {
          $0 != root && $0 != path.first
            && !points[$0].name.lowercased().hasPrefix(points[root].name.lowercased())
        } ?? -1
      return [
        path.first { points[$0].kind == 5 } ?? -1, path.first { points[$0].kind == 4 } ?? -1, root,
        district, path.first == root ? -1 : path.first ?? -1,
      ]
    }

    struct Visit: Codable {
      let events: [String], names: [String], pick: Int, area: Int
    }
    func visits(_ index: EventIndex) -> [Visit] {
      var paths = [String: [Int]]()
      var days = [Int: Set<Int>]()
      var months = [Int: Set<Int>]()
      var calendar = Calendar(identifier: .gregorian)
      calendar.timeZone = TimeZone(secondsFromGMT: 0)!
      for item in index.itemCache.values where !item.isScreenshot {
        guard let a = item.latitude, let b = item.longitude else { continue }
        let path = lookup(a, b)
        paths[item.id] = path
        let day = Int(item.timestamp.timeIntervalSince1970 / 86400)
        let month =
          calendar.component(.year, from: item.timestamp) * 12
          + calendar.component(.month, from: item.timestamp)
        for node in path where node >= 0 {
          days[node, default: []].insert(day)
          months[node, default: []].insert(month)
        }
      }
      func known(_ i: Int) -> Bool { (days[i]?.count ?? 0) >= 10 && (months[i]?.count ?? 0) >= 3 }
      func winner(_ xs: [Int]) -> Int {
        var counts = [Int: Int]()
        for x in xs where x >= 0 { counts[x, default: 0] += 1 }
        return xs.filter { $0 >= 0 }.max { counts[$0]! < counts[$1]! } ?? -1
      }
      // Keep scan events immutable. Only the caption and trip scope span events.
      var units = [([String], [[Int]])]()
      var lastAway: Date?
      for e in index.events.sorted(by: { $0.startDate < $1.startDate }) {
        var seen = Set<Int>()
        var votes = [[Int]]()
        for id in e.itemIds {
          if let path = paths[id], let t = index.itemCache[id]?.timestamp,
            seen.insert(Int(t.timeIntervalSince1970 / 60)).inserted
          {
            votes.append(path)
          }
        }
        if votes.isEmpty { continue }
        let city = winner(votes.map { $0[2] })
        let home = known(city) && votes.filter { $0[2] == city }.count * 2 >= votes.count
        if !home, let lastAway, e.startDate.timeIntervalSince(lastAway) <= 172800 {
          let j = units.count - 1
          units[j].0.append(e.id)
          units[j].1 += votes
        } else {
          units.append(([e.id], votes))
        }
        lastAway = home ? nil : e.endDate
      }
      return units.compactMap { events, votes in
        var current = votes
        var names = [String]()
        var nodes = [Int]()
        var pick = 0
        var familiar = false
        for level in 0..<5 {
          let top = winner(current.map { $0[level] })
          if top < 0 { continue }
          current = current.filter { $0[level] == top }
          if current.count * 2 < votes.count { break }
          if level == 2 { familiar = known(top) }
          let label = points[top].name
          if names.last != label {
            names.append(label)
            nodes.append(top)
          } else {
            nodes[nodes.count - 1] = top
          }
          if level <= 2 || (familiar && (days[top]?.count ?? 0) >= 2) {
            pick = names.count - 1
          } else {
            familiar = false
          }
        }
        return names.isEmpty
          ? nil : Visit(events: events, names: names, pick: pick, area: nodes[pick])
      }
    }
  }
#endif
