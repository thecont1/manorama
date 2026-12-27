#if MANORAMA_PLACES
import Foundation

struct Place: Sendable {
    let lat, lon: Double
    let id: UInt32
    let kind: Int
    let name: String
}

struct Gazetteer: Sendable {
    let points: [Place]
    enum Invalid: Error { case data }

    init(_ data: Data) throws {
        var cursor = 0
        func take(_ n: Int) throws -> Data.SubSequence {
            guard n <= data.count - cursor else { throw Invalid.data }
            defer { cursor += n }
            return data[cursor..<(cursor+n)]
        }
        func read<T: FixedWidthInteger>(_ t: T.Type) throws -> T {
            try take(MemoryLayout<T>.size).withUnsafeBytes { T(littleEndian: $0.loadUnaligned(as: T.self)) }
        }
        guard try take(4) == Data("MP01".utf8) else { throw Invalid.data }
        _ = try take(64)
        let zones = try read(UInt16.self)
        for _ in 0..<zones { _ = try take(Int(read(UInt8.self))) }
        var rows = [Place]()
        for _ in 0..<(try read(UInt32.self)) {
            let lat = Double(try read(Int32.self))/1e5
            let lon = Double(try read(Int32.self))/1e5
            let id = try read(UInt32.self), kind = try read(UInt8.self)
            _ = try take(2)
            guard try read(UInt16.self) < zones, kind < 3,
                  abs(lat) <= 90, abs(lon) <= 180, lat >= (rows.last?.lat ?? -90),
                  let name = String(data: try take(Int(read(UInt8.self))), encoding: .utf8)
                  else { throw Invalid.data }
            rows.append(Place(lat: lat, lon: lon, id: id, kind: Int(kind), name: name))
        }
        guard cursor == data.count else { throw Invalid.data }
        points = rows
    }

    func candidates(_ lat: Double, _ lon: Double) -> [(Place, Double)] {
        guard abs(lat) <= 90, abs(lon) <= 180 else { return [] }
        let rad = Double.pi / 180
        var lo = 0, hi = points.count
        while lo < hi {
            let mid = (lo+hi)/2
            if points[mid].lat < lat-0.37 { lo = mid+1 } else { hi = mid }
        }
        // A point is not a footprint. Prefer a nearby park only at walking distance.
        var best = [40.0, 1.0, 0.4]
        var hits = [Place?](repeating: nil, count: 3)
        for p in points[lo...] {
            if p.lat > lat+0.37 { break }
            let a = sin((p.lat-lat)*rad/2), b = sin((p.lon-lon)*rad/2)
            let h = a*a+cos(p.lat*rad)*cos(lat*rad)*b*b
            let d = 12742 * asin(sqrt(min(1,h)))
            let i = p.kind
            if d < best[i] || (d == best[i] && p.id < (hits[i]?.id ?? UInt32.max)) {
                best[i] = d
                hits[i] = p
            }
        }
        return hits.enumerated().compactMap { i, p in p.map { ($0, best[i]) } }
    }
}
#endif
