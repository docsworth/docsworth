import AppKit

/// The menu bar. No item takes a key the web app uses (R14): ⌘E isn't "Use Selection for Find", and
/// ⌥⌘M isn't "Minimize All". Find's ⌘F and ⌘G are the web app's too, in its editor: WebKit offers a key to the page
/// before the menu, and the page keeps these only there.
@MainActor enum Menus {
  static func bar(_ shell: Shell) -> NSMenu {
    let bar = NSMenu()
    let windows = menu("Window", [
      item("Minimize", #selector(NSWindow.performMiniaturize), "m"),
      item("Zoom", #selector(NSWindow.performZoom)),
      .separator(),
      item("Bring All to Front", #selector(NSApplication.arrangeInFront)),
    ])
    let connections = menu("Connections", [])
    connections.delegate = shell
    let services = NSMenu(title: "Services")
    let servicesItem = NSMenuItem(title: "Services", action: nil, keyEquivalent: "")
    servicesItem.submenu = services
    for each in [
      menu("Docsworth", [
        item("About Docsworth", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
      ] + (shell.updates.map { [
        item("Check for Updates\u{2026}", #selector(Updates.check), to: $0),
        item("Check for Updates Daily", #selector(Updates.checkDaily), to: $0),
      ] } ?? []) + [
        .separator(),
        item("Remove Docsworth\u{2019}s Service\u{2026}", #selector(Shell.removeService), to: shell),
        .separator(),
        servicesItem,
        .separator(),
        item("Hide Docsworth", #selector(NSApplication.hide), "h"),
        item("Hide Others", #selector(NSApplication.hideOtherApplications), "h", [.command, .option]),
        item("Show All", #selector(NSApplication.unhideAllApplications)),
        .separator(),
        item("Quit Docsworth", #selector(NSApplication.terminate), "q"),
      ]),
      menu("File", [
        item("New Window", #selector(Shell.newWindow), "n", to: shell),
        item("New Tab", #selector(Shell.newTabHere), "t", to: shell),
        .separator(),
        item("Close", #selector(NSWindow.performClose), "w"),
        .separator(),
        item("Print\u{2026}", #selector(WebWindow.printPage), "p"),
      ]),
      menu("Edit", [
        item("Undo", Selector(("undo:")), "z"),
        item("Redo", Selector(("redo:")), "z", [.command, .shift]),
        .separator(),
        item("Cut", #selector(NSText.cut), "x"),
        item("Copy", #selector(NSText.copy(_:)), "c"),
        item("Paste", #selector(NSText.paste), "v"),
        item("Paste and Match Style", #selector(NSTextView.pasteAsPlainText), "v", [.command, .option, .shift]),
        item("Select All", #selector(NSText.selectAll), "a"),
        .separator(),
        item("Find\u{2026}", #selector(WebWindow.findOnPage), "f"),
        item("Find Next", #selector(WebWindow.findNext), "g"),
        item("Find Previous", #selector(WebWindow.findPrevious), "g", [.command, .shift]),
      ]),
      menu("View", [
        item("Reload", #selector(WebWindow.reloadPage), "r"),
        .separator(),
        item("Actual Size", #selector(WebWindow.actualSize), "0"),
        item("Zoom In", #selector(WebWindow.zoomPageIn), "+"),
        item("Zoom Out", #selector(WebWindow.zoomPageOut), "-"),
      ]),
      menu("Go", [
        item("Back", #selector(WebWindow.pageBack), "["),
        item("Forward", #selector(WebWindow.pageForward), "]"),
      ]),
      connections,
      windows,
    ] {
      let top = NSMenuItem(title: each.title, action: nil, keyEquivalent: "")
      top.submenu = each
      bar.addItem(top)
    }
    NSApp.servicesMenu = services
    NSApp.windowsMenu = windows
    return bar
  }

  static func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
    let menu = NSMenu(title: title)
    menu.items = items
    return menu
  }

  static func item(_ title: String, _ action: Selector?, _ key: String = "", _ modifiers: NSEvent.ModifierFlags = .command, to target: AnyObject? = nil) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
    item.keyEquivalentModifierMask = modifiers
    item.target = target
    return item
  }
}
