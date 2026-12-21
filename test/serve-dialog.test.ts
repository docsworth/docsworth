import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dialogScript, type DialogResult, macDialog, outcome, pairingAsk, sanitizeLabel } from "../src/core/serve/dialog.js";
import { fakeSpawn } from "./helpers.js";

// The pairing dialog: the script osascript runs, how its output is read, and how it is run.

const HOSTILE = 'a" & (do shell script "x") & "¬b';

describe("the dialog script", () => {
  const TAIL = "Click Allow only if you just clicked Connect. If you didn't, click Not now.";
  const script = (asks: string) =>
    [
      "activate",
      `set r to display dialog ("${asks} asks to connect to \\"a?????do?shell?script??x???????b\\" on port 4747." & return & return & "${TAIL}") with title "Docsworth" buttons {"Not now", "Allow"} default button "Not now" cancel button "Not now" giving up after 120`,
      "return (button returned of r) & linefeed & ((gave up of r) as text)",
    ].join("\n");

  it("is exactly this for a hostile label, from the web app: no field to type in, Not now the default and cancel", () => {
    expect(dialogScript(HOSTILE, 4747, "page")).toBe(script("Docsworth in your browser"));
  });

  it("names the extension when the extension asked", () => {
    expect(dialogScript(HOSTILE, 4747, "extension")).toBe(script("The Docsworth browser extension"));
  });

  it("never asks for text, and Return never presses Allow: the only default button is Not now", () => {
    for (const who of ["page", "extension"] as const) {
      const s = dialogScript(HOSTILE, 4747, who);
      expect(s).not.toContain("default answer");
      expect(s).not.toContain("text returned");
      expect([...s.matchAll(/default button "([^"]*)"/g)].map((m) => m[1])).toEqual(["Not now"]);
      expect([...s.matchAll(/cancel button "([^"]*)"/g)].map((m) => m[1])).toEqual(["Not now"]);
    }
  });

  it("refuses a port that isn't one", () => {
    for (const p of [0, -1, 65536, 1.5, Number.NaN]) expect(() => dialogScript("x", p, "page")).toThrow(/not a port/);
  });
});

describe("the label", () => {
  it("keeps letters, digits, '.', '_', '/' and '-', and nothing else", () => {
    expect(sanitizeLabel("Ra-Labs-Eng/logos-knowledge")).toBe("Ra-Labs-Eng/logos-knowledge");
    expect(sanitizeLabel("my_repo.v2")).toBe("my_repo.v2");
  });

  it("turns quotes, backslashes, ¬, spaces, newlines and non-ASCII into ?", () => {
    for (const bad of ['"', "\\", "¬", " ", "\n", "\r", "\t", "é", "日", "😀"]) expect(sanitizeLabel(`a${bad}b`)).toBe("a?b");
  });

  it("turns bidi overrides and zero-width characters into ?", () => {
    for (const bad of ["\u202e", "\u2066", "\u2069", "\u200b", "\u200d", "\ufeff"]) expect(sanitizeLabel(`a${bad}b`)).toBe("a?b");
  });

  it("is at most 40 characters, even from 10 KB", () => {
    expect(sanitizeLabel("x".repeat(10_240))).toBe("x".repeat(40));
  });

  it("falls back to 'docsworth' when nothing is left", () => {
    expect(sanitizeLabel("")).toBe("docsworth");
  });
});

// What osascript returned on macOS 27.0, on 2026-11-28, with a person answering the earlier
// dialog, which had a field for a code (ABCD was typed). Return with a code typed pressed the
// cancel button while the dialog had no default button, which is why Not now is the default.
// With keyboard navigation on, Tab Tab Space and Shift-Tab Space each pressed Allow. A SIGTERM
// closed the dialog. The dialog without a field answers in two lines, the button and whether
// it gave up; that dialog's own answers are below. An answer in the earlier shape, three lines,
// is one this reading doesn't know, and fails.
const EARLIER = {
  allowCode: { exitCode: 0, stdout: "Allow\nfalse\nABCD\n", stderr: "" },
  allowEmpty: { exitCode: 0, stdout: "Allow\nfalse\n\n", stderr: "" },
  notNow: { exitCode: 1, stdout: "", stderr: "18:170: execution error: User canceled. (-128)\n" },
  escape: { exitCode: 1, stdout: "", stderr: "18:199: execution error: User canceled. (-128)\n" },
  returnWithCode: { exitCode: 1, stdout: "", stderr: "18:226: execution error: User canceled. (-128)\n" },
  giveUp: { exitCode: 0, stdout: "\ntrue\n\n", stderr: "" },
  sigterm: { exitCode: null, stdout: "", stderr: "" },
} satisfies Record<string, DialogResult>;
const ALLOW: DialogResult = { exitCode: 0, stdout: "Allow\nfalse\n", stderr: "" };
const GAVE_UP: DialogResult = { exitCode: 0, stdout: "\ntrue\n", stderr: "" };
const CANCELLED: DialogResult = EARLIER.notNow;

describe("reading what was recorded", () => {
  it("is declined for Not now, Escape, and Return", () => {
    for (const r of [EARLIER.notNow, EARLIER.escape, EARLIER.returnWithCode]) expect(outcome(r)).toBe("declined");
  });

  it("fails for a kill, and for any answer in the earlier dialog's shape, Allow with a code included", () => {
    for (const r of [EARLIER.sigterm, EARLIER.allowCode, EARLIER.allowEmpty, EARLIER.giveUp]) expect(outcome(r)).toBe("failed");
  });
});

describe("reading the result", () => {
  it("approves Allow, not given up, with nothing typed", () => {
    expect(outcome(ALLOW)).toBe("approved");
    expect(outcome({ ...ALLOW, stdout: "Allow\nfalse" })).toBe("approved"); // without the last newline
  });

  it("is expired when the dialog gave up", () => {
    expect(outcome(GAVE_UP)).toBe("expired");
    expect(outcome({ exitCode: 0, stdout: "Allow\ntrue\n", stderr: "" })).toBe("expired");
  });

  it("is declined for Not now or Escape (AppleScript's -128)", () => {
    expect(outcome(CANCELLED)).toBe("declined");
  });

  it("fails on anything else: a signal, another error, another button, a line too many or too few", () => {
    const failures: DialogResult[] = [
      { exitCode: null, stdout: "", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "execution error: No user interaction allowed. (-1713)" },
      { exitCode: 2, stdout: "Allow\nfalse\n", stderr: "" },
      { exitCode: 0, stdout: "Not now\nfalse\n", stderr: "" },
      { exitCode: 0, stdout: "Allow\nmaybe\n", stderr: "" },
      { exitCode: 0, stdout: "allow\nfalse\n", stderr: "" },
      { exitCode: 0, stdout: "Allow\nfalse\nK7Q4\n", stderr: "" },
      { exitCode: 0, stdout: "Allow\nfalse\n\n", stderr: "" },
      { exitCode: 0, stdout: "Allow\n", stderr: "" },
      { exitCode: 0, stdout: "Allow", stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ];
    for (const r of failures) expect([r.stdout, outcome(r)]).toEqual([r.stdout, "failed"]);
  });
});

describe("running the dialog", () => {
  it("runs /usr/bin/osascript with no arguments and the script on stdin", async () => {
    const { spawn, calls } = fakeSpawn();
    const run = macDialog(spawn)("the script");
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("/usr/bin/osascript");
    expect(calls[0]!.args).toEqual([]);
    expect(calls[0]!.stdin).toBe("the script");
    calls[0]!.child.finish(0, "Allow\nfalse\n");
    expect(await run.done).toEqual({ exitCode: 0, stdout: "Allow\nfalse\n", stderr: "" });
  });

  it("keeps at most 8 KB of output", async () => {
    const { spawn, calls } = fakeSpawn();
    const run = macDialog(spawn)("s");
    calls[0]!.child.finish(0, "x".repeat(20_000), "y".repeat(20_000));
    const r = await run.done;
    expect(r.stdout.length).toBe(8 * 1024);
    expect(r.stderr.length).toBe(8 * 1024);
  });

  it("rejects when osascript can't be spawned, or its stdin breaks", async () => {
    const a = fakeSpawn();
    const one = macDialog(a.spawn)("s");
    a.calls[0]!.child.emit("error", new Error("ENOENT"));
    await expect(one.done).rejects.toThrow("ENOENT");

    const b = fakeSpawn();
    const two = macDialog(b.spawn)("s");
    b.calls[0]!.child.stdin.emit("error", new Error("EPIPE"));
    await expect(two.done).rejects.toThrow("EPIPE");
  });

  it("reports a signal as a null exit code, which reads as a failure", async () => {
    const { spawn, calls } = fakeSpawn();
    const run = macDialog(spawn)("s");
    run.kill();
    expect(calls[0]!.child.killed).toEqual(["SIGTERM"]);
    calls[0]!.child.finish(null);
    const r = await run.done;
    expect(r.exitCode).toBeNull();
    expect(outcome(r)).toBe("failed");
  });
});

describe("the platform's runner", () => {
  it("exists on macOS only", () => {
    expect(pairingAsk("linux")).toBeUndefined();
    expect(pairingAsk("win32")).toBeUndefined();
    expect(typeof pairingAsk("darwin")).toBe("function"); // never called: it would show a dialog
  });

  it("is never built without an injected spawn in any test", () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        if (f === "node_modules" || f === "dist") return [];
        return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) ? [p] : [];
      });
    const tests = [...files("test"), ...readdirSync("packages").flatMap((p) => (statSync(join("packages", p, "test"), { throwIfNoEntry: false })?.isDirectory() ? files(join("packages", p, "test")) : []))];
    expect(tests.length).toBeGreaterThan(20);
    const offenders = tests.filter((f) => /macDialog\(\s*\)/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
