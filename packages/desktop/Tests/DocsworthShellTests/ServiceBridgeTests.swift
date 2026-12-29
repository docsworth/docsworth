import Foundation
import Testing

@testable import DocsworthShell

// The CLI inside the app, asked as the app asks it: what it's run with, and what its answers become.

private final class FakeCLI: CommandRunning, @unchecked Sendable {
  private(set) var ran: [Command] = []
  var answer: @Sendable (Command) throws -> CommandResult

  init(_ answer: @escaping @Sendable (Command) throws -> CommandResult) { self.answer = answer }
  convenience init(_ out: String, err: String = "", status: Int32? = 0) {
    self.init { _ in CommandResult(status: status, out: Data(out.utf8), err: Data(err.utf8)) }
  }
  func run(_ command: Command) async throws -> CommandResult {
    ran.append(command)
    return try answer(command)
  }
}

private func bridge(_ cli: any CommandRunning, environment: [String: String] = [:]) -> ServiceBridge {
  ServiceBridge(node: "/A.app/node", cli: "/A.app/cli.js", tools: Tools(path: nil, isExecutable: { _ in false }, developerToolsWork: { false }), environment: environment, runner: cli)
}

@Suite("the bundled CLI") struct ServiceBridgeTests {
  @Test("is run with its arguments apart, on the app's own PATH, with nothing of this environment that isn't named") func runs() async throws {
    let cli = FakeCLI("")
    let service = bridge(cli, environment: ["HOME": "/Homes/ana", "XDG_STATE_HOME": "/s", "PATH": "/evil", "GITHUB_TOKEN": "t", "GH_TOKEN": "t", "NODE_OPTIONS": "--require /x.js", "DOCSWORTH_GITHUB_USER": "b"])
    let folder = "/Homes/ana/my docs; rm -rf \"$HOME\""
    try await service.start()
    try await service.restart()
    try await service.uninstall()
    try await service.add(folder: folder)
    try await service.install(folder: folder, port: 4800)
    try await service.install()
    try await service.setUp(folder: folder)
    try await service.takeOver()
    #expect(cli.ran.map(\.arguments) == [
      ["service", "start"], ["service", "restart"], ["service", "uninstall"], ["service", "add", folder],
      ["service", "install", "--no-open", "--port", "4800", folder], ["service", "install", "--no-open"], ["init", folder, "--local"], ["service", "take-over"],
    ].map { ["/A.app/cli.js"] + $0 })
    for command in cli.ran {
      #expect(command.executable == "/A.app/node")
      #expect(command.environment == ["HOME": "/Homes/ana", "XDG_STATE_HOME": "/s", "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"])
    }
  }

  @Test("proves the server, with a code only when asked") func proves() async throws {
    let cli = FakeCLI { command in
      let code = command.arguments.contains("--code") ? #","code":"abc""# : ""
      return CommandResult(status: 0, out: Data(#"{"origin":"http://127.0.0.1:4747","pid":42\#(code)}"#.utf8))
    }
    #expect(try await bridge(cli).prove() == Proof(origin: .thisMac(port: 4747), pid: 42))
    #expect(try await bridge(cli).prove(code: true) == Proof(origin: .thisMac(port: 4747), pid: 42, code: "abc"))
  }

  @Test("refuses in its own words, by a code the app knows, or as another", arguments: [
    ("unreachable", ServiceProblem.Code.unreachable), ("unrecognised", .unrecognised), ("team_mode", .teamMode), ("not_a_service", .notAService), ("too_many", .other),
  ])
  func refuses(code: String, known: ServiceProblem.Code) async {
    let cli = FakeCLI(#"{"error":{"code":"\#(code)","message":"why"}}"#, status: 1)
    await #expect(throws: ServiceProblem(known, "why")) { try await bridge(cli).prove() }
  }

  @Test("that says nothing readable, fails, is stopped or can't be run gives no answer, and says why") func noAnswer() async {
    let failures: [(FakeCLI, String)] = [
      (FakeCLI("", err: "docsworth: the config doesn't load\n", status: 2), "the config doesn't load"),
      (FakeCLI("not json", status: 0), "not json"),
      (FakeCLI("", status: 1), "Docsworth's own command failed and said nothing."),
      (FakeCLI(#"{"origin":"http://127.0.0.1:4747","pid":42}"#, status: nil), "Docsworth's own command took too long and was stopped."),
    ]
    for (cli, message) in failures { await #expect(throws: ServiceProblem(.noAnswer, message)) { try await bridge(cli).prove() } }
    await #expect(throws: ServiceProblem(.noAnswer, "it's registered already")) {
      try await bridge(FakeCLI("", err: "docsworth: it's registered already\n", status: 2)).add(folder: "/x")
    }
    await #expect(throws: ServiceProblem.self) { try await bridge(ProcessRunner()).status() }
  }

  @Test("says what a folder is") func checks() async throws {
    let plain = try await bridge(FakeCLI(#"{"path":"/k","registered":null,"protected":false,"config":"none","init":[".knowledge/config.yaml"],"github":null}"#, status: 1)).check(folder: "/k")
    #expect(plain == FolderCheck(path: "/k", registered: nil, protected: false, config: .missing, problem: nil, init: [".knowledge/config.yaml"], github: nil))
    let github = try await bridge(FakeCLI(#"{"path":"/k","registered":"k","protected":false,"config":"ok","github":{"repo":"a/b","gh":"signed_out","message":"run gh auth login"}}"#, status: 1)).check(folder: "/k")
    #expect(github.github == .init(repo: "a/b", gh: "signed_out", message: "run gh auth login"))
    let kept = try await bridge(FakeCLI(#"{"path":"/Homes/ana/Documents/k","registered":null,"protected":true,"config":null,"github":null}"#, status: 1)).check(folder: "/k")
    #expect(kept.protected && kept.config == nil)
  }
}

@Suite("whose service it is (R4)") struct OwnerTests {
  private func status(installed: Bool = true, cli: String?, exists: (Bool, Bool) = (true, true)) async throws -> ServiceStatus {
    let unit = cli.map { #"{"node":{"path":"/n/node","exists":\#(exists.0)},"cli":{"path":"\#($0)","exists":\#(exists.1)}}"# } ?? "null"
    return try await bridge(FakeCLI(#"{"installed":\#(installed),"running":null,"pid":null,"port":4747,"team":null,"proven":null,"repos":[{"name":"a","path":"/a"}],"unit":\#(unit)}"#, status: 1)).status()
  }

  @Test("decides what the app may do to it") func owners() async throws {
    let mine = "/Applications/Docsworth.app/Contents/Resources/cli/dist/cli.js"
    #expect(try await status(installed: false, cli: nil).owner(appCLI: mine) == .nobody)
    #expect(try await status(cli: mine).owner(appCLI: mine) == .app)
    #expect(try await status(cli: "/opt/homebrew/lib/docsworth/dist/cli.js").owner(appCLI: mine) == .other)
    #expect(try await status(cli: "/opt/homebrew/lib/docsworth/dist/cli.js", exists: (false, true)).owner(appCLI: mine) == .gone)
    #expect(try await status(cli: mine, exists: (true, false)).owner(appCLI: mine) == .gone)
    // Installed, with a unit the CLI can't read: someone else's, and left alone.
    #expect(try await status(cli: nil).owner(appCLI: mine) == .other)
  }
}

@Suite("running a program") struct ProcessRunnerTests {
  private func sh(_ script: String, timeout: Duration = .seconds(20)) async throws -> CommandResult {
    try await ProcessRunner().run(Command(executable: "/bin/sh", arguments: ["-c", script], environment: ["ONLY": "this"], timeout: timeout))
  }

  @Test("gives what it wrote and how it ended, however much that is") func output() async throws {
    let result = try await sh(#"echo "$ONLY $HOME"; echo oops >&2; /usr/bin/head -c 300000 /dev/zero; exit 3"#)
    #expect(result.status == 3)
    #expect(result.out.count == 300_006)
    #expect(String(decoding: result.out.prefix(6), as: UTF8.self) == "this \n")
    #expect(String(decoding: result.err, as: UTF8.self) == "oops\n")
  }

  @Test("stops one that takes too long, even one that won't be asked to, and doesn't wait for its children", .timeLimit(.minutes(1))) func timeout() async throws {
    let start = ContinuousClock.now
    let result = try await sh("trap '' TERM; echo begun; while :; do /bin/sleep 0.1; done", timeout: .milliseconds(300))
    #expect(result.status == nil)
    #expect(String(decoding: result.out, as: UTF8.self) == "begun\n")
    let left = try await sh("/bin/sleep 30 & echo done")
    #expect(left.status == 0)
    #expect(String(decoding: left.out, as: UTF8.self) == "done\n")
    #expect(ContinuousClock.now - start < .seconds(20))
  }

  @Test("runs it to its end, though whoever asked was cancelled meanwhile") func cancelled() async throws {
    let run = Task { try await ProcessRunner().run(Command(executable: "/bin/sh", arguments: ["-c", "sleep 1; echo done"], environment: [:], timeout: .seconds(20))) }
    try await Task.sleep(for: .milliseconds(200))
    run.cancel()
    let result = try await run.value
    #expect(result.status == 0 && String(decoding: result.out, as: UTF8.self) == "done\n")
  }
}
