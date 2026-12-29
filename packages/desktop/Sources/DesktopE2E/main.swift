import AppKit
import DocsworthShell

// One end-to-end case, named by the first argument: the app's own windows, in this process, against
// the servers that test/ started. Prints what failed and exits 1, or exits 0.
setvbuf(stdout, nil, _IOLBF, 0)
// Started by an update that's now in place, with no case to run (UpdateCases): it says so and is done.
if CommandLine.arguments.count == 1, let file = Bundle.main.object(forInfoDictionaryKey: "E2EStarted") as? String {
  try Shell.Setup.bundled().version.write(toFile: file, atomically: true, encoding: .utf8)
  exit(0)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let name = CommandLine.arguments.dropFirst().first ?? ""
guard let run = cases[name] else {
  print("no case named \(name): \(cases.keys.sorted().joined(separator: ", "))")
  exit(2)
}
// Over when whoever started it is, stopped half-way too: one case leaves a page looping for ever.
let starter = ProcessInfo.processInfo.environment["E2E_STARTED_BY"].flatMap { Int32($0) } ?? getppid()
let started = KernelProcesses().watch(starter) { exit(3) }
Task { @MainActor in
  let test = Harness()
  do {
    try await run(test)
    await test.cleanUp()
    print("ok \(name)")
    exit(0)
  } catch {
    print("FAILED \(name): \(error)")
    print(await test.scene())
    await test.cleanUp()
    exit(1)
  }
}
app.run()
