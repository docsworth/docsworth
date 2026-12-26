import WebKit

/// The three things the app asks a page (R11): whether it has unsaved edits, whether it's connected, and
/// its name. Asked from a script world of the app's own, so the page sees nothing of it; and with a
/// limit, since a page that hangs never answers.
@MainActor enum PageQuestions {
  private static let world = WKContentWorld.world(name: "docsworth-app")

  /// nil when it doesn't say. Asked as a browser asks before it leaves: the web app refuses when there are some.
  static func unsaved(_ page: WKWebView) async -> Bool? {
    await ask(#"!window.dispatchEvent(new Event("beforeunload", { cancelable: true }))"#, page) as? Bool
  }

  struct About: Equatable {
    var state: PageState?
    var title: String?
  }

  static func about(_ page: WKWebView) async -> About? {
    guard let said = await ask("(({ dwState, dwTitle }) => [dwState ?? null, dwTitle ?? null])(document.documentElement.dataset)", page) as? [Any], said.count == 2
    else { return nil }
    return About(state: (said[0] as? String).flatMap(PageState.init), title: said[1] as? String)
  }

  private static func ask(_ script: String, _ page: WKWebView) async -> Any? {
    let answer = OneAnswer()
    return await withCheckedContinuation { next in
      answer.next = next
      page.evaluateJavaScript(script, in: nil, in: world) { result in answer.say(try? result.get()) }
      DispatchQueue.main.asyncAfter(deadline: .now() + 1) { answer.say(nil) }
    }
  }

  @MainActor private final class OneAnswer {
    var next: CheckedContinuation<Any?, Never>?
    func say(_ value: sending Any?) {
      next?.resume(returning: value)
      next = nil
    }
  }
}
