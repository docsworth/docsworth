import Foundation

/// Whether the app is somewhere it will stay. macOS runs an app just downloaded from a temporary
/// read-only path, and a login service that recorded that would break.
public enum Place {
  public static func isLasting(_ bundle: URL, home: URL = FileManager.default.homeDirectoryForCurrentUser) -> Bool {
    let real = { (url: URL) in url.resolvingSymlinksInPath().standardizedFileURL.pathComponents }
    let app = real(bundle)
    return [URL(filePath: "/Applications"), home.appending(path: "Applications")].contains { folder in
      let parts = real(folder)
      return app.count > parts.count && Array(app.prefix(parts.count)) == parts
    }
  }
}
