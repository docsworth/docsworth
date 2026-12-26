import Foundation

/// Finds the two programs a folder may need, and the PATH the bundled CLI runs with. An app opened
/// from the Finder has no shell's PATH, so it also looks where Homebrew installs.
public struct Tools: Sendable {
  static let homebrew = ["/opt/homebrew/bin", "/usr/local/bin"]
  static let system = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]

  private let own: [String]
  private let isExecutable: @Sendable (String) -> Bool
  private let developerToolsWork: @Sendable () -> Bool

  /// `developerToolsWork`: whether `xcode-select -p` succeeds, which never opens Apple's installer.
  public init(path: String?, isExecutable: @escaping @Sendable (String) -> Bool, developerToolsWork: @escaping @Sendable () -> Bool) {
    own = (path ?? "").split(separator: ":").map(String.init).filter { $0.hasPrefix("/") }
    self.isExecutable = isExecutable
    self.developerToolsWork = developerToolsWork
  }

  /// This Mac's own.
  public static func live(path: String?) -> Tools {
    Tools(path: path, isExecutable: { FileManager.default.isExecutableFile(atPath: $0) }) {
      let ask = Process()
      ask.executableURL = URL(filePath: "/usr/bin/xcode-select")
      ask.arguments = ["-p"]
      ask.standardOutput = FileHandle.nullDevice
      ask.standardError = FileHandle.nullDevice
      guard (try? ask.run()) != nil else { return false }
      ask.waitUntilExit()
      return ask.terminationStatus == 0
    }
  }

  /// The folder of the `git` found first, then Homebrew's: macOS's own may be only the stub that offers to install the developer tools.
  public var path: String {
    let first = gitNotApples.map { [String($0.dropLast("/git".count))] } ?? []
    return unique(first + Self.homebrew + own + Self.system).joined(separator: ":")
  }

  public var gh: String? { find("gh") }

  /// A git that works. `/usr/bin/git` counts only with the developer tools: without them, running it opens Apple's installer.
  public var git: String? {
    gitNotApples ?? (isExecutable("/usr/bin/git") && developerToolsWork() ? "/usr/bin/git" : nil)
  }
  private var gitNotApples: String? { find("git") { $0 != "/usr/bin/git" } }

  private func find(_ name: String, where counts: (String) -> Bool = { _ in true }) -> String? {
    unique(own + Self.homebrew + Self.system).map { "\($0)/\(name)" }.first { counts($0) && isExecutable($0) }
  }

  private func unique(_ dirs: [String]) -> [String] {
    var seen = Set<String>()
    return dirs.filter { seen.insert($0).inserted }
  }
}
