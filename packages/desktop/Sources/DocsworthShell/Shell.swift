import AppKit
import SwiftUI
import WebKit

/// The app: its windows, its connections, and what it does as it starts and quits.
@MainActor public final class Shell: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate {
  @MainActor public struct Setup {
    public var node: String
    public var cli: String
    public var version: String
    /// The app's own bundle, which has to be somewhere lasting to install a service (R19).
    public var bundle: URL
    public var environment: [String: String]
    public var defaults: UserDefaults
    public var panels: Panels
    public var isLasting: Bool?
    /// nil in an app that has no updates (Updates).
    public var updates: Updates?
    /// Runs the CLI.
    public var runner: any CommandRunning = ProcessRunner()
    /// For tests of a team server whose certificate no Mac trusts. The app itself never sets it.
    public var trusts: ((SecTrust) -> Bool)?

    public init(node: String, cli: String, version: String, bundle: URL, environment: [String: String], defaults: UserDefaults = .standard, panels: Panels = .macOS) {
      (self.node, self.cli, self.version, self.bundle, self.environment, self.defaults, self.panels) = (node, cli, version, bundle, environment, defaults, panels)
    }

    /// The app as it's built: Node and the CLI inside it.
    public static func bundled(_ bundle: Bundle = .main) -> Setup {
      var setup = Setup(
        node: bundle.bundleURL.appending(path: "Contents/Helpers/node").path(percentEncoded: false),
        cli: bundle.bundleURL.appending(path: "Contents/Resources/cli/dist/cli.js").path(percentEncoded: false),
        version: bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0", bundle: bundle.bundleURL, environment: ProcessInfo.processInfo.environment)
      setup.updates = Updates(bundle)
      return setup
    }
  }

  public let connections: Connections
  public let thisMac: ThisMac
  public private(set) var windows: [WebWindow] = []
  public private(set) var welcomeWindow: NSWindow?
  /// The folder being looked at in the welcome window.
  private(set) var flow: FolderFlow?
  let panels: Panels
  let version: String
  let appCLI: String
  let isLasting: Bool
  let trusts: ((SecTrust) -> Bool)?
  let updates: Updates?
  private let defaults: UserDefaults
  private let tools: Tools
  private var stores: [UUID: WKWebsiteDataStore] = [:]
  private var deleting: Task<Void, Never>?
  /// Teams whose removal waits for an answer about a window's unsaved edits.
  private var finishing = Set<UUID>()

  public init(_ setup: Setup) {
    panels = setup.panels
    version = setup.version
    appCLI = setup.cli
    isLasting = setup.isLasting ?? Place.isLasting(setup.bundle)
    trusts = setup.trusts
    updates = setup.updates
    defaults = setup.defaults
    tools = .live(path: setup.environment["PATH"])
    connections = Connections(defaults: setup.defaults)
    thisMac = ThisMac(bridge: ServiceBridge(node: setup.node, cli: setup.cli, tools: tools, environment: setup.environment, runner: setup.runner), connections: connections)
    super.init()
    thisMac.changed = { [weak self] in self?.windows.forEach { $0.serviceChanged() } }
    thisMac.ageKnown = { [weak self] in self?.windows.forEach { $0.ageKnown() } }
    thisMac.isWaitedFor = { [weak self] in self?.windows.contains { $0.connection?.isThisMac == true && ($0.hasPage || $0.interrupted) } == true }
  }

  // MARK: Starting and quitting

  public func applicationDidFinishLaunching(_ note: Notification) {
    if bringOtherCopyForward() { return NSApp.terminate(nil) }
    NSApp.mainMenu = Menus.bar(self)
    deleteStores()
    updates?.start()
    Task { await start() }
    NSApp.activate()
  }

  /// Opens the last connection; the first time, the service on this Mac if there is one, else the question.
  public func start() async {
    await renewService()
    if let last = connections.last { return _ = open(last.target) }
    guard let status = try? await thisMac.bridge.status() else { return welcome() }
    // One team server on this Mac connects people by invite too, and says so itself.
    if status.installed || status.proven == "ok" { open(.thisMac) } else { welcome() }
  }

  /// The first start of another version: the app's own service still runs the last one's code, whose files are
  /// gone (R20). When that can't be done, it's tried again at the next start.
  private func renewService() async {
    let key = "version"
    if let before = defaults.object(forKey: key) as? String, before != version {
      guard let status = try? await thisMac.bridge.status(), status.running != nil else { return }
      if status.owner(appCLI: appCLI) == .app, status.running == true {
        do throws(ServiceProblem) { try await thisMac.change { bridge throws(ServiceProblem) in try await bridge.restart() } } catch { return }
      }
    }
    defaults.set(version, forKey: key)
  }

  /// Two copies would keep the same data: the second leaves it to the first.
  private func bringOtherCopyForward() -> Bool {
    guard let id = Bundle.main.bundleIdentifier else { return false }
    guard let other = NSRunningApplication.runningApplications(withBundleIdentifier: id).first(where: { $0 != .current }) else { return false }
    other.activate()
    return true
  }

  public func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows visible: Bool) -> Bool {
    if !visible { Task { await start() } }
    return true
  }

  public func applicationShouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply {
    if !windows.contains(where: \.hasPage), !thisMac.isUpdating { return .terminateNow }
    Task {
      // Nothing would be left to hear that the new service doesn't work.
      while thisMac.isUpdating { try? await Task.sleep(for: .milliseconds(50)) }
      app.reply(toApplicationShouldTerminate: await mayCloseAll { self.windows })
    }
    return .terminateLater
  }

  /// Whether windows may close together. After each question it looks at them all again: while a person
  /// answered for one, another could be typed in, or opened.
  private func mayCloseAll(_ windows: () -> [WebWindow]) async -> Bool { await leaving(windows) != nil }

  /// Those of the windows with unsaved edits, each let go by the person; nil once they stay on one.
  private func leaving(_ windows: () -> [WebWindow]) async -> [WebWindow]? {
    var agreed: [WebWindow] = []
    while let next = await firstUnsaved(windows().filter { window in !agreed.contains { $0 === window } }) {
      guard await next.mayLosePage() else { return nil }
      agreed.append(next)
    }
    return agreed
  }

  private func firstUnsaved(_ windows: [WebWindow]) async -> WebWindow? {
    for window in windows where await window.unsaved() != false { return window }
    return nil
  }

  // MARK: Windows

  /// Opens a window on a server, at a path of its own. This Mac's port is whatever its service proves it has.
  @discardableResult public func open(_ target: Connection.Target, _ path: String = "/", besideAsTab other: WebWindow? = nil) -> WebWindow {
    let window = WebWindow(shell: self)
    windows.append(window)
    // Windows on one server make tabs of one another, where the person has macOS prefer tabs.
    window.window?.tabbingIdentifier = "docsworth \(target)"
    if let other, let tab = window.window { other.window?.addTabbedWindow(tab, ordered: .above) } else if let last = windows.dropLast().last?.window, let new = window.window {
      new.setFrameTopLeftPoint(new.cascadeTopLeft(from: NSPoint(x: last.frame.minX, y: last.frame.maxY)))
    }
    window.showWindow(nil)
    window.window?.makeKeyAndOrderFront(nil)
    switch target {
    case .thisMac: Task { await window.loadThisMac(path) }
    case .team(let origin): window.loadTeam(connections.connection(to: .team(origin)), path)
    }
    return window
  }

  /// This Mac's service is at another port: the same page there, in place of the window that can't reach it.
  func reopen(_ old: WebWindow) {
    Task {
      guard await old.mayLosePage() else { return }
      open(.thisMac, old.path)
      old.closeNow()
    }
  }

  // MARK: An older docsworth's service

  private var askedToUpdate = false
  private static let putOffKey = "olderServicePutOff"
  private func named(_ older: OlderService) -> String { "\(older.version) under \(version)" }

  /// Whether the person said "Not Now" to this service's version under this app's.
  func isPutOff(_ older: OlderService) -> Bool { defaults.string(forKey: Self.putOffKey) == named(older) }

  func putOffUpdate() {
    guard let older = thisMac.older else { return }
    defaults.set(named(older), forKey: Self.putOffKey)
    windows.forEach { $0.ageKnown() }
  }

  /// Puts the app's own service in its place (R4), then loads this Mac's pages again: they're the older one's.
  /// Asked about unsaved edits first: a page's session ends with its service, and it can't save after that.
  func updateService() {
    guard !askedToUpdate else { return }
    askedToUpdate = true
    Task {
      defer { askedToUpdate = false }
      guard let leaving = await leaving({ self.windows.filter { $0.connection?.isThisMac == true } }), await thisMac.update() else { return }
      for window in windows where window.connection?.isThisMac == true {
        if leaving.contains(where: { $0 === window }) { window.startOver() } else { await window.loadThisMac(window.path) }
      }
    }
  }

  func closed(_ window: WebWindow) { windows.removeAll { $0 === window } }

  /// The window in front, if it's one on a server. (There's no key window while another app is in front.)
  public var front: WebWindow? { (NSApp.keyWindow ?? NSApp.mainWindow ?? NSApp.orderedWindows.first)?.windowController as? WebWindow }

  @objc func newWindow(_ sender: Any?) {
    guard let place = (front?.connection ?? connections.last)?.target else { return welcome() }
    open(place)
  }

  @objc func newTabHere(_ sender: Any?) { if let front { newTab(front) } else { newWindow(sender) } }
  func newTab(_ window: WebWindow) { open(window.connection?.target ?? .thisMac, besideAsTab: window) }

  // MARK: The first question, and adding to its answer

  public func welcome(join: Bool = false, folder: Bool = false) {
    welcomeWindow?.close()
    let flow = FolderFlow(service: thisMac, tools: tools, appCLI: appCLI, isLasting: isLasting)
    self.flow = flow
    let window = NSWindow(contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: true)
    let choose = { [weak self, weak window] in
      guard let self else { return }
      Task {
        guard let picked = await self.panels.chooseFolder(window) else { return }
        await flow.choose(picked.path(percentEncoded: false))
      }
    }
    let view = WelcomeView(
      way: join ? .join : folder ? .folder : .choose, flow: flow, chooseFolder: { _ = choose() },
      join: { [weak self, weak window] invite in
        window?.close()
        self?.join(invite)
      },
      installDeveloperTools: { _ = try? Process.run(URL(filePath: "/usr/bin/xcode-select"), arguments: ["--install"]) })
    window.contentViewController = NSHostingController(rootView: view)
    window.title = WebWindow.name
    window.isReleasedWhenClosed = false
    window.isRestorable = false
    window.delegate = self
    window.center()
    window.makeKeyAndOrderFront(nil)
    welcomeWindow = window
    watch(flow, from: window)
    if folder { _ = choose() }
  }

  public func windowWillClose(_ note: Notification) {
    if note.object as? NSWindow === welcomeWindow { welcomeWindow = nil }
  }

  /// Opens the folder once it's registered, whichever button got it there.
  private func watch(_ flow: FolderFlow, from window: NSWindow) {
    if case .done(let name) = flow.step {
      window.close()
      open(.thisMac, "/r/\(name)/")
      return
    }
    withObservationTracking { _ = flow.step } onChange: { [weak self, weak window] in
      // Still open, though perhaps not visible: the app may be hidden.
      Task { @MainActor in if let self, let window, self.welcomeWindow === window { self.watch(flow, from: window) } }
    }
  }

  /// Opens the team's own invite screen, which uses the invite when the person clicks Connect there.
  public func join(_ invite: Invite) { open(.team(invite.origin), "/#i=\(invite.code)") }

  @objc func joinTeam(_ sender: Any?) { welcome(join: true) }
  @objc func addFolder(_ sender: Any?) { welcome(folder: true) }

  // MARK: The Connections menu (R16)

  public func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    let current = front?.connection
    let mac = Menus.item("This Mac", #selector(openThisMac), to: self)
    mac.state = current?.isThisMac == true ? .on : .off
    menu.addItem(mac)
    for team in connections.teams {
      let item = Menus.item(team.name, #selector(openTeam), to: self)
      item.representedObject = team.id
      item.state = team == current ? .on : .off
      menu.addItem(item)
    }
    menu.addItem(.separator())
    menu.addItem(Menus.item("Join a Team\u{2026}", #selector(joinTeam), to: self))
    menu.addItem(Menus.item("Add a Folder on This Mac\u{2026}", #selector(addFolder), to: self))
    if !connections.teams.isEmpty { menu.addItem(.separator()) }
    for team in connections.teams {
      let item = Menus.item("Remove \(team.name)\u{2026}", #selector(removeTeam), to: self)
      item.representedObject = team.id
      menu.addItem(item)
    }
  }

  private func team(_ sender: Any?) -> Connection? {
    let id = (sender as? NSMenuItem)?.representedObject as? UUID
    return connections.teams.first { $0.id == id }
  }

  /// Its window, when it has one: the one it had last, with whatever it was on.
  private func switchTo(_ place: Connection.Target) {
    if let there = windows.last(where: { $0.connection?.target == place }) { there.window?.makeKeyAndOrderFront(nil) } else { open(place) }
  }
  @objc func openThisMac(_ sender: Any?) { switchTo(.thisMac) }
  @objc func openTeam(_ sender: Any?) { if let team = team(sender) { switchTo(team.target) } }

  // MARK: Removing

  @objc func removeTeam(_ sender: Any?) { if let team = team(sender) { Task { await remove(team) } } }

  /// Goes through the web app's own Disconnect, so the server revokes what this app held.
  public func remove(_ team: Connection) async {
    let window = open(team.target)
    guard await window.window?.ask("Remove \(team.name) from this app?", "You disconnect it on its own page, which opens here, and then this app deletes what it kept. Nothing on the server changes but your sign-in from this Mac.", "Go On") == true
    else { return window.closeNow() }
    window.removing = true
  }

  /// Nothing is left to revoke, or the person said to remove it anyway: its windows go, and its data.
  /// Its window asks for this each time it hears so from its page, and one at a time is enough.
  func finishRemoving(_ window: WebWindow, anyway: Bool = false) {
    guard let team = window.connection, window.removing, finishing.insert(team.id).inserted else { return }
    Task {
      defer { finishing.remove(team.id) }
      let may = await mayCloseAll { self.windows.filter { $0.connection == team } }
      // Someone may have connected it again while a window was asked about: then its page says what to do.
      if may, !anyway, await isStillSignedIn(team) { return }
      // Not removed either when that was given up meanwhile, by its button or by closing its window.
      guard may, window.removing, windows.contains(where: { $0 === window }) else { return window.removing = false }
      connections.remove(team)
      for each in windows.filter({ $0.connection == team }) { each.closeNow() }
      deleteStores()
      if windows.isEmpty { await start() }
    }
  }

  /// Whether a page of the team's has something that its server would still take.
  private func isStillSignedIn(_ team: Connection) async -> Bool {
    for window in windows where window.connection == team {
      if let said = await window.stateNow(), Removal.next(said, team: team.name) != .delete { return true }
    }
    return false
  }

  /// After a Disconnect (R24): a window whose connection went with it, at another port, still has a token there.
  /// Its page goes, as a browser's other tabs lose theirs, and it loads again with nothing kept.
  func startOverWhereForgotten() {
    for window in windows { if let its = window.connection, !connections.all.contains(its) { window.startOver() } }
    deleteStores()
  }

  func store(for connection: Connection) -> WKWebsiteDataStore {
    if let known = stores[connection.id] { return known }
    let store = WKWebsiteDataStore(forIdentifier: connection.id)
    stores[connection.id] = store
    return store
  }

  /// Deletes the data of connections that are gone. WebKit refuses while a page's process still ends, so
  /// it's tried again for a while, and what's left is tried at the next start.
  func deleteStores() {
    connections.storesToDelete.forEach { stores[$0] = nil }
    guard !connections.storesToDelete.isEmpty, deleting == nil else { return }
    deleting = Task {
      for _ in 0..<20 {
        for id in connections.storesToDelete where (try? await WKWebsiteDataStore.remove(forIdentifier: id)) != nil { connections.deleted(store: id) }
        if connections.storesToDelete.isEmpty { break }
        try? await Task.sleep(for: .milliseconds(500))
      }
      deleting = nil
    }
  }

  /// R7: only the app's own service, and only on a yes.
  @objc func removeService(_ sender: Any?) {
    let asked = front?.window ?? NSApp.keyWindow
    Task {
      let host = asked ?? open(.thisMac).window!
      let status: ServiceStatus
      do throws(ServiceProblem) { status = try await thisMac.bridge.status() } catch { return _ = await host.ask("The service can\u{2019}t be looked at", error.message, "OK", nil) }
      switch status.owner(appCLI: appCLI) {
      case .nobody: _ = await host.ask("There\u{2019}s no service on this Mac", "Nothing starts at login for Docsworth.", "OK", nil)
      case .other:
        _ = await host.ask("Another Docsworth installed the service", "This app uses it and leaves it as it is. To remove it, run `docsworth service uninstall` in a terminal.", "OK", nil)
      case .app, .gone:
        guard await host.ask("Remove Docsworth\u{2019}s service from this Mac?", "It stops now and no longer starts at login, so your browser and the extension can\u{2019}t open these folders either. Your folders, the list of them and the service\u{2019}s sign-in token stay.", "Remove") else { return }
        do throws(ServiceProblem) {
          try await thisMac.change { [appCLI] bridge throws(ServiceProblem) in
            _ = try await bridge.statusIfOurs(appCLI: appCLI)
            try await bridge.uninstall()
          }
        } catch { _ = await host.ask("The service couldn\u{2019}t be removed", error.message, "OK", nil) }
      }
    }
  }
}
