import AppKit

@testable import DocsworthShell

// Each case, by the name test/ runs it by. What it checks is the spec's "Verified by" for the
// requirement it names.

@MainActor let cases: [String: (Harness) async throws -> Void] = [
  // ThisMacCases.swift
  "opens-this-mac": opensThisMac, "five-windows": fiveWindows, "disconnect-stays": disconnectStays, "moves-port": movesPort, "service-ends": serviceEnds, "impostor": impostor, "port-race": portRace, "calls-waiting": callsWaiting, "ends-while-loading": endsWhileLoading, "ends-while-signing-in": endsWhileSigningIn, "edits-outlast": editsOutlast, "disconnect-cut-off": disconnectCutOff,
  "unit-untouched": unitUntouched, "new-version": newVersion, "older-service": olderService, "older-silent": olderSilent, "older-put-back": olderPutBack, "folders": folders, "team-server-here": teamServerHere,
  // PageCases.swift
  "links": links, "unsaved": unsaved, "tabs-and-titles": tabsAndTitles, "menus": menus, "browser-things": browserThings, "page-crash": pageCrash, "web-engine": webEngine,
  // TeamCases.swift
  "join": join, "remove-team": removeTeam, "remove-untold": removeUntold, "remove-stay": removeStay, "team-unreachable": teamUnreachable, "team-untrusted": teamUntrusted,
  // UpdateCases.swift
  "update": update, "update-clicked": updateClicked, "update-unsaved": updateUnsaved,
]

func need<T>(_ value: T?, line: UInt = #line) throws -> T {
  guard let value else { throw Failure("nothing there", line) }
  return value
}
