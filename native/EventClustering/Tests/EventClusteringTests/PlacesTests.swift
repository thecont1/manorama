#if MANORAMA_PLACES && DEBUG
import XCTest
@testable import ManoramaEventClustering

final class PlacesTests: XCTestCase {
    func testNamesAreEvidenceNotGrouping() throws {
        let path = try XCTUnwrap(ProcessInfo.processInfo.environment["MANORAMA_PLACES_RAW"])
        let gaz = try Gazetteer(Data(contentsOf: URL(fileURLWithPath: path)))
        let epoch = Date(timeIntervalSince1970: 0)
        func item(_ id: String, _ time: Double, _ lat: Double, _ lon: Double) -> MediaMetadataItem {
            MediaMetadataItem(id: id, timestamp: epoch.addingTimeInterval(time), latitude: lat, longitude: lon)
        }
        let items = [item("a",0,12.9763,77.5929),item("b",1,12.9763,77.5929),
                     item("c",121,12.9763,77.5929),item("d",86400,15.335,76.46)]
        func names(_ ids: [String], home: GeoCell? = nil, days: [EventDayGroup]? = nil) -> [String]? {
            let event = EventCluster(id: "e", startDate: epoch, endDate: epoch.addingTimeInterval(86400),
                                     isMultiDay: days != nil, coverItemId: ids[0], itemIds: ids, subDays: days)
            return gaz.names(events: [event], items: items, home: home)["e"]
        }
        XCTAssertEqual(names(["a","b"]), ["Bengaluru"])
        XCTAssertNil(names(["a"],home: GeoCell(item:items[0])))
        XCTAssertEqual(names(["a","c"],home: GeoCell(item:items[0])), ["Cubbon Park"])
        XCTAssertNil(names(["a","d"]))
        XCTAssertNil(names(["missing"]))
        XCTAssertEqual(names(["a","c","d"],days:[
            EventDayGroup(id:"1",date:epoch,itemIds:["a","c"]),
            EventDayGroup(id:"2",date:epoch.addingTimeInterval(86400),itemIds:["d"])
        ]), ["Cubbon Park","Hampi"])
    }
}
#endif
