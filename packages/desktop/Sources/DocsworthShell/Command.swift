import Foundation

/// A program to run: its path and its arguments, one by one. Never a shell.
public struct Command: Sendable, Equatable {
  public var executable: String
  public var arguments: [String]
  public var environment: [String: String]
  public var timeout: Duration

  public init(executable: String, arguments: [String], environment: [String: String], timeout: Duration) {
    self.executable = executable
    self.arguments = arguments
    self.environment = environment
    self.timeout = timeout
  }
}

public struct CommandResult: Sendable {
  /// nil when it was stopped for taking too long.
  public var status: Int32?
  public var out: Data
  public var err: Data

  public init(status: Int32?, out: Data = Data(), err: Data = Data()) {
    self.status = status
    self.out = out
    self.err = err
  }
}

public protocol CommandRunning: Sendable {
  func run(_ command: Command) async throws -> CommandResult
}

public struct ProcessRunner: CommandRunning {
  public init() {}

  public func run(_ command: Command) async throws -> CommandResult {
    let process = Process()
    process.executableURL = URL(filePath: command.executable)
    process.arguments = command.arguments
    process.environment = command.environment
    process.currentDirectoryURL = URL(filePath: "/")
    process.standardInput = FileHandle.nullDevice
    let (out, err) = (Collector(), Collector())
    process.standardOutput = out.pipe
    process.standardError = err.pipe

    let ended = AsyncStream<Int32>.makeStream()
    process.terminationHandler = { ended.continuation.yield($0.terminationStatus); ended.continuation.finish() }
    try process.run()
    out.start()
    err.start()

    // Asked to end, then made to, when it takes too long.
    let pid = process.processIdentifier
    let late = Task {
      try await Task.sleep(for: command.timeout)
      kill(pid, SIGTERM)
      try await Task.sleep(for: .seconds(2))
      kill(pid, SIGKILL)
    }
    // In a task of its own, since a cancelled one would stop waiting with the program still running.
    let status = await Task { await ended.stream.first { _ in true } ?? 0 }.value
    late.cancel()
    let stopped = process.terminationReason == .uncaughtSignal
    return CommandResult(status: stopped ? nil : status, out: await out.finish(), err: await err.finish())
  }

  /// Reads a pipe as it fills, so a program that writes a lot never waits for a reader.
  private final class Collector: @unchecked Sendable {
    let pipe = Pipe()
    private let lock = NSLock()
    private var data = Data()
    private let done = DispatchGroup()

    func start() {
      done.enter()
      DispatchQueue.global().async { [self] in
        // read(2), which gives what's there: FileHandle's own waits for as much as it's asked for.
        var buffer = [UInt8](repeating: 0, count: 65536)
        while true {
          let n = read(pipe.fileHandleForReading.fileDescriptor, &buffer, buffer.count)
          if n > 0 { lock.withLock { data.append(contentsOf: buffer[..<n]) } } else if n == 0 || errno != EINTR { break }
        }
        done.leave()
      }
    }

    /// What it wrote. Its own children may still hold the pipe: it doesn't wait for them past a second.
    func finish() async -> Data {
      await withCheckedContinuation { next in
        DispatchQueue.global().async { [self] in
          _ = done.wait(timeout: .now() + 1)
          next.resume()
        }
      }
      return lock.withLock { data }
    }
  }
}
