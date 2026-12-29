import AppKit
import Testing

@testable import DocsworthShell

@Suite("the menus") @MainActor struct MenusTests {
  /// Every item, but the ones AppKit fills in itself.
  private func items(_ menu: NSMenu) -> [NSMenuItem] { menu.items.flatMap { [$0] + ($0.submenu.map(items) ?? []) } }

  private var bar: NSMenu {
    _ = NSApplication.shared
    return Menus.bar(Shell(Shell.Setup(node: "", cli: "", version: "0.0.1", bundle: URL(filePath: "/"), environment: [:])))
  }

  /// A menu sends its action with one argument, itself. `#selector(NSText.copy)` is NSObject's `copy`, which has none and
  /// duplicates the object: chosen, it ended the app.
  @Test("send only what takes one argument") func arguments() {
    let actions = items(bar).filter { $0.submenu == nil }.compactMap { item in item.action.map { (item.title, NSStringFromSelector($0)) } }
    #expect(actions.count > 25)
    for (title, action) in actions { #expect(action.hasSuffix(":") && action.filter { $0 == ":" }.count == 1, "\"\(title)\" sends \(action)") }
  }

  /// By name, since a wrong one can take one argument too. Not by copying, which would take the clipboard of whoever runs this.
  @Test("send Edit's own actions") func edit() throws {
    let edit = try #require(bar.items.first { $0.title == "Edit" }?.submenu)
    let sent = Dictionary(uniqueKeysWithValues: edit.items.compactMap { item in item.action.map { (item.title, NSStringFromSelector($0)) } })
    for (title, action) in ["Undo": "undo:", "Redo": "redo:", "Cut": "cut:", "Copy": "copy:", "Paste": "paste:", "Paste and Match Style": "pasteAsPlainText:", "Select All": "selectAll:"] {
      #expect(sent[title] == action)
    }
  }
}
