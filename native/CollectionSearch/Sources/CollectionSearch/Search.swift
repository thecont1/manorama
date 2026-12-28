import Foundation

struct Frame: Equatable, Sendable {
  let id: String
  let version: String
  let event: String
  let burst: String?
  let captured: Date
}

struct Signature: Codable, Equatable, Sendable {
  let engine, revision, preprocessing: String
  let width: Int
}

enum Extraction: Sendable {
  case ready([Float])
  case cloudOnly, retry
}

protocol LocalExtractor: Sendable {
  var signature: Signature { get }
  func extract(_ frame: Frame) async throws -> Extraction
}

struct PrintRow: Codable, Sendable {
  let version: String
  let bytes: Data
  var vector: [Float] {
    bytes.withUnsafeBytes { raw in
      stride(from: 0, to: raw.count, by: 4).map {
        raw.loadUnaligned(fromByteOffset: $0, as: Float.self)
      }
    }
  }
}

struct Checkpoint: Codable, Sendable {
  let source: String
  let signature: Signature
  var rows: [String: PrintRow]
}

protocol CheckpointStore: Sendable {
  func load() throws -> Checkpoint?
  func save(_ state: Checkpoint, changed: Set<String>?) throws
  func erase() throws
}

struct Progress: Equatable, Sendable {
  let total, ready, cloudOnly, retry: Int
  var pending: Int { total - ready - cloudOnly - retry }
}

struct Match: Equatable, Sendable {
  let id: String
  var alternatives: [String]
}

enum SearchError: Error { case stale, busy, invalid, paused }

/// A source token belongs to one authorised, immutable snapshot. Never reuse
/// a token when permission, account, local root or membership changes.
actor Search {
  private let extractor: any LocalExtractor
  private let storage: any CheckpointStore
  private var token: UUID?
  private var run: UUID?
  private var state: Checkpoint?
  private var frames = [String: Frame]()
  private var order = [String]()
  private var cursor = 0
  private var seeds = [String]()
  private var unavailable = Set<String>()
  private var retry = Set<String>()
  private var dirty = Set<String>()
  private var paused = false
  private var shown = [Match]()
  private var kept = Set<String>()
  private var dismissed = Set<String>()
  private var rejected = Set<String>()

  init(extractor: any LocalExtractor, storage: any CheckpointStore) {
    self.extractor = extractor
    self.storage = storage
  }

  func begin(source: String, members: [Frame], examples: [String]) throws -> UUID {
    invalidate()
    let signature = extractor.signature
    guard !source.isEmpty, (1...4096).contains(signature.width),
      (1...20).contains(examples.count), Set(examples).count == examples.count,
      Set(members.map(\.id)).count == members.count,
      members.allSatisfy({ !$0.id.isEmpty && !$0.version.isEmpty })
    else { throw SearchError.invalid }
    let allowed = Dictionary(uniqueKeysWithValues: members.map { ($0.id, $0) })
    guard examples.allSatisfy({ allowed[$0] != nil }) else { throw SearchError.invalid }
    var next = Checkpoint(source: source, signature: signature, rows: [:])
    var rewrite = true
    if let cached = try storage.load(), cached.source == source, cached.signature == signature {
      next.rows = cached.rows.filter { id, row in
        allowed[id]?.version == row.version && row.bytes.count == signature.width * 4
          && Self.valid(row.vector, signature.width)
      }
      rewrite = next.rows.count != cached.rows.count
    }
    // A permission reduction must also reach disk before any partial results.
    if rewrite { try storage.save(next, changed: nil) }
    state = next
    frames = allowed
    seeds = examples
    kept = Set(examples)
    let events = Set(examples.compactMap { allowed[$0]?.event })
    let rest = members.filter { !kept.contains($0.id) }.sorted {
      let a = events.contains($0.event)
      let b = events.contains($1.event)
      if a != b { return a }
      if $0.captured != $1.captured { return $0.captured > $1.captured }
      return $0.id < $1.id
    }
    order = seeds + rest.map(\.id)
    let id = UUID()
    token = id
    return id
  }

  private static func valid(_ vector: [Float], _ width: Int) -> Bool {
    guard vector.count == width else { return false }
    let norm = vector.reduce(Float.zero) { $0 + $1 * $1 }
    return norm.isFinite && norm > 1e-12
  }

  private func check(_ id: UUID) throws {
    guard id == token else { throw SearchError.stale }
  }

  func progress(_ id: UUID) throws -> Progress {
    try check(id)
    return Progress(
      total: frames.count, ready: state?.rows.count ?? 0,
      cloudOnly: unavailable.count, retry: retry.count)
  }

  /// A scheduler supplies one bounded slice, not a permanent background loop.
  func prepare(_ id: UUID, limit: Int = 32) async throws -> Progress {
    try check(id)
    guard !paused else { throw SearchError.paused }
    guard run == nil else { throw SearchError.busy }
    guard (1...128).contains(limit) else { throw SearchError.invalid }
    let job = UUID()
    run = job
    defer { if run == job { run = nil } }
    var remaining = limit
    while cursor < order.count && remaining > 0 {
      let key = order[cursor]
      guard state?.rows[key] == nil, !unavailable.contains(key), !retry.contains(key),
        let frame = frames[key]
      else {
        cursor += 1
        continue
      }
      try Task.checkCancellation()
      let result = try await extractor.extract(frame)
      try check(id)
      guard run == job, !paused else { throw SearchError.paused }
      try Task.checkCancellation()
      switch result {
      case .cloudOnly: unavailable.insert(key)
      case .retry: retry.insert(key)
      case .ready(let vector):
        guard Self.valid(vector, extractor.signature.width) else {
          retry.insert(key)
          break
        }
        let normal = Retrieval.unit(vector)
        state?.rows[key] = PrintRow(
          version: frame.version, bytes: normal.withUnsafeBytes { Data($0) })
        dirty.insert(key)
      }
      cursor += 1
      remaining -= 1
    }
    try flush()
    return try progress(id)
  }

  private func flush() throws {
    guard let state, !dirty.isEmpty else { return }
    try storage.save(state, changed: dirty)
    dirty.removeAll()
  }

  func pause(_ id: UUID) throws {
    try check(id)
    paused = true
    run = nil
    try flush()
  }

  func resume(_ id: UUID, retryUnavailable: Bool = false) throws {
    try check(id)
    // A running slice advances the cursor when it lands, which would skip
    // the first photograph this retry is meant to reach.
    guard !retryUnavailable || run == nil else { throw SearchError.busy }
    paused = false
    if retryUnavailable {
      retry.removeAll()
      unavailable.removeAll()
      cursor = 0
    }
  }

  enum Choice { case keep, related, reject, undo, useAsExample }

  func choose(_ id: UUID, frame: String, choice: Choice) throws {
    try check(id)
    guard state?.rows[frame] != nil, !seeds.contains(frame) else { throw SearchError.invalid }
    if choice == .useAsExample && seeds.count == 20 { throw SearchError.invalid }
    kept.remove(frame)
    dismissed.remove(frame)
    rejected.remove(frame)
    switch choice {
    case .keep: kept.insert(frame)
    case .related: dismissed.insert(frame)
    case .reject: rejected.insert(frame)
    case .undo: break
    case .useAsExample:
      kept.insert(frame)
      seeds.append(frame)
    }
  }

  func selection(_ id: UUID) throws -> [String] {
    try check(id)
    return order.filter(kept.contains)
  }

  /// Only explicitly requested pages are frozen. Neither a newly prepared
  /// photograph nor a changed query may displace a previously seen result.
  func next(_ id: UUID, count: Int) throws -> [Match] {
    try check(id)
    guard (1...100).contains(count), let state else { throw SearchError.invalid }
    let ids = order.filter { state.rows[$0] != nil }
    let positives = ids.indices.filter { seeds.contains(ids[$0]) }
    guard !positives.isEmpty else { return [] }
    let blocked = kept.union(dismissed).union(rejected)
    func group(_ key: String) -> String { frames[key]?.burst.map { "burst:" + $0 } ?? "id:" + key }
    let used = Set((Array(blocked) + shown.map(\.id)).map(group))
    var groups = [String: Int]()
    for key in ids { groups[group(key)] = groups[group(key)] ?? groups.count }
    let codes = ids.map { groups[group($0)]! }
    let exclude = Set(ids.indices.filter { used.contains(group(ids[$0])) })
    let engine = Retrieval(count: ids.count) { state.rows[ids[$0]]!.vector }
    let negatives = ids.indices.filter { rejected.contains(ids[$0]) }
    let ranking = engine.rank(
      positive: positives, negative: negatives, exclude: exclude,
      method: negatives.isEmpty ? "nearest" : "feedback", groups: codes)
    let byGroup = Dictionary(grouping: ids, by: group)
    let batch = ranking.prefix(count).map { i in
      Match(id: ids[i], alternatives: (byGroup[group(ids[i])] ?? []).filter { $0 != ids[i] })
    }
    shown += batch
    return batch
  }

  private func invalidate() {
    token = nil
    run = nil
    state = nil
    paused = false
    dirty.removeAll()
    cursor = 0
    frames.removeAll()
    order.removeAll()
    seeds.removeAll()
    shown.removeAll()
    unavailable.removeAll()
    retry.removeAll()
    kept.removeAll()
    dismissed.removeAll()
    rejected.removeAll()
  }

  func cancel(_ id: UUID) throws {
    try check(id)
    invalidate()
  }

  func clear() throws {
    invalidate()
    try storage.erase()
  }
}
