// swift-tools-version: 5.9
import PackageDescription

// Headless C2 development target, deliberately not linked into either release.
let package = Package(
    name: "CollectionSearch",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "CollectionSearch", targets: ["CollectionSearch"])],
    targets: [
        .target(name: "CollectionSearch"),
        .testTarget(name: "CollectionSearchTests", dependencies: ["CollectionSearch"])
    ])
