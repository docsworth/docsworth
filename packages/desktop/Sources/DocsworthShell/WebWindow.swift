import AppKit
import SwiftUI
import WebKit

/// A window, or a tab, on one server's web app. It decides nothing itself: where the page may go is
/// NavigationPolicy's, and when This Mac's server may be reached is ThisMac's.
@MainActor public final class WebWindow: NSWindowController, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, NSToolbarDelegate, NSToolbarItemValidation, NSMenuItemValidation {
  /// nil while This Mac's port isn't known yet.
  public private(set) var connection: Connection?
  public private(set) var webView: WKWebView?
  /// In place of the page: nil inside means it's loading.
  public private(set) var notice: Advice??
  /// Above the page.
  public private(set) var bar: Advice?
  /// What the page last said.
  public private(set) var state: PageState?

  private let shell: Shell
  private let bars = NSStackView()
  private let content = NSView()
  private var barView: NSView?
  private var noticeView: NSView?
  private var findBar: FindBar?

  /// The page on screen, renewed each time one loads; nil before the first.
  private(set) var load: SignIn.Load?
  /// The address the app is about to load, its server just proved: that one load isn't held again.
  private var proved: URL?
  /// The service ended while a page was loading, so it's loaded again once the service is back.
  private(set) var interrupted = false
  private var closing = false
  /// Held while there's a page of This Mac's. macOS soon slows an app whose windows are hidden, and on a busy Mac
  /// it would then cut the page off up to half a second late (R9). Only `app.e2e.test.ts`'s case of a hidden app,
  /// skipped in CI, shows that what's asked for is enough.
  private(set) var atFullSpeed: (any NSObjectProtocol)?
  private(set) var crashed: ContinuousClock.Instant?
  private var asking: Timer?
  /// Downloads under way: where each is written, and where it goes then.
  private var saving: [ObjectIdentifier: (part: URL, chosen: URL)] = [:]
  /// Where the window was going when it couldn't.
  private var wanted = "/"
  /// This window is where a team is being removed.
  var removing = false { didSet { showRemoval() } }

  static let name = "Docsworth"

  init(shell: Shell) {
    self.shell = shell
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 800), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: true)
    super.init(window: window)
    window.title = Self.name
    window.minSize = NSSize(width: 480, height: 360)
    window.isReleasedWhenClosed = false
    // A restored window would keep its page's title on disk (R13).
    window.isRestorable = false
    window.tabbingMode = .automatic
    window.delegate = self
    let toolbar = NSToolbar(identifier: "page")
    toolbar.delegate = self
    toolbar.displayMode = .iconOnly
    window.toolbar = toolbar
    window.toolbarStyle = .unifiedCompact
    bars.orientation = .vertical
    bars.spacing = 0
    bars.alignment = .leading
    bars.distribution = .fill
    content.setContentHuggingPriority(.defaultLow, for: .vertical)
    addAcross(content, at: 0)
    window.contentView = bars
    show(notice: .some(nil))
    if !window.setFrameUsingName("page") { window.center() }
    window.setFrameAutosaveName("page")
    asking = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.askPage() } }
  }

  @available(*, unavailable) required init?(coder: NSCoder) { nil }

  var hasPage: Bool { load != nil }

  /// The path of the page on screen, for another window on it.
  var path: String {
    guard hasPage, let url = webView?.url else { return wanted }
    return url.shownPath
  }

  // MARK: Loading

  /// Loads a path of This Mac's, its server having proved itself first. Where there's a page, nobody asked
  /// for this, so it never takes unsaved edits: looked for last, since the page can be typed in meanwhile.
  func loadThisMac(_ path: String) async {
    wanted = path
    if !hasPage { show(notice: .some(nil)) }
    do throws(ServiceProblem) {
      let proof = try await shell.thisMac.prove()
      let nowhere = try await shell.thisMac.nowhere()
      if await unsaved() != false { return serviceChanged() }
      guard !closing else { return }
      use(shell.connections.connection(to: .thisMac(port: proof.origin.port)), cutOffBy: nowhere)
      let url = proof.origin.url(path)
      proved = url
      webView?.load(URLRequest(url: url))
    } catch {
      await couldNot(error)
    }
  }

  func loadTeam(_ connection: Connection, _ path: String) {
    wanted = path
    use(connection, cutOffBy: nil)
    webView?.load(URLRequest(url: connection.origin.url(path)))
  }

  /// The web view for a connection, its stored data that connection's alone.
  private func use(_ connection: Connection, cutOffBy nowhere: WKContentRuleList?) {
    guard connection != self.connection || webView == nil else { return }
    dropPage()
    self.connection = connection
    if connection.isThisMac { atFullSpeed = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Cuts its page off when the service ends") }
    let how = WKWebViewConfiguration()
    how.websiteDataStore = shell.store(for: connection)
    how.applicationNameForUserAgent = "DocsworthApp/\(shell.version)"
    how.preferences.javaScriptCanOpenWindowsAutomatically = false
    // It would look each address up elsewhere, and a window only ever loads its own server.
    how.preferences.isFraudulentWebsiteWarningEnabled = false
    if let nowhere { how.userContentController.add(nowhere) }
    let page = WKWebView(frame: content.bounds, configuration: how)
    page.navigationDelegate = self
    page.uiDelegate = self
    page.allowsBackForwardNavigationGestures = true
    page.autoresizingMask = [.width, .height]
    webView = page
    content.addSubview(page, positioned: .below, relativeTo: noticeView)
    window?.subtitle = connection.name
    serviceChanged()
  }

  /// Loads the page's path again in a web view of its own, with nothing of this one's.
  func startOver() {
    wanted = path
    dropPage()
    connection = nil
    Task { await loadThisMac(wanted) }
  }

  private func dropPage() {
    if let load { shell.thisMac.signIn.forget(load) }
    load = nil
    state = nil
    webView?.navigationDelegate = nil
    webView?.uiDelegate = nil
    webView?.stopLoading()
    webView?.removeFromSuperview()
    webView = nil
    if let atFullSpeed { ProcessInfo.processInfo.endActivity(atFullSpeed) }
    atFullSpeed = nil
  }

  /// This Mac's server was let back, or cut off (R9). The page is cut off first, and told about after.
  func serviceChanged() {
    guard let page = webView, let connection, connection.isThisMac, let rule = shell.thisMac.rule else { return }
    let rules = page.configuration.userContentController
    let allowed = shell.thisMac.watch.allowed
    if allowed == connection.origin {
      rules.remove(rule)
      if !removing { show(bar: restingBar) }
    } else {
      rules.add(rule)
    }
    if interrupted, allowed != nil {
      interrupted = false
      Task { await loadThisMac(path) }
      return
    }
    guard allowed != connection.origin else { return }
    if page.isLoading { interrupted = true }
    // A sign-in under way is over.
    if let load { shell.thisMac.signIn.serviceEnded(for: load) }
    // The rule stops what the page asks for from here on. What it had asked for already, WebKit would send
    // again, token and all, to whatever answers on the port next.
    page.stopLoading()
    guard hasPage || interrupted else { return }
    if let allowed { return show(bar: .moved(to: allowed)) }
    let problem = shell.thisMac.problem
    if hasPage, problem == nil || bar == nil { show(bar: shell.thisMac.isUpdating ? .updating(asks: shell.thisMac.older?.asks ?? []) : Advice.cutOff(nil, nil, appCLI: shell.appCLI)) }
    guard let problem else { return }
    Task {
      let status = try? await shell.thisMac.bridge.status()
      if shell.thisMac.watch.allowed == nil, shell.thisMac.problem == problem, hasPage || interrupted { say(Advice.cutOff(problem, status, appCLI: shell.appCLI)) }
    }
  }

  /// What's above a page of this Mac's when nothing is wrong: that its service is an older one, until the person puts that off.
  private var restingBar: Advice? {
    guard connection?.isThisMac == true, let older = shell.thisMac.older, !shell.isPutOff(older) else { return nil }
    return .older(older, app: shell.version, failed: shell.thisMac.notUpdated, isLasting: shell.isLasting)
  }

  /// Whether the service is an older one is known now, or put off: never over what another bar says.
  func ageKnown() {
    guard hasPage, !removing, let connection, connection.isThisMac, shell.thisMac.watch.allowed == connection.origin else { return }
    if bar == nil || bar?.actions.contains(.notNow) == true { show(bar: restingBar) }
  }

  /// A page that couldn't be loaded says why: in its place, or above the one that stays.
  private func couldNot(_ problem: ServiceProblem) async {
    let status = try? await shell.thisMac.bridge.status()
    guard !closing else { return }
    if !hasPage, problem.code == .unreachable, let status, !status.installed {
      // Nothing to start here: the first question again.
      shell.welcome()
      return close()
    }
    // It came back while that was asked, and the page with it.
    if hasPage, problem.code.isTheServers, shell.thisMac.watch.allowed == connection?.origin { return }
    say(Advice.of(problem, status, appCLI: shell.appCLI))
  }

  private func say(_ advice: Advice) {
    if hasPage { show(bar: advice) } else { show(notice: advice) }
  }

  func act(_ action: Advice.Action) {
    switch action {
    case .tryAgain: reloadPage(nil)
    case .openAtNewPort: shell.reopen(self)
    case .start: change { bridge throws(ServiceProblem) in try await bridge.start() }
    case .restart: change { bridge throws(ServiceProblem) in try await bridge.restart() }
    case .repair: install(action) { _ in nil }
    case .anotherPort:
      install(action) { status throws(ServiceProblem) in
        guard let port = ThisMac.freePort(after: status.port) else { throw ServiceProblem(.other, "No port after \(status.port) is free.") }
        return port
      }
    case .join: shell.welcome(join: true)
    case .removeAnyway: shell.finishRemoving(self, anyway: true)
    case .cancelRemoval: removing = false
    case .update: shell.updateService()
    case .notNow: shell.putOffUpdate()
    }
  }

  /// Installs the app's own service (R4).
  private func install(_ action: Advice.Action, onPort: @escaping (ServiceStatus) throws(ServiceProblem) -> Int?) {
    guard shell.isLasting else { return say(Advice("Move Docsworth first", FolderFlow.moveFirst, [action])) }
    change { [appCLI = shell.appCLI] bridge throws(ServiceProblem) in
      let status = try await bridge.statusIfOurs(appCLI: appCLI)
      // It was removed while the button was on screen: this would install one that nobody asked for.
      if !status.installed { throw ServiceProblem(.unreachable, "Docsworth\u{2019}s service isn\u{2019}t installed on this Mac now.") }
      try await bridge.install(port: try onPort(status))
    }
  }

  private func change(_ how: @escaping @MainActor (ServiceBridge) async throws(ServiceProblem) -> Void) {
    if !hasPage { show(notice: .some(nil)) }
    Task {
      do throws(ServiceProblem) {
        try await shell.thisMac.change(how)
        if hasPage { _ = try await shell.thisMac.prove() } else { await loadThisMac(wanted) }
      } catch { await couldNot(error) }
    }
  }

  // MARK: What the page is asked

  private func askPage() {
    guard let page = webView, let load, window?.isVisible == true else { return }
    Task {
      let about = await PageQuestions.about(page)
      guard self.load == load, page === webView else { return }
      hear(about, load)
    }
  }

  /// What the page says now, where `state` can be a second old.
  func stateNow() async -> PageState? {
    guard hasPage, let page = webView else { return nil }
    return await PageQuestions.about(page)?.state
  }

  private func hear(_ about: PageQuestions.About?, _ load: SignIn.Load) {
    window?.title = about?.title.flatMap { $0.isEmpty ? nil : $0 } ?? Self.name
    state = about?.state
    if state == .connected, let connection { shell.connections.last = connection }
    if removing { return showRemoval() }
    guard let state, let connection, connection.isThisMac else { return }
    // Heard on a page that's cut off too: a Disconnect there counts wherever the service is next.
    if shell.thisMac.signIn.page(load, at: connection.origin.port, says: state, canReach: shell.thisMac.watch.allowed == connection.origin) { signIn(load) }
    if state == .disconnected { shell.startOverWhereForgotten() }
  }

  /// Gets this page a sign-in code and adds it to its address: the web app then loads itself again with it,
  /// as it does for a link opened in its tab.
  private func signIn(_ load: SignIn.Load) {
    Task {
      do throws(ServiceProblem) {
        let proof = try await shell.thisMac.prove(code: true)
        guard self.load == load, shell.thisMac.signIn.given(load), proof.origin == connection?.origin, let code = proof.code, code.wholeMatch(of: /[A-Za-z0-9_-]+/) != nil,
          let page = webView, let url = page.url
        else { return shell.thisMac.signIn.forget(load) }
        // A move within the page, so WebKit doesn't wait for a word on it. The load that uses the code is asked about.
        let withCode = URL(string: url.absoluteString.prefix { $0 != "#" } + "#c=\(code)")!
        proved = withCode
        page.load(URLRequest(url: withCode))
      } catch {
        shell.thisMac.signIn.forget(load)
        if self.load == load {
          if error.code == .teamMode { dropPage() }
          await couldNot(error)
        }
      }
    }
  }

  private func showRemoval() {
    guard removing, let connection else { return show(bar: nil) }
    switch Removal.next(hasPage ? state : nil, team: connection.name) {
    case .delete: shell.finishRemoving(self)
    case .wait(let advice): show(bar: advice)
    }
  }

  /// Whether the page has unsaved edits; nil when it doesn't answer.
  func unsaved() async -> Bool? {
    guard hasPage, let page = webView else { return false }
    return await PageQuestions.unsaved(page)
  }

  /// Whether the page may go: at once with nothing unsaved, else if the person says so.
  func mayLosePage() async -> Bool {
    let unsaved = await unsaved()
    if unsaved == false { return true }
    window?.makeKeyAndOrderFront(nil)
    let text = unsaved == nil ? "This page isn\u{2019}t answering, so what you changed may not be saved." : "What you changed on this page isn\u{2019}t saved."
    return await window?.ask("Leave this page?", text, "Leave", "Stay") ?? true
  }

  // MARK: Where the page may go

  public func webView(_ page: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
    guard page === webView, let url = action.request.url, let connection else { return .cancel }
    let cause: Navigation.Cause =
      switch action.navigationType {
      case .linkActivated: .click
      case .reload: .reload
      case .backForward: .backForward
      case .formSubmitted, .formResubmitted: .form
      default: .other
      }
    let inTab = cause == .click && action.modifierFlags.contains(.command)
    let to = Navigation(url, cause, mainFrame: action.targetFrame?.isMainFrame ?? false, newWindow: action.targetFrame == nil || inTab, download: action.shouldPerformDownload)
    let proved = self.proved
    self.proved = nil
    switch NavigationPolicy(origin: connection.origin, thisMac: connection.isThisMac).decide(to, from: page.isLoading ? nil : page.url) {
    case .withinPage: return .allow
    case .download: return .download
    case .openInBrowser:
      shell.panels.openOutside(url)
      return .cancel
    case .openWindow:
      shell.open(connection.target, url.shownPath, besideAsTab: inTab ? self : nil)
      return .cancel
    case .refuse:
      // A server that sends its first page elsewhere, such as a sign-in service, would leave the window empty.
      if to.mainFrame, !hasPage { show(notice: Advice("\(connection.name) sent the app somewhere else", "It answered with \(Origin(url)?.description ?? "another address"), which isn\u{2019}t its own, so the app didn\u{2019}t go there.", [.tryAgain])) }
      return .cancel
    case .load:
      return await mayLosePage() && page === webView ? .allow : .cancel
    case .proveFirst:
      if proved == url, shell.thisMac.watch.allowed == connection.origin { return .allow }
      do throws(ServiceProblem) { _ = try await shell.thisMac.prove() } catch {
        await couldNot(error)
        return .cancel
      }
      guard shell.thisMac.watch.allowed == connection.origin else {
        serviceChanged()
        return .cancel
      }
      // Asked last, since the page can be typed in while the service proves itself. If the service ends before
      // the answer, that stopped this load, and WebKit does nothing with a yes to it.
      return await mayLosePage() && page === webView ? .allow : .cancel
    }
  }

  public func webView(_ page: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
    if response.canShowMIMEType { return .allow }
    if response.isForMainFrame, !hasPage, let connection {
      show(notice: Advice("\(connection.name) sent something the app can\u{2019}t show", "It answered with \(response.response.mimeType ?? "something of no known kind"), not with a page.", [.tryAgain]))
    }
    return .cancel
  }

  public func webView(_ page: WKWebView, didCommit navigation: WKNavigation!) {
    let next = SignIn.Load()
    if let load { shell.thisMac.signIn.replaced(load, by: next) }
    load = next
    state = nil
    wanted = page.url?.shownPath ?? wanted
    show(notice: nil)
    if removing { showRemoval() } else { show(bar: restingBar) }
    // This can be heard after its server ended: then the page was stopped as it began.
    interrupted = connection?.isThisMac == true && shell.thisMac.watch.allowed != connection?.origin
    if interrupted { serviceChanged() }
  }

  public func webView(_ page: WKWebView, didFinish navigation: WKNavigation!) { askPage() }

  public func webView(_ page: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) { failed(error) }
  public func webView(_ page: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) { failed(error) }

  private func failed(_ error: any Error) {
    let error = error as NSError
    // Stopped by the app's own decision, or by another load.
    if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled || error.domain == "WebKitErrorDomain" && error.code == 102 { return }
    guard let connection else { return }
    // This can be heard before its server's end: then a window with no page still waits for one.
    if connection.isThisMac, !hasPage { interrupted = true }
    let name = connection.name
    let certificate = [NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasBadDate, NSURLErrorServerCertificateHasUnknownRoot, NSURLErrorServerCertificateNotYetValid, NSURLErrorSecureConnectionFailed]
    let advice = error.domain == NSURLErrorDomain && certificate.contains(error.code)
      ? Advice("The app can\u{2019}t tell that this is \(name)", "Its certificate isn\u{2019}t one this Mac trusts, so the app sent it nothing. Ask whoever runs it.", [.tryAgain])
      : Advice("\(name) can\u{2019}t be reached", error.localizedDescription, [.tryAgain])
    if removing, !hasPage { show(notice: Advice(advice.title, "\(advice.text) Remove Anyway deletes it from this app only: the sign-in works until an admin revokes it.", [.tryAgain, .removeAnyway])) } else { say(advice) }
  }

  public func webView(_ page: WKWebView, respondTo challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    if let trust = challenge.protectionSpace.serverTrust, shell.trusts?(trust) == true { return (.useCredential, URLCredential(trust: trust)) }
    return (.performDefaultHandling, nil)
  }

  /// The page's process crashed: loaded again once, as any reload is, and not in a loop.
  public func webViewWebContentProcessDidTerminate(_ page: WKWebView) {
    guard page === webView else { return }
    wanted = path
    if let load { shell.thisMac.signIn.forget(load) }
    load = nil
    let now = ContinuousClock.now
    defer { crashed = now }
    if let crashed, now - crashed < .seconds(60) {
      return show(notice: Advice("This page stopped working", "It stopped again just after it was loaded.", [.tryAgain]))
    }
    show(notice: .some(nil))
    page.reload()
  }

  // MARK: What a page needs of a browser (R15)

  public func webView(_ page: WKWebView, createWebViewWith how: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

  public func webView(_ page: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
    _ = await window?.ask(message, "", "OK", nil)
  }

  public func webView(_ page: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
    await window?.ask(message) ?? false
  }

  public func webView(_ page: WKWebView, runOpenPanelWith how: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
    guard let window else { return nil }
    return await shell.panels.chooseFiles(window, how.allowsMultipleSelection)
  }

  /// The page's own `print()`: WebKit does nothing with it unless its delegate has this method, which it
  /// asks for by name and doesn't declare.
  @objc(_webView:printFrame:) func printFrame(_ page: WKWebView, _ frame: WKFrameInfo) { printPage(nil) }

  public func webView(_ page: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }

  public func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename name: String) async -> URL? {
    guard let window, let chosen = await shell.panels.saveAs(window, name) else { return nil }
    // Beside it first: a file the person said to replace goes only once the new one is whole.
    guard let beside = try? FileManager.default.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: chosen, create: true) else {
      notSaved("There\u{2019}s no writing in that folder.")
      return nil
    }
    let part = beside.appending(path: chosen.lastPathComponent)
    saving[ObjectIdentifier(download)] = (part, chosen)
    return part
  }

  public func downloadDidFinish(_ download: WKDownload) {
    guard let (part, chosen) = saving.removeValue(forKey: ObjectIdentifier(download)) else { return }
    do { _ = try FileManager.default.replaceItemAt(chosen, withItemAt: part, options: .usingNewMetadataOnly) } catch { notSaved(error.localizedDescription) }
    try? FileManager.default.removeItem(at: part.deletingLastPathComponent())
  }

  public func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
    if let (part, _) = saving.removeValue(forKey: ObjectIdentifier(download)) { try? FileManager.default.removeItem(at: part.deletingLastPathComponent()) }
    if (error as NSError).code != NSURLErrorCancelled { notSaved(error.localizedDescription) }
  }

  private func notSaved(_ why: String) { Task { await window?.ask("The file couldn\u{2019}t be saved", why, "OK", nil) } }

  // MARK: The window

  public func windowShouldClose(_ window: NSWindow) -> Bool {
    if closing || !hasPage { return true }
    Task { if await mayLosePage() { closeNow() } }
    return false
  }

  /// Closes without asking: it was asked, or there's nothing to lose.
  func closeNow() {
    closing = true
    window?.close()
  }

  public func windowWillClose(_ note: Notification) {
    closing = true
    asking?.invalidate()
    dropPage()
    shell.closed(self)
  }

  public override func newWindowForTab(_ sender: Any?) { shell.newTab(self) }

  // MARK: Menu commands

  @objc func reloadPage(_ sender: Any?) {
    if hasPage { webView?.reload() } else if let connection, !connection.isThisMac { loadTeam(connection, wanted) } else { Task { await loadThisMac(wanted) } }
  }
  @objc func pageBack(_ sender: Any?) { webView?.goBack() }
  @objc func pageForward(_ sender: Any?) { webView?.goForward() }
  @objc func zoomPageIn(_ sender: Any?) { zoom(by: 1.1) }
  @objc func zoomPageOut(_ sender: Any?) { zoom(by: 1 / 1.1) }
  @objc func actualSize(_ sender: Any?) { webView?.pageZoom = 1 }
  private func zoom(by factor: CGFloat) { if let page = webView { page.pageZoom = min(3, max(0.5, page.pageZoom * factor)) } }

  @objc func findOnPage(_ sender: Any?) {
    if findBar == nil {
      let bar = FindBar(page: { [weak self] in self?.webView }, close: { [weak self] in self?.closeFind() })
      findBar = bar
      addAcross(bar, at: bars.arrangedSubviews.count - 1)
    }
    findBar?.begin()
  }
  @objc func findNext(_ sender: Any?) { findBar?.next() }
  @objc func findPrevious(_ sender: Any?) { findBar?.previous() }
  private func closeFind() {
    findBar?.removeFromSuperview()
    findBar = nil
    window?.makeFirstResponder(webView)
  }

  @objc func printPage(_ sender: Any?) {
    guard let page = webView, let window else { return }
    let print = page.printOperation(with: NSPrintInfo.shared)
    // The print system may keep a job's name: never the page's (R15).
    print.jobTitle = Self.name
    print.view?.frame = page.bounds
    print.runModal(for: window, delegate: nil, didRun: nil, contextInfo: nil)
  }

  public func validateMenuItem(_ item: NSMenuItem) -> Bool { isPossible(item.action) }
  public func validateToolbarItem(_ item: NSToolbarItem) -> Bool { isPossible(item.action) }
  private func isPossible(_ action: Selector?) -> Bool {
    switch action {
    case #selector(pageBack): webView?.canGoBack == true
    case #selector(pageForward): webView?.canGoForward == true
    case #selector(findNext), #selector(findPrevious): findBar != nil
    case #selector(findOnPage), #selector(printPage), #selector(zoomPageIn), #selector(zoomPageOut), #selector(actualSize): hasPage
    default: true
    }
  }

  private static let back = NSToolbarItem.Identifier("back"), forward = NSToolbarItem.Identifier("forward")
  public func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] { [Self.back, Self.forward] }
  public func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] { [Self.back, Self.forward] }
  public func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier, willBeInsertedIntoToolbar: Bool) -> NSToolbarItem? {
    let item = NSToolbarItem(itemIdentifier: id)
    let isBack = id == Self.back
    item.label = isBack ? "Back" : "Forward"
    item.toolTip = item.label
    item.image = NSImage(systemSymbolName: isBack ? "chevron.backward" : "chevron.forward", accessibilityDescription: item.label)
    item.isNavigational = true
    item.isBordered = true
    item.target = self
    item.action = isBack ? #selector(pageBack) : #selector(pageForward)
    return item
  }

  // MARK: What's shown

  private func show(notice advice: Advice??) {
    notice = advice
    noticeView?.removeFromSuperview()
    noticeView = nil
    guard let advice else { return }
    let view = NSHostingView(rootView: NoticeView(advice: advice) { [weak self] in self?.act($0) })
    view.sizingOptions = []
    view.frame = content.bounds
    view.autoresizingMask = [.width, .height]
    content.addSubview(view)
    noticeView = view
  }

  private func show(bar advice: Advice?) {
    guard advice != bar else { return }
    bar = advice
    barView?.removeFromSuperview()
    barView = nil
    guard let advice else { return }
    let view = NSHostingView(rootView: BarView(advice: advice) { [weak self] in self?.act($0) })
    view.setContentHuggingPriority(.required, for: .vertical)
    addAcross(view, at: 0)
    barView = view
  }

  /// A stack view gives each view the width it asks for: this one gives it the window's.
  private func addAcross(_ view: NSView, at index: Int) {
    bars.insertArrangedSubview(view, at: index)
    view.widthAnchor.constraint(equalTo: bars.widthAnchor).isActive = true
  }
}

extension URL {
  /// The path, query and fragment, as they're written, without a sign-in code or an invite in the fragment.
  var shownPath: String {
    let fragment = fragment(percentEncoded: true).flatMap { $0.wholeMatch(of: /[tci]=.*/) == nil ? "#\($0)" : nil } ?? ""
    let path = path(percentEncoded: true)
    return (path.isEmpty ? "/" : path) + (query(percentEncoded: true).map { "?\($0)" } ?? "") + fragment
  }
}
