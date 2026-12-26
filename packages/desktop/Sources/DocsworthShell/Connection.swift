import Foundation

/// A server the app shows, with a data store of its own: what its pages keep is never another's, and
/// removing a connection deletes exactly that.
public struct Connection: Hashable, Codable, Identifiable, Sendable {
  public enum Server: Hashable, Codable, Sendable {
    /// The service on this Mac, at one port: what its pages keep is the port's (a browser goes by it too).
    case thisMac(port: Int)
    case team(Origin)
  }

  /// What a person opens: This Mac, whatever port its service proves it has, or a team.
  public enum Target: Hashable, Sendable {
    case thisMac
    case team(Origin)
  }

  /// Names its data store. A new one each time a connection is made, so a team joined again starts empty.
  public let id: UUID
  public let server: Server

  public var name: String {
    switch server {
    case .thisMac: "This Mac"
    case .team(let origin): origin.port == 443 ? origin.host : "\(origin.host):\(origin.port)"
    }
  }

  public var isThisMac: Bool { if case .thisMac = server { true } else { false } }

  public var target: Target {
    switch server {
    case .thisMac: .thisMac
    case .team(let origin): .team(origin)
    }
  }

  public var origin: Origin {
    switch server {
    case .thisMac(let port): .thisMac(port: port)
    case .team(let origin): origin
    }
  }
}

/// The app's settings about its connections. Never a token, a page's id or a title (docs/security-model.md).
@MainActor
public final class Connections {
  private struct Saved: Codable {
    var all: [Connection] = []
    var last: UUID?
    var toDelete: [UUID] = []
    var disconnected = false
  }

  private static let key = "connections"
  private let defaults: UserDefaults
  private var saved: Saved { didSet { defaults.set(try? JSONEncoder().encode(saved), forKey: Self.key) } }

  public init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    // Settings that can't be read start afresh, as with none.
    saved = defaults.data(forKey: Self.key).flatMap { try? JSONDecoder().decode(Saved.self, from: $0) } ?? Saved()
  }

  public var all: [Connection] { saved.all }
  public var teams: [Connection] { all.filter { !$0.isThisMac } }

  /// The connection to this server, made if there's none.
  public func connection(to server: Connection.Server) -> Connection {
    if let known = all.first(where: { $0.server == server }) { return known }
    let new = Connection(id: UUID(), server: server)
    saved.all.append(new)
    return new
  }

  /// The one to open next time: the last used, if it's still there.
  public var last: Connection? {
    get { all.first { $0.id == saved.last } }
    set { saved.last = newValue?.id }
  }

  /// Forgets a connection. Its data store is listed until it's deleted, which WebKit refuses while a
  /// page still uses it, so one left by a crash is deleted at the next start.
  public func remove(_ connection: Connection) {
    guard all.contains(connection) else { return }
    saved.toDelete.append(connection.id)
    saved.all.removeAll { $0 == connection }
  }

  /// Forgets This Mac at every port but this one: the tokens its pages kept there are never found again (R24).
  public func forgetThisMac(exceptPort port: Int) {
    for old in all where old.isThisMac && old.server != .thisMac(port: port) { remove(old) }
  }

  public var storesToDelete: [UUID] { saved.toDelete }
  public func deleted(store: UUID) { saved.toDelete.removeAll { $0 == store } }

  /// Someone disconnected This Mac in the web app, and no page has connected since (SignIn).
  public var disconnected: Bool {
    get { saved.disconnected }
    set { if newValue != saved.disconnected { saved.disconnected = newValue } }
  }
}
