import Foundation

// Pure retrieval core. Only the evaluation executable knows about files.
struct Retrieval {
    typealias Vector = [Float]
    let rows: [Vector]

    static func dot(_ a: Vector, _ b: Vector) -> Float {
        var s: Float = 0
        for i in a.indices { s += a[i] * b[i] }
        return s
    }

    static func unit(_ x: Vector) -> Vector {
        let n = max(1e-12, dot(x,x).squareRoot())
        return x.map { $0 / n }
    }

    func rank(positive: [Int], negative: [Int], exclude: Set<Int>,
              method: String, groups: [Int]) -> [Int] {
        let seeds = positive.map { rows[$0] }
        var w = Vector(repeating: 0, count: seeds[0].count)
        for s in seeds { for j in w.indices { w[j] += s[j] } }
        w = Self.unit(w)
        if method == "feedback" {
            // Equal total weight per class, with a weak deterministic background.
            let pool = rows.indices.filter { !exclude.contains($0) }
            let sample = stride(from: 0, to: pool.count, by: max(1, pool.count/256))
                .prefix(256).map { pool[$0] }
            for _ in 0..<32 {
                var grad = w.map { -0.04 * $0 }
                for (ids, sign, mass): ([Int], Float, Float) in
                    [(positive, 1, 1), (negative, -1, 1), (sample, -1, 0.2)] {
                    for id in ids {
                        let x = rows[id]
                        let factor = sign * mass / Float(ids.count) / (1 + exp(sign * Self.dot(w,x)))
                        for j in w.indices { grad[j] += factor * x[j] }
                    }
                }
                for j in w.indices { w[j] += grad[j] }
            }
        }
        var scores = [(Int, Float)]()
        for i in rows.indices where !exclude.contains(i) {
            let s = method == "nearest" ? seeds.map { Self.dot($0, rows[i]) }.max()!
                                       : Self.dot(w, rows[i])
            scores.append((i, s))
        }
        scores.sort { $0.1 == $1.1 ? $0.0 < $1.0 : $0.1 > $1.1 }
        var seen = Set(exclude.map { groups[$0] })
        return scores.compactMap { seen.insert(groups[$0.0]).inserted ? $0.0 : nil }
    }
}
