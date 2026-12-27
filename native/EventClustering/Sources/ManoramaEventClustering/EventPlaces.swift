#if MANORAMA_PLACES && DEBUG
import Foundation

extension Gazetteer {
    static let bundled: Gazetteer? = {
        guard let url = Bundle.main.url(forResource: "CameraRollPlaces", withExtension: "raw"),
              let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return nil }
        return try? Gazetteer(data)
    }()

    // A burst gets one vote. A tourist site or neighbourhood needs separate
    // moments, not a single picture taken on the way past.
    func names(events: [EventCluster], items: [MediaMetadataItem],
               home: GeoCell?) -> [String:[String]] {
        let index = Dictionary(items.map { ($0.id,$0) }, uniquingKeysWith: { a,_ in a })
        var cache = [Int64:[(Place,Double)]]()
        func stop(_ ids: [String]) -> String? {
            var minutes = Set<Int64>()
            var votes = [UInt32:(point: Place, count: Int, distant: Int)]()
            for id in ids {
                guard let item = index[id], !item.isScreenshot,
                      let lat = item.latitude, let lon = item.longitude,
                      abs(lat) <= 90, abs(lon) <= 180, lat != 0 || lon != 0,
                      let minute = Int64(exactly: floor(item.timestamp.timeIntervalSince1970 / 60)),
                      minutes.insert(minute).inserted else { continue }
                let key = Int64((lat*1e5).rounded()) * 40_000_000 + Int64((lon*1e5).rounded())
                let hits = cache[key] ?? candidates(lat,lon)
                cache[key] = hits
                for (place,d) in hits {
                    if place.kind == 0 && GeoCell(latitude: lat, longitude: lon) == home { continue }
                    var v = votes[place.id] ?? (place,0,0)
                    v.count += 1
                    if d > 10 { v.distant += 1 }
                    votes[place.id] = v
                }
            }
            let winners = votes.values.filter {
                $0.count > minutes.count / 2 && ($0.point.kind == 0 || $0.count >= 2)
            }
            guard let v = winners.max(by: { $0.point.kind < $1.point.kind }) else { return nil }
            return (v.distant * 2 >= v.count ? "near " : "") + v.point.name
        }
        var result = [String:[String]]()
        for event in events {
            var names = [String]()
            for ids in event.subDays?.map(\.itemIds) ?? [event.itemIds] {
                if let name = stop(ids), !names.contains(name) { names.append(name) }
                if names.count == 32 { break }
            }
            if !names.isEmpty { result[event.id] = names }
        }
        return result
    }

    static func annotations(_ events: [EventCluster], _ items: [MediaMetadataItem]) -> [String:[String]] {
        guard let bundled else { return [:] }
        let home = EventClusterer(sourceId: "display").inferredHomeBase(from: items.filter { !$0.isScreenshot })
        return bundled.names(events: events, items: items, home: home)
    }
}
#endif
