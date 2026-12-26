// swift-tools-version: 6.0
import PackageDescription

// Docsworth for the Mac: a window on the login service this Mac runs, and on teams' servers. The
// library holds everything but the app's entry point, so its rules are tested without a window.

let package = Package(
  name: "Docsworth",
  platforms: [.macOS(.v15)],
  targets: [
    .target(name: "DocsworthShell"),
    .executableTarget(name: "Docsworth", dependencies: ["DocsworthShell"]),
    // Runs the app's own windows against real servers, one case at a time (test/).
    .executableTarget(name: "DesktopE2E", dependencies: ["DocsworthShell", "TestSupport"]),
    .target(name: "TestSupport"),
    .testTarget(name: "DocsworthShellTests", dependencies: ["DocsworthShell", "TestSupport"]),
  ]
)
