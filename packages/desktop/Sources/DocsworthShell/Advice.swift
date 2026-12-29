/// What a window says when it can't show its page, and what it offers.
public struct Advice: Equatable, Sendable {
  public enum Action: Equatable, Sendable {
    case tryAgain, start, restart, repair, anotherPort, join, removeAnyway, cancelRemoval, openAtNewPort, update, notNow

    var label: String {
      switch self {
      case .tryAgain: "Try Again"
      case .start: "Start It"
      case .restart: "Restart It"
      case .repair: "Install It Again"
      case .anotherPort: "Use Another Port"
      case .join: "Join a Team\u{2026}"
      case .removeAnyway: "Remove Anyway"
      case .cancelRemoval: "Cancel"
      case .openAtNewPort: "Open There"
      case .update: "Update It"
      case .notNow: "Not Now"
      }
    }
  }

  public var title: String
  public var text: String
  public var actions: [Action]

  public init(_ title: String, _ text: String, _ actions: [Action]) {
    self.title = title
    self.text = text
    self.actions = actions
  }

  /// Why This Mac's pages can't be shown. `status` is nil when the CLI couldn't say.
  public static func of(_ problem: ServiceProblem, _ status: ServiceStatus?, appCLI: String) -> Advice {
    let owner = status?.owner(appCLI: appCLI)
    let port = status.map { "port \($0.port)" } ?? "its port"
    switch problem.code {
    case .teamMode:
      return Advice("This Mac\u{2019}s service is a team server", "It connects people by invite, on this Mac too. Ask whoever runs it for an invite link.", [.join])
    case .notAService:
      let by = "A Docsworth server started by hand has \(port). Stop it first: the app opens only the service, whose end it can see."
      return Advice("That isn\u{2019}t the login service", by, status?.installed == true ? [.start, .tryAgain] : [.tryAgain])
    case .unrecognised:
      let taken = "Something on \(port) answers, and it isn\u{2019}t Docsworth\u{2019}s service. The app sent it nothing."
      // Another port takes installing the service: never over another Docsworth's, nor where the person has none.
      guard owner == .app || owner == .gone else { return Advice("Another program has \(port)", "\(taken) Quit it, then try again.", [.tryAgain]) }
      return Advice("Another program has \(port)", "\(taken) Quit it, or have the service use another port.", [.tryAgain, .anotherPort])
    case .unreachable where owner == .gone:
      return Advice("Docsworth\u{2019}s service can\u{2019}t start", "The Docsworth it was installed with is no longer there. Install it again from this app: your folders stay as they are.", [.repair])
    case .unreachable where status?.running == true:
      return Advice("Docsworth\u{2019}s service isn\u{2019}t answering", "It\u{2019}s running, but nothing answers on \(port).", [.tryAgain, .restart])
    case .unreachable where status?.installed == true:
      return Advice("Docsworth\u{2019}s service isn\u{2019}t running", "It serves the folders on this Mac.", [.start])
    case .unreachable, .notAFolder, .noAnswer, .other:
      return Advice("This Mac\u{2019}s folders can\u{2019}t be opened", problem.message, [.tryAgain])
    }
  }

  /// What a page already on screen says above it, while it's cut off from the service (R9).
  static func cutOff(_ problem: ServiceProblem?, _ status: ServiceStatus?, appCLI: String) -> Advice {
    guard let problem else { return Advice("Docsworth\u{2019}s service stopped", "This page works again once it\u{2019}s back.", []) }
    return of(problem, status, appCLI: appCLI)
  }

  /// While the older service is replaced. `asks`: its folders on another drive.
  static func updating(asks: [String]) -> Advice {
    Advice("Updating Docsworth\u{2019}s service\u{2026}", asks.isEmpty ? "This page works again in a moment." : "If macOS asks whether it may read \(asks.joined(separator: ", ")), it waits up to 2 minutes for your answer.", [])
  }

  /// Over a page of a service that an older docsworth installed (R4). `failed`: why updating it didn't work.
  public static func older(_ older: OlderService, app version: String, failed: String?, isLasting: Bool) -> Advice {
    let title = "Docsworth\u{2019}s service on this Mac is \(older.version), older than this app"
    if let blocked = older.blocked {
      return Advice(title, "The app can\u{2019}t update it: \(blocked). In a terminal, run `npm install -g @docsworth/cli`, then `docsworth service install`.", [.notNow])
    }
    if !isLasting { return Advice(title, FolderFlow.moveFirst, [.notNow]) }
    let asks = older.asks.isEmpty ? "" : " macOS may ask whether it may read \(older.asks.joined(separator: ", ")), on another drive. If it may not, the old service comes back."
    if let failed { return Advice("Docsworth\u{2019}s service couldn\u{2019}t be updated", failed, [.update, .notNow]) }
    return Advice(title, "Update it to \(version), which comes with the app. Your folders and your sign-in stay. The service then needs the app: it stops if you delete it.\(asks)", [.update, .notNow])
  }

  static func moved(to origin: Origin) -> Advice {
    Advice("Docsworth\u{2019}s service moved", "It\u{2019}s at \(origin) now. This page can no longer reach it.", [.openAtNewPort])
  }
}

/// Removing a team (R16): what its page's word on the sign-in means for what this app keeps of it.
public enum Removal: Equatable, Sendable {
  /// Nothing the server would still take is left here: delete it.
  case delete
  case wait(Advice)

  public static func next(_ state: PageState?, team: String) -> Removal {
    let still = "Remove Anyway deletes it from this app only: the sign-in works until an admin revokes it, or it goes unused too long."
    switch state {
    case .disconnected, .refused, .expired, .noToken: return .delete
    case .unrevoked:
      return .wait(Advice("\(team) couldn\u{2019}t be told", "Choose Try again below to revoke this app\u{2019}s sign-in there. \(still)", [.removeAnyway, .cancelRemoval]))
    case .connected:
      return .wait(Advice("Disconnect below to remove \(team)", "It\u{2019}s in Settings, or at the end of this page. That revokes this app\u{2019}s sign-in there. \(still)", [.removeAnyway, .cancelRemoval]))
    case .connecting, nil:
      return .wait(Advice("Removing \(team)", "Waiting for its page. \(still)", [.removeAnyway, .cancelRemoval]))
    }
  }
}
