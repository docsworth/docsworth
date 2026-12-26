import Foundation
import TestSupport
import Testing

@testable import DocsworthShell

// When a page gets a sign-in code (R24): once per load, one at a time, and never after a Disconnect.

extension SignIn {
  fileprivate func asks(_ load: Load, _ state: PageState, at port: Int = 4747) -> Bool { page(load, at: port, says: state, canReach: true) }
}

@MainActor @Suite("a sign-in code") final class SignInTests {
  let defaults = KeptInMemory()
  var clock = ContinuousClock.now
  lazy var connections = Connections(defaults: defaults)
  lazy var signIn = SignIn(connections: connections, now: { [unowned self] in clock })

  @Test("is for a page with no token, or whose token or code was refused, once per load") func once() {
    for state in [PageState.noToken, .refused, .expired] {
      let load = SignIn.Load()
      #expect(signIn.asks(load, state))
      #expect(!signIn.asks(load, .connecting))
      #expect(!signIn.asks(load, .expired))
      clock += .seconds(61)
      #expect(!signIn.asks(load, state)) // this load had its one
    }
    for state in [PageState.connecting, .connected, .unrevoked, .disconnected] {
      #expect(!signIn.asks(SignIn.Load(), state), "\(state)")
    }
  }

  @Test("isn't for a page that can't reach the service, until it can") func cutOff() {
    let load = SignIn.Load()
    #expect(!signIn.page(load, at: 4747, says: .noToken, canReach: false))
    #expect(signIn.asks(load, .noToken))
  }

  @Test("goes to one page at a time: the next waits until that page is connected, gone, or the code is too old") func oneAtATime() {
    let loads = (0..<4).map { _ in SignIn.Load() }
    #expect(signIn.asks(loads[0], .noToken))
    for load in loads.dropFirst() { #expect(!signIn.asks(load, .noToken)) }
    // Another page's word doesn't end the first one's turn.
    #expect(!signIn.asks(SignIn.Load(), .connected))
    #expect(!signIn.asks(loads[1], .noToken))
    #expect(!signIn.asks(loads[0], .connected))
    #expect(signIn.asks(loads[1], .noToken))
    #expect(!signIn.asks(loads[2], .noToken))
    signIn.forget(loads[1])
    #expect(signIn.asks(loads[2], .noToken))
    clock += .seconds(59)
    #expect(!signIn.asks(loads[3], .noToken))
    clock += .seconds(1)
    #expect(signIn.asks(loads[3], .noToken))
  }

  @Test("goes with the page as it loads itself again to use it, and isn't replaced when it's refused") func carried() {
    let (page, again, other) = (SignIn.Load(), SignIn.Load(), SignIn.Load())
    #expect(signIn.asks(page, .noToken))
    #expect(signIn.given(page))
    signIn.replaced(page, by: again)
    #expect(!signIn.asks(again, .connecting))
    #expect(!signIn.asks(other, .noToken)) // its code is still out
    #expect(!signIn.asks(again, .refused))
    clock += .seconds(61)
    #expect(!signIn.asks(again, .refused))
    #expect(signIn.asks(other, .noToken))
  }

  @Test("is never asked for after a Disconnect, in any page or after a restart, until the person connects it") func staysDisconnected() {
    let (one, two) = (SignIn.Load(), SignIn.Load())
    #expect(!signIn.asks(one, .connected))
    #expect(!signIn.asks(two, .connected))
    #expect(!signIn.page(one, at: 4747, says: .disconnected, canReach: false)) // cut off, as when the service has moved
    #expect(connections.disconnected)
    // The other page hasn't heard yet: its word doesn't end the Disconnect.
    #expect(!signIn.asks(two, .connected))
    #expect(connections.disconnected)
    // A new port, or cleared storage, loses the page's own mark: the page says it has none.
    #expect(!signIn.asks(SignIn.Load(), .noToken))
    let restarted = Connections(defaults: defaults)
    let after = SignIn(connections: restarted)
    let page = SignIn.Load()
    #expect(!after.asks(page, .noToken))
    #expect(!after.asks(page, .refused))
    // The web app's own Connect, clicked on that page.
    #expect(!after.asks(page, .connected))
    #expect(!restarted.disconnected)
    #expect(after.asks(SignIn.Load(), .noToken))
  }

  @Test("goes with the service that gave it, and the page gets another, unless it had connected") func ended() {
    let (page, connected) = (SignIn.Load(), SignIn.Load())
    #expect(signIn.asks(page, .noToken))
    signIn.serviceEnded(for: connected)
    #expect(!signIn.asks(page, .noToken))
    signIn.serviceEnded(for: page)
    #expect(signIn.asks(page, .expired))
    #expect(!signIn.asks(page, .connected))
    signIn.serviceEnded(for: page)
    #expect(!signIn.asks(page, .refused))
  }

  @Test("that went with the service isn't what the next load uses, nor is one that hadn't come: that load gets its own") func notUsed() {
    var page = SignIn.Load()
    for lost in [{ [signIn] in #expect(signIn.given(page)); signIn.serviceEnded(for: page) }, {}] {
      #expect(signIn.asks(page, .noToken))
      lost()
      let next = SignIn.Load()
      signIn.replaced(page, by: next)
      page = next
    }
    #expect(signIn.asks(page, .noToken))
  }

  @Test("isn't used when someone has disconnected it meanwhile, or it came too late") func tooLate() {
    let (page, other) = (SignIn.Load(), SignIn.Load())
    #expect(signIn.asks(page, .noToken))
    #expect(signIn.given(page) && !signIn.given(other))
    #expect(!signIn.asks(other, .disconnected))
    #expect(!signIn.given(page))
    #expect(!signIn.asks(other, .connected))
    #expect(!connections.disconnected && signIn.given(page))
    signIn.serviceEnded(for: page)
    #expect(!signIn.given(page))
  }

  @Test("isn't asked for because a page connected again with a token from before the Disconnect") func oldToken() {
    let (one, two) = (SignIn.Load(), SignIn.Load())
    #expect(!signIn.asks(one, .disconnected))
    #expect(!signIn.asks(two, .connecting))
    #expect(!signIn.asks(two, .connected))
    #expect(connections.disconnected)
  }

  @Test("can be asked for again once the person has connected, though the page loaded itself again to do so") func connectedByALink() {
    let (page, again, old) = (SignIn.Load(), SignIn.Load(), SignIn.Load())
    #expect(!signIn.asks(page, .disconnected))
    signIn.replaced(old, by: SignIn.Load())
    signIn.replaced(page, by: again)
    #expect(!signIn.asks(again, .connecting))
    #expect(!signIn.asks(again, .connected))
    #expect(!connections.disconnected)
  }

  @Test("follows one Disconnect, however long pages that are cut off go on saying so") func onceOnly() {
    let (cutOff, hidden, there) = (SignIn.Load(), SignIn.Load(), SignIn.Load())
    let mac = { [connections] in connections.connection(to: .thisMac(port: $0)) }
    let (kept, forgotten) = (mac(4747), mac(4748))
    #expect(!signIn.asks(cutOff, .disconnected))
    #expect(connections.all == [kept] && connections.storesToDelete == [forgotten.id])
    // The person connects it at its new port, and the old page is still open.
    let new = mac(4748)
    #expect(!signIn.asks(there, .noToken, at: 4748))
    #expect(!signIn.asks(there, .connected, at: 4748))
    #expect(!signIn.asks(cutOff, .disconnected))
    // Nor does one that was hidden until now, and may not have heard of it yet.
    #expect(!signIn.page(hidden, at: 4747, says: .connected, canReach: false))
    #expect(!signIn.asks(hidden, .disconnected))
    #expect(!connections.disconnected && connections.all == [kept, new])
    // Connected again there, a Disconnect is another.
    #expect(!signIn.asks(cutOff, .connected))
    #expect(!signIn.asks(cutOff, .disconnected))
    #expect(connections.disconnected && connections.all == [kept])
  }
}
