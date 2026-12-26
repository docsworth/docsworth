import AppKit

/// macOS's own panels, and the way out to the person's browser: set apart so a test can answer them.
@MainActor public struct Panels {
  public var chooseFolder: (NSWindow?) async -> URL?
  public var chooseFiles: (NSWindow, _ several: Bool) async -> [URL]?
  public var saveAs: (NSWindow, _ name: String) async -> URL?
  public var openOutside: (URL) -> Void

  public init(
    chooseFolder: @escaping (NSWindow?) async -> URL?, chooseFiles: @escaping (NSWindow, Bool) async -> [URL]?,
    saveAs: @escaping (NSWindow, String) async -> URL?, openOutside: @escaping (URL) -> Void
  ) {
    self.chooseFolder = chooseFolder
    self.chooseFiles = chooseFiles
    self.saveAs = saveAs
    self.openOutside = openOutside
  }

  public static let macOS = Panels(
    chooseFolder: { window in
      let panel = NSOpenPanel()
      panel.canChooseDirectories = true
      panel.canChooseFiles = false
      panel.canCreateDirectories = true
      panel.prompt = "Use This Folder"
      panel.message = "Choose the folder that holds your pages, or one to start in."
      return await show(panel, on: window) ? panel.url : nil
    },
    chooseFiles: { window, several in
      let panel = NSOpenPanel()
      panel.allowsMultipleSelection = several
      return await show(panel, on: window) ? panel.urls : nil
    },
    saveAs: { window, name in
      let panel = NSSavePanel()
      panel.nameFieldStringValue = name
      return await show(panel, on: window) ? panel.url : nil
    },
    openOutside: { NSWorkspace.shared.open($0) })

  private static func show(_ panel: NSSavePanel, on window: NSWindow?) async -> Bool {
    if let window { return await panel.beginSheetModal(for: window) == .OK }
    return await panel.begin() == .OK
  }
}

extension NSWindow {
  /// Asks with a sheet on this window. True for the first button, which Return presses.
  func ask(_ title: String, _ text: String = "", _ yes: String = "OK", _ no: String? = "Cancel") async -> Bool {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = text
    alert.addButton(withTitle: yes)
    if let no { alert.addButton(withTitle: no) }
    return await alert.beginSheetModal(for: self) == .alertFirstButtonReturn
  }
}
