import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dialogScript, type DialogResult, macDialog, outcome, pairingAsk, sanitizeLabel } from "../src/core/serve/dialog.js";
import { fakeSpawn } from "./helpers.js";

// The pairing dialog: the script osascript runs, how its output is read, and how it is run.

const HOSTILE = 'a" & (do shell script "x") & "¬b';

describe("the dialog script", () => {
  it("is exactly this for a hostile label: Not now is the default and cancels, the code absent", () => {
    expect(dialogScript(HOSTILE, 4747)).toBe(
      [
        "activate",
        'set r to display dialog ("Something asked to connect to \\"a?????do?shell?script??x???????b\\" on port 4747." & return & return & "If you just clicked Connect in the Docsworth extension yourself, type the code it shows, then click Allow. If you didn\'t, click Not now.") with title "Docsworth" default answer "" buttons {"Not now", "Allow"} default button "Not now" cancel button "Not now" giving up after 120',
        "return (button returned of r) & linefeed & ((gave up of r) as text) & linefeed & (text returned of r)",
      ].join("\n"),
    );
    // Return must never press Allow: the only default button is Not now.
    expect([...dialogScript(HOSTILE, 4747).matchAll(/default button "([^"]*)"/g)].map((m) => m[1])).toEqual(["Not now"]);
  });

  it("refuses a port that isn't one", () => {
    for (const p of [0, -1, 65536, 1.5, Number.NaN]) expect(() => dialogScript("x", p)).toThrow(/not a port/);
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

// What osascript returned on macOS 27.0, on 2026-11-28, with a person answering dialogs of
// this shape (the code typed was ABCD). Return with a code typed pressed the cancel button
// while the dialog had no default button, which is why Not now is now the default. With
// keyboard navigation on, Tab Tab Space and Shift-Tab Space each pressed Allow, with the
// field empty. A SIGTERM closed the dialog.
const RECORDED = {
  allowCode: { exitCode: 0, stdout: "Allow\nfalse\nABCD\n", stderr: "" },
  allowEmpty: { exitCode: 0, stdout: "Allow\nfalse\n\n", stderr: "" },
  notNow: { exitCode: 1, stdout: "", stderr: "18:170: execution error: User canceled. (-128)\n" },
  escape: { exitCode: 1, stdout: "", stderr: "18:199: execution error: User canceled. (-128)\n" },
  returnWithCode: { exitCode: 1, stdout: "", stderr: "18:226: execution error: User canceled. (-128)\n" },
  giveUp: { exitCode: 0, stdout: "\ntrue\n\n", stderr: "" },
  nonAscii: { exitCode: 0, stdout: "Allow\nfalse\nÄÖ€ß\n", stderr: "" },
  tabTabSpace: { exitCode: 0, stdout: "Allow\nfalse\n\n", stderr: "" },
  shiftTabSpace: { exitCode: 0, stdout: "Allow\nfalse\n\n", stderr: "" },
  sigterm: { exitCode: null, stdout: "", stderr: "" },
} satisfies Record<string, DialogResult>;
const CODE = "K7Q4";
const RECORDED_GIVE_UP: DialogResult = RECORDED.giveUp;
const allow = (typed: string): DialogResult => ({ exitCode: 0, stdout: `Allow\nfalse\n${typed}\n`, stderr: "" });
const CANCELLED: DialogResult = RECORDED.notNow;

describe("reading what was recorded", () => {
  it("approves only Allow with the code typed", () => {
    expect(outcome(RECORDED.allowCode, "ABCD")).toBe("approved");
    expect(outcome(RECORDED.allowCode, CODE)).toBe("mismatch");
  });

  it("is a mismatch for Allow with the field empty or another code, however Allow was pressed", () => {
    for (const r of [RECORDED.allowEmpty, RECORDED.nonAscii, RECORDED.tabTabSpace, RECORDED.shiftTabSpace]) expect(outcome(r, "ABCD")).toBe("mismatch");
  });

  it("is declined for Not now, Escape, and Return", () => {
    for (const r of [RECORDED.notNow, RECORDED.escape, RECORDED.returnWithCode]) expect(outcome(r, "ABCD")).toBe("declined");
  });

  it("is expired for a give-up, and failed for a kill", () => {
    expect(outcome(RECORDED.giveUp, "ABCD")).toBe("expired");
    expect(outcome(RECORDED.sigterm, "ABCD")).toBe("failed");
  });
});

describe("reading the result", () => {
  it("approves only Allow, not given up, with the code", () => {
    expect(outcome(allow(CODE), CODE)).toBe("approved");
  });

  it("accepts the code in lower case or with spaces around it", () => {
    expect(outcome(allow("k7q4"), CODE)).toBe("approved");
    expect(outcome(allow("  K7Q4 "), CODE)).toBe("approved");
  });

  it("is a mismatch for a wrong code, an empty field, or extra text", () => {
    for (const typed of ["", "K7Q5", "K7Q4, gave up:false", "K7Q4\nK7Q4", "K7:Q4", "ÄÖ€ß"]) expect(outcome(allow(typed), CODE)).toBe("mismatch");
  });

  it("is expired when the dialog gave up, whatever else it says", () => {
    expect(outcome(RECORDED_GIVE_UP, CODE)).toBe("expired");
    expect(outcome({ exitCode: 0, stdout: `Allow\ntrue\n${CODE}\n`, stderr: "" }, CODE)).toBe("expired");
  });

  it("is declined for Not now or Escape (AppleScript's -128)", () => {
    expect(outcome(CANCELLED, CODE)).toBe("declined");
  });

  it("fails on anything else: a signal, another error, another button, a malformed line", () => {
    const failures: DialogResult[] = [
      { exitCode: null, stdout: "", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "execution error: No user interaction allowed. (-1713)" },
      { exitCode: 2, stdout: `Allow\nfalse\n${CODE}\n`, stderr: "" },
      { exitCode: 0, stdout: `Not now\nfalse\n${CODE}\n`, stderr: "" },
      { exitCode: 0, stdout: `Allow\nmaybe\n${CODE}\n`, stderr: "" },
      { exitCode: 0, stdout: `allow\nfalse\n${CODE}\n`, stderr: "" },
      { exitCode: 0, stdout: "", stderr: "" },
    ];
    for (const r of failures) expect(outcome(r, CODE)).toBe("failed");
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
    calls[0]!.child.finish(0, `Allow\nfalse\n${CODE}\n`);
    expect(await run.done).toEqual({ exitCode: 0, stdout: `Allow\nfalse\n${CODE}\n`, stderr: "" });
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
    expect(outcome(r, CODE)).toBe("failed");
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
