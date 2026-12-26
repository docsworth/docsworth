import Foundation
import TestSupport
import Testing

@testable import DocsworthShell

// Using a folder (R4, R5, R6, R19), and what a window says of the service: the CLI faked, and each run it gets recorded.

private final class ScriptedCLI: CommandRunning, @unchecked Sendable {
  var answers: [String: String] = [:]
  private(set) var ran: [String] = []
  /// What a run changes for the ones after it.
  var after: [String: [String: String]] = [:]

  func run(_ command: Command) async throws -> CommandResult {
    let asked = command.arguments.dropFirst().joined(separator: " ")
    ran.append(asked)
    let out = answers[asked] ?? ""
    for (key, value) in after[asked] ?? [:] { answers[key] = value }
    return CommandResult(status: out.contains("\"error\"") ? 1 : 0, out: Data(out.utf8))
  }
  var changes: [String] { ran.filter { !$0.contains("--json") } }
}

@MainActor private final class AnyProcess: ProcessWatching {
  struct Watch: ProcessWatch { func stop() {} }
  func watch(_ pid: Int32, ended: @escaping @MainActor () -> Void) -> (any ProcessWatch)? { Watch() }
}

private let mine = "/Applications/Docsworth.app/Contents/Resources/cli/dist/cli.js"

private func status(installed: Bool = true, running: Bool = true, cli: String = mine, exists: Bool = true, team: Bool = false) -> String {
  let unit = installed ? #"{"node":{"path":"/n","exists":\#(exists)},"cli":{"path":"\#(cli)","exists":\#(exists)}}"# : "null"
  return #"{"installed":\#(installed),"running":\#(running),"pid":null,"port":4747,"team":\#(team ? #"{"origin":"https://t.example"}"# : "null"),"proven":null,"repos":[],"unit":\#(unit)}"#
}

private func folder(_ config: String, registered: String? = nil, protected: Bool = false, more: String = "") -> String {
  #"{"path":"/k","registered":\#(registered.map { "\"\($0)\"" } ?? "null"),"protected":\#(protected),"config":\#(config == "null" ? "null" : "\"\(config)\""),"github":null\#(more)}"#
}

@MainActor @Suite("using a folder") struct FolderFlowTests {
  private let cli = ScriptedCLI()

  private func flow(git: Bool = true, isLasting: Bool = true) -> FolderFlow {
    let tools = Tools(path: nil, isExecutable: { git && $0 == "/opt/homebrew/bin/git" }, developerToolsWork: { false })
    let bridge = ServiceBridge(node: "/n", cli: mine, tools: tools, environment: [:], runner: cli)
    let service = ThisMac(bridge: bridge, connections: Connections(defaults: KeptInMemory()), watcher: AnyProcess())
    return FolderFlow(service: service, tools: tools, appCLI: mine, isLasting: isLasting)
  }

  @Test("installs the service when there's none, or its docsworth is gone, and only from a lasting place", arguments: [status(installed: false, running: false), status(exists: false)])
  func installs(status: String) async {
    cli.answers = ["service check /k --json": folder("ok"), "service status --json": status, "service prove --json": #"{"error":{"code":"unreachable","message":"no"}}"#]
    let passing = flow(isLasting: false)
    await passing.choose("/k")
    #expect(passing.step == .refused(FolderFlow.moveFirst))
    #expect(cli.changes == [])

    cli.after = ["service install --no-open /k": ["service check /k --json": folder("ok", registered: "k")]]
    let flow = flow()
    await flow.choose("/k")
    #expect(flow.step == .done("k"))
    #expect(cli.changes == ["service install --no-open /k"])
  }

  @Test("leaves a service that another Docsworth installed meanwhile as it is") func installedMeanwhile() async {
    cli.answers = ["service check /k --json": folder("ok"), "service status --json": status(installed: false), "service prove --json": #"{"error":{"code":"unreachable","message":"no"}}"#]
    cli.after = ["service prove --json": ["service status --json": status(cli: "/opt/homebrew/lib/docsworth/dist/cli.js")]]
    let flow = flow()
    await flow.choose("/k")
    #expect(cli.changes == [])
    guard case .refused(let why) = flow.step else { Issue.record("not refused: \(flow.step)"); return }
    #expect(why.contains("Another Docsworth"))
  }

  @Test("gives a new service another port when a program has its own") func portTaken() async throws {
    cli.answers = ["service check /k --json": folder("ok"), "service status --json": status(installed: false), "service prove --json": #"{"error":{"code":"unrecognised","message":"no"}}"#]
    await flow().choose("/k")
    let change = try #require(cli.changes.first)
    let port = try #require(change.wholeMatch(of: /service install --no-open --port (\d+) \/k/).flatMap { Int($0.1) })
    #expect(port > 4747)
  }

  @Test("adds to a service that's there, whoever installed it, and never writes its unit", arguments: [mine, "/opt/homebrew/lib/docsworth/dist/cli.js"])
  func adds(cliPath: String) async {
    cli.answers = ["service check /k --json": folder("ok"), "service status --json": status(cli: cliPath)]
    cli.after = ["service add /k": ["service check /k --json": folder("ok", registered: "k")]]
    // Adding works from anywhere: nothing records where the app is.
    let first = flow(isLasting: false)
    await first.choose("/k")
    #expect(first.step == .done("k"))
    // Registered already, and the service stopped: only started.
    cli.answers["service status --json"] = status(running: false, cli: cliPath)
    let again = flow()
    await again.choose("/k")
    #expect(again.step == .done("k"))
    #expect(cli.changes == ["service add /k", "service start"])
  }

  @Test("sets one up only when told to, naming the files first") func setsUp() async {
    cli.answers = ["service check /k --json": folder("none", more: #","init":[".knowledge/config.yaml","CODEOWNERS"]"#), "service status --json": status()]
    cli.after = ["init /k --local": ["service check /k --json": folder("ok", registered: "k")]]
    let flow = flow()
    await flow.setUp() // nothing chosen yet
    await flow.choose("/k")
    #expect(flow.step == .setUp(files: [".knowledge/config.yaml", "CODEOWNERS"]))
    #expect(cli.changes == [])
    await flow.setUp()
    #expect(flow.step == .done("k"))
    #expect(cli.changes == ["init /k --local"])
  }

  @Test("refuses with the reason, or says what's missing, having changed nothing") func refuses() async {
    let github = #","github":{"repo":"acme/kb","gh":"signed_out","message":"run `gh auth login`"}}"#
    let cases: [(String, FolderFlow.Step)] = [
      (folder("null", protected: true), .refused(FolderFlow.keptOut)),
      (folder("broken", more: #","problem":"line 3"#+"\""), .refused("Its .knowledge/config.yaml doesn\u{2019}t load: line 3")),
      (folder("none", more: #","problem":"it's inside another"#+"\""), .refused("it's inside another")),
      (folder("ok").replacingOccurrences(of: #","github":null}"#, with: github), .needs("This folder reads who may see its pages from acme/kb on GitHub. run `gh auth login`")),
      (#"{"error":{"code":"not_a_folder","message":"/k isn't a folder"}}"#, .refused("/k isn't a folder")),
    ]
    cli.answers["service status --json"] = status()
    for (answer, step) in cases {
      cli.answers["service check /k --json"] = answer
      let flow = flow()
      await flow.choose("/k")
      #expect(flow.step == step)
    }
    cli.answers = ["service check /k --json": folder("ok"), "service status --json": status(team: true)]
    let team = flow()
    await team.choose("/k")
    guard case .refused(let why) = team.step else { Issue.record("a team server took a folder"); return }
    #expect(why.contains("team server"))
    #expect(cli.changes == [])
  }

  @Test("runs nothing before there's a git that works: macOS's own would ask to install the developer tools") func noGit() async {
    let flow = flow(git: false)
    await flow.choose("/k")
    #expect(flow.step == .needs(FolderFlow.noGit, installsDeveloperTools: true))
    #expect(cli.ran == [])
  }
}

@Suite("what a window says") struct AdviceTests {
  private func say(_ code: ServiceProblem.Code, _ json: String?) throws -> Advice {
    let status = try json.map { try JSONDecoder().decode(ServiceStatus.self, from: Data($0.utf8)) }
    return Advice.of(ServiceProblem(code, "why"), status, appCLI: mine)
  }

  @Test("offers what fits, and to change the service's unit only when it's the app's own or gone") func offers() throws {
    let other = "/opt/homebrew/lib/docsworth/dist/cli.js"
    #expect(try say(.unreachable, status(running: false, cli: other)).actions == [.start])
    #expect(try say(.unreachable, status(cli: other)).actions == [.tryAgain, .restart])
    #expect(try say(.unreachable, status(running: false, exists: false)).actions == [.repair])
    #expect(try say(.unrecognised, status(running: false)).actions == [.tryAgain, .anotherPort])
    #expect(try say(.unrecognised, status(running: false, cli: other)).actions == [.tryAgain])
    #expect(try say(.unrecognised, nil).actions == [.tryAgain]) // whose it is can't be told
    #expect(try say(.unrecognised, status(installed: false)).actions == [.tryAgain]) // there's none to move, and that would install one
    #expect(try say(.notAService, status(running: false)).actions == [.start, .tryAgain])
    #expect(try say(.notAService, status(installed: false)).actions == [.tryAgain])
    #expect(try say(.teamMode, status(team: true)).actions == [.join])
    #expect(try say(.noAnswer, nil).text == "why")
  }

  @Test("of a team being removed: gone only once nothing's left that its server would take") func removal() {
    for state in [PageState.disconnected, .refused, .expired, .noToken] { #expect(Removal.next(state, team: "t") == .delete) }
    for state in [PageState.connected, .unrevoked, .connecting, nil] {
      guard case .wait(let advice) = Removal.next(state, team: "t") else { Issue.record("deleted at \(String(describing: state))"); continue }
      #expect(advice.actions == [.removeAnyway, .cancelRemoval])
      #expect(advice.text.contains("until an admin revokes it"))
    }
  }
}
