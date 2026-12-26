import Foundation
import TestSupport
import Testing

@testable import DocsworthShell

// What stops This Mac's pages from reaching a port the service has let go of (R9).

@MainActor private final class FakeProcesses: ProcessWatching {
  var running: Set<Int32> = []
  private(set) var watched: [Int32: @MainActor () -> Void] = [:]
  private(set) var stopped: [Int32] = []

  struct Watch: ProcessWatch {
    let onStop: () -> Void
    func stop() { onStop() }
  }

  func watch(_ pid: Int32, ended: @escaping @MainActor () -> Void) -> (any ProcessWatch)? {
    guard running.contains(pid) else { return nil }
    watched[pid] = ended
    return Watch { self.stopped.append(pid) }
  }

  func end(_ pid: Int32) {
    running.remove(pid)
    watched[pid]?()
  }
}

@MainActor @Suite("the service's process") final class ServiceWatchTests {
  private let processes = FakeProcesses()
  private var heard: [Origin?] = []
  private lazy var watch = ServiceWatch(watcher: processes) { [unowned self] in heard.append($0) }
  private let origin = Origin.thisMac(port: 4747)
  private let moved = Origin.thisMac(port: 4800)

  @Test("lets pages through once it has proved itself, and stops them the moment it ends") func ends() {
    #expect(watch.allowed == nil)
    processes.running = [7, 8]
    #expect(watch.proved(Proof(origin: origin, pid: 7), watch.attempt()))
    #expect(watch.allowed == origin)
    processes.end(7)
    #expect(watch.allowed == nil)
    #expect(watch.proved(Proof(origin: origin, pid: 8), watch.attempt()))
    #expect(heard == [origin, nil, origin])
    #expect(processes.stopped == [7])
  }

  @Test("counts as ended when it can't be watched") func gone() {
    processes.running = [7]
    #expect(watch.proved(Proof(origin: origin, pid: 7), watch.attempt()))
    #expect(!watch.proved(Proof(origin: origin, pid: 9), watch.attempt()))
    #expect(watch.allowed == nil)
  }

  @Test("is the one last proved: an earlier one's end stops nothing") func replaced() {
    processes.running = [7, 8]
    #expect(watch.proved(Proof(origin: origin, pid: 7), watch.attempt()))
    #expect(watch.proved(Proof(origin: moved, pid: 8), watch.attempt()))
    processes.end(7)
    #expect(watch.allowed == moved)
    processes.end(8)
    #expect(watch.allowed == nil)
  }

  @Test("blocks every page before the app changes the service, and a proof from before that doesn't let them back") func changing() async {
    processes.running = [7]
    #expect(watch.proved(Proof(origin: origin, pid: 7), watch.attempt()))
    let before = watch.attempt()
    await watch.whileChanging {
      #expect(watch.allowed == nil)
      #expect(!watch.proved(Proof(origin: origin, pid: 7), before))
      // Nor one begun while it changes: another window loading a page then.
      #expect(!watch.proved(Proof(origin: origin, pid: 7), watch.attempt()))
      let during = watch.attempt()
      await watch.whileChanging {}
      #expect(!watch.proved(Proof(origin: origin, pid: 7), during))
      #expect(!watch.proved(Proof(origin: origin, pid: 7), watch.attempt())) // the outer change goes on
    }
    #expect(!watch.proved(Proof(origin: origin, pid: 7), before))
    #expect(watch.allowed == nil)
    #expect(watch.proved(Proof(origin: origin, pid: 7), watch.attempt()))
  }

  @Test("lets nothing back after a change that failed, until a new proof") func changeFailed() async {
    processes.running = [7]
    #expect(watch.proved(Proof(origin: origin, pid: 7), watch.attempt()))
    let problem = ServiceProblem(.noAnswer, "no")
    await #expect(throws: problem) { try await self.watch.whileChanging { () throws(ServiceProblem) in throw problem } }
    #expect(watch.allowed == nil)
    #expect(watch.proved(Proof(origin: origin, pid: 7), watch.attempt()))
  }

  @Test("blocks when a proof fails, unless the app changed the service since it was asked") func failed() async {
    processes.running = [7]
    let old = watch.attempt()
    await watch.whileChanging {}
    #expect(watch.proved(Proof(origin: origin, pid: 7), watch.attempt()))
    watch.failed(old)
    #expect(watch.allowed == origin)
    watch.failed(watch.attempt())
    #expect(watch.allowed == nil)
  }

  @Test("is heard to end by the kernel's word, at once, and one already gone can't be watched") func real() async throws {
    let sleep = Process()
    sleep.executableURL = URL(filePath: "/bin/sleep")
    sleep.arguments = ["60"]
    try sleep.run()
    let pid = sleep.processIdentifier
    let ended = AsyncStream<Void>.makeStream()
    let watch = KernelProcesses().watch(pid) { ended.continuation.yield() }
    #expect(watch != nil)
    #expect(kill(pid, SIGKILL) == 0)
    var heard = ended.stream.makeAsyncIterator()
    await heard.next()
    sleep.waitUntilExit()
    #expect(KernelProcesses().watch(pid) {} == nil)
    #expect(KernelProcesses().watch(0) {} == nil)
  }
}

/// Answers each command with the next of these.
private final class Answers: CommandRunning, @unchecked Sendable {
  private var next: [CommandResult]
  init(_ next: [CommandResult]) { self.next = next }
  func run(_ command: Command) async throws -> CommandResult { next.removeFirst() }
}

@MainActor @Suite("this Mac's server, asked again") struct ThisMacTests {
  /// A server that proved itself, then answered with this error, its process still running.
  private func allowed(after code: String) async throws -> Origin? {
    let processes = FakeProcesses()
    processes.running = [7]
    let answers = Answers([
      CommandResult(status: 0, out: Data(#"{"origin":"http://127.0.0.1:4747","pid":7}"#.utf8)),
      CommandResult(status: 1, out: Data(#"{"error":{"code":"\#(code)","message":"why"}}"#.utf8)),
    ])
    let bridge = ServiceBridge(node: "/node", cli: "/cli.js", tools: Tools(path: nil, isExecutable: { _ in false }, developerToolsWork: { false }), environment: [:], runner: answers)
    let service = ThisMac(bridge: bridge, connections: Connections(defaults: KeptInMemory()), watcher: processes)
    _ = try await service.prove()
    #expect(service.watch.allowed == .thisMac(port: 4747))
    await #expect(throws: ServiceProblem(.init(rawValue: code) ?? .other, "why")) { try await service.prove() }
    return service.watch.allowed
  }

  @Test("cuts its pages off when it doesn't prove itself", arguments: ["unreachable", "unrecognised", "not_a_service", "team_mode"]) func failed(code: String) async throws {
    #expect(try await allowed(after: code) == nil)
  }

  @Test("asks at once when it ends again, though the last time it had come to ask seldom", .timeLimit(.minutes(1))) func endsAgain() async throws {
    let processes = FakeProcesses()
    processes.running = [7, 8]
    let proof = { (pid: Int) in CommandResult(status: 0, out: Data(#"{"origin":"http://127.0.0.1:4747","pid":\#(pid)}"#.utf8)) }
    let gone = CommandResult(status: 1, out: Data(#"{"error":{"code":"unreachable","message":"why"}}"#.utf8))
    let bridge = ServiceBridge(
      node: "/node", cli: "/cli.js", tools: Tools(path: nil, isExecutable: { _ in false }, developerToolsWork: { false }), environment: [:], runner: Answers([proof(7), gone, proof(7), proof(8)]))
    // Never asks again by itself.
    let asleep = AsyncStream<Void>.makeStream()
    let service = ThisMac(bridge: bridge, connections: Connections(defaults: KeptInMemory()), watcher: processes) { _ in
      asleep.continuation.yield()
      try? await Task.sleep(for: .seconds(3600))
    }
    let back = AsyncStream<Void>.makeStream()
    service.isWaitedFor = { true }
    _ = try await service.prove()
    processes.end(7)
    var sleeps = asleep.stream.makeAsyncIterator()
    await sleeps.next()
    // The person starts it, and it ends once more.
    processes.running = [7, 8]
    _ = try await service.prove()
    service.changed = { if service.watch.allowed != nil { back.continuation.yield() } }
    processes.end(7)
    var backs = back.stream.makeAsyncIterator()
    await backs.next()
    #expect(service.watch.allowed == .thisMac(port: 4747))
  }

  @Test("leaves them when the command itself failed, which says nothing of the server") func other() async throws {
    #expect(try await allowed(after: "too_many") == .thisMac(port: 4747))
  }
}
