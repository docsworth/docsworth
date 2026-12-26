import AppKit
import DocsworthShell

// The app: everything it does is in DocsworthShell, where it's tested.
let app = NSApplication.shared
let shell = Shell(.bundled())
app.delegate = shell
app.setActivationPolicy(.regular)
app.run()
