import Foundation
import Observation

/// Using a folder on this Mac (R5, R6, R19): what it is, what's missing, setting it up on a click, and
/// registering it, with the service installed only when there's none that works.
@MainActor @Observable public final class FolderFlow {
  public enum Step: Equatable, Sendable {
    case idle
    case working(String)
    /// It can't be used, and why. Another can be chosen.
    case refused(String)
    /// It has no knowledge base yet: the files that setting it up adds.
    case setUp(files: [String])
    /// Something the person has to do first, then check again.
    case needs(String, installsDeveloperTools: Bool = false)
    /// Registered, by this name.
    case done(String)
  }

  public private(set) var step = Step.idle
  public private(set) var folder: String?

  @ObservationIgnored private let service: ThisMac
  @ObservationIgnored private let tools: Tools
  @ObservationIgnored private let appCLI: String
  @ObservationIgnored private let isLasting: Bool

  public init(service: ThisMac, tools: Tools, appCLI: String, isLasting: Bool) {
    self.service = service
    self.tools = tools
    self.appCLI = appCLI
    self.isLasting = isLasting
  }

  static let keptOut = "macOS keeps background services out of Documents, Desktop, Downloads and iCloud Drive, so Docsworth\u{2019}s couldn\u{2019}t read this folder. Move it somewhere else, such as your home folder, then choose it again."
  static let noGit = "Docsworth needs git, which comes with Apple\u{2019}s command line developer tools. Install them, then check again."
  nonisolated static let moveFirst = "Move Docsworth to your Applications folder first, then open it from there. The service it installs would stop working if the app went away."

  public func choose(_ path: String) async {
    folder = path
    await check()
  }

  public func check() async {
    guard let folder else { return }
    step = .working("Looking at the folder\u{2026}")
    await attempt { () throws(ServiceProblem) in
      // Before the CLI runs git: without the developer tools, macOS's own would ask to install them.
      guard self.tools.git != nil else { return .needs(Self.noGit, installsDeveloperTools: true) }
      let found = try await self.service.bridge.check(folder: folder)
      if found.protected { return .refused(Self.keptOut) }
      switch found.config {
      case .missing:
        guard let files = found.`init` else { return .refused(found.problem ?? "This folder can\u{2019}t be set up.") }
        return .setUp(files: files)
      case .broken, nil:
        return .refused("Its .knowledge/config.yaml doesn\u{2019}t load: \(found.problem ?? "no reason given")")
      case .ok:
        if let github = found.github, github.gh != "ok" {
          return .needs("This folder reads who may see its pages from \(github.repo) on GitHub. \(github.message ?? "The service can\u{2019}t sign in there.")")
        }
        return try await self.register(folder, found.registered)
      }
    }
  }

  /// The person said yes to the files it adds.
  public func setUp() async {
    guard case .setUp = step, let folder else { return }
    step = .working("Setting it up\u{2026}")
    await attempt { () throws(ServiceProblem) in
      try await self.service.bridge.setUp(folder: folder)
      return .idle
    }
    if step == .idle { await check() }
  }

  private func register(_ folder: String, _ registered: String?) async throws(ServiceProblem) -> Step {
    let status = try await service.bridge.status()
    if status.team != nil { return .refused("This Mac\u{2019}s service is a team server. Whoever runs it adds folders to it, with `docsworth service add`.") }
    switch status.owner(appCLI: appCLI) {
    case .nobody, .gone:
      guard isLasting else { return .refused(Self.moveFirst) }
      step = .working("Installing the service\u{2026}")
      // Another program on its port: the service takes the next one that's free.
      var port: Int?
      do { _ = try await service.bridge.prove() } catch { if error.code == .unrecognised { port = ThisMac.freePort(after: status.port) } }
      try await service.change { [appCLI] bridge throws(ServiceProblem) in
        _ = try await bridge.statusIfOurs(appCLI: appCLI)
        try await bridge.install(folder: folder, port: port)
      }
    case .app, .other:
      step = .working("Adding it\u{2026}")
      if registered == nil { try await service.change { bridge throws(ServiceProblem) in try await bridge.add(folder: folder) } }
      if status.running == false { try await service.change { bridge throws(ServiceProblem) in try await bridge.start() } }
    }
    guard let name = try await service.bridge.check(folder: folder).registered else { return .refused("The service didn\u{2019}t take the folder.") }
    return .done(name)
  }

  private func attempt(_ what: @MainActor () async throws(ServiceProblem) -> Step) async {
    do { step = try await what() } catch { step = .refused(error.message) }
  }
}
