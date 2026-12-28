import AppKit
import WebKit

@testable import DocsworthShell

@MainActor private func joined(_ t: Harness, _ who: String = "alice") async throws -> WebWindow {
  let link = try need(try await t.fixture("invite/\(who)") as? String)
  t.shell.join(try need(Invite(link)))
  let window = try need(t.shell.windows.last)
  try await t.click(window, "Connect")
  try await t.connected(window)
  return window
}

@MainActor private func tokens(_ t: Harness) async throws -> [[String: Any]] { try need(try await t.fixture("tokens") as? [[String: Any]]) }

/// R3, R13: joining takes the invite link and nothing of this Mac's: this case runs with no Node in the
/// app. The invite is used on the web app's own Connect, not before.
@MainActor func join(_ t: Harness) async throws {
  await t.shell.start()
  try t.expect(t.shell.welcomeWindow?.isVisible == true, "it didn't ask")
  let link = try need(try await t.fixture("invite/alice") as? String)
  t.shell.join(try need(Invite(link)))
  let window = try need(t.shell.windows.last)
  try await t.shows(window, "Connect")
  try t.equal(try await tokens(t).count, 0)
  try await t.click(window, "Connect")
  try await t.connected(window)
  try t.equal(try await tokens(t).map { $0["label"] as? String }, ["Docsworth app on macOS"])
  try t.expect(!window.path.contains("#i="), "the invite is still in the address")
  try t.expect(window.atFullSpeed == nil, "macOS may never slow the app, for a server it can't watch")
  // Opened again, the app goes straight there.
  t.launch()
  await t.shell.start()
  try await t.connected(try need(t.shell.windows.first))
}

/// R16: removing a team goes through its own Disconnect: the server takes no token of this app's after it,
/// and what the app kept is deleted.
@MainActor func removeTeam(_ t: Harness) async throws {
  let window = try await joined(t)
  let team = try need(window.connection)
  window.window?.makeKeyAndOrderFront(nil)
  try t.choose("Remove \(team.name)\u{2026}")
  try await t.until("the team's page") { t.shell.windows.count == 2 }
  let removing = t.shell.windows[1]
  try await t.press("Go On", on: removing)
  try await t.until("it says how") { removing.bar?.title.hasPrefix("Disconnect below") == true }
  try t.equal(try await tokens(t).count, 1)
  try await t.click(removing, "Disconnect this browser")
  try await t.until("the team is gone", .seconds(40)) { t.shell.connections.teams.isEmpty && t.shell.connections.storesToDelete.isEmpty }
  try t.equal(try await tokens(t).count, 0)
  try t.expect(!t.shell.windows.contains { $0.connection == team }, "its windows are still open")
  try t.expect(!(await WKWebsiteDataStore.allDataStoreIdentifiers).contains(team.id), "its data is still there")
}

/// R12, R16: another of the team's windows has unsaved edits. It's asked about once, and "Stay" ends the
/// removal: nothing of the team's is deleted. Asked again, "Leave" goes on with it.
@MainActor func removeStay(_ t: Harness) async throws {
  let editing = try await joined(t)
  let team = try need(editing.connection)
  // As an edit screen refuses to be left; the page's own would need a load to show one.
  func edits(_ window: WebWindow) async throws { try await t.js(window, "window.addEventListener('beforeunload', (e) => e.preventDefault()); 0") }
  try await edits(editing)
  func removes(withEdits: Bool = false) async throws -> WebWindow {
    let before = t.shell.windows.count
    Task { await t.shell.remove(team) }
    try await t.until("the team's page") { t.shell.windows.count == before + 1 }
    let removing = t.shell.windows[before]
    if withEdits {
      try await t.until("its page") { removing.state != nil }
      try await edits(removing)
    }
    try await t.press("Go On", on: removing)
    return removing
  }
  let removing = try await removes()
  try await t.click(removing, "Disconnect this browser")
  try await t.until("it asks about the edits") { editing.window?.attachedSheet != nil }
  // The removal's window goes on hearing its page meanwhile.
  await t.pause(.seconds(3))
  try await t.press("Stay", on: editing)
  await t.pause(.seconds(3))
  try t.expect(editing.window?.attachedSheet == nil, "it asked again")
  try t.expect(!removing.removing, "it's still removing the team")
  try t.equal(t.shell.connections.teams, [team])
  try t.equal(t.shell.windows.count, 2)

  removing.closeNow()
  // Given up while it asks, by its button or by closing its window: then "Leave" removes nothing either.
  for giveUp in [{ $0.act(.cancelRemoval) }, { $0.closeNow() }] as [@MainActor (WebWindow) -> Void] {
    let window = try await removes()
    try await t.until("it asks about the edits") { editing.window?.attachedSheet != nil }
    giveUp(window)
    try await t.press("Leave", on: editing)
    await t.pause(.seconds(1))
    try t.equal(t.shell.connections.teams, [team])
    try t.expect(t.shell.windows.contains { $0 === editing }, "the window with the edits was closed")
    window.closeNow()
  }

  // The window it's removed in is asked about too.
  let last = try await removes(withEdits: true)
  try await t.press("Leave", on: editing)
  try await t.press("Stay", on: last)
  await t.pause(.seconds(1))
  try t.equal(t.shell.connections.teams, [team])
  last.closeNow()

  // So is one typed in while another was asked about.
  let (clean, asked) = (t.shell.open(team.target), t.shell.open(team.target))
  editing.closeNow()
  for window in [clean, asked] { try await t.until("its page") { window.state != nil } }
  try await edits(asked)
  let again = try await removes()
  try await t.until("it asks about the edits") { asked.window?.attachedSheet != nil }
  try await edits(clean)
  try await t.press("Leave", on: asked)
  try await t.press("Stay", on: clean)
  await t.pause(.seconds(1))
  try t.equal(t.shell.connections.teams, [team])
  for window in [again, clean] { window.closeNow() }

  // Connected again while one was asked about: there's a sign-in to revoke once more.
  let removal = try await removes()
  try await t.until("it asks about the edits") { asked.window?.attachedSheet != nil }
  let joinedAgain = try await joined(t)
  try await t.press("Leave", on: asked)
  try await t.until("it says to disconnect again") { removal.bar?.title.hasPrefix("Disconnect below") == true }
  await t.pause(.seconds(2))
  try t.equal(t.shell.connections.teams, [team])
  try t.expect(t.shell.windows.contains { $0 === joinedAgain }, "the window that connected again was closed")
  try t.equal(try await tokens(t).count, 1)

  try await t.click(removal, "Disconnect this browser")
  try await t.press("Leave", on: asked)
  try await t.until("the team is gone", .seconds(40)) { t.shell.connections.teams.isEmpty && t.shell.connections.storesToDelete.isEmpty }
}

/// R16: the server can't take the revoke: the data stays, the page says so, and Try again revokes it later.
@MainActor func removeUntold(_ t: Harness) async throws {
  let window = try await joined(t)
  let team = try need(window.connection)
  try await t.fixture("revoke-fails/yes")
  Task { await t.shell.remove(team) }
  try await t.until("the team's page") { t.shell.windows.count == 2 }
  let removing = t.shell.windows[1]
  try await t.press("Go On", on: removing)
  try await t.until("connected") { removing.state == .connected }
  try await t.click(removing, "Disconnect this browser")
  try await t.until("it says the server wasn't told") { removing.state == .unrevoked && removing.bar?.title.hasSuffix("told") == true }
  await t.pause(.seconds(2))
  try t.equal(t.shell.connections.teams, [team])
  try t.equal(try await tokens(t).count, 1)
  try await t.fixture("revoke-fails/no")
  try await t.click(removing, "Try again")
  try await t.until("the team is gone", .seconds(40)) { t.shell.connections.teams.isEmpty && t.shell.connections.storesToDelete.isEmpty }
  try t.equal(try await tokens(t).count, 0)
}

/// R16: the team's server is gone: the app says so, and removes the team anyway when told to.
@MainActor func teamUnreachable(_ t: Harness) async throws {
  let window = try await joined(t)
  let team = try need(window.connection)
  window.closeNow()
  try await t.fixture("stop")
  Task { await t.shell.remove(team) }
  try await t.until("the team's page") { t.shell.windows.count == 1 }
  let removing = t.shell.windows[0]
  // As a person finds it, who takes longer to answer than the page to fail.
  try await t.until("it can't be reached") { (removing.notice ?? nil)?.actions == [.tryAgain] }
  try await t.press("Go On", on: removing)
  try await t.until("it can be removed anyway") { removing.bar?.actions == [.removeAnyway, .cancelRemoval] }
  removing.act(.tryAgain)
  try await t.until("it still can't be reached") { (removing.notice ?? nil)?.actions == [.tryAgain, .removeAnyway] }
  try t.equal(t.shell.connections.teams, [team])
  removing.act(.removeAnyway)
  try await t.until("the team is gone", .seconds(40)) { t.shell.connections.teams.isEmpty && t.shell.connections.storesToDelete.isEmpty }
}

/// A certificate this Mac doesn't trust: said, with no way past it.
@MainActor func teamUntrusted(_ t: Harness) async throws {
  t.launch { $0.trusts = nil }
  t.shell.join(try need(Invite(try need(try await t.fixture("invite/alice") as? String))))
  let window = t.shell.windows[0]
  try await t.until("it says so") { (window.notice ?? nil)?.title.hasPrefix("The app can\u{2019}t tell that this is") == true }
  try t.equal((window.notice ?? nil)?.actions, [.tryAgain])
}
