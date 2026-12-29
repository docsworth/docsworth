import Foundation
import WebKit

/// The service on this Mac, as the app's pages use it: nothing loads from it before it has proved itself
/// (R8), and nothing reaches it once its process ends, until it has again (R9).
@MainActor public final class ThisMac {
  public let bridge: ServiceBridge
  public let signIn: SignIn
  public private(set) var watch: ServiceWatch!
  /// Why the last proof failed, while pages are cut off.
  public private(set) var problem: ServiceProblem?
  /// Something changed that a window shows: pages cut off, let back, or why not.
  var changed: @MainActor () -> Void = {}
  /// Whether anything on screen waits for the service to come back.
  var isWaitedFor: @MainActor () -> Bool = { false }

  /// The service, when an older docsworth than the app's installed it (R4), as it last proved itself.
  public private(set) var older: OlderService?
  /// Why the app's own couldn't take its place, when that was last tried.
  public private(set) var notUpdated: String?
  public private(set) var isUpdating = false
  /// `older` changed.
  var ageKnown: @MainActor () -> Void = {}

  private var recoveries = 0
  private let pause: (Duration) async -> Void

  public init(bridge: ServiceBridge, connections: Connections, watcher: any ProcessWatching = KernelProcesses(), pause: @escaping (Duration) async -> Void = { try? await Task.sleep(for: $0) }) {
    self.bridge = bridge
    self.pause = pause
    signIn = SignIn(connections: connections)
    watch = ServiceWatch(watcher: watcher) { [weak self] allowed in
      guard let self else { return }
      changed()
      if allowed == nil { recover() }
    }
  }

  /// Has the server prove itself, and lets pages reach it. With a sign-in code when `code`.
  public func prove(code: Bool = false) async throws(ServiceProblem) -> Proof {
    for _ in 0..<4 {
      while watch.isChanging { try? await Task.sleep(for: .milliseconds(50)) }
      let attempt = watch.attempt()
      do {
        let proof = try await bridge.prove(code: code)
        if watch.proved(proof, attempt) {
          problem = nil
          if older != proof.older {
            older = proof.older
            ageKnown()
          }
          return proof
        }
      } catch {
        // The app changed the service meanwhile: what this says is about the one before.
        if !watch.isCurrent(attempt) { continue }
        problem = error
        // When the CLI itself couldn't answer, that says nothing of the server: its process is still watched.
        if error.code.isTheServers { watch.failed(attempt) }
        changed()
        throw error
      }
    }
    throw ServiceProblem(.unreachable, "The service keeps stopping. Its log says why.")
  }

  /// Puts the app's own service in the older one's place. Whether it did: otherwise that one is back, and `notUpdated` says why.
  func update() async -> Bool {
    guard !isUpdating else { return false }
    isUpdating = true
    notUpdated = nil
    defer { isUpdating = false }
    do throws(ServiceProblem) {
      try await change { bridge throws(ServiceProblem) in try await bridge.takeOver() }
      older = nil
    } catch { notUpdated = error.message }
    return notUpdated == nil
  }

  /// Changes the service, with every page cut off from before it starts.
  func change(_ how: @MainActor (ServiceBridge) async throws(ServiceProblem) -> Void) async throws(ServiceProblem) {
    try await watch.whileChanging { () throws(ServiceProblem) in try await how(self.bridge) }
  }

  /// Asks again until the service is back, less and less often, while a window waits for it.
  func recover() {
    // The last time's may be asleep for seconds yet. This takes over from it.
    recoveries += 1
    let mine = recoveries
    Task {
      var wait = Duration.milliseconds(200)
      while mine == recoveries, watch.allowed == nil, isWaitedFor() {
        if (try? await prove()) != nil { break }
        await pause(wait)
        wait = min(wait * 2, .seconds(15))
      }
      if mine == recoveries { changed() }
    }
  }

  // MARK: The rule that cuts a page off

  private(set) var rule: WKContentRuleList?

  /// Stops every request a page makes, whatever its address.
  func nowhere() async throws(ServiceProblem) -> WKContentRuleList {
    if let rule { return rule }
    do {
      let made = try await WKContentRuleListStore.default().compileContentRuleList(
        forIdentifier: "docsworth-nowhere", encodedContentRuleList: #"[{"trigger":{"url-filter":".*"},"action":{"type":"block"}}]"#)
      guard let made else { throw CocoaError(.featureUnsupported) }
      rule = made
      return made
    } catch {
      throw ServiceProblem(.other, "WebKit couldn\u{2019}t prepare the page: \(error.localizedDescription)")
    }
  }

  // MARK: Ports

  /// A port on this Mac that nothing listens on, after `port`.
  static func freePort(after port: Int) -> Int? {
    (port + 1..<min(port + 200, 65536)).first { candidate in
      let socket = socket(AF_INET, SOCK_STREAM, 0)
      guard socket >= 0 else { return false }
      defer { close(socket) }
      var address = sockaddr_in()
      address.sin_family = sa_family_t(AF_INET)
      address.sin_port = in_port_t(candidate).bigEndian
      address.sin_addr.s_addr = inet_addr("127.0.0.1")
      return withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(socket, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 }
      }
    }
  }
}
