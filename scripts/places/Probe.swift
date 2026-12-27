import Foundation
@main struct Probe {
    static func main() throws {
        let gazetteer = try Gazetteer(Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
        while let line = readLine() {
            let xy = line.split(separator: " ").compactMap { Double($0) }
            let values = xy.count == 2 ? gazetteer.candidates(xy[0],xy[1]) : []
            let names = values.map { p,d in
                (d > 10 ? "near " : "") + p.name + ":\(p.id):\(p.kind)"
            }
            print(names.isEmpty ? "-" : names.joined(separator: " | "))
        }
    }
}
