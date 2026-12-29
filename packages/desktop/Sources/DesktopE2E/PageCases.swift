import AppKit
import WebKit

@testable import DocsworthShell

/// R10, R11: a link elsewhere opens in the person's browser, and nothing but a link does; one to this server
/// in a window of its own opens here. The page finds nothing of the app's.
@MainActor func links(_ t: Harness) async throws {
  let window = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod")
  try await t.connected(window)
  func go(_ href: String, target: String = "", _ how: String = "a.click()") async throws {
    try await t.js(window, "{ const a = document.createElement('a'); a.href = '\(href)'; a.target = '\(target)'; document.body.append(a); \(how); a.remove() }; 0")
    await t.pause(.milliseconds(700))
  }
  try await go("https://example.com/one", target: "_blank")
  try await go("mailto:a@example.com")
  try t.equal(t.opened.map(\.absoluteString), ["https://example.com/one", "mailto:a@example.com"])
  try await go("https://example.com/two", "location.href = a.href")
  try await go("https://example.com/three", "window.open(a.href)")
  for scheme in ["file:///etc/hosts", "docsworth://x", "x-apple.systempreferences:", "data:text/html,x"] { try await go(scheme) }
  try t.equal(t.opened.count, 2)
  try t.equal(t.shell.windows.count, 1)
  try t.equal(window.path, "/r/acme/p/rb-deploy-prod")
  try await go("/r/acme/p/rb-rollback-deploy", target: "_blank")
  try t.equal(t.shell.windows.count, 2)
  try await t.connected(t.shell.windows[1])
  try t.equal(t.shell.windows[1].path, "/r/acme/p/rb-rollback-deploy")
  // A link within the page moves there, and keeps the page.
  try await t.js(window, "window.mine = 1")
  try await go("/r/acme/p/rb-deploy-prod#dw-h-steps")
  try t.equal(try await t.js(window, "[window.mine, location.hash].join()") as? String, "1,#dw-h-steps")

  try t.equal(try await t.js(window, "Object.keys(window.webkit?.messageHandlers ?? {}).length") as? Int, 0)
  try t.expect(try await t.js(window, "navigator.userAgent.endsWith('DocsworthApp/0.0.1')") as? Bool == true, "the app isn't named")
}

/// R12: what's typed and not saved is asked about: closing, reloading, quitting; and a page that hangs.
@MainActor func unsaved(_ t: Harness) async throws {
  let window = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod/edit")
  try await t.connected(window)
  try await t.until("the editor") { try await t.editorIsThere(window) }
  // Nothing typed: it goes without a question.
  try await t.loadsAgain(window) { window.reloadPage(nil) }
  try await t.until("the editor") { try await t.editorIsThere(window) }
  // Nor when where it was going can't be shown, as this file of the server's can't. The page stays, and is still asked about.
  // Looked at once the load has begun, after the server proves itself (2 s on GitHub's smallest Mac), and ended: till
  // then macOS 26 gives the window the address it's going to.
  var began = false
  let watch = window.webView?.observe(\.isLoading) { view, _ in if view.isLoading { began = true } }
  try await t.js(window, "location.assign('/THIRD-PARTY-NOTICES.txt'); 0")
  try await t.until("the load has begun and ended") { began && window.webView?.isLoading == false }
  watch?.invalidate()
  try t.equal(window.path, "/r/acme/p/rb-deploy-prod/edit")
  try t.equal(try await t.js(window, "location.pathname") as? String, "/r/acme/p/rb-deploy-prod/edit")
  // With no page to stay on, the window says so.
  let empty = t.shell.open(.thisMac, "/THIRD-PARTY-NOTICES.txt")
  try await t.until("it says why") { empty.notice??.title == "This Mac sent something the app can\u{2019}t show" }
  empty.closeNow()
  try await t.type(window, "Unsaved words. ")
  // R11: the app asks from a script world of its own, where nothing the page does to itself changes the answer.
  try await t.js(window, "window.dispatchEvent = () => true; EventTarget.prototype.dispatchEvent = () => true; 0")

  window.window?.performClose(nil)
  try await t.press("Stay", on: window)
  window.reloadPage(nil)
  try await t.press("Stay", on: window)
  try t.equal(t.shell.applicationShouldTerminate(NSApp), .terminateLater)
  try await t.press("Stay", on: window)
  try t.expect(await t.editorText(window).contains("Unsaved words."), "the words are gone")
  try t.equal(t.shell.windows.count, 1)

  try await t.js(window, "setTimeout(() => { for (;;); }, 0); 0")
  await t.pause(.milliseconds(300))
  window.window?.performClose(nil)
  try await t.press("Leave", on: window)
  try await t.until("the window is closed") { t.shell.windows.isEmpty }
}

/// R13: tabs are windows' own sessions, a window is named after its page, and a restricted page's name is
/// in no file this app leaves.
@MainActor func tabsAndTitles(_ t: Harness) async throws {
  let title = "Rotate database credentials"
  let window = t.shell.open(.thisMac, "/r/acme/p/rb-rotate-db-creds")
  try await t.connected(window)
  try await t.until("the window's name", .seconds(5)) { window.window?.title == title }
  try t.equal(try await t.js(window, "document.title") as? String, "Docsworth")
  window.window?.makeKeyAndOrderFront(nil)
  try t.choose("New Tab")
  let tab = try need(t.shell.windows.last)
  try t.equal(window.window?.tabbedWindows?.count, 2)
  try await t.connected(tab)
  try await t.shows(tab, "All pages")
  try await t.js(tab, "location.assign('/r/acme/p/rb-deploy-prod'); 0")
  try await t.until("the tab's own name") { tab.window?.title == "Deploy to production" && window.window?.title == title }
  let sessions = [try await t.session(window), try await t.session(tab)]
  try t.expect(!sessions.contains("") && Set(sessions).count == 2, "they share a session: \(sessions)")

  try await t.js(window, "location.assign('/r/acme/p/rb-rotate-db-creds/edit'); 0")
  try await t.until("the edit screen's name") { window.window?.title == title && window.path.hasSuffix("/edit") }
  // Its address is there before it is: sent on before then, the page that's leaving takes that with it.
  try await t.until("the editor") { try await t.editorIsThere(window) }
  try await t.js(window, "location.assign('/r/acme/'); 0")
  try await t.until("no page's name") { window.path == "/r/acme/" && window.window?.title == "Docsworth" }
  // Closed with it on screen, as when the app quits.
  try await t.js(window, "location.assign('/r/acme/p/rb-rotate-db-creds'); 0")
  try await t.until("the window's name again") { window.window?.title == title }
  for each in t.shell.windows { each.closeNow() }
  try t.expect(!window.window!.isRestorable, "macOS would keep the window's name to restore it")
  await t.pause(.seconds(2))
  try t.equal(try await t.fixture("app-files-with/\(title)") as? [String], [])
  let remembered = t.defaults.values.values.map { ($0 as? Data).map { String(decoding: $0, as: UTF8.self) } ?? "\($0)" }
  try t.expect(!remembered.isEmpty && !remembered.contains { $0.contains(title) }, "it remembers \(remembered)")
  // The check can find one: what the page keeps, its id among it, is in those files.
  try t.expect(!(try need(try await t.fixture("app-files-with/rb-rotate-db-creds") as? [String])).isEmpty, "the check looks in the wrong place")
}

/// R14: no menu item takes a key the web app uses, whatever AppKit adds of its own. Find's two are both's: the page is
/// offered a key before the menu is, and keeps these only in its editor, most of whose text the app's Find can't see.
@MainActor func menus(_ t: Harness) async throws {
  let window = t.shell.open(.thisMac)
  try await t.connected(window)
  struct Shortcut: Decodable {
    var key: String
    var alt: Bool?
  }
  let shortcuts = try JSONDecoder().decode([String: Shortcut].self, from: Data(t.environment["E2E_SHORTCUTS"]!.utf8))
  try t.expect(shortcuts.count > 5, "the web app's shortcuts weren't read")
  var keys: [String: String] = [:]
  func read(_ menu: NSMenu) {
    menu.delegate?.menuNeedsUpdate?(menu)
    menu.update()
    for item in menu.items {
      if !item.keyEquivalent.isEmpty { keys["\(item.keyEquivalentModifierMask.intersection([.command, .option, .shift, .control]).rawValue) \(item.keyEquivalent)"] = item.title }
      if let submenu = item.submenu { read(submenu) }
    }
  }
  read(NSApp.mainMenu!)
  try t.expect(keys.count > 20, "only \(keys)")
  let shared: Set = ["find", "findNext"]
  try t.expect(shared.isSubset(of: shortcuts.keys), "the web app has no \(shared.subtracting(shortcuts.keys))")
  for (name, shortcut) in shortcuts where !shared.contains(name) {
    var held: NSEvent.ModifierFlags = shortcut.key == "?" ? [] : .command
    if shortcut.alt == true { held.insert(.option) }
    let key = shortcut.key == "Enter" ? "\r" : shortcut.key
    try t.expect(keys["\(held.rawValue) \(key)"] == nil, "\"\(keys["\(held.rawValue) \(key)"] ?? "")\" takes \(name)'s key")
  }
  // The commands work: zoom, find, back and forward.
  try t.choose("Zoom In")
  try t.expect(window.webView!.pageZoom > 1, "it didn't zoom")
  try t.choose("Actual Size")
  try t.choose("Find\u{2026}")
  try t.barsFill(window, 1)
  try await t.loadsAgain(window) { try t.choose("Reload") }

  let editing = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod/edit")
  try await t.connected(editing)
  try await t.until("the editor") { try await t.editorIsThere(editing) }
  try await t.js(editing, "addEventListener('keydown', (e) => setTimeout(() => (window.kept = `${e.key} ${e.defaultPrevented}`))); 0")
  try await t.type(editing, "x")
  try t.press("f", 3, on: editing)
  try await t.until("the page to keep it") { try await t.js(editing, "window.kept") as? String == "f true" }
  try await t.until("the editor's own find") { try await t.js(editing, "Boolean([...document.querySelectorAll('*')].find((e) => e.shadowRoot?.querySelector('.cm-find')))") as? Bool == true }
  try t.barsFill(editing, 0)
  // Outside the text the page leaves it, and WebKit gives it to the menu. (Whether that then opens the app's Find isn't
  // asked: it goes to the window with the keyboard, which these never take, and CI's Mac has none.)
  try await t.js(editing, "document.querySelector('input[name=reason]').focus(); 0")
  try t.press("f", 3, on: editing)
  try await t.until("the page to leave it") { try await t.js(editing, "window.kept") as? String == "f false" }
}

/// R15: its dialogs, a file saved, printing by its own button, the clipboard, and dark and light.
@MainActor func browserThings(_ t: Harness) async throws {
  let window = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod")
  try await t.connected(window)
  for (button, answer) in [("OK", true), ("Cancel", false)] {
    try await t.js(window, "window.said = null; setTimeout(() => (window.said = confirm('Really?')), 0); 0")
    try await t.press(button, on: window)
    try await t.until("the page's answer") { try await t.js(window, "window.said") as? Bool == answer }
  }
  let saved = FileManager.default.temporaryDirectory.appending(path: "docsworth-e2e-\(UUID()).txt")
  defer { try? FileManager.default.removeItem(at: saved) }
  try "the words before".write(to: saved, atomically: true, encoding: .utf8)
  t.saveTo = saved
  try await t.js(window, "{ const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['kept words'])); a.download = 'notes.txt'; a.click() }; 0")
  try await t.until("the file") { (try? String(contentsOf: saved, encoding: .utf8)) == "kept words" }
  // Marked as from the internet, as a browser marks it, so that macOS checks it when it's opened.
  // WebKit does this itself; the app's own files aren't marked, or launchd would refuse the service's unit.
  func mark(_ url: URL) -> String? {
    var held = [UInt8](repeating: 0, count: 256)
    let size = getxattr(url.path, "com.apple.quarantine", &held, held.count, 0, 0)
    return size < 0 ? nil : String(decoding: held.prefix(size), as: UTF8.self)
  }
  try await t.until("its mark") { mark(saved) != nil }
  let own = saved.appendingPathExtension("own")
  defer { try? FileManager.default.removeItem(at: own) }
  try Data().write(to: own)
  try t.equal(mark(own), nil)
  try t.expect(try await t.js(window, "isSecureContext && Boolean(navigator.clipboard)") as? Bool == true, "the page has no clipboard")
  for (name, dark) in [(NSAppearance.Name.darkAqua, true), (.aqua, false)] {
    window.window?.appearance = NSAppearance(named: name)
    try await t.until("\(name.rawValue)") { try await t.js(window, "matchMedia('(prefers-color-scheme: dark)').matches") as? Bool == dark }
  }
  try await t.click(window, "More")
  try await t.click(window, "Print or save as PDF")
  try await t.until("the print panel") { window.window?.attachedSheet != nil }
  if let sheet = window.window?.attachedSheet { window.window?.endSheet(sheet, returnCode: .cancel) }
}

/// A page's process that crashes is loaded again where it was, once.
@MainActor func pageCrash(_ t: Harness) async throws {
  let window = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod")
  try await t.connected(window)
  func crash() throws { kill(try need(window.webView?.value(forKey: "_webProcessIdentifier") as? Int32), SIGKILL) }
  try await t.loadsAgain(window) { try crash() }
  try t.equal(window.path, "/r/acme/p/rb-deploy-prod")
  try crash()
  try await t.until("it says so") { (window.notice ?? nil)?.title == "This page stopped working" }
  window.act(.tryAgain)
  try await t.connected(window)
}

/// R22: the web app's own work in WebKit: an edit saved with two kinds of diagram and an attachment, each
/// drawn on the page, and a comment on its words, marked there.
@MainActor func webEngine(_ t: Harness) async throws {
  let window = t.shell.open(.thisMac, "/r/acme/p/rb-rotate-db-creds/edit")
  try await t.connected(window)
  try await t.until("the editor") { try await t.editorIsThere(window) }
  let picture = FileManager.default.temporaryDirectory.appending(path: "docsworth-e2e-\(UUID()).png")
  defer { try? FileManager.default.removeItem(at: picture) }
  let image = try need(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 40, pixelsHigh: 30, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
  try need(image.representation(using: .png, properties: [:])).write(to: picture)
  t.files = [picture]
  try await t.click(window, "Attach an image or PDF")
  try await t.until("the attachment's link") { await t.editorText(window).contains(".assets/") }
  try await t.type(window, "\n\nWords worth a remark.\n\n```mermaid\nflowchart LR\n  Alpha --> Beta\n```\n\n```mermaid\nsequenceDiagram\n  Ana->>Bo: Hello\n```\n\n")
  try await t.js(window, "{ const i = document.querySelector('input[name=reason]'); i.value = 'Diagrams'; i.dispatchEvent(new Event('input', { bubbles: true })) }; 0")
  try await t.click(window, "Save")
  try await t.until("the page again") { !window.path.hasSuffix("/edit") }
  try await t.shows(window, "Words worth a remark.")
  try await t.until("two diagrams and the picture, drawn", .seconds(40)) {
    try await t.js(window, "[...document.querySelectorAll('main img')].filter((i) => i.complete && i.naturalWidth > 0).length") as? Int ?? 0 >= 3
  }
  try await t.js(window, """
    { const p = [...document.querySelectorAll("main p")].find((e) => e.textContent.includes("Words worth a remark")); const r = document.createRange(); const n = p.firstChild;
      r.setStart(n, 0); r.setEnd(n, 11); const s = getSelection(); s.removeAllRanges(); s.addRange(r); document.dispatchEvent(new Event("selectionchange")) }; 0
    """)
  try await t.click(window, "Comment")
  try await t.until("the comment's box") {
    try await t.js(window, "{ const b = [...document.querySelectorAll('textarea')].find((e) => e.offsetParent); if (b) { b.focus(); b.value = 'Which words?'; b.dispatchEvent(new Event('input', { bubbles: true })) } Boolean(b) }") as? Bool == true
  }
  try await t.js(window, "{ const b = document.activeElement.closest('form')?.querySelector('button[type=submit]'); b.click() }; 0")
  try await t.shows(window, "Which words?")
  try await t.until("the words are marked") { try await t.js(window, "[...CSS.highlights.values()].some((h) => [...h].some((r) => String(r) === 'Words worth'))") as? Bool == true }
}
