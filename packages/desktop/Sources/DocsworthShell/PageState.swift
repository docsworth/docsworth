/// What the web app says of its connection, on `<html data-dw-state>` (packages/web/src/page-state.ts).
public enum PageState: String, Sendable {
  case connecting, connected, unrevoked, disconnected, refused, expired
  /// Not `none`, which on an optional means there's no state at all.
  case noToken = "none"
}
