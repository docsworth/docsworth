import Foundation

/// A server's address as a browser compares it: scheme, host and port, and nothing else.
public struct Origin: Hashable, Sendable, CustomStringConvertible {
  public let scheme: String
  public let host: String
  public let port: Int

  static let standardPorts = ["http": 80, "https": 443]

  /// An http or https URL's origin; nil for any other scheme, or with no host.
  public init?(_ url: URL) {
    guard let scheme = url.scheme?.lowercased(), let standard = Self.standardPorts[scheme],
      let host = url.host(percentEncoded: true)?.lowercased(), !host.isEmpty
    else { return nil }
    self.scheme = scheme
    self.host = host
    self.port = url.port ?? standard
  }

  /// The service on this Mac: always by this address, never `localhost`, which the page's token isn't kept for.
  public static func thisMac(port: Int) -> Origin { Origin(URL(string: "http://127.0.0.1:\(port)")!)! }

  /// A team's server from what a person typed: https, and only an address, with no sign-in, path or query.
  public init?(team text: String) {
    guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)), url.scheme?.lowercased() == "https",
      !url.hasCredentials, ["", "/"].contains(url.path(percentEncoded: true)), url.query(percentEncoded: true) == nil,
      url.fragment(percentEncoded: true) == nil
    else { return nil }
    self.init(url)
  }

  public var description: String {
    let host = host.contains(":") ? "[\(host)]" : host
    return port == Self.standardPorts[scheme] ? "\(scheme)://\(host)" : "\(scheme)://\(host):\(port)"
  }

  /// The address of `path` here. The path is this app's own, never a page's.
  public func url(_ path: String = "/") -> URL { URL(string: description + path)! }
}

extension Origin: Codable {
  public init(from decoder: Decoder) throws {
    let text = try decoder.singleValueContainer().decode(String.self)
    guard let origin = URL(string: text).flatMap(Origin.init) else {
      throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "not an origin"))
    }
    self = origin
  }

  public func encode(to encoder: Encoder) throws {
    var value = encoder.singleValueContainer()
    try value.encode(description)
  }
}

extension URL {
  var hasCredentials: Bool { user(percentEncoded: true) != nil || password(percentEncoded: true) != nil }
}

/// An invite link, as `docsworth service invite` prints it: `https://<team's address>/#i=<code>`. The app
/// opens it and the web app does the rest, so the code is used only when the person clicks Connect there.
public struct Invite: Hashable, Sendable {
  public let origin: Origin
  public let code: String

  public init?(_ pasted: String) {
    let parts = pasted.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
    guard parts.count == 2, let origin = Origin(team: String(parts[0])), let code = parts[1].wholeMatch(of: /i=([A-Za-z0-9_-]{22})/)?.1 else { return nil }
    self.origin = origin
    self.code = String(code)
  }

  public var url: URL { origin.url("/#i=\(code)") }
}
