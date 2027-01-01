import AppKit
import WebKit

@testable import DocsworthShell

/// R2, R8, R23, R24: the running service, opened without a question and connected; then the app
/// opened again, five times.
@MainActor func opensThisMac(_ t: Harness) async throws {
  await t.shell.start()
  let first = try need(t.shell.windows.first)
  try await t.connected(first)
  // To open it, for its sign-in code, and for the load that uses the code. Each runs the CLI.
  try t.equal(t.cli.count("prove"), 3)
  try await t.shows(first, "All pages")
  var took: [Duration] = []
  // From the proof to the page's first bytes, in which a program that took the port then would be sent the load.
  var held: [Duration] = []
  for _ in 0..<5 {
    t.launch()
    let start = ContinuousClock.now
    await t.shell.start()
    let window = try need(t.shell.windows.first)
    while !window.hasPage, ContinuousClock.now - start < .seconds(20) { await t.pause(.milliseconds(2)) }
    held.append(ContinuousClock.now - (try need(t.cli.provedAt)))
    try await t.until("the page list") { (try? await t.js(window, "document.querySelectorAll('nav a[href*=\"/p/\"], nav button').length")) as? Int ?? 0 > 2 }
    took.append(ContinuousClock.now - start)
  }
  let shown = { (times: [Duration]) in times.map { "\(Int($0 / .milliseconds(1))) ms" }.joined(separator: ", ") }
  print("opened in \(shown(took)); from proof to page \(shown(held))")
  // Every one, on a quiet Mac: a busy one is slow at everything.
  try t.expect(took.min()! < .seconds(3), "took \(took)")
}

/// R24: five windows at once on an empty store all connect. One code is out at a time: a second asked for too
/// soon would have the server refuse the first page's.
@MainActor func fiveWindows(_ t: Harness) async throws {
  let windows = (0..<5).map { _ in t.shell.open(.thisMac) }
  // What /connect answers each page, kept in its tab. One that's refused shows nowhere else: once any
  // window is connected, the others follow it.
  let note = """
    (() => { const real = window.fetch;
      window.fetch = async (...asked) => { const got = await real(...asked);
        if (String(asked[0]).endsWith("/connect")) sessionStorage.answers = (sessionStorage.answers ?? "") + got.status + " ";
        return got } })()
    """
  for window in windows {
    try await t.until("its page is made", .seconds(60)) { window.webView != nil }
    window.webView!.configuration.userContentController.addUserScript(WKUserScript(source: note, injectionTime: .atDocumentStart, forMainFrameOnly: true))
  }
  for window in windows { try await t.connected(window, .seconds(60)) }
  try t.expect(t.cli.codes <= 5, "\(t.cli.codes) codes for five windows")
  var answers: [Substring] = []
  for window in windows { answers += (try await t.js(window, "sessionStorage.answers ?? ''") as? String ?? "").split(separator: " ") }
  try t.expect(!answers.isEmpty && answers.allSatisfy { $0 == "200" }, "/connect answered \(answers)")
}

/// R24: after Disconnect nothing connects by itself: another open window, a reload, a new window, the app
/// started again. The person connecting it does.
@MainActor func disconnectStays(_ t: Harness) async throws {
  // Disconnected while a code is on its way: it isn't used.
  let connections = t.shell.connections
  t.cli.answered = { result in
    if (try? JSONDecoder().decode(Proof.self, from: result.out))?.code != nil { DispatchQueue.main.sync { MainActor.assumeIsolated { connections.disconnected = true } } }
  }
  let early = t.shell.open(.thisMac)
  try await t.until("a code for it", .seconds(60)) { connections.disconnected && !t.cli.isBusy }
  await t.pause(.seconds(1))
  // To use it, the page would load again, which takes another proof.
  try t.expect(t.cli.count("prove") == 2 && !t.cli.isBusy, "the page loads again")
  try t.equal(early.state, .noToken)
  t.cli.answered = nil
  early.closeNow()
  connections.disconnected = false

  let (one, two) = (t.shell.open(.thisMac, "/r/acme/settings"), t.shell.open(.thisMac))
  try await t.connected(one)
  try await t.connected(two)
  let codes = t.cli.codes
  try await t.click(one, "Disconnect this browser")
  for window in [one, two] { try await t.until("disconnected") { window.state == .disconnected } }
  one.reloadPage(nil)
  let three = t.shell.open(.thisMac)
  func stays(_ windows: [WebWindow], line: UInt = #line) async throws {
    for window in windows { try await t.until("disconnected again", line: line) { window.state == .disconnected } }
    for _ in 0..<30 {
      await t.pause(.milliseconds(100))
      for window in windows { try t.expect(window.state != .connected, "it connected by itself", line: line) }
    }
  }
  try await stays([one, two, three])
  t.launch()
  let after = t.shell.open(.thisMac)
  try await stays([after])
  try t.equal(t.cli.codes, codes)

  // A link the person opens in it, as the web app's own Connect would give it a token.
  let proof = try JSONDecoder().decode(Proof.self, from: Data(try need(try await t.fixture("cli/prove --json --code") as? String).utf8))
  try await t.js(after, "location.hash = '#c=\(try need(proof.code))'")
  try await t.connected(after)
  try t.expect(!t.shell.connections.disconnected, "it's still remembered as disconnected")
  try await t.connected(t.shell.open(.thisMac))
}

/// R9, R24: the service moves to another port. The page stays, cut off, and offers to open at the new
/// one; what was kept at the old port is gone once the person disconnects.
@MainActor func movesPort(_ t: Harness) async throws {
  let ports = (Int(t.environment["E2E_PORT"]!)!, Int(t.environment["E2E_PORT2"]!)!)
  let old = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod")
  try await t.connected(old)
  try await t.fixture("cli/install --no-open --port \(ports.1)")
  try await t.until("the page is told") { old.bar == .moved(to: .thisMac(port: ports.1)) }
  // Nothing the page asks for reaches what listens on the old port now.
  try await t.fixture("impostor-start")
  try t.equal(try await call(t, old), "cut off")
  await t.pause(.milliseconds(500))
  try t.equal(try await t.fixture("impostor-seen") as? [String], [])
  try await t.fixture("impostor-stop")
  try t.equal(old.webView?.url?.port, ports.0)
  // Nor by loading it again: it's told the same, and isn't asked to give up its edits for that.
  try await t.js(old, "window.edits = (e) => e.preventDefault(); addEventListener('beforeunload', window.edits); 0")
  let proofs = t.cli.count("prove")
  old.reloadPage(nil)
  try await t.until("the service is asked", .seconds(60)) { t.cli.count("prove") > proofs }
  await t.pause(.seconds(1))
  try t.equal(old.bar, .moved(to: .thisMac(port: ports.1)))
  try t.expect(old.window?.attachedSheet == nil, "it asked about edits for a load that can't be")
  try await t.js(old, "removeEventListener('beforeunload', window.edits); 0")
  old.act(.openAtNewPort)
  try await t.until("the old window is gone") { t.shell.windows.count == 1 && t.shell.windows[0] !== old }
  let new = t.shell.windows[0]
  try await t.connected(new)
  try t.equal(new.path, "/r/acme/p/rb-deploy-prod")
  try t.equal(new.webView?.url?.port, ports.1)

  try t.equal(t.shell.connections.all.count, 2)
  try await t.js(new, "location.assign('/r/acme/settings')")
  try await t.click(new, "Disconnect this browser")
  try await t.until("the old port's data is gone") { t.shell.connections.all.map(\.server) == [.thisMac(port: ports.1)] && t.shell.connections.storesToDelete.isEmpty }
  new.closeNow()
  try await t.fixture("cli/install --no-open --port \(ports.0)")
  let back = t.shell.open(.thisMac)
  try await t.until("no token is found there") { back.state == .noToken }
  await t.pause(.seconds(3))
  try t.equal(back.state, .noToken)
}

/// R9, R24: disconnected on a page the service has moved away from, which the app has cut off. That stays
/// disconnected at the new port too.
@MainActor func disconnectCutOff(_ t: Harness) async throws {
  let port = Int(t.environment["E2E_PORT2"]!)!
  let old = t.shell.open(.thisMac, "/r/acme/settings")
  try await t.connected(old)
  try await t.shows(old, "Disconnect this browser")
  try await t.fixture("cli/install --no-open --port \(port)")
  try await t.until("the page is told") { old.bar == .moved(to: .thisMac(port: port)) }
  let there = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod")
  try await t.connected(there)
  let kept = there.connection
  try await t.click(old, "Disconnect this browser")
  try await t.until("disconnected") { old.state == .disconnected }
  let codes = t.cli.codes
  // The window at the new port loses its token too, and starts over once, in a store that lasts.
  try await t.until("no token is left there") { there.state == .noToken && there.connection != kept }
  let (load, connection) = (there.load, there.connection)
  old.act(.openAtNewPort)
  try await t.until("the old window is gone") { t.shell.windows.count == 2 && !t.shell.windows.contains { $0 === old } }
  let new = t.shell.windows[1]
  try await t.until("no token is found there") { new.state == .noToken }
  await t.pause(.seconds(3))
  try t.equal([there.state, new.state], [.noToken, .noToken])
  try t.expect(there.load == load && there.connection == connection && new.connection == connection, "it started over again")
  try t.expect(t.shell.connections.all.contains(try need(connection)), "its store is to be deleted")
  try t.equal(t.cli.codes, codes)
}

/// What a call of the page's own gets: its status, or that it's cut off.
@MainActor private func call(_ t: Harness, _ window: WebWindow, line: UInt = #line) async throws -> String {
  try await t.js(window, "window.got = null; fetch('/mode').then((r) => (window.got = String(r.status)), () => (window.got = 'cut off')); 0", line: line)
  try await t.until("the page's call to end", line: line) { try await t.js(window, "window.got") != nil }
  return try need(try await t.js(window, "window.got") as? String)
}

/// R9: the service's process is killed under a page, then the service is stopped. The page is cut off at
/// once, stays as it is, and works again when the service does.
@MainActor func serviceEnds(_ t: Harness) async throws {
  let window = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod")
  try await t.connected(window)
  // Or macOS would slow the app once it's hidden, and it would cut the page off late.
  try t.expect(window.atFullSpeed != nil, "macOS may slow the app")
  try await t.js(window, "window.mine = 1")
  var told: [String] = []
  t.shell.thisMac.changed = { [shell = t.shell!] in
    shell.windows.forEach { $0.serviceChanged() }
    if let bar = window.bar { told.append(bar.title) }
  }
  try await t.fixture("kill")
  try await t.until("the page is cut off") { !told.isEmpty }
  try await t.until("the page is let back", .seconds(60)) { window.bar == nil && t.shell.thisMac.watch.allowed != nil }
  try t.equal(try await t.js(window, "window.mine") as? Int, 1)
  try t.equal(try await call(t, window), "200")

  try await t.fixture("bootout")
  try await t.until("it offers to start the service") { window.bar?.actions == [.start] }
  try t.barsFill(window, 1)
  try t.choose("Find\u{2026}")
  try t.barsFill(window, 2)
  window.act(.start)
  try await t.until("the page is let back", .seconds(60)) { window.bar == nil && t.shell.thisMac.watch.allowed != nil }
  try t.equal(try await t.js(window, "window.mine") as? Int, 1)
  try t.equal(try await call(t, window), "200")

  // Back by the time the app has asked why it went: nothing's said of that over a page that works.
  t.cli.held = "status"
  try await t.fixture("bootout")
  try await t.until("the page is cut off") { t.shell.thisMac.watch.allowed == nil }
  let (proofs, before) = (t.cli.count("prove"), window.load)
  window.reloadPage(nil)
  // The reload's own is among these: the others are asked for one after another.
  try await t.until("the reload finds it gone", .seconds(60)) { t.cli.count("prove") >= proofs + 4 }
  try await t.shell.thisMac.change { bridge throws(ServiceProblem) in try await bridge.start() }
  try await t.until("the page is back", .seconds(60)) { window.load != before && window.state == .connected && window.bar == nil }
  t.cli.held = nil
  try await t.until("the app knows why", .seconds(60)) { !t.cli.isBusy }
  await t.pause(.milliseconds(300))
  try t.expect(window.bar == nil, "a page that works says: \(window.bar?.title ?? "")")

  // WebKit's word that a page began can come after its server ended: the page may be half there, so it's loaded again.
  try await t.js(window, "window.mine = 1")
  try await t.fixture("bootout")
  try await t.until("it offers to start the service") { window.bar?.actions == [.start] }
  window.webView(try need(window.webView), didCommit: nil)
  try t.expect(window.bar != nil, "nothing says that the page is cut off")
  try await t.until("it offers to start the service again") { window.bar?.actions == [.start] }
  window.act(.start)
  try await t.until("it's loaded again", .seconds(60)) { if window.bar != nil || t.shell.thisMac.watch.allowed == nil { false } else { try await t.js(window, "window.mine === undefined") as? Bool == true } }
  try await t.connected(window)
  window.closeNow()
  try t.expect(window.atFullSpeed == nil, "macOS may never slow the app, with no page to cut off")
}

/// R9: the service is killed and restarted under a page that keeps calling, ten times, while a thief tries the
/// port every millisecond. macOS holds it, so it never gets it. With a unit from before macOS did, it does,
/// and no call that the page made later than 100 ms after reaches it. When it was made, and not when it was
/// read: on a busy Mac the thief can be kept from reading one for half a second, long after the page was cut off.
@MainActor func portRace(_ t: Harness) async throws {
  let held = t.environment["E2E_UNIT"] == "held"
  try await t.fixture(held ? "quick-unit" : "old-unit")
  let window = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod")
  try await t.connected(window)
  // A call every 8 ms or so, answered or refused. With no pause between them WebKit took three cores, at a
  // higher priority than what a CI runner starts itself: on a Mac with three, the restart below got no turn for a minute.
  // Not at the same moments: a page that's cut off is refused all its calls at once, and would make the next together.
  try await t.js(window, "window.called = 0; { const f = () => (window.called++, fetch('/mode', { headers: { authorization: 'Bearer the-page', made: Date.now() } }).catch(() => 0).then(() => setTimeout(f, 30 + 40 * Math.random()))); for (let i = 0; i < 6; i++) f() }; 0")
  try await t.fixture("thief-start")
  for round in 0..<10 {
    let before = t.shell.thisMac.watch.allowed
    try t.expect(before != nil, "round \(round) began cut off")
    if held, round % 2 == 1 { try await t.fixture("cli/restart") } else { try await t.fixture("kill") }
    // Until the page has worked again for a moment, which it only does through the service.
    try await t.until("round \(round): the page is let back", .seconds(60)) { t.shell.thisMac.watch.allowed != nil && window.bar == nil }
    await t.pause(.milliseconds(300))
    try await t.until("round \(round): it stays", .seconds(60)) { t.shell.thisMac.watch.allowed != nil }
  }
  struct Report: Decodable {
    var taken: Int
    var tries: Int
    /// The page's calls that reached it, in milliseconds after it took the port. Those that were on their way then were made before.
    var calls: [Call]
    struct Call: Decodable {
      var made: Double
      var read: Double
    }
  }
  let report = try JSONDecoder().decode(Report.self, from: JSONSerialization.data(withJSONObject: try await t.fixture("thief-report")))
  let called = try await t.js(window, "window.called") as? Int ?? 0
  print("\(t.environment["E2E_UNIT"]!): \(report.tries) tries, port taken \(report.taken) times, \(report.calls.count) of the page's \(called) calls reached it, the last made after \(report.calls.map(\.made).max() ?? 0) ms and read after \(report.calls.map(\.read).max() ?? 0) ms")
  try t.expect(report.tries > 500, "it hardly tried: \(report.tries)")
  // The page it began with is still there and calling, or none reaching it would show nothing. (450 on a fast Mac, thousands on a slow one.)
  try t.expect(called > 100, "the page hardly called: \(called)")
  if held { return try t.equal(report.taken, 0) }
  try t.expect(report.taken > 0, "it never got the port, so this shows nothing")
  try t.expect(report.calls.allSatisfy { $0.made <= 100 }, "the page still made calls that reached it after \(report.calls.map(\.made).max()!) ms")
}

/// R8: another program has the port. It's asked to prove itself and gets nothing else: not a page load, not
/// a reload, not a call from a page left open. Then the same page, once the service is back.
@MainActor func impostor(_ t: Harness) async throws {
  func seen(line: UInt = #line) async throws {
    let requests = try need(try await t.fixture("impostor-seen") as? [String])
    try t.expect(!requests.isEmpty, "it was never asked to prove itself", line: line)
    try t.expect(requests.allSatisfy { $0 == "POST /pair/prove, no authorization" }, "it got \(requests)", line: line)
  }
  try await t.fixture("old-unit")
  let open = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod")
  try await t.connected(open)
  try await t.fixture("bootout")
  try await t.until("the page is cut off") { open.bar != nil }
  try await t.js(open, "setInterval(() => fetch('/repos', { headers: { authorization: 'Bearer secret' } }).catch(() => 0), 5); 0")
  try await t.fixture("impostor-start")

  let new = t.shell.open(.thisMac)
  try await t.until("it says who has the port") { (new.notice ?? nil)?.title.hasPrefix("Another program has port") == true }
  open.reloadPage(nil)
  try await t.until("the open page says so too") { open.bar?.title.hasPrefix("Another program has port") == true }
  try await t.js(open, "location.assign('/r/acme/'); 0")
  await t.pause(.seconds(2))
  try await seen()
  try t.equal(open.path, "/r/acme/p/rb-deploy-prod")

  try await t.fixture("impostor-stop")
  try await t.fixture("cli/start")
  new.act(.tryAgain)
  try await t.connected(new)
  try await t.until("the open page is let back") { open.bar == nil }
  // With nothing blocked now, each full load still waits for a proof of its own, whoever asks for it.
  let loads: [(String, () -> Void)] = [("the app's reload", { open.reloadPage(nil) }), ("the page's own", { open.webView!.evaluateJavaScript("location.reload()") })]
  for (which, load) in loads {
    let before = t.cli.proofs
    try await t.loadsAgain(open, load)
    try t.expect(t.cli.proofs > before, "\(which) went ahead with no proof")
  }
  try t.equal(open.path, "/r/acme/p/rb-deploy-prod")
}

/// R9: calls the page had made and the service hadn't answered when it ended are cancelled, or WebKit sends
/// them again to whatever answers on the port next. More of them than it has connections for, so that some
/// wait; and its network process held still while the service ends, as on a Mac too busy to run it.
///
/// Some may still get through, and how many says nothing. WebKit gives them all up within 2 ms of running
/// again, but macOS's networking does so on a thread of its own, some ms later on a busy Mac, and until then
/// each connection takes the next call as soon as its last is answered: 14 of 30 did on a runner. So the
/// answers are held here for far longer than that, and no connection may take a second call. (Not none after a
/// time: the program that notes them can be kept from reading one.)
@MainActor func callsWaiting(_ t: Harness) async throws {
  try await t.fixture("old-unit")
  let window = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod")
  try await t.connected(window)
  var reached: [Int] = [], late: [Int] = []
  for round in 0..<4 {
    try await t.until("round \(round): the page is let back", .seconds(60)) { t.shell.thisMac.watch.allowed != nil && window.bar == nil }
    try await t.fixture("freeze")
    try await t.js(window, "window.waiting = 30; for (let i = 0; i < 30; i++) fetch('/r/acme/mcp?' + i, { method: 'POST', body: '{}', headers: { authorization: 'Bearer the-page' } }).catch(() => 0).then(() => window.waiting--); 0")
    await t.pause(.milliseconds(300))
    // Or none getting through would show nothing.
    try t.equal(try await t.js(window, "window.waiting") as? Int, 30)
    let network = try need(window.webView?.configuration.websiteDataStore.value(forKey: "_networkProcessIdentifier") as? Int32)
    try t.expect(network > 0, "no network process")
    kill(network, SIGSTOP)
    defer { kill(network, SIGCONT) }
    try await t.fixture("end")
    try await t.until("round \(round): the page is cut off") { window.bar != nil }
    // It was told to give up its calls before this, so by its answer it has.
    try await t.js(window, "0")
    try await t.fixture("impostor-start/500")
    kill(network, SIGCONT)
    await t.pause(.seconds(2))
    let calls = try need(try await t.fixture("impostor-seen") as? [String]).filter { !$0.hasPrefix("POST /pair/prove, no authorization") }
    reached.append(calls.count)
    late.append(calls.count { $0.hasSuffix(", after an answer") })
    try await t.fixture("impostor-stop")
    try await t.fixture("cli/start")
  }
  print("of 30 calls waiting, \(reached) reached it, \(late) of them after an answer")
  try t.expect(late.allSatisfy { $0 == 0 }, "of 30 calls waiting, \(reached) reached it, \(late) of them after an answer")
}

/// Holds the service still the moment it next proves itself, so that the load that waited for it finds a
/// server that never answers.
@MainActor private func holdStill(_ t: Harness, during load: () -> WebWindow) async throws -> (WebWindow, pid: Int32) {
  // Or it would be held still for a call that another load began.
  try await t.until("no other call is under way", .seconds(60)) { !t.cli.isBusy }
  let frozen = Frozen()
  t.cli.answered = { result in
    guard frozen.pid == nil, let proof = try? JSONDecoder().decode(Proof.self, from: result.out) else { return }
    frozen.pid = proof.pid
    kill(proof.pid, SIGSTOP)
  }
  let window = load()
  try await t.until("it's loading", .seconds(60)) { frozen.pid != nil && window.webView?.isLoading == true }
  let before = window.load
  await t.pause(.milliseconds(500))
  try t.expect(window.load == before, "it loaded from a service that was held still")
  return (window, frozen.pid!)
}

/// R9: the service ends while a page loads, its first or a reload. It's loaded once the service is back,
/// with nobody asked.
@MainActor func endsWhileLoading(_ t: Harness) async throws {
  try await t.fixture("quick-unit")
  func duringLoad(heardFirst: Bool = false, _ load: () -> WebWindow) async throws {
    let (window, pid) = try await holdStill(t, during: load)
    let before = window.load
    if heardFirst, let page = window.webView {
      // WebKit's word that the server went can come before macOS's that its process ended.
      page.stopLoading()
      window.webView(page, didFailProvisionalNavigation: nil, withError: URLError(.networkConnectionLost))
      try t.equal((window.notice ?? nil)?.actions, [.tryAgain])
    }
    kill(pid, SIGKILL)
    try await t.until("it's loaded", .seconds(60)) { window.load != nil && window.load != before }
    try await t.connected(window, .seconds(60))
    try t.equal(window.path, "/r/acme/p/rb-deploy-prod")
    try t.expect(window.bar == nil, "a bar is still there: \(window.bar!)")
  }
  try await duringLoad(heardFirst: true) { t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod") }
  t.shell.windows[0].closeNow()
  try await duringLoad { t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod") }
  try await duringLoad {
    t.shell.windows[0].reloadPage(nil)
    return t.shell.windows[0]
  }
}

/// R24: the service ends while a page signs in. Its code goes with it, and the page gets another.
@MainActor func endsWhileSigningIn(_ t: Harness) async throws {
  try await t.fixture("quick-unit")
  // As the page, which has its code, loads itself again to use it; and just before, so that it can't.
  for loadsAgain in [true, false] {
    let given = Frozen()
    let ended = Frozen()
    t.cli.answered = { result in
      guard ended.pid == nil, let proof = try? JSONDecoder().decode(Proof.self, from: result.out) else { return }
      if given.pid != nil {
        ended.pid = proof.pid
        kill(proof.pid, SIGKILL)
      } else if proof.code != nil {
        given.pid = proof.pid
        if !loadsAgain { kill(proof.pid, SIGSTOP) }
      }
    }
    let window = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod")
    if !loadsAgain {
      try await t.until("it couldn't load itself again", .seconds(60)) { given.pid != nil && window.bar != nil }
      ended.pid = given.pid
      kill(given.pid!, SIGKILL)
    }
    try await t.until("it's connected", .seconds(90)) { window.state == .connected }
    try t.expect(ended.pid != nil, "the service never ended")
    // The next one has no token either.
    let store = try need(window.webView).configuration.websiteDataStore
    window.closeNow()
    await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
  }
}

/// R9, R12: what's typed outlasts the service's end: with a reload under way, which the app begins again
/// once the service is back, and with one still being asked about.
@MainActor func editsOutlast(_ t: Harness) async throws {
  try await t.fixture("quick-unit")
  let window = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod/edit")
  try await t.connected(window)
  try await t.until("the editor") { try await t.editorIsThere(window) }
  func backWithWords(line: UInt = #line) async throws {
    try await t.until("the page is let back", .seconds(60), line: line) { window.bar == nil && t.shell.thisMac.watch.allowed != nil && !window.interrupted }
    await t.pause(.seconds(3))
    try t.expect(await t.editorText(window).contains("Typed meanwhile."), "the words are gone", line: line)
    try t.equal(try await call(t, window), "200", line: line)
  }
  /// Types while a load waits for the service to prove itself, which it does `proof` times from here.
  func typing(_ window: WebWindow, during proof: Int, of load: () -> Void) async throws {
    let typed = DispatchSemaphore(value: 0)
    let proofs = Counted()
    t.cli.answered = { result in
      guard (try? JSONDecoder().decode(Proof.self, from: result.out)) != nil, proofs.next() == proof else { return }
      _ = typed.wait(timeout: .now() + 20)
    }
    load()
    try await t.until("the load's proof", .seconds(60)) { proofs.count == proof }
    try await t.type(window, "Typed meanwhile. ")
    typed.signal()
  }
  // The person's own reload asks about it.
  let reloaded = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod/edit")
  try await t.connected(reloaded)
  try await t.until("the editor") { try await t.editorIsThere(reloaded) }
  try await typing(reloaded, during: 1) { reloaded.reloadPage(nil) }
  try await t.press("Stay", on: reloaded)
  try t.expect(await t.editorText(reloaded).contains("Typed meanwhile."), "the words are gone")
  reloaded.closeNow()

  // The one nobody asked for, once the service is back, is given up.
  let (_, pid) = try await holdStill(t) {
    window.reloadPage(nil)
    return window
  }
  try await typing(window, during: 2) { kill(pid, SIGKILL) }
  try await backWithWords()

  // The reload that's being asked about is stopped, so neither answer takes the page, then or at the next one.
  for answer in ["Leave", "Stay"] {
    window.reloadPage(nil)
    try await t.until("it asks", .seconds(60)) { window.window?.attachedSheet != nil }
    try await t.fixture("kill")
    try await t.until("the page is cut off") { window.bar != nil }
    try await backWithWords()
    try await t.press(answer, on: window)
    await t.pause(.seconds(1))
    try t.expect(window.window?.attachedSheet == nil, "it asked again")
    try await backWithWords()
  }
  // Nor an answer given before the service is back.
  window.reloadPage(nil)
  try await t.until("it asks", .seconds(60)) { window.window?.attachedSheet != nil }
  try await t.fixture("bootout")
  try await t.until("the page is cut off") { window.bar != nil }
  try await t.press("Leave", on: window)
  await t.pause(.seconds(2))
  try t.expect(await t.editorText(window).contains("Typed meanwhile."), "the words are gone")
  try await t.shell.thisMac.change { bridge throws(ServiceProblem) in try await bridge.start() }
  try await backWithWords()
  // The answer was about this page: the next one is asked about too.
  window.window?.performClose(nil)
  try await t.press("Leave", on: window)
  try await t.until("the window is closed") { t.shell.windows.isEmpty }
}

private final class Frozen: @unchecked Sendable { var pid: Int32? }

private final class Counted: @unchecked Sendable {
  private let lock = NSLock()
  private var n = 0
  var count: Int { lock.withLock { n } }
  func next() -> Int { lock.withLock { n += 1; return n } }
}

/// R1, R4: a service another docsworth installed, stopped: the app starts it and adds a folder to it, and its
/// unit is the same to the byte. R7: it doesn't remove one that isn't its own.
/// R20: the first start of a new version restarts the app's own service, which still runs the last one's code, and
/// no start after it does. Another docsworth's is left alone.
@MainActor func newVersion(_ t: Harness) async throws {
  let ours = try await t.fixture("unit") as? String ?? "" // what it names
  let restarts = ours.contains(t.environment["E2E_CLI"]!)
  await t.shell.start()
  try await t.connected(try need(t.shell.windows.first))
  let first = try await t.fixture("pid") as? Int
  t.launch { $0.version = "0.0.2" }
  await t.shell.start()
  try await t.connected(try need(t.shell.windows.first), .seconds(60))
  let second = try await t.fixture("pid") as? Int
  try t.expect((first != second) == restarts, "the service was process \(first ?? 0), then \(second ?? 0)")
  t.launch { $0.version = "0.0.2" }
  await t.shell.start()
  try await t.connected(try need(t.shell.windows.first))
  try t.equal(try await t.fixture("pid") as? Int, second)
  try t.equal(t.cli.count("restart"), restarts ? 1 : 0)
}

@MainActor func unitUntouched(_ t: Harness) async throws {
  let before = try need(try await t.fixture("unit") as? String)
  try t.expect(!before.contains(t.environment["E2E_CLI"]!), "the unit is the app's own")
  try await t.fixture("bootout")
  await t.shell.start()
  let window = try need(t.shell.windows.first)
  try await t.until("it offers to start it") { (window.notice ?? nil)?.actions == [.start] }
  window.act(.start)
  try await t.connected(window, .seconds(60))

  t.folder = URL(filePath: t.environment["HOME"]! + "/second")
  try t.choose("Add a Folder on This Mac\u{2026}")
  try await t.until("the folder's own window", .seconds(60)) { t.shell.windows.contains { $0.path == "/r/second/" } }
  try await t.connected(try need(t.shell.windows.last))
  window.window?.makeKeyAndOrderFront(nil)
  try t.choose("Remove Docsworth\u{2019}s Service\u{2026}")
  try await t.press("OK", on: window)
  // The service was the app's own when the person was asked, and another's by the time they answered.
  t.cli.answered = { [mine = t.environment["E2E_CLI"]!] result in
    guard var said = try? JSONSerialization.jsonObject(with: result.out) as? [String: Any], var unit = said["unit"] as? [String: Any] else { return }
    unit["cli"] = ["path": mine, "exists": true]
    said["unit"] = unit
    result.out = try! JSONSerialization.data(withJSONObject: said)
  }
  try t.choose("Remove Docsworth\u{2019}s Service\u{2026}")
  try await t.until("it asks") { window.window?.attachedSheet != nil }
  t.cli.answered = nil
  try await t.press("Remove", on: window)
  try await t.press("OK", on: window)
  try t.equal(t.cli.count("uninstall"), 0)
  // Offered while the service was the app's own, and clicked once it no longer was, or once it was removed.
  for (button, removed) in [(Advice.Action.repair, false), (.anotherPort, false), (.repair, true), (.anotherPort, true)] {
    t.cli.answered = !removed ? nil : { result in
      guard var said = try? JSONSerialization.jsonObject(with: result.out) as? [String: Any], said["unit"] != nil else { return }
      said["installed"] = false
      said["unit"] = NSNull()
      result.out = try! JSONSerialization.data(withJSONObject: said)
    }
    let asked = t.cli.count("status")
    window.act(button)
    try await t.until("\(button) looks whose it is", .seconds(60)) { t.cli.count("status") > asked }
    // Let back, and perhaps told why nothing was done.
    try await t.until("an answer", .seconds(60)) { t.cli.count("install") > 0 || (t.shell.thisMac.watch.allowed != nil && [nil, [.tryAgain]].contains(window.bar?.actions)) }
    try t.equal(t.cli.count("install"), 0)
  }
  t.cli.answered = nil
  // R1: what's shown is that service's own web app, as it is now, and not one the app carries.
  try await t.fixture("change-web-app")
  try await t.loadsAgain(window) { window.reloadPage(nil) }
  try t.equal(try await t.js(window, "document.querySelector('meta[name=changed]')?.content") as? String, "yes")
  try t.equal(try await t.fixture("unit") as? String, before)
}

/// R2, R5, R7, R19: no service here. The question, then a folder: one macOS keeps services out of, one
/// that isn't lasting, one that's empty and set up on a yes. Then the service is removed.
@MainActor func folders(_ t: Harness) async throws {
  let home = t.environment["HOME"]!
  await t.shell.start()
  try t.expect(t.shell.windows.isEmpty && t.shell.welcomeWindow?.isVisible == true, "it didn't ask")
  func choose(_ path: String) async throws -> FolderFlow {
    t.folder = URL(filePath: path)
    try t.choose("Add a Folder on This Mac\u{2026}")
    let flow = try need(t.shell.flow)
    try await t.until("an answer about \(path)", .seconds(60)) { if case .working = flow.step { false } else { flow.step != .idle } }
    return flow
  }
  try t.equal(try await choose("\(home)/Documents/notes").step, .refused(FolderFlow.keptOut))
  t.launch { $0.isLasting = false }
  try t.equal(try await choose("\(home)/acme").step, .refused(FolderFlow.moveFirst))
  try t.expect(try await t.fixture("unit") is NSNull, "a service was installed")

  t.launch()
  let flow = try await choose("\(home)/empty")
  guard case .setUp(let files) = flow.step else { throw Failure("it didn't offer to set it up: \(flow.step)") }
  try t.expect(files.contains(".knowledge/config.yaml"), "it named \(files)")
  try t.equal(try FileManager.default.contentsOfDirectory(atPath: "\(home)/empty"), [])
  // Out of sight meanwhile, as when the person hides the app.
  t.shell.welcomeWindow?.orderOut(nil)
  await flow.setUp()
  try await t.until("the folder's window", .seconds(60)) { !t.shell.windows.isEmpty }
  let window = t.shell.windows[0]
  try await t.connected(window)
  try t.equal(window.path, "/r/empty/")
  try t.expect(t.shell.welcomeWindow?.isVisible != true, "the question is still there")
  let unit = try need(try await t.fixture("unit") as? String)
  try t.expect(unit.contains(t.environment["E2E_CLI"]!), "the unit doesn't run the app's own CLI")

  window.window?.makeKeyAndOrderFront(nil)
  try t.choose("Remove Docsworth\u{2019}s Service\u{2026}")
  try await t.press("Cancel", on: window)
  try t.equal(try await t.fixture("unit") as? String, unit)
  try t.choose("Remove Docsworth\u{2019}s Service\u{2026}")
  try await t.press("Remove", on: window)
  try await t.until("the service is gone") { try await t.fixture("unit") is NSNull }
  try t.expect(FileManager.default.fileExists(atPath: "\(home)/config/docsworth/service.yaml"), "the list of folders is gone")
  try await t.until("the page is cut off") { window.bar != nil }
}

/// R2: the service on this Mac is a team server, which connects people by invite here too.
@MainActor func teamServerHere(_ t: Harness) async throws {
  await t.shell.start()
  let window = try need(t.shell.windows.first)
  try await t.until("it asks for an invite") { (window.notice ?? nil)?.actions == [.join] }
  window.act(.join)
  try t.expect(t.shell.welcomeWindow?.isVisible == true, "there's nowhere to paste it")
}

/// R4: the service is an older docsworth's. Its bar can be put off, and one click puts the app's own in its place.
@MainActor func olderService(_ t: Harness) async throws {
  let own = t.environment["E2E_CLI"]!
  let before = try need(try await t.fixture("unit") as? String)
  try t.expect(!before.contains(own), "the unit is the app's own")
  func opened() async throws -> WebWindow {
    await t.shell.start()
    let window = try need(t.shell.windows.first)
    try await t.connected(window)
    return window
  }
  var window = try await opened()
  try await t.until("the bar") { window.bar?.actions == [.update, .notNow] }
  try t.expect(window.bar!.title.contains("0.8.0"), "it says \(window.bar!)")
  try t.barsFill(window, 1)
  // It stays as the page moves, and doesn't once it's put off, at the next start either.
  try await t.loadsAgain(window) { window.reloadPage(nil) }
  try t.equal(window.bar?.actions, [.update, .notNow])
  window.act(.notNow)
  try t.expect(window.bar == nil, "it's still there")
  t.launch()
  window = try await opened()
  try await t.until("it has looked") { t.shell.thisMac.older != nil }
  try t.expect(window.bar == nil, "it came back")
  // Another version of the app asks again.
  t.launch { $0.version = "0.0.2" }
  window = try await opened()
  try await t.until("the bar again") { window.bar?.actions == [.update, .notNow] }

  // Another window has unsaved edits, which it couldn't save once its service is gone: it asks first.
  let edited = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod/edit")
  try await t.connected(edited)
  try await t.until("its editor") { try await t.editorIsThere(edited) }
  try await t.type(edited, "Typed before the update. ")
  window.act(.update)
  edited.act(.update)
  try await t.press("Stay", on: edited)
  await t.pause(.seconds(1))
  try t.expect(edited.window?.attachedSheet == nil, "it asked twice")
  try t.equal(t.cli.count("take-over"), 0)
  try t.equal(window.bar?.actions, [.update, .notNow])
  try t.expect(await t.editorText(edited).contains("Typed before the update."), "what was typed is gone")

  let codes = t.cli.codes
  let loads = (window.load, edited.load)
  window.act(.update)
  try await t.press("Leave", on: edited)
  try await t.until("it says it's updating") { window.bar == .updating(asks: []) && edited.bar == .updating(asks: []) }
  window.act(.update)
  try await t.until("the pages are loaded again", .seconds(90)) { window.load != nil && window.load != loads.0 && edited.load != nil && edited.load != loads.1 }
  try await t.connected(window, .seconds(60))
  try await t.connected(edited, .seconds(60))
  try await t.until("no bar") { window.bar == nil && edited.bar == nil }
  try t.equal(edited.path, "/r/acme/p/rb-deploy-prod/edit")
  let after = try need(try await t.fixture("unit") as? String)
  try t.expect(after.contains(own), "the unit isn't the app's own: \(after)")
  try t.equal(t.cli.count("take-over"), 1)
  try t.equal(t.cli.codes, codes)
  try await t.shows(window, "Payments")
}

/// R4: a page from before the app says nothing of its state, so the app can't sign it in. The bar is there all the same.
@MainActor func olderSilent(_ t: Harness) async throws {
  await t.shell.start()
  let window = try need(t.shell.windows.first)
  try await t.until("the bar") { window.bar?.actions == [.update, .notNow] }
  try await t.shows(window, "Connect")
  try t.expect(window.state == nil && t.cli.codes == 0, "it said \(String(describing: window.state))")
  window.act(.update)
  try await t.connected(window, .seconds(90))
  try await t.until("no bar") { window.bar == nil }
  try t.equal(t.cli.codes, 1)
  try await t.shows(window, "Payments")
}

/// R4: the app's own can't serve a folder that the older one did, so that one comes back as it was.
@MainActor func olderPutBack(_ t: Harness) async throws {
  let before = try need(try await t.fixture("unit") as? String)
  await t.shell.start()
  let window = try need(t.shell.windows.first)
  try await t.connected(window)
  try await t.until("the bar") { window.bar?.actions == [.update, .notNow] }
  window.act(.update)
  try await t.until("it says why", .seconds(90)) { window.bar?.title.contains("couldn\u{2019}t be updated") == true }
  let says = window.bar!.text
  try t.expect(says.hasPrefix("the new service can't serve acme: ") && says.hasSuffix(". Docsworth 0.8.0 is back, as it was.") && !says.contains("\n"), "it says \(says)")
  try t.equal(window.bar?.actions, [.update, .notNow])
  try t.equal(try await t.fixture("unit") as? String, before)
  try await t.loadsAgain(window) { window.reloadPage(nil) }
  try await t.shows(window, "Payments")

  // Quitting waits for it to end: the older one couldn't be put back by an app that's gone. Then it asks as ever.
  let edited = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod/edit")
  try await t.connected(edited)
  try await t.until("its editor") { try await t.editorIsThere(edited) }
  try await t.type(edited, "Typed before the update. ")
  window.act(.update)
  try await t.press("Leave", on: edited)
  try await t.until("it's updating") { t.shell.thisMac.isUpdating }
  try t.equal(t.shell.applicationShouldTerminate(NSApp), .terminateLater)
  while t.shell.thisMac.isUpdating {
    try t.expect(edited.window?.attachedSheet == nil, "it asked about quitting meanwhile")
    await t.pause(.milliseconds(20))
  }
  try await t.press("Stay", on: edited)
  try t.equal(try await t.fixture("unit") as? String, before)
  try t.expect(await t.editorText(edited).contains("Typed before the update."), "what was typed is gone")
}
