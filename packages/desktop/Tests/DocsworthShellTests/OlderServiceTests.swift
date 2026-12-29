import Foundation
import TestSupport
import Testing

@testable import DocsworthShell

// A service that an older docsworth installed (R4): how the app knows, what it says, and what it asks the
// CLI for. The CLI is faked.

private final class FakeCLI: CommandRunning, @unchecked Sendable {
  /// The older service's part of `prove --json`.
  var older = #","older":{"version":"0.8.0","blocked":null,"asks":["kb"]}"#
  /// What `take-over` says when it fails.
  var fails: String?
  private(set) var ran: [Command] = []

  func run(_ command: Command) async throws -> CommandResult {
    ran.append(command)
    let arguments = command.arguments.dropFirst().joined(separator: " ")
    switch arguments {
    case "service prove --json": return said(#"{"origin":"http://127.0.0.1:4747","pid":42\#(older)}"#)
    default:
      if let fails { return CommandResult(status: 2, err: Data("docsworth: \(fails)\n".utf8)) }
      return CommandResult(status: 0)
    }
  }
  private func said(_ out: String) -> CommandResult { CommandResult(status: 0, out: Data(out.utf8)) }
  func count(_ argument: String) -> Int { ran.count { $0.arguments.contains(argument) } }
}

@MainActor private final class AnyProcess: ProcessWatching {
  struct Watch: ProcessWatch { func stop() {} }
  func watch(_ pid: Int32, ended: @escaping @MainActor () -> Void) -> (any ProcessWatch)? { Watch() }
}

@MainActor @Suite("an older docsworth's service (R4)") struct OlderServiceTests {
  private let cli = FakeCLI()

  private func thisMac() -> ThisMac {
    let tools = Tools(path: nil, isExecutable: { _ in false }, developerToolsWork: { false })
    return ThisMac(bridge: ServiceBridge(node: "/n", cli: "/c", tools: tools, environment: [:], runner: cli), connections: Connections(defaults: KeptInMemory()), watcher: AnyProcess())
  }

  @Test("comes with each proof, and is told of when it changes") func known() async throws {
    let mac = thisMac()
    var told = 0
    mac.ageKnown = { told += 1 }
    _ = try await mac.prove()
    _ = try await mac.prove()
    #expect(mac.older == .init(version: "0.8.0", asks: ["kb"]) && told == 1)
    cli.older = ""
    _ = try await mac.prove()
    #expect(mac.older == nil && told == 2)
    // Nothing else is asked, which could have macOS ask the person about a folder.
    #expect(cli.ran.allSatisfy { $0.arguments.contains("prove") })
  }

  @Test("is replaced once, with every page cut off meanwhile, however often it's clicked") func updates() async throws {
    let mac = thisMac()
    _ = try await mac.prove()
    #expect(mac.watch.allowed != nil)
    var cutOff = false
    mac.changed = { if mac.watch.allowed == nil, mac.isUpdating { cutOff = true } }
    async let first = mac.update()
    async let second = mac.update()
    #expect(await [first, second].count { $0 } == 1)
    #expect(cutOff && cli.count("take-over") == 1)
    #expect(mac.older == nil && mac.notUpdated == nil && !mac.isUpdating)
    #expect(cli.ran.last { $0.arguments.contains("take-over") }?.timeout == .seconds(360))
  }

  @Test("stays, with the reason, when it couldn't be replaced, and can be tried again") func fails() async throws {
    let mac = thisMac()
    _ = try await mac.prove()
    cli.fails = "the new service can't serve kb: EPERM. Docsworth 0.8.0 is back, as it was."
    #expect(await mac.update() == false)
    #expect(mac.notUpdated == cli.fails && mac.older == .init(version: "0.8.0", asks: ["kb"]) && !mac.isUpdating)
    cli.fails = nil
    #expect(await mac.update())
    #expect(mac.notUpdated == nil)
  }

  @Test("is said with what can be done about it: update it, or why the app can't") func says() {
    let plain = Advice.older(.init(version: "0.8.0"), app: "0.10.0", failed: nil, isLasting: true)
    #expect(plain.title.contains("0.8.0") && plain.text.contains("0.10.0") && plain.text.contains("stops if you delete it"))
    #expect(plain.actions == [.update, .notNow])
    #expect(!plain.text.contains("macOS") && !Advice.updating(asks: []).text.contains("macOS"))
    let drive = Advice.older(.init(version: "0.8.0", asks: ["kb", "notes"]), app: "0.10.0", failed: nil, isLasting: true)
    #expect(drive.text.hasSuffix("macOS may ask whether it may read kb, notes, on another drive. If it may not, the old service comes back."))
    #expect(Advice.updating(asks: ["kb", "notes"]).text.contains("read kb, notes, it waits up to 2 minutes"))
    let failed = Advice.older(.init(version: "0.8.0"), app: "0.10.0", failed: "why", isLasting: true)
    #expect(failed.text == "why" && failed.actions == [.update, .notNow])
    let blocked = Advice.older(.init(version: "0.8.0", blocked: "kb needs pro"), app: "0.10.0", failed: nil, isLasting: true)
    #expect(blocked.text.contains("kb needs pro. In a terminal") && blocked.actions == [.notNow])
    let passing = Advice.older(.init(version: "0.8.0"), app: "0.10.0", failed: nil, isLasting: false)
    #expect(passing.text == FolderFlow.moveFirst && passing.actions == [.notNow])
  }
}
