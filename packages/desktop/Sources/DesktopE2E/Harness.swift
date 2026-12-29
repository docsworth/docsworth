import AppKit
import WebKit

import TestSupport

@testable import DocsworthShell

struct Failure: Error, CustomStringConvertible {
  var description: String
  init(_ text: String, _ line: UInt = 0) { description = line == 0 ? text : "\(text) (line \(line))" }
}

/// Runs the app's CLI, noting what was asked of it and when it answered.
final class NotedCLI: CommandRunning, @unchecked Sendable {
  private let lock = NSLock()
  private var ran: [(arguments: [String], took: Duration, result: CommandResult)] = []
  /// Answers to runs with this argument wait until it's nil.
  nonisolated(unsafe) var held: String?
  /// Whether a run is under way still, such as one for a window that has closed since.
  var isBusy: Bool { lock.withLock { running > 0 } }
  private var running = 0
  /// When a server last proved itself.
  var provedAt: ContinuousClock.Instant? { lock.withLock { proved } }
  private var proved: ContinuousClock.Instant?
  /// Called with each answer before the app has it, which it may change.
  nonisolated(unsafe) var answered: ((inout CommandResult) -> Void)?
  func run(_ command: Command) async throws -> CommandResult {
    let start = ContinuousClock.now
    lock.withLock { running += 1 }
    defer { lock.withLock { running -= 1 } }
    var result = try await ProcessRunner().run(command)
    while let held, command.arguments.contains(held) { try? await Task.sleep(for: .milliseconds(20)) }
    answered?(&result)
    lock.withLock {
      ran.append((Array(command.arguments.dropFirst()), ContinuousClock.now - start, result))
      if command.arguments.contains("prove"), result.status == 0 { proved = ContinuousClock.now }
    }
    return result
  }
  /// The last few, and how each went.
  var said: String {
    lock.withLock { ran }.suffix(6).map { "\n    \($0.arguments.joined(separator: " ")): \($0.result.status.map(String.init) ?? "stopped") in \($0.took), \(String(decoding: $0.result.err.suffix(300) + $0.result.out.suffix(300), as: UTF8.self))" }.joined()
  }
  /// How many of its runs had this argument.
  func count(_ argument: String) -> Int { lock.withLock { ran }.count { $0.arguments.contains(argument) } }
  /// How often a server was asked to prove itself.
  var proofs: Int { count("prove") }
  /// How many sign-in codes were asked for.
  var codes: Int { count("--code") }
}

/// The app as a person's: its windows on screen, its panels answered by the case, its links out recorded.
@MainActor final class Harness {
  let environment = ProcessInfo.processInfo.environment
  /// What the app remembers.
  let defaults = KeptInMemory()
  private(set) var opened: [URL] = []
  var folder: URL?
  var files: [URL] = []
  var saveTo: URL?
  private(set) var shell: Shell!
  let cli = NotedCLI()
  private var stores = Set<UUID>()

  init() { launch() }

  /// The app started: again, with what it kept, when called twice.
  func launch(_ change: (inout Shell.Setup) -> Void = { _ in }) {
    remember()
    shell?.windows.forEach { $0.closeNow() }
    var setup = Shell.Setup(
      node: environment["E2E_NODE"]!, cli: environment["E2E_CLI"]!, version: "0.0.1", bundle: URL(filePath: "/Applications/Docsworth.app"), environment: environment,
      defaults: defaults,
      panels: Panels(
        chooseFolder: { [unowned self] _ in folder }, chooseFiles: { [unowned self] _, _ in files }, saveAs: { [unowned self] _, _ in saveTo },
        openOutside: { [unowned self] in opened.append($0) }))
    setup.isLasting = true
    setup.runner = cli
    if let certificate = environment["E2E_CERT"], let data = Data(base64Encoded: certificate) {
      setup.trusts = { trust in ((SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first).map { SecCertificateCopyData($0) as Data } == data }
    }
    change(&setup)
    shell = Shell(setup)
    NSApp.mainMenu = Menus.bar(shell)
  }

  /// Notes the data stores this run made.
  private func remember() { if let shell { stores.formUnion(shell.connections.all.map(\.id) + shell.connections.storesToDelete) } }

  func cleanUp() async {
    remember()
    shell.windows.forEach { $0.closeNow() }
    shell = nil
    for _ in 0..<20 where !stores.isEmpty {
      for id in stores where (try? await WKWebsiteDataStore.remove(forIdentifier: id)) != nil { stores.remove(id) }
      if !stores.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
    }
  }

  // MARK: Waiting and checking

  func until(_ what: String, _ limit: Duration = .seconds(20), line: UInt = #line, _ holds: () async throws -> Bool) async throws {
    let start = ContinuousClock.now
    while try await !holds() {
      if ContinuousClock.now - start > limit { throw Failure("waited \(limit) for: \(what)", line) }
      try await Task.sleep(for: .milliseconds(50))
    }
  }

  func expect(_ holds: Bool, _ what: @autoclosure () -> String, line: UInt = #line) throws { if !holds { throw Failure(what(), line) } }
  func equal<T: Equatable>(_ a: T, _ b: T, line: UInt = #line) throws { if a != b { throw Failure("\(a) isn't \(b)", line) } }
  func pause(_ time: Duration) async { try? await Task.sleep(for: time) }
  /// The bars above the page, each across the whole window, with every button of theirs in sight.
  func barsFill(_ window: WebWindow, _ count: Int, line: UInt = #line) throws {
    let stack = try need(window.window?.contentView as? NSStackView, line: line)
    stack.layoutSubtreeIfNeeded()
    try equal(stack.arrangedSubviews.count, count + 1, line: line)
    for view in stack.arrangedSubviews {
      try equal(view.frame.minX, 0, line: line)
      try equal(view.frame.width, stack.bounds.width, line: line)
      for button in view.subviews.compactMap({ $0 as? NSButton }) { try expect(view.bounds.contains(button.alignmentRect(forFrame: button.frame)) && !button.isHidden, "\"\(button.title)\" is out of sight, at \(button.frame) in \(view.bounds)", line: line) }
    }
  }

  // MARK: The page

  /// Evaluated in the page's own world, as its own script would be.
  @discardableResult func js(_ window: WebWindow, _ script: String, line: UInt = #line) async throws -> Any? {
    guard let page = window.webView else { throw Failure("no page to run \(script)", line) }
    struct Answer: @unchecked Sendable { var value: Any? }
    return try await withCheckedThrowingContinuation { (next: CheckedContinuation<Answer, any Error>) in
      page.evaluateJavaScript(script, in: nil, in: .page) { result in
        switch result {
        case .success(let value): next.resume(returning: Answer(value: value is NSNull ? nil : value))
        case .failure(let error): next.resume(throwing: Failure("\(script): \((error as NSError).userInfo["WKJavaScriptExceptionMessage"] ?? error)", line))
        }
      }
    }.value
  }

  func text(_ window: WebWindow) async -> String { (try? await js(window, "document.body.innerText")) as? String ?? "" }

  func shows(_ window: WebWindow, _ words: String, _ limit: Duration = .seconds(20), line: UInt = #line) async throws {
    try await until("the page shows \"\(words)\"", limit, line: line) { await text(window).contains(words) }
  }

  /// Clicks what a person would: the visible link or button with exactly this text.
  func click(_ window: WebWindow, _ words: String, line: UInt = #line) async throws {
    let quoted = String(decoding: try JSONEncoder().encode(words), as: UTF8.self)
    try await until("a link or button \"\(words)\"", line: line) {
      try await js(window, """
        (() => { const e = [...document.querySelectorAll("a, button, summary")].find((e) => (e.innerText.trim() === \(quoted) || e.getAttribute("aria-label") === \(quoted)) && e.offsetParent && !e.disabled);
          if (e) e.click(); return !!e })()
        """) as? Bool == true
    }
  }

  private static let editor = "[...document.querySelectorAll('*')].map((e) => e.shadowRoot?.querySelector('.cm-content')).find(Boolean)"

  func editorIsThere(_ window: WebWindow) async throws -> Bool { try await js(window, "Boolean(\(Self.editor))") as? Bool == true }
  func editorText(_ window: WebWindow) async -> String { (try? await js(window, "\(Self.editor).cmTile?.view?.state.doc.toString() ?? \(Self.editor).cmView?.view?.state.doc.toString() ?? \(Self.editor).innerText")) as? String ?? "" }

  /// Typed into the page's editor where its cursor is.
  func type(_ window: WebWindow, _ words: String) async throws {
    let quoted = String(decoding: try JSONEncoder().encode(words), as: UTF8.self)
    try await js(window, "\(Self.editor).focus(); document.execCommand('insertText', false, \(quoted)); 0")
    await pause(.milliseconds(200))
  }

  func connected(_ window: WebWindow, _ limit: Duration = .seconds(30), line: UInt = #line) async throws {
    try await until("the page is connected", limit, line: line) { window.state == .connected }
  }

  /// The MCP session this page keeps, which a browser keeps for its tab alone.
  func session(_ window: WebWindow) async throws -> String {
    try await js(window, "Object.entries(sessionStorage).find(([k]) => k.startsWith('docsworth-session'))?.[1] ?? ''") as? String ?? ""
  }

  /// The page is loaded anew, by what `how` does, and connected.
  func loadsAgain(_ window: WebWindow, line: UInt = #line, _ how: () throws -> Void) async throws {
    let before = window.load
    try how()
    try await until("the page is loaded again", line: line) { window.load != nil && window.load != before }
    try await connected(window, line: line)
  }

  /// ⌘ and a letter, by its place on the keyboard, pressed with the page in front: the window is asked first, as macOS does.
  func press(_ letter: String, _ place: UInt16, on window: WebWindow, line: UInt = #line) throws {
    guard let front = window.window, front.makeFirstResponder(window.webView),
      let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: front.windowNumber, context: nil, characters: letter, charactersIgnoringModifiers: letter, isARepeat: false, keyCode: place)
    else { throw Failure("no key to press", line) }
    if !front.performKeyEquivalent(with: event) { NSApp.mainMenu?.performKeyEquivalent(with: event) }
  }

  /// The button of the sheet on this window, pressed.
  func press(_ title: String, on window: WebWindow, _ limit: Duration = .seconds(20), line: UInt = #line) async throws {
    try await until("a sheet with \"\(title)\"", limit, line: line) { button(title, in: window.window?.attachedSheet?.contentView) != nil }
    button(title, in: window.window?.attachedSheet?.contentView)?.performClick(nil)
    try await until("the sheet is gone", line: line) { window.window?.attachedSheet == nil }
  }

  func button(_ title: String, in view: NSView?) -> NSButton? {
    guard let view else { return nil }
    if let button = view as? NSButton, button.title == title { return button }
    for each in view.subviews { if let found = button(title, in: each) { return found } }
    return nil
  }

  private func labels(in view: NSView) -> [String] { ((view as? NSTextField)?.stringValue ?? (view as? NSButton)?.title).map { [$0] } ?? view.subviews.flatMap(labels) }

  /// The menu item with this title, chosen, if it can be.
  func choose(_ title: String, line: UInt = #line) throws {
    for top in NSApp.mainMenu!.items {
      guard let menu = top.submenu else { continue }
      menu.delegate?.menuNeedsUpdate?(menu)
      menu.update()
      if let i = menu.items.firstIndex(where: { $0.title == title }) {
        let item = menu.items[i]
        // The app is never made active, so as not to take the keyboard from whoever is at this Mac: an item
        // for the window in front is sent there, as macOS would.
        if item.target == nil, let front = shell.front, front.responds(to: item.action) {
          try expect(front.validateMenuItem(item), "\"\(title)\" can't be chosen", line: line)
          _ = NSApp.sendAction(item.action!, to: front, from: item)
          return
        }
        try expect(item.isEnabled, "\"\(title)\" can't be chosen", line: line)
        return menu.performActionForItem(at: i)
      }
    }
    throw Failure("no menu item \"\(title)\"", line)
  }

  // MARK: The servers

  /// Asks test/'s fixture for something: `kill` the service, `tokens` the team server holds, and so on.
  @discardableResult func fixture(_ what: String, line: UInt = #line) async throws -> Any {
    let (data, response) = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:\(environment["E2E_CONTROL"]!)/\(what)")!)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw Failure("the fixture couldn't \(what): \(String(decoding: data, as: UTF8.self))", line) }
    return try JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)
  }

  /// What's on screen when a case fails.
  func scene() async -> String {
    var words = ""
    for window in shell.windows { words += "\n  its page ends: " + (await text(window)).suffix(500).replacing("\n", with: " / ") }
    return shell.windows.map { w in
      "  window \"\(w.window?.title ?? "")\" at \(w.webView?.url?.shownPath ?? "nowhere"), state \(w.state.map(\.rawValue) ?? "none said"), notice \(w.notice.map { $0?.title ?? "loading" } ?? "none"), bar \(w.bar?.title ?? "none")\(w.crashed == nil ? "" : ", its page has crashed")"
        + (w.notice.flatMap { $0 }.map { "\n    \($0.text)" } ?? "") + ((w.window?.attachedSheet?.contentView).map { "\n    a sheet: \(labels(in: $0))" } ?? "")
    }.joined(separator: "\n") + words + "\n  opened outside: \(opened)\n  the folder: \(shell.flow.map { "\($0.step)" } ?? "none")\n  the CLI ran: \(cli.said)"
  }
}
