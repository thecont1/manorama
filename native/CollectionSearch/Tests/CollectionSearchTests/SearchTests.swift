import Foundation
import XCTest

@testable import CollectionSearch

private actor Fake: LocalExtractor {
  nonisolated let signature: Signature
  var calls = [String]()
  var held: CheckedContinuation<Void, Never>?
  init(_ revision: String = "1") {
    signature = Signature(engine: "fixture", revision: revision, preprocessing: "test", width: 2)
  }
  func extract(_ frame: Frame) async throws -> Extraction {
    calls.append(frame.id)
    switch frame.id {
    case "wait": await withCheckedContinuation { held = $0 }
    case "remote": return .cloudOnly
    case "broken": return .ready([.nan, 1])
    case "pole": return .ready([0, 1])
    case "palm": return .ready([1, 0.1])
    default: break
    }
    return .ready([1, 0])
  }
  func release() {
    held?.resume()
    held = nil
  }
}

final class SearchTests: XCTestCase {
  #if os(macOS)
    func testVerifiedFileInputDoesNotReopenPath() throws {
      let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      let fixture = try XCTUnwrap(
        Data(
          base64Encoded:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        ))
      try fixture.write(to: file)
      let handle = try FileHandle(forReadingFrom: file)
      defer { try? handle.close() }
      try FileManager.default.removeItem(at: file)
      guard case .ready(let image) = LocalInput.desktop(handle) else {
        return XCTFail("Expected the open descriptor to be sufficient")
      }
      XCTAssertEqual(image.width, 1)
      XCTAssertEqual(image.height, 1)
      XCTAssertEqual(try handle.offset(), 0)
    }
  #endif
  let store = PrintStore(
    directory: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString))
  override func tearDownWithError() throws {
    if FileManager.default.fileExists(atPath: store.directory.path) {
      try FileManager.default.removeItem(at: store.directory)
    }
  }
  func frame(_ id: String, _ version: String = "1") -> Frame {
    Frame(
      id: id, version: version, event: id == "palm" ? "away" : "home",
      burst: id.hasPrefix("tree") ? "burst" : nil, captured: Date(timeIntervalSince1970: 0))
  }
  func testJournal() async throws {
    let fake = Fake()
    let search = Search(extractor: fake, storage: store)
    let members = ["seed", "tree1", "tree2", "pole", "palm", "remote", "broken"].map { frame($0) }
    let id = try await search.begin(source: "A", members: members, examples: ["seed"])
    let partial = try await search.prepare(id, limit: 3)
    XCTAssertEqual(partial.pending, 4)
    let first = try await search.next(id, count: 1)
    XCTAssertEqual(first.map(\.id), ["pole"])
    try await search.choose(id, frame: "pole", choice: .related)
    try await search.pause(id)
    do {
      _ = try await search.prepare(id)
      XCTFail()
    } catch SearchError.paused {}
    try await search.resume(id)
    let done = try await search.prepare(id)
    XCTAssertEqual(done, Progress(total: 7, ready: 5, cloudOnly: 1, retry: 1))
    let later = try await search.next(id, count: 20)
    XCTAssertEqual(later.map(\.id), ["tree1", "palm"])
    XCTAssertEqual(later[0].alternatives, ["tree2"])
    try await search.choose(id, frame: "palm", choice: .keep)
    let chosen = try await search.selection(id)
    XCTAssertEqual(chosen, ["seed", "palm"])
    let calls = await fake.calls
    XCTAssertEqual(calls.first, "seed")
    XCTAssertEqual(calls.last, "palm")
  }
  func testRetryWaitsForTheRunningSliceAndReachesTheFirstFrame() async throws {
    let fake = Fake()
    let search = Search(extractor: fake, storage: store)
    let id = try await search.begin(
      source: "A", members: ["remote", "wait"].map { frame($0) }, examples: ["remote"])
    let slice = Task { try await search.prepare(id) }
    while await fake.held == nil { await Task.yield() }
    do {
      try await search.resume(id, retryUnavailable: true)
      XCTFail("Retry moved the cursor under a running slice")
    } catch SearchError.busy {}
    await fake.release()
    _ = try await slice.value
    try await search.resume(id, retryUnavailable: true)
    _ = try await search.prepare(id)
    let calls = await fake.calls
    XCTAssertEqual(calls, ["remote", "wait", "remote"])
  }
  func testResumeChangeScopeAndSignature() async throws {
    let a = Search(extractor: Fake(), storage: store)
    let first = try await a.begin(
      source: "A", members: [frame("seed"), frame("tree1"), frame("pole")], examples: ["seed"])
    _ = try await a.prepare(first)
    try await a.cancel(first)
    let fake = Fake()
    let b = Search(extractor: fake, storage: store)
    let second = try await b.begin(
      source: "A", members: [frame("seed"), frame("pole", "2")], examples: ["seed"])
    XCTAssertEqual(Set(try XCTUnwrap(store.load()).rows.keys), ["seed"])
    _ = try await b.prepare(second)
    let calls = await fake.calls
    XCTAssertEqual(calls, ["pole"])
    let other = Search(extractor: Fake("2"), storage: store)
    let third = try await other.begin(source: "A", members: [frame("seed")], examples: ["seed"])
    let changed = try await other.progress(third)
    XCTAssertEqual(changed.ready, 0)
    _ = try await other.prepare(third)
    _ = try await other.begin(source: "B", members: [frame("seed")], examples: ["seed"])
    XCTAssertEqual(try store.load()?.rows.count, 0)
    do {
      _ = try await other.next(third, count: 1)
      XCTFail()
    } catch SearchError.stale {}
  }
  func testClearDuringExtraction() async throws {
    let fake = Fake()
    let s = Search(extractor: fake, storage: store)
    let id = try await s.begin(source: "A", members: [frame("wait")], examples: ["wait"])
    let task = Task { try await s.prepare(id) }
    while await fake.held == nil { await Task.yield() }
    try await s.clear()
    await fake.release()
    do {
      _ = try await task.value
      XCTFail()
    } catch SearchError.stale {}
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: store.directory.path), [])
  }
  func testCorruptionAndPermissions() throws {
    let sig = Fake().signature
    try store.save(Checkpoint(source: "A", signature: sig, rows: [:]), changed: nil)
    let file = store.directory.appendingPathComponent("visual.sqlite")
    let mode =
      try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? Int
    XCTAssertEqual(mode, 0o600)
    try Data(repeating: 99, count: 4096).write(to: file)
    XCTAssertNil(try store.load())
  }

  func testPreparationNeedsGrantAndYieldsToViewer() async throws {
    let fake = Fake()
    let s = Search(extractor: fake, storage: store)
    let id = try await s.begin(
      source: "A", members: [frame("seed"), frame("remote")], examples: ["seed"])
    let denied = PreparationConditions(
      authorised: true, unlocked: true, foreground: false, granted: false,
      lowPower: false, hot: false, interacting: false)
    do {
      try await s.prepareWhileAllowed(id, conditions: { denied }, onProgress: { _ in })
      XCTFail()
    } catch SearchError.paused {}
    let calls = await fake.calls
    XCTAssertEqual(calls, [])
    var busy = denied
    busy.foreground = true
    busy.interacting = true
    XCTAssertFalse(busy.allowed)
    busy.interacting = false
    busy.hot = true
    XCTAssertFalse(busy.allowed)
    busy.hot = false
    busy.lowPower = true
    XCTAssertFalse(busy.allowed)
    let grant = PreparationConditions(
      authorised: true, unlocked: true, foreground: false, granted: true,
      lowPower: false, hot: false, interacting: false)
    try await s.resume(id)
    try await s.prepareWhileAllowed(
      id, conditions: { grant },
      onProgress: { p in
        XCTAssertEqual(p.cloudOnly, 1)
        XCTAssertEqual(p.pending, 0)
      })
    let progress = try await s.progress(id)
    XCTAssertEqual(progress.ready, 1)
  }
}
