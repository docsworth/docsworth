import AppKit
import Sparkle

@testable import DocsworthShell

/// The person at Sparkle's windows, who says yes to everything. Notes how it ended.
@MainActor final class SaysYes: NSObject, SPUUserDriver {
  private(set) var offered: String?
  private(set) var end: String?
  private(set) var isInstalling = false

  private func ended(_ error: any Error) {
    var error = error as NSError
    var codes = ["\(error.code)"]
    while let under = error.userInfo[NSUnderlyingErrorKey] as? NSError { (error, codes) = (under, codes + ["\(under.code)"]) }
    end = "\(codes.joined(separator: " from ")): \(error.localizedDescription)"
  }

  func show(_ request: SPUUpdatePermissionRequest, reply: @escaping (SUUpdatePermissionResponse) -> Void) { reply(SUUpdatePermissionResponse(automaticUpdateChecks: false, sendSystemProfile: false)) }
  func showUserInitiatedUpdateCheck(cancellation: @escaping () -> Void) {}
  func showUpdateFound(with item: SUAppcastItem, state: SPUUserUpdateState, reply: @escaping (SPUUserUpdateChoice) -> Void) {
    offered = item.versionString
    reply(.install)
  }
  func showUpdateReleaseNotes(with data: SPUDownloadData) {}
  func showUpdateReleaseNotesFailedToDownloadWithError(_ error: any Error) {}
  func showUpdateNotFoundWithError(_ error: any Error, acknowledgement: @escaping () -> Void) { ended(error); acknowledgement() }
  func showUpdaterError(_ error: any Error, acknowledgement: @escaping () -> Void) { ended(error); acknowledgement() }
  func showDownloadInitiated(cancellation: @escaping () -> Void) {}
  func showDownloadDidReceiveExpectedContentLength(_ length: UInt64) {}
  func showDownloadDidReceiveData(ofLength length: UInt64) {}
  func showDownloadDidStartExtractingUpdate() {}
  func showExtractionReceivedProgress(_ progress: Double) {}
  func showReady(toInstallAndRelaunch reply: @escaping (SPUUserUpdateChoice) -> Void) { reply(.install) }
  func showInstallingUpdate(withApplicationTerminated terminated: Bool, retryTerminatingApplication: @escaping () -> Void) { isInstalling = true }
  func showUpdateInstalledAndRelaunched(_ relaunched: Bool, acknowledgement: @escaping () -> Void) { acknowledgement() }
  func dismissUpdateInstallation() {}
}

@MainActor private func checking(_ t: Harness, offering: Bool = true) throws -> SaysYes {
  let person = SaysYes()
  try have(t, try need(Updates(driver: person)))
  if offering { try t.choose("Check for Updates\u{2026}") }
  return person
}

@MainActor private func have(_ t: Harness, _ updates: Updates) throws {
  t.launch { $0.updates = updates }
  // As in the app: Sparkle has it quit, and the shell is asked whether it may.
  NSApp.delegate = t.shell
  updates.start()
}

/// R20: a person takes an update in the windows they get, button by button. It ends this app, and starts the new version.
@MainActor func updateClicked(_ t: Harness) async throws {
  try have(t, try need(Updates()))
  try t.choose("Check for Updates\u{2026}")
  for title in ["Install Update", "Install and Relaunch"] {
    var button: NSButton?
    try await t.until("a button \"\(title)\"", .seconds(200)) {
      button = NSApp.windows.filter(\.isVisible).lazy.compactMap { t.button(title, in: $0.contentView) }.first { $0.isEnabled }
      return button != nil
    }
    await t.pause(.seconds(1))
    // For whoever wants to see it.
    if let file = t.environment["E2E_PICTURE"], let view = button?.window?.contentView?.superview, let picture = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
      view.cacheDisplay(in: view.bounds, to: picture)
      try picture.representation(using: .png, properties: [:])?.write(to: URL(filePath: "\(file) \(title).png"))
    }
    button?.performClick(nil)
  }
  await t.pause(.seconds(60))
  throw Failure("it wasn't ended")
}

/// R20: this copy of the app looks for an update and takes whatever it's offered.
@MainActor func update(_ t: Harness) async throws {
  let person = try checking(t)
  // Long: a busy Mac takes a minute to look at a disk image.
  try await t.until("it ends", .seconds(200)) { person.end != nil }
  print("offered \(person.offered ?? "nothing"), ended with \(person.end!)")
}

/// R20: an update waits for the answer about unsaved edits, as quitting does, and an app that stays open keeps its version.
@MainActor func updateUnsaved(_ t: Harness) async throws {
  let person = try checking(t, offering: false)
  let window = t.shell.open(.thisMac, "/r/acme/p/rb-deploy-prod/edit")
  try await t.connected(window)
  try await t.until("the editor") { try await t.editorIsThere(window) }
  try await t.type(window, "Unsaved words. ")
  try t.choose("Check for Updates\u{2026}")
  try await t.press("Stay", on: window, .seconds(150))
  try t.expect(person.isInstalling, "it was asked before the update was ready")
  await t.pause(.seconds(3))
  try t.expect(await t.editorText(window).contains("Unsaved words."), "the words are gone")
  try t.equal(try await t.fixture("installed") as? String, "1.0.0")
  // The update is still there for when the person does quit, which ends this app.
  // (From the run loop, as a menu does it: called in this task, it would keep the main queue its own answer needs.)
  NSApp.perform(#selector(NSApplication.terminate), with: nil, afterDelay: 0)
  try await t.press("Leave", on: window)
  await t.pause(.seconds(30))
  throw Failure("it didn't quit")
}
