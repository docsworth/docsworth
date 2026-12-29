// swift-tools-version: 6.0
import PackageDescription

// Docsworth for the Mac: a window on the login service this Mac runs, and on teams' servers. The
// library holds everything but the app's entry point, so its rules are tested without a window.

/// Where a program finds Sparkle: in the app's bundle, or beside it as Swift builds it.
let frameworks: [LinkerSetting] = [.unsafeFlags(["@executable_path/../Frameworks", "@executable_path"].flatMap { ["-Xlinker", "-rpath", "-Xlinker", $0] })]

let package = Package(
  name: "Docsworth",
  platforms: [.macOS(.v15)],
  // Its code comes as a binary, whose checksum is in its own Package.swift, at the commit Package.resolved names.
  dependencies: [.package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.11.1")],
  targets: [
    .target(name: "DocsworthShell", dependencies: [.product(name: "Sparkle", package: "Sparkle")]),
    .executableTarget(name: "Docsworth", dependencies: ["DocsworthShell"], linkerSettings: frameworks),
    // Runs the app's own windows against real servers, one case at a time (test/).
    .executableTarget(name: "DesktopE2E", dependencies: ["DocsworthShell", "TestSupport"], linkerSettings: frameworks),
    .target(name: "TestSupport"),
    .testTarget(name: "DocsworthShellTests", dependencies: ["DocsworthShell", "TestSupport"]),
  ]
)
