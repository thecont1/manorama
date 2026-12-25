import Foundation

/// The boundary test binary's entry point.
///
/// Swift requires the top-level code in a file called `main.swift`, so the
/// work lives in `BoundaryTests.run()` and this file just starts it. The
/// performance flag gets its own process so its RSS high-water mark is not
/// shared with WebKit or the rest of the boundary checks.
if CommandLine.arguments.contains(EventIndexPerformanceGate.flag) {
    exit(EventIndexPerformanceGate.run())
}
// The storage qualification probe runs its one mode and exits: write,
// read, delete and device are separate cold processes by design, so this
// process must never continue into the boundary suite afterwards.
if CommandLine.arguments.contains(ColdProbe.flag) {
    exit(ColdProbe.run(CommandLine.arguments))
}
BoundaryTests.run()
