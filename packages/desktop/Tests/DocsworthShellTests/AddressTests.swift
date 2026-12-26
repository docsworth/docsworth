import Foundation
import Testing

@testable import DocsworthShell

// Where a page may go, and what counts as a team's address or an invite (R3, R10).

private let code = "AbCdEfGhIjKlMnOp01-_xy"

@Suite("an origin") struct OriginTests {
  @Test("is scheme, host and port, whatever else the address says", arguments: [
    ("http://127.0.0.1:4747/p/x?y#z", "http://127.0.0.1:4747"),
    ("HTTPS://Docs.Example.COM/", "https://docs.example.com"),
    ("https://docs.example.com:443/", "https://docs.example.com"),
    ("http://docs.example.com:443/", "http://docs.example.com:443"),
    ("https://a@docs.example.com:8443/", "https://docs.example.com:8443"),
    ("http://[::1]:4747/", "http://[::1]:4747"),
  ])
  func reads(url: String, origin: String) throws {
    let read = try #require(Origin(URL(string: url)!))
    #expect(read.description == origin)
    #expect(try JSONDecoder().decode(Origin.self, from: JSONEncoder().encode(read)) == read)
  }

  @Test("isn't anything without a host, or by another scheme", arguments: ["file:///etc/passwd", "javascript:alert(1)", "about:blank", "mailto:a@b.c", "http:///x", "ftp://a/", "blob:http://127.0.0.1:4747/1"])
  func refuses(url: String) { #expect(URL(string: url).flatMap(Origin.init) == nil) }

  // The same cases as the web app's own parser (packages/ui/test/link.test.ts).
  @Test("of an invite: https and only an address, with the code", arguments: [
    ("https://docs.example.com/#i=\(code)", "https://docs.example.com"),
    ("  https://kb.tail1234.ts.net:8443/#i=\(code)\n", "https://kb.tail1234.ts.net:8443"),
    ("https://docs.example.com#i=\(code)", "https://docs.example.com"),
  ])
  func invite(pasted: String, origin: String) throws {
    let invite = try #require(Invite(pasted))
    #expect(invite.origin.description == origin)
    #expect(invite.code == code)
    #expect(invite.url.absoluteString == "\(origin)/#i=\(code)")
  }

  @Test("isn't an invite's with http, a path or query, credentials, another fragment, or another code", arguments: [
    "http://docs.example.com/#i=\(code)", "http://127.0.0.1:4747/#i=\(code)", "https://docs.example.com/r/one/#i=\(code)",
    "https://docs.example.com/?x=1#i=\(code)", "https://user:pw@docs.example.com/#i=\(code)", "https://docs.example.com/#t=\(code)",
    "https://docs.example.com/#c=\(code)", "https://docs.example.com/#i=\(code.dropFirst())", "https://docs.example.com/#i=\(code)a",
    "https://docs.example.com/#i=\(code.dropFirst())=", "https://docs.example.com/#i=\(code)&x", "https://docs.example.com/#i=\(code)#",
    "https://docs.example.com/", code, "",
  ])
  func notInvite(pasted: String) { #expect(Invite(pasted) == nil) }
}

@Suite("where a page may go") struct NavigationPolicyTests {
  let mac = NavigationPolicy(origin: .thisMac(port: 4747), thisMac: true)
  let team = NavigationPolicy(origin: Origin(team: "https://docs.example.com")!, thisMac: false)
  let causes: [Navigation.Cause] = [.click, .reload, .backForward, .form, .other]

  private func url(_ s: String) -> URL { URL(string: s)! }

  @Test("This Mac's server proves itself before every full load, whatever asked for it")
  func provesFirst() {
    let page = url("http://127.0.0.1:4747/p/a#one")
    for cause in causes {
      for to in ["http://127.0.0.1:4747/", "http://127.0.0.1:4747/r/two/", "http://127.0.0.1:4747/p/a"] {
        #expect(mac.decide(Navigation(url(to), cause), from: page) == .proveFirst, "\(cause) \(to)")
        #expect(mac.decide(Navigation(url(to), cause), from: nil) == .proveFirst, "\(cause) \(to)")
      }
    }
    // The page on screen again, by the reload that a new sign-in code in its address asks for.
    #expect(mac.decide(Navigation(url("http://127.0.0.1:4747/p/a#c=\(code)"), .reload), from: url("http://127.0.0.1:4747/p/a#c=\(code)")) == .proveFirst)
  }

  @Test("a link within the page on screen loads nothing, so there's nothing to prove")
  func withinPage() {
    let page = url("http://127.0.0.1:4747/p/a?x=1#one")
    for cause in [Navigation.Cause.click, .other] {
      #expect(mac.decide(Navigation(url("http://127.0.0.1:4747/p/a?x=1#two"), cause), from: page) == .withinPage)
      // Another page, another query, no fragment (which loads the page again), or no page yet: each is a full load.
      for to in ["http://127.0.0.1:4747/p/b#two", "http://127.0.0.1:4747/p/a#two", "http://127.0.0.1:4747/p/a?x=1"] {
        #expect(mac.decide(Navigation(url(to), cause), from: page) == .proveFirst, "\(to)")
      }
      #expect(mac.decide(Navigation(url("http://127.0.0.1:4747/p/a?x=1#two"), cause), from: nil) == .proveFirst)
    }
    // The same address again: a link clicked twice moves within the page, and the app's own load of it loads it.
    #expect(mac.decide(Navigation(page, .click), from: page) == .withinPage)
    #expect(mac.decide(Navigation(page, .other), from: page) == .proveFirst)
    for cause in [Navigation.Cause.reload, .backForward, .form] {
      #expect(mac.decide(Navigation(url("http://127.0.0.1:4747/p/a?x=1#two"), cause), from: page) == .proveFirst, "\(cause)")
    }
  }

  @Test("a team's server has its certificate to prove itself")
  func teamLoads() {
    for cause in causes { #expect(team.decide(Navigation(url("https://docs.example.com/p/a"), cause), from: nil) == .load) }
  }

  /// Each is another server, however much it looks like the window's.
  static let elsewhere = [
    "http://127.0.0.1:4748/", "http://127.0.0.1/", "https://127.0.0.1:4747/", "http://localhost:4747/", "http://[::1]:4747/", "http://127.0.0.1.evil.example:4747/",
    "http://127.0.0.1:4747@evil.example/", "http://127.0.0.1%3A4747@evil.example/", "http://0.0.0.0:4747/", "http://2130706433:4747/", "https://docs.example.com.evil.example/",
    "http://docs.example.com/", "https://docs.example.com:8443/", "https://docs.example.com@evil.example/", "https://xdocs.example.com/", "https://docs.example.com./",
  ]

  @Test("anywhere else opens in the person's browser, and only from a click", arguments: elsewhere)
  func outside(to: String) {
    for policy in [mac, team] {
      for cause in causes {
        for newWindow in [false, true] {
          let decision = policy.decide(Navigation(url(to), cause, newWindow: newWindow), from: url("\(policy.origin)/p/a"))
          #expect(decision == (cause == .click ? .openInBrowser : .refuse), "\(cause)")
        }
      }
    }
    #expect(mac.decide(Navigation(url("mailto:a@example.com"), .click), from: nil) == .openInBrowser)
  }

  @Test("any other scheme goes nowhere, clicked or not", arguments: [
    "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "about:blank", "ftp://example.com/", "docsworth://x", "vscode://file/x", "x-apple.systempreferences:", "tel:1", "ssh://h/",
  ])
  func otherSchemes(to: String) {
    for policy in [mac, team] {
      for cause in causes {
        for newWindow in [false, true] { #expect(policy.decide(Navigation(url(to), cause, newWindow: newWindow), from: nil) == .refuse, "\(cause)") }
      }
    }
  }

  @Test("the same server under a sign-in, or in a frame, isn't loaded")
  func refusesDisguises() {
    for to in ["http://user@127.0.0.1:4747/", "http://user:pw@127.0.0.1:4747/", "http://:pw@127.0.0.1:4747/"] {
      for cause in causes { #expect(mac.decide(Navigation(url(to), cause), from: nil) == .refuse, "\(to) \(cause)") }
    }
    for to in ["http://127.0.0.1:4747/", "https://example.com/"] {
      #expect(mac.decide(Navigation(url(to), .click, mainFrame: false), from: nil) == .refuse)
    }
  }

  @Test("a clicked link to the same server in a window of its own opens in the app")
  func newWindow() {
    #expect(mac.decide(Navigation(url("http://127.0.0.1:4747/p/b"), .click, mainFrame: false, newWindow: true), from: nil) == .openWindow)
    #expect(mac.decide(Navigation(url("http://127.0.0.1:4747/p/b"), .other, newWindow: true), from: nil) == .refuse)
  }

  @Test("a file the page made is saved, and never shown")
  func downloads() {
    #expect(mac.decide(Navigation(url("blob:http://127.0.0.1:4747/3f1"), .click, download: true), from: nil) == .download)
    #expect(mac.decide(Navigation(url("blob:http://127.0.0.1:4747/3f1"), .click), from: nil) == .refuse)
    for to in ["blob:http://127.0.0.1:4748/3f1", "blob:null/3f1", "blob:https://evil.example/3f1"] {
      #expect(mac.decide(Navigation(url(to), .click, download: true), from: nil) == .refuse, "\(to)")
    }
  }
}
