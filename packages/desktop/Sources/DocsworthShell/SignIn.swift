import Foundation

/// Decides when a page of This Mac's gets a sign-in code (R24): once per load, one at a time, since the
/// server keeps a single one, and never after someone disconnected it, until they connect it themself.
@MainActor
public final class SignIn {
  /// A page load, for as long as the page is there.
  public typealias Load = UUID

  /// How long the server keeps a code.
  public static let codeLasts: Duration = .seconds(60)

  private let connections: Connections
  private let now: () -> ContinuousClock.Instant
  private var asked = Set<Load>()
  /// Whose turn it is. `given`: its code has come, and the load that takes its place is it using that.
  private var out: (load: Load, until: ContinuousClock.Instant, given: Bool)?
  /// Loads whose windows have shown a connect screen since the Disconnect: only one of those can end it.
  private var seenDisconnected = Set<Load>()
  /// Ports whose Disconnect has been counted. Pages there that are cut off go on saying so, one that was
  /// hidden for the first time much later, wherever else the person has connected since.
  private var counted = Set<Int>()

  public init(connections: Connections, now: @escaping () -> ContinuousClock.Instant = { ContinuousClock.now }) {
    self.connections = connections
    self.now = now
  }

  /// Hears what a page at a port says, and answers whether to get a code for it now, which only one that can
  /// reach the service could use. Asked each time the page is read, so a page that has to wait its turn is
  /// answered later. A yes uses that load's one code.
  public func page(_ load: Load, at port: Int, says state: PageState, canReach: Bool) -> Bool {
    switch state {
    case .connected:
      if canReach { counted.remove(port) }
      if out?.load == load { out = nil }
      // A page still connected from before may not have heard of the Disconnect yet. One that has
      // shown the connect screen since was connected by the person.
      if connections.disconnected, seenDisconnected.contains(load) { ended() }
      return false
    case .connecting:
      // No connect screen: it may yet connect with a token from before the Disconnect.
      return false
    case .disconnected:
      if counted.insert(port).inserted {
        connections.disconnected = true
        connections.forgetThisMac(exceptPort: port)
      }
    case .unrevoked, .expired, .noToken, .refused:
      break
    }
    if connections.disconnected {
      seenDisconnected.insert(load)
      return false
    }
    guard canReach, [.noToken, .refused, .expired].contains(state), !asked.contains(load) else { return false }
    if let out, now() < out.until { return false }
    asked.insert(load)
    out = (load, now() + Self.codeLasts, false)
    return true
  }

  /// `next` has taken the place of `load` in its window, so a connect screen seen there counts for it too.
  /// With a code given, the page has loaded itself again to use it: the turn goes on there, and if the code
  /// is refused, that page doesn't get another.
  public func replaced(_ load: Load, by next: Load) {
    if let out, out.load == load, out.given {
      asked.insert(next)
      self.out?.load = next
    }
    if seenDisconnected.contains(load) { seenDisconnected.insert(next) }
    forget(load)
  }

  /// The page is gone, or no code came for it: its turn is over.
  public func forget(_ load: Load) {
    if out?.load == load { out = nil }
    seenDisconnected.remove(load)
  }

  /// A code has come for `load`. Whether it's still to be used: not once someone has disconnected it meanwhile.
  public func given(_ load: Load) -> Bool {
    guard out?.load == load, !connections.disconnected else { return false }
    out?.given = true
    return true
  }

  /// The service ended, and a code it gave went with it: a page that hadn't connected yet may have another.
  public func serviceEnded(for load: Load) {
    if out?.load == load { out = nil; asked.remove(load) }
  }

  private func ended() {
    connections.disconnected = false
    seenDisconnected = []
  }
}
