import Foundation

/// Where a page may go (R8, R10): what WebKit asks before every load, answered by the address, the
/// server the window is on, and what caused it.
public struct Navigation: Sendable {
  public enum Cause: Sendable {
    /// A link that was pressed. WebKit doesn't say by whom, and a script can press one as VoiceOver does.
    /// A server's page may then send the browser somewhere without a click, as it could from the browser itself.
    /// Where its server redirects a pressed link is asked about as that link too.
    case click
    case reload
    case backForward
    case form
    /// Anything else: the app's own load, a script, or where either is redirected.
    case other
  }

  public var url: URL
  public var cause: Cause
  /// false for a frame inside the page, which the web app has none of.
  public var mainFrame = true
  /// The link asks for a window of its own.
  public var newWindow = false
  /// The link saves a file, as an attachment's does.
  public var download = false

  public init(_ url: URL, _ cause: Cause, mainFrame: Bool = true, newWindow: Bool = false, download: Bool = false) {
    self.url = url
    self.cause = cause
    self.mainFrame = mainFrame
    self.newWindow = newWindow
    self.download = download
  }
}

public enum Decision: Equatable, Sendable {
  /// A move within the page on screen: nothing is loaded, and nothing is lost.
  case withinPage
  case load
  /// Load it once This Mac's server has proved itself.
  case proveFirst
  case openWindow
  case openInBrowser
  case download
  case refuse
}

public struct NavigationPolicy: Sendable {
  /// The window's server: This Mac's at its current port, or a team's.
  public var origin: Origin
  public var thisMac: Bool

  public init(origin: Origin, thisMac: Bool) {
    self.origin = origin
    self.thisMac = thisMac
  }

  /// `page`: what the window shows now, if anything, and nothing while it loads.
  public func decide(_ to: Navigation, from page: URL?) -> Decision {
    guard to.mainFrame || to.newWindow else { return .refuse }
    if to.url.scheme?.lowercased() == "blob" { return to.download && isOwnBlob(to.url) ? .download : .refuse }
    if Origin(to.url) == origin {
      // Another name for the same server could carry someone else's sign-in.
      if to.url.hasCredentials { return .refuse }
      if to.newWindow { return to.cause == .click ? .openWindow : .refuse }
      return isWithinPage(to, page) ? .withinPage : thisMac ? .proveFirst : .load
    }
    guard to.cause == .click, let scheme = to.url.scheme?.lowercased() else { return .refuse }
    return ["http", "https", "mailto"].contains(scheme) ? .openInBrowser : .refuse
  }

  /// A link to a part of the page on screen, which loads nothing. (WebKit goes back within a page without asking.)
  private func isWithinPage(_ to: Navigation, _ page: URL?) -> Bool {
    // The same address again is a load of its own, but for a link clicked twice.
    guard to.cause == .click || (to.cause == .other && to.url != page), let page, to.url.fragment(percentEncoded: true) != nil else { return false }
    return withoutFragment(to.url) == withoutFragment(page)
  }

  private func withoutFragment(_ url: URL) -> Substring { url.absoluteString.prefix { $0 != "#" } }

  /// A file the page itself made: `blob:<its origin>/<id>`.
  private func isOwnBlob(_ url: URL) -> Bool {
    URL(string: String(url.absoluteString.dropFirst("blob:".count))).flatMap(Origin.init) == origin
  }
}
