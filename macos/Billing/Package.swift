// swift-tools-version: 5.9
// This package exists to fetch and compile RevenueCat for the macOS shell.
// The shell itself is assembled by scripts/build-macos.sh as a plain .app
// with no Xcode project, so it cannot consume SwiftPM directly; the script
// builds this package once and links the emitted RevenueCat object file
// and module into the swiftc invocation. There is intentionally no library
// product of our own — the artifact that matters is the dependency's.
import PackageDescription

let package = Package(
    name: "ManoramaBilling",
    platforms: [.macOS(.v14)],
    dependencies: [
        // Pinned exact: a billing SDK is never a floating dependency.
        .package(url: "https://github.com/RevenueCat/purchases-ios.git", exact: "5.103.2")
    ],
    targets: [
        .target(
            name: "ManoramaBilling",
            dependencies: [.product(name: "RevenueCat", package: "purchases-ios")],
            path: "src"
        )
    ]
)
