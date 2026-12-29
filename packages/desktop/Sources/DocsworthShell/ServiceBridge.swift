import Foundation

/// The login service, through the CLI inside the app: the only way the app asks about it or changes it.
/// The app never reads the service's token, and no answer holds it.
public struct ServiceBridge: Sendable {
  private let node: String
  private let cli: String
  private let environment: [String: String]
  private let runner: any CommandRunning

  /// Named, so that nothing else reaches the CLI: no token, and no NODE_OPTIONS that would load code into it.
  static let passed = ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "SSH_AUTH_SOCK", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "DOCSWORTH_GITHUB_API_URL", "DOCSWORTH_SERVICE_NAME"]

  public init(node: String, cli: String, tools: Tools, environment: [String: String], runner: any CommandRunning = ProcessRunner()) {
    self.node = node
    self.cli = cli
    self.runner = runner
    self.environment = environment.filter { Self.passed.contains($0.key) }.merging(["PATH": tools.path]) { $1 }
  }

  // MARK: Questions, which change nothing

  public func status() async throws(ServiceProblem) -> ServiceStatus { try await ask(["service", "status", "--json"]) }

  /// Whether the server on the service's port is the service, and which process; with a sign-in code when `code`.
  public func prove(code: Bool = false) async throws(ServiceProblem) -> Proof {
    try await ask(["service", "prove", "--json"] + (code ? ["--code"] : []))
  }

  /// What a folder is, before anything is registered or written.
  public func check(folder: String) async throws(ServiceProblem) -> FolderCheck { try await ask(["service", "check", folder, "--json"]) }

  // MARK: Changes, each on the person's click

  public func start() async throws(ServiceProblem) { try await change(["service", "start"]) }
  public func restart() async throws(ServiceProblem) { try await change(["service", "restart"]) }
  public func uninstall() async throws(ServiceProblem) { try await change(["service", "uninstall"]) }

  /// The status, asked for again before the app's own service is installed or removed: refused when another
  /// Docsworth has installed one since the person was asked (R4, R7).
  public func statusIfOurs(appCLI: String) async throws(ServiceProblem) -> ServiceStatus {
    let status = try await self.status()
    if status.owner(appCLI: appCLI) == .other { throw ServiceProblem(.other, "Another Docsworth has installed the service, and this app leaves that one as it is.") }
    return status
  }
  public func add(folder: String) async throws(ServiceProblem) { try await change(["service", "add", folder]) }

  /// Installs the service with this CLI, registering `folder` when given, on `port` when given.
  public func install(folder: String? = nil, port: Int? = nil) async throws(ServiceProblem) {
    try await change(["service", "install", "--no-open"] + (port.map { ["--port", "\($0)"] } ?? []) + (folder.map { [$0] } ?? []))
  }

  /// Puts the app's own service in place of an older docsworth's (R4), or that one back when a folder it served no longer works.
  public func takeOver() async throws(ServiceProblem) { try await change(["service", "take-over"], timeout: Self.takeOverLasts) }

  /// Longer than all its waits together: stopped halfway, it could put nothing back.
  static let takeOverLasts: Duration = .seconds(360)

  /// Sets a folder up as a knowledge base kept in it alone (`init --local`).
  public func setUp(folder: String) async throws(ServiceProblem) { try await change(["init", folder, "--local"]) }

  // MARK: Running it

  private func run(_ arguments: [String], timeout: Duration) async throws(ServiceProblem) -> CommandResult {
    let result: CommandResult
    do {
      result = try await runner.run(Command(executable: node, arguments: [cli] + arguments, environment: environment, timeout: timeout))
    } catch {
      throw ServiceProblem(.noAnswer, "Docsworth's own command couldn't run: \(error.localizedDescription)")
    }
    if result.status == nil { throw ServiceProblem(.noAnswer, "Docsworth's own command took too long and was stopped.") }
    return result
  }

  /// One line of JSON: the answer, or `{ error: { code, message } }`. Anything else is no answer, with what the CLI said.
  private func ask<Answer: Decodable>(_ arguments: [String]) async throws(ServiceProblem) -> Answer {
    let result = try await run(arguments, timeout: .seconds(45))
    if let refused = try? JSONDecoder().decode(Refused.self, from: result.out) {
      throw ServiceProblem(ServiceProblem.Code(rawValue: refused.error.code) ?? .other, refused.error.message)
    }
    guard let answer = try? JSONDecoder().decode(Answer.self, from: result.out) else { throw said(result) }
    return answer
  }

  private func change(_ arguments: [String], timeout: Duration = .seconds(120)) async throws(ServiceProblem) {
    let result = try await run(arguments, timeout: timeout)
    if result.status != 0 { throw said(result) }
  }

  private func said(_ result: CommandResult) -> ServiceProblem {
    let lines = [result.err, result.out].flatMap { String(decoding: $0, as: UTF8.self).split(separator: "\n") }
    let text = lines.map { $0.hasPrefix("docsworth: ") ? String($0.dropFirst("docsworth: ".count)) : String($0) }.joined(separator: "\n")
    return ServiceProblem(.noAnswer, text.isEmpty ? "Docsworth's own command failed and said nothing." : text)
  }

  private struct Refused: Decodable {
    struct Problem: Decodable {
      var code: String
      var message: String
    }
    var error: Problem
  }
}

/// Why the service couldn't be used, in words to show.
public struct ServiceProblem: Error, Equatable {
  public enum Code: String, Sendable {
    /// Nothing answers on the service's port.
    case unreachable
    /// Something answers there that isn't the service.
    case unrecognised
    /// The service is a team server, which connects people by invite.
    case teamMode = "team_mode"
    /// The server was started by hand, so there's no service to watch.
    case notAService = "not_a_service"
    case notAFolder = "not_a_folder"
    /// The CLI gave no answer.
    case noAnswer
    case other

    /// Whether it says what is on the service's port, and so that its pages can't be shown.
    var isTheServers: Bool { [.unreachable, .unrecognised, .notAService, .teamMode].contains(self) }
  }

  public var code: Code
  public var message: String

  public init(_ code: Code, _ message: String) {
    self.code = code
    self.message = message
  }
}

/// The server on the service's port, once it has proved itself.
public struct Proof: Decodable, Equatable, Sendable {
  public var origin: Origin
  public var pid: Int32
  /// Connects one page, once, within a minute.
  public var code: String?
  /// When an older docsworth than the app's installed the service.
  public var older: OlderService?

  public init(origin: Origin, pid: Int32, code: String? = nil, older: OlderService? = nil) {
    self.origin = origin
    self.pid = pid
    self.code = code
    self.older = older
  }
}

/// A service that an older docsworth than the app's installed (R4).
public struct OlderService: Decodable, Equatable, Sendable {
  public var version: String
  /// Why the app can't replace it without losing something.
  public var blocked: String?
  /// The folders on another drive: macOS may ask whether the new service may read each.
  public var asks: [String]

  public init(version: String, blocked: String? = nil, asks: [String] = []) { (self.version, self.blocked, self.asks) = (version, blocked, asks) }
}

public struct ServiceStatus: Decodable, Equatable, Sendable {
  public struct Recorded: Decodable, Equatable, Sendable {
    public var path: String
    public var exists: Bool
  }
  public struct Unit: Decodable, Equatable, Sendable {
    public var node: Recorded
    public var cli: Recorded
  }
  public struct Repo: Decodable, Equatable, Sendable {
    public var name: String
    public var path: String?
    public var state: String?
  }
  public struct Team: Decodable, Equatable, Sendable {
    public var origin: String
  }

  public var installed: Bool
  /// nil when macOS didn't say.
  public var running: Bool?
  public var pid: Int32?
  public var port: Int
  public var team: Team?
  /// `ok`, `unreachable` or `unrecognised`; nil when it has never run here.
  public var proven: String?
  public var repos: [Repo]
  public var unit: Unit?

  /// Whose service it is, which decides what the app may do to it: it installs one over none, its
  /// own, or one whose files are gone. Any other stays as it was installed, but an older one the person says to replace (`OlderService`).
  public enum Owner: Equatable, Sendable { case nobody, app, other, gone }

  public func owner(appCLI: String) -> Owner {
    guard installed else { return .nobody }
    guard let unit else { return .other }
    if !unit.node.exists || !unit.cli.exists { return .gone }
    let real = { (path: String) in URL(filePath: path).resolvingSymlinksInPath().path(percentEncoded: false) }
    return real(unit.cli.path) == real(appCLI) ? .app : .other
  }
}

public struct FolderCheck: Decodable, Equatable, Sendable {
  public enum Config: String, Decodable, Sendable { case ok, broken, missing = "none" }
  public struct GitHub: Decodable, Equatable, Sendable {
    public var repo: String
    /// `ok`, `missing`, `not_on_service_path` or `signed_out`.
    public var gh: String
    public var message: String?
  }

  public var path: String
  public var registered: String?
  /// macOS keeps background services out of it, so nothing in it was read.
  public var protected: Bool
  public var config: Config?
  public var problem: String?
  /// With no config: the files that setting it up would add.
  public var `init`: [String]?
  public var github: GitHub?
}
