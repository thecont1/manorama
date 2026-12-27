import Foundation

struct Query: Decodable {
    let width: Int
    let seeds, reject, groups: [Int]
    let region: Int?
}

@main struct Rank {
    static func main() throws {
        let q = try JSONDecoder().decode(Query.self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
        let data = FileHandle.standardInput.readDataToEndOfFile()
        let ids = q.seeds + q.reject + (q.region.map { [$0] } ?? [])
        guard [384,768].contains(q.width), !q.seeds.isEmpty,
              ids.allSatisfy(q.groups.indices.contains),
              data.count == q.groups.count * q.width * 4 else { throw CocoaError(.coderInvalidValue) }
        let floats = data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
        guard floats.allSatisfy(\.isFinite) else { throw CocoaError(.coderInvalidValue) }
        let rows = stride(from: 0, to: floats.count, by: q.width).map {
            Retrieval.unit(Array(floats[$0..<($0+q.width)]))
        }
        var result = [String:[Int]]()
        for compact in [false,true] {
            let core = Retrieval(rows: compact ? rows.map { row in
                let scale = 127 / max(1e-12, row.map(abs).max()!)
                return Retrieval.unit(row.map { ($0 * scale).rounded() })
            } : rows)
            func run(_ pos: [Int], _ key: String, _ method: String) {
                let order = core.rank(positive: pos, negative: q.reject, exclude: Set(ids),
                                      method: method, groups: q.groups)
                result[(compact ? "int8/" : "float/") + key] = Array(order.prefix(100))
            }
            for n in [1,3,5] where n <= q.seeds.count {
                for method in ["nearest","mean","feedback"] where n > 1 || method != "mean" {
                    run(Array(q.seeds.prefix(n)), "\(n)/\(method)", method)
                }
            }
            if let r = q.region { run([r], "region/nearest", "nearest") }
        }
        FileHandle.standardOutput.write(try JSONEncoder().encode(result))
    }
}
