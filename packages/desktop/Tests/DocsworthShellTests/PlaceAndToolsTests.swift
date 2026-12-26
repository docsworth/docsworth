import Foundation
import TestSupport
import Testing

@testable import DocsworthShell

@Suite("where the app is (R19)") struct PlaceTests {
  let home = URL(filePath: "/Homes/ana")

  @Test("lasts in either Applications folder", arguments: ["/Applications/Docsworth.app", "/Applications/Work/Docsworth.app", "/Homes/ana/Applications/Docsworth.app"])
  func lasting(path: String) { #expect(Place.isLasting(URL(filePath: path), home: home)) }

  @Test("doesn't anywhere else", arguments: [
    "/private/var/folders/ab/x/T/AppTranslocation/1F-2B/d/Docsworth.app", "/Volumes/Docsworth/Docsworth.app", "/Homes/ana/Downloads/Docsworth.app",
    "/Homes/bob/Applications/Docsworth.app", "/ApplicationsX/Docsworth.app", "/Applications/../tmp/Docsworth.app", "/Homes/ana/Applications", "/Applications",
  ])
  func passing(path: String) { #expect(!Place.isLasting(URL(filePath: path), home: home)) }

  @Test("goes by where it really is, not by a link to it") func links() throws {
    let dir = FileManager.default.temporaryDirectory.appending(path: "dw-place-\(UUID())")
    defer { try? FileManager.default.removeItem(at: dir) }
    try FileManager.default.createDirectory(at: dir.appending(path: "Applications"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: dir.appending(path: "Downloads/Docsworth.app"), withIntermediateDirectories: true)
    let link = dir.appending(path: "Applications/Docsworth.app")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: dir.appending(path: "Downloads/Docsworth.app"))
    #expect(!Place.isLasting(link, home: dir))
  }
}

@Suite("finding gh and git (R6)") struct ToolsTests {
  private func tools(path: String? = "/usr/bin:/bin", has: Set<String>, developerTools: Bool = false) -> Tools {
    Tools(path: path, isExecutable: { has.contains($0) }, developerToolsWork: { developerTools })
  }

  @Test("looks on its own PATH, then where Homebrew installs") func looks() {
    #expect(tools(has: ["/opt/homebrew/bin/gh"]).gh == "/opt/homebrew/bin/gh")
    #expect(tools(has: ["/usr/local/bin/gh"]).gh == "/usr/local/bin/gh")
    #expect(tools(path: "/Homes/ana/bin:/usr/bin", has: ["/Homes/ana/bin/gh", "/opt/homebrew/bin/gh"]).gh == "/Homes/ana/bin/gh")
    #expect(tools(has: []).gh == nil)
    #expect(tools(path: "bin:.", has: ["bin/gh", "./gh"]).gh == nil) // only whole paths: what they'd mean depends on where the app runs
  }

  @Test("takes macOS's own git only when the developer tools are there: without them, running it asks to install them") func git() {
    #expect(tools(has: ["/usr/bin/git"]).git == nil)
    #expect(tools(has: ["/usr/bin/git"], developerTools: true).git == "/usr/bin/git")
    #expect(tools(has: ["/usr/bin/git", "/opt/homebrew/bin/git"]).git == "/opt/homebrew/bin/git")
    #expect(tools(has: [], developerTools: true).git == nil)
  }

  @Test("gives the CLI Homebrew's first, so it never runs the stub where there's a git that works") func path() {
    #expect(tools(path: "/Homes/ana/bin:/usr/bin:/opt/homebrew/bin", has: []).path == "/opt/homebrew/bin:/usr/local/bin:/Homes/ana/bin:/usr/bin:/bin:/usr/sbin:/sbin")
    #expect(tools(path: nil, has: []).path == "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
    // The git that was found is the one the CLI runs, and not macOS's own, listed before it.
    #expect(tools(path: "/usr/bin:/opt/local/bin", has: ["/usr/bin/git", "/opt/local/bin/git"]).path == "/opt/local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
  }
}

@MainActor @Suite("the connections") struct ConnectionsTests {
  let defaults = KeptInMemory()
  /// As the app starts, with what it kept.
  private func fresh() -> Connections { Connections(defaults: defaults) }

  @Test("are kept, each with a data store of its own, and a team joined again starts with a new one") func kept() {
    let team = Connection.Server.team(Origin(team: "https://docs.example.com:8443")!)
    let first = fresh()
    let (mac, joined) = (first.connection(to: .thisMac(port: 4747)), first.connection(to: team))
    #expect(mac.id != joined.id)
    #expect([mac.name, joined.name] == ["This Mac", "docs.example.com:8443"])
    first.last = joined
    let next = fresh()
    #expect(next.all == [mac, joined])
    #expect(next.teams == [joined])
    #expect(next.last == joined)
    #expect(next.connection(to: team) == joined)

    next.remove(joined)
    // Until its store is deleted, it's remembered, for the next start too.
    #expect(fresh().storesToDelete == [joined.id])
    #expect(next.last == nil)
    #expect(next.connection(to: team).id != joined.id)
    next.deleted(store: joined.id)
    #expect(fresh().storesToDelete.isEmpty)
  }

  @Test("forget This Mac at its other ports, and no team") func otherPorts() {
    let connections = fresh()
    let kept = [connections.connection(to: .thisMac(port: 4800)), connections.connection(to: .team(Origin(team: "https://docs.example.com")!))]
    let old = connections.connection(to: .thisMac(port: 4747))
    connections.forgetThisMac(exceptPort: 4800)
    #expect(connections.all == kept)
    #expect(connections.storesToDelete == [old.id])
  }

  @Test("start afresh when what was kept can't be read") func broken() {
    defaults.set(Data("{".utf8), forKey: "connections")
    #expect(fresh().all.isEmpty)
  }
}
