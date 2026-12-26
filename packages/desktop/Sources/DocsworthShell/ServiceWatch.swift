import Foundation

/// What lets This Mac's pages reach the service, and what stops them (R9). macOS keeps the port while the
/// service is loaded; this covers when it doesn't. Pages may reach one address, while the process that
/// proved itself there runs. The moment it ends, or the app is about to change the service, they may reach none.
@MainActor
public final class ServiceWatch {
  /// Where pages may go; nil for nowhere.
  public private(set) var allowed: Origin? {
    didSet { if allowed != oldValue { changed(allowed) } }
  }

  /// A proof being asked for. One begun before the app changed the service says nothing about it after.
  public struct Attempt: Sendable { fileprivate let era: Int }

  private let watcher: any ProcessWatching
  private let changed: @MainActor (Origin?) -> Void
  private var watching: (any ProcessWatch)?
  private var era = 0
  private var changes = 0

  public init(watcher: any ProcessWatching = KernelProcesses(), changed: @escaping @MainActor (Origin?) -> Void) {
    self.watcher = watcher
    self.changed = changed
  }

  public func attempt() -> Attempt { Attempt(era: era) }

  /// The app is changing the service now, so no proof counts until it's done.
  public var isChanging: Bool { changes > 0 }

  /// Whether what the attempt found still says something of the service: the app hasn't changed it since.
  public func isCurrent(_ attempt: Attempt) -> Bool { !isChanging && attempt.era == era }

  /// The server proved itself. Whether its pages may reach it now: not when the app has changed the
  /// service since the proof was begun, nor when its process can't be watched, which counts as ended.
  public func proved(_ proof: Proof, _ attempt: Attempt) -> Bool {
    guard isCurrent(attempt) else { return false }
    watching?.stop()
    var current = true
    let watch = watcher.watch(proof.pid) { [weak self] in
      // An earlier process's end says nothing of the one watched now.
      if current { self?.ended() }
    }
    watching = watch.map { watch in Stopping { current = false; watch.stop() } }
    allowed = watch == nil ? nil : proof.origin
    return allowed != nil
  }

  /// Something other than the service answered on its port, or nothing did.
  public func failed(_ attempt: Attempt) {
    if isCurrent(attempt) { ended() }
  }

  /// Runs a change to the service (removing, moving or restarting it, or adding a folder) with every page blocked
  /// from before it starts. They're let through again by a proof begun after it.
  public func whileChanging<T: Sendable, Problem: Error>(_ change: @MainActor () async throws(Problem) -> T) async throws(Problem) -> T {
    changes += 1
    era += 1
    ended()
    defer {
      changes -= 1
      era += 1
    }
    return try await change()
  }

  private func ended() {
    watching?.stop()
    watching = nil
    allowed = nil
  }

  private final class Stopping: ProcessWatch {
    private let onStop: () -> Void
    init(_ onStop: @escaping () -> Void) { self.onStop = onStop }
    func stop() { onStop() }
  }
}

@MainActor
public protocol ProcessWatch { func stop() }

@MainActor
public protocol ProcessWatching {
  /// Calls `ended` once when the process ends. nil when it can't be watched: it has ended already.
  func watch(_ pid: Int32, ended: @escaping @MainActor () -> Void) -> (any ProcessWatch)?
}

/// The kernel's own word that a process has ended.
public struct KernelProcesses: ProcessWatching {
  public nonisolated init() {}

  public func watch(_ pid: Int32, ended: @escaping @MainActor () -> Void) -> (any ProcessWatch)? {
    guard pid > 0 else { return nil }
    let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
    source.setEventHandler { MainActor.assumeIsolated { ended() } }
    source.activate()
    // Asked once the kernel is watching: one that had ended before that is gone now.
    guard kill(pid, 0) == 0 || errno == EPERM else {
      source.cancel()
      return nil
    }
    return Watch(source: source)
  }

  private struct Watch: ProcessWatch {
    let source: any DispatchSourceProcess
    func stop() { source.cancel() }
  }
}
