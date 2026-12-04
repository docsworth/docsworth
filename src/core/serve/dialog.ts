import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";

// The native dialog that approves pairing a browser extension with `docsworth serve`. Only
// a person at this machine can answer it: a browser extension can forge an `Origin` and
// script any 127.0.0.1 page, but it can't click a native dialog, and neither can a program
// running under another account. So the dialog asks for the code the extension shows and
// never shows it, and approval is read only from osascript's own output.

/** What osascript printed and how it exited. `exitCode` is null when a signal ended it. */
export interface DialogResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Shows a dialog script. `kill()` closes the dialog; `done` then settles as a failure. */
export type Ask = (script: string) => { done: Promise<DialogResult>; kill(): void };

export type DialogOutcome = "approved" | "mismatch" | "declined" | "expired" | "failed";

/** The dialog gives up on its own after this long. */
export const DIALOG_GIVE_UP_S = 120;
const OSASCRIPT = "/usr/bin/osascript";
const MAX_OUTPUT = 8 * 1024;
const KILL_GRACE_MS = 1000;

/**
 * The repo's name as the dialog shows it. It comes from the repo's config, which in a
 * cloned repo someone else wrote: only letters, digits, `.`, `_`, `/` and `-` survive, so it
 * can't carry quotes, instructions with spaces, or characters that reorder the text.
 */
export function sanitizeLabel(s: string): string {
  const label = [...s.slice(0, 160)]
    .slice(0, 40)
    .map((c) => (/^[A-Za-z0-9._/-]$/.test(c) ? c : "?"))
    .join("");
  return label || "docsworth";
}

/** An AppleScript string literal. */
export const str = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * The script osascript runs, on its stdin. Not now is both the default and the cancel
 * button, so Return and Escape decline, and Allow takes a click (or, with macOS keyboard
 * navigation on, Tab to it and Space). Recorded on macOS 27: with no default button, Return
 * after typing the code pressed the cancel button anyway, so the default is made explicit and
 * the text says to click Allow. It returns the button, whether it gave up, and the typed
 * text, one per line. The code is never in it.
 */
export function dialogScript(label: string, port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`not a port: ${port}`);
  const text = [
    str(`Something asked to connect to "${sanitizeLabel(label)}" on port ${port}.`),
    "return",
    "return",
    str("If you just clicked Connect in the Docsworth extension yourself, type the code it shows, then click Allow. If you didn't, click Not now."),
  ].join(" & ");
  return [
    "activate",
    `set r to display dialog (${text}) with title "Docsworth" default answer "" buttons {"Not now", "Allow"} default button "Not now" cancel button "Not now" giving up after ${DIALOG_GIVE_UP_S}`,
    "return (button returned of r) & linefeed & ((gave up of r) as text) & linefeed & (text returned of r)",
  ].join("\n");
}

/**
 * What the person did, from osascript's result alone. Approved only when osascript exited 0,
 * the button was Allow, the dialog didn't give up, and the typed text is the code. Anything
 * this doesn't recognise is a failure, never an approval.
 */
export function outcome(r: DialogResult, code: string): DialogOutcome {
  if (r.exitCode === 1 && r.stderr.includes("(-128)")) return "declined"; // Not now, or Escape
  if (r.exitCode !== 0) return "failed";
  const [button, gaveUp, ...typed] = r.stdout.split("\n");
  if (gaveUp === "true") return "expired";
  if (button !== "Allow" || gaveUp !== "false") return "failed";
  return typed.join("\n").trim().toUpperCase() === code ? "approved" : "mismatch";
}

/** Runs dialog scripts through osascript, the script on stdin so it is never in a command line. */
export function macDialog(spawn: typeof nodeSpawn = nodeSpawn): Ask {
  return (script) => {
    let child: ChildProcess | undefined;
    const done = new Promise<DialogResult>((resolve, reject) => {
      child = spawn(OSASCRIPT, [], { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const keep = (acc: string, d: string) => (acc.length >= MAX_OUTPUT ? acc : (acc + d).slice(0, MAX_OUTPUT));
      child.stdout!.setEncoding("utf8").on("data", (d: string) => (stdout = keep(stdout, d)));
      child.stderr!.setEncoding("utf8").on("data", (d: string) => (stderr = keep(stderr, d)));
      child.once("error", reject);
      child.stdin!.once("error", reject); // osascript gone before it read the script
      child.once("close", (exitCode: number | null) => resolve({ exitCode, stdout, stderr }));
      child.stdin!.end(script);
    });
    return {
      done,
      kill() {
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        child.kill("SIGTERM");
        const c = child;
        setTimeout(() => {
          if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
        }, KILL_GRACE_MS).unref();
      },
    };
  };
}

/** The dialog runner for this platform: macOS only, for now. Elsewhere, pairing answers 503. */
export function pairingAsk(platform: NodeJS.Platform): Ask | undefined {
  return platform === "darwin" ? macDialog() : undefined;
}
