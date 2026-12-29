import AppKit
import Sparkle

/// Updates of the app itself, by Sparkle (R20). Only a download has them: the release script gives it an
/// address to ask and the key its updates are signed with. One built from source has neither, and asks nothing.
@MainActor public final class Updates: NSObject, NSMenuItemValidation {
  private let updater: SPUUpdater

  /// nil for an app with no address to ask. `driver` is what the person sees, which a test answers in their place.
  public init?(_ bundle: Bundle = .main, driver: (any SPUUserDriver)? = nil) {
    guard bundle.object(forInfoDictionaryKey: "SUFeedURL") != nil else { return nil }
    updater = SPUUpdater(hostBundle: bundle, applicationBundle: bundle, userDriver: driver ?? SPUStandardUserDriver(hostBundle: bundle, delegate: nil), delegate: nil)
    super.init()
  }

  /// From here it checks once a day, once the person has said it may: Sparkle asks at the second start.
  func start() {
    // Refused only for a bundle that's built wrong. The app is as good without: the menu's items stay grey.
    do { try updater.start() } catch { NSLog("no updates: %@", error.localizedDescription) }
  }

  @objc public func check(_ sender: Any?) { updater.checkForUpdates() }
  @objc func checkDaily(_ sender: Any?) { updater.automaticallyChecksForUpdates.toggle() }

  public func validateMenuItem(_ item: NSMenuItem) -> Bool {
    if item.action == #selector(checkDaily) {
      item.state = updater.automaticallyChecksForUpdates ? .on : .off
      return true
    }
    return updater.canCheckForUpdates
  }
}
