import Foundation

// The evaluation executable supplies arrays; the device reads one vector
// at a time so a query doesn't duplicate the entire binary index in RAM.
struct Retrieval {
  typealias Vector = [Float]
  let count: Int
  let row: (Int) -> Vector

  init(rows: [Vector]) {
    self.init(count: rows.count) { rows[$0] }
  }

  init(count: Int, row: @escaping (Int) -> Vector) {
    self.count = count
    self.row = row
  }

  static func dot(_ a: Vector, _ b: Vector) -> Float {
    var s: Float = 0
    for i in a.indices { s += a[i] * b[i] }
    return s
  }

  static func unit(_ x: Vector) -> Vector {
    let n = max(1e-12, dot(x, x).squareRoot())
    return x.map { $0 / n }
  }

  func rank(
    positive: [Int], negative: [Int], exclude: Set<Int>,
    method: String, groups: [Int]
  ) -> [Int] {
    let seeds = positive.map(row)
    var w = Vector(repeating: 0, count: seeds[0].count)
    for s in seeds { for j in w.indices { w[j] += s[j] } }
    w = Self.unit(w)
    if method == "feedback" {
      // Equal total weight per class, with a weak deterministic background.
      let pool = (0..<count).filter { !exclude.contains($0) }
      let sample = stride(from: 0, to: pool.count, by: max(1, pool.count / 256))
        .prefix(256).map { pool[$0] }
      let training = [seeds, negative.map(row), sample.map(row)]
      for _ in 0..<32 {
        var grad = w.map { -0.04 * $0 }
        for (vectors, sign, mass): ([Vector], Float, Float) in [
          (training[0], 1, 1), (training[1], -1, 1), (training[2], -1, 0.2),
        ] {
          for x in vectors {
            let factor = sign * mass / Float(vectors.count) / (1 + exp(sign * Self.dot(w, x)))
            for j in w.indices { grad[j] += factor * x[j] }
          }
        }
        for j in w.indices { w[j] += grad[j] }
      }
    }
    var scores = [(Int, Float)]()
    for i in 0..<count where !exclude.contains(i) {
      let vector = row(i)
      let s =
        method == "nearest"
        ? seeds.map { Self.dot($0, vector) }.max()!
        : Self.dot(w, vector)
      scores.append((i, s))
    }
    scores.sort { $0.1 == $1.1 ? $0.0 < $1.0 : $0.1 > $1.1 }
    var seen = Set(exclude.map { groups[$0] })
    return scores.compactMap { seen.insert(groups[$0.0]).inserted ? $0.0 : nil }
  }
}
