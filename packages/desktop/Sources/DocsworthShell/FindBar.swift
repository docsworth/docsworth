import AppKit
import WebKit

/// Finding words on the page: Return for the next, Shift-Return for the one before, Esc to close.
@MainActor final class FindBar: NSStackView, NSSearchFieldDelegate {
  private let field = NSSearchField()
  private let none = NSTextField(labelWithString: "Not found")
  private let page: () -> WKWebView?
  private let close: () -> Void

  init(page: @escaping () -> WKWebView?, close: @escaping () -> Void) {
    self.page = page
    self.close = close
    super.init(frame: .zero)
    edgeInsets = NSEdgeInsets(top: 6, left: 16, bottom: 6, right: 16)
    field.placeholderString = "Find on this page"
    field.delegate = self
    field.widthAnchor.constraint(equalToConstant: 280).isActive = true
    none.textColor = .secondaryLabelColor
    none.isHidden = true
    let done = NSButton(title: "Done", target: self, action: #selector(finish))
    addView(none, in: .trailing)
    addView(field, in: .trailing)
    for button in [NSButton(title: "Previous", target: self, action: #selector(previous)), NSButton(title: "Next", target: self, action: #selector(next)), done] {
      button.controlSize = .small
      button.bezelStyle = .rounded
      addView(button, in: .trailing)
    }
  }

  @available(*, unavailable) required init?(coder: NSCoder) { nil }

  func begin() {
    window?.makeFirstResponder(field)
    field.selectText(nil)
  }

  @objc func next() { find(backwards: false) }
  @objc func previous() { find(backwards: true) }
  @objc func finish() { close() }

  func find(_ text: String? = nil, backwards: Bool) {
    if let text { field.stringValue = text }
    guard let page = page(), !field.stringValue.isEmpty else { return }
    let how = WKFindConfiguration()
    how.backwards = backwards
    how.wraps = true
    page.find(field.stringValue, configuration: how) { [none] result in none.isHidden = result.matchFound }
  }

  func control(_ control: NSControl, textView: NSTextView, doCommandBy command: Selector) -> Bool {
    switch command {
    case #selector(NSResponder.insertNewline):
      find(backwards: NSApp.currentEvent?.modifierFlags.contains(.shift) == true)
      return true
    case #selector(NSResponder.cancelOperation):
      close()
      return true
    default: return false
    }
  }

  func controlTextDidChange(_ note: Notification) { none.isHidden = true }
}
