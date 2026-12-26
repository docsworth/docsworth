import Foundation

/// The app's preferences, in no file: macOS writes one back to the person's own Library after its domain is removed.
public final class KeptInMemory: UserDefaults {
  public private(set) var values: [String: Any] = [:]
  public override func object(forKey key: String) -> Any? { values[key] }
  public override func data(forKey key: String) -> Data? { values[key] as? Data }
  public override func set(_ value: Any?, forKey key: String) { values[key] = value }
  public override func removeObject(forKey key: String) { values[key] = nil }
}
