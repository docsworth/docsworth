import Foundation
import Testing

@Suite("the app's source") struct SourceTests {
  /// R11. A page could find what these add, or would run it, and nothing at run time lists them all.
  @Test("gives the page no message handler, no script and no scheme of the app's") func addsNothing() throws {
    let sources = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../Sources").standardizedFileURL
    let files = try ["DocsworthShell", "Docsworth"].flatMap { try FileManager.default.contentsOfDirectory(at: sources.appending(path: $0), includingPropertiesForKeys: nil) }
    #expect(files.contains { $0.lastPathComponent == "WebWindow.swift" })
    for file in files {
      let text = try String(contentsOf: file, encoding: .utf8)
      for name in ["WKUserScript", "addUserScript", "WKScriptMessageHandler", "addScriptMessageHandler", "setURLSchemeHandler", "WKURLSchemeHandler"] {
        #expect(!text.contains(name), "\(file.lastPathComponent) names \(name)")
      }
      // `userContentController` takes a handler by `add(_:name:)` or `add(_:contentWorld:name:)`.
      #expect(!text.contains(/userContentController\s*\.add\([^)]*name:/), "\(file.lastPathComponent) adds a handler")
    }
  }
}
