import Foundation

/// No archive access. Measures the storage and query paths, not inference.
private struct Synthetic: LocalExtractor {
    let signature: Signature
    func extract(_ frame: Frame) async throws -> Extraction {
        var seed = UInt64(frame.id)! + 1
        return .ready((0..<signature.width).map { _ in
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            return Float(seed >> 40)/8388608 - 1
        })
    }
}

@main struct IndexBench {
    static func main() async throws {
        let members = (0..<20000).map {
            Frame(id:String($0), version:"1", event:String($0/20), burst:nil,
                  captured:Date(timeIntervalSince1970:Double($0)))
        }
        for width in [384,768] {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at:root) }
            let store = PrintStore(directory:root)
            let engine = Synthetic(signature:Signature(engine:"fixture", revision:"1",
                                                       preprocessing:"none",width:width))
            let search = Search(extractor:engine,storage:store)
            let start = ContinuousClock.now
            let id = try await search.begin(source:"test",members:members,examples:["0"])
            while try await search.prepare(id,limit:128).pending > 0 {}
            let indexed = ContinuousClock.now
            let results = try await search.next(id,count:20)
            let first = ContinuousClock.now
            try await search.cancel(id)
            let second = try await search.begin(source:"test",members:members,examples:["0"])
            let reload = ContinuousClock.now
            let again = try await search.next(second,count:20)
            let end = ContinuousClock.now
            let status = try await search.progress(second)
            precondition(results == again && results.count == 20 && status.ready == members.count)
            let bytes = try FileManager.default.attributesOfItem(atPath:root.appendingPathComponent("visual.sqlite").path)[.size]!
            print("width",width,"bytes",bytes,"prepare",start.duration(to:indexed),
                  "query",indexed.duration(to:first),"reopen",first.duration(to:reload),
                  "repeat",reload.duration(to:end))
        }
    }
}
