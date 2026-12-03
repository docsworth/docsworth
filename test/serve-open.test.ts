import { describe, expect, it, vi } from "vitest";
import { type Ask, type DialogResult, macDialog } from "../src/core/serve/dialog.js";
import { maybeOpen, openInBrowser, type OpenConditions, openScript, shouldOpen } from "../src/core/serve/open-browser.js";
import { fakeSpawn } from "./helpers.js";

// serve opening the web app itself: when, with what, and how, the link never in a command line.

const CODE = "AbCdEfGhIjKlMnOpQrStUv";
const LINK = `http://127.0.0.1:4747/#c=${CODE}`;
const YES: OpenConditions = { open: true, isTTY: true, platform: "darwin", hasApp: true, env: {} };
const tick = () => new Promise((r) => setImmediate(r));

describe("when serve opens the browser", () => {
  it("opens for a person at a terminal on macOS, with the app built", () => {
    expect(shouldOpen(YES)).toBe(true);
    // CI set to false, or another browser named, doesn't stop it.
    expect(shouldOpen({ ...YES, env: { CI: "false", BROWSER: "firefox" } })).toBe(true);
  });

  it("doesn't with any one condition off", () => {
    const off: [string, OpenConditions][] = [
      ["--no-open", { ...YES, open: false }],
      ["not a terminal", { ...YES, isTTY: false }],
      ["Linux", { ...YES, platform: "linux" }],
      ["Windows", { ...YES, platform: "win32" }],
      ["no app built", { ...YES, hasApp: false }],
      ["SSH_CONNECTION", { ...YES, env: { SSH_CONNECTION: "10.0.0.2 50000 10.0.0.1 22" } }],
      ["SSH_TTY", { ...YES, env: { SSH_TTY: "/dev/ttys004" } }],
      ["CI=true", { ...YES, env: { CI: "true" } }],
      ["CI=1", { ...YES, env: { CI: "1" } }],
      ["BROWSER=none", { ...YES, env: { BROWSER: "none" } }],
    ];
    for (const [label, c] of off) expect(shouldOpen(c), label).toBe(false);
  });
});

describe("the script", () => {
  it("opens serve's connect link with open location", () => {
    expect(openScript(LINK)).toBe(`open location "${LINK}"`);
  });

  it("refuses anything else, the token's link included", () => {
    for (const bad of [
      `http://127.0.0.1:4747/#t=${"t".repeat(43)}`,
      `http://evil.example:4747/#c=${CODE}`,
      `http://localhost:4747/#c=${CODE}`,
      `https://127.0.0.1:4747/#c=${CODE}`,
      `http://127.0.0.1:4747/#c=${CODE.slice(1)}`,
      `${LINK}x`,
      `${LINK}"`,
      `${LINK}\n`,
      "",
    ])
      expect(() => openScript(bad), JSON.stringify(bad)).toThrow("serve opens only its own connect link");
  });
});

describe("opening", () => {
  it("runs osascript with no arguments, the link only on its stdin", async () => {
    const { spawn, calls } = fakeSpawn();
    const opening = openInBrowser(LINK, macDialog(spawn));
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("/usr/bin/osascript");
    expect(calls[0]!.args).toEqual([]);
    expect(calls[0]!.stdin).toBe(`open location "${LINK}"`);
    calls[0]!.child.finish(0);
    expect(await opening.done).toBe("opened");
  });

  it("gives the first line of why not, with the code cut out, and never rejects", async () => {
    const { spawn, calls } = fakeSpawn();
    const exited = openInBrowser(LINK, macDialog(spawn));
    await tick();
    calls[0]!.child.finish(1, "", `0:42: execution error: can't open ${LINK} (-1728)\nmore\n`);
    expect(await exited.done).toEqual({ failed: "0:42: execution error: can't open http://127.0.0.1:4747/#c=… (-1728)" });

    const unspawned: Ask = () => ({ done: Promise.reject(new Error(`spawn /usr/bin/osascript ENOENT, ${CODE}`)), kill() {} });
    expect(await openInBrowser(LINK, unspawned).done).toEqual({ failed: "spawn /usr/bin/osascript ENOENT, …" });

    const throwing: Ask = () => {
      throw new Error("no runner");
    };
    expect(await openInBrowser(LINK, throwing).done).toEqual({ failed: "no runner" });
  });

  it("kills osascript when the browser doesn't answer in time", async () => {
    const { spawn, calls } = fakeSpawn();
    const opening = openInBrowser(LINK, macDialog(spawn), 20);
    expect(await opening.done).toBe("timeout");
    expect(calls[0]!.child.killed).toContain("SIGTERM");
  });
});

describe("serve's decision and messages", () => {
  /** A runner the test answers, or never does. */
  function held() {
    const state = { answer: (_: DialogResult) => {}, killed: 0 };
    const run: Ask = () => ({ done: new Promise<DialogResult>((r) => (state.answer = r)), kill: () => void state.killed++ });
    return { run, state };
  }

  it("returns at once, without waiting for the browser, having made one link and said it's opening", async () => {
    const { run, state } = held();
    const logs: string[] = [];
    let links = 0;
    const opener = maybeOpen({ ...YES, run, log: (m) => logs.push(m), link: () => (links++, LINK) });
    expect(opener).not.toBeInstanceOf(Promise);
    expect(links).toBe(1);
    expect(logs).toEqual(["opening it in your browser (--no-open skips this)"]);
    opener!.kill();
    expect(state.killed).toBe(1);
    state.answer({ exitCode: 0, stdout: "", stderr: "" });
    await tick();
    expect(logs).toHaveLength(1);
  });

  it("says why it couldn't open a browser, without the code", async () => {
    const { run, state } = held();
    const logs: string[] = [];
    maybeOpen({ ...YES, run, log: (m) => logs.push(m), link: () => LINK });
    state.answer({ exitCode: 1, stdout: "", stderr: `no window server for ${LINK}` });
    await vi.waitFor(() => expect(logs[1]).toBe("couldn't open a browser (no window server for http://127.0.0.1:4747/#c=…); open the link above"));
  });

  it("says when the browser never answered", async () => {
    const { run, state } = held();
    const logs: string[] = [];
    maybeOpen({ ...YES, run, log: (m) => logs.push(m), link: () => LINK, timeoutMs: 10 });
    await vi.waitFor(() => expect(logs[1]).toBe("didn't hear back from the browser; if no tab opened, open the link above"));
    expect(state.killed).toBe(1);
  });

  it("makes no link and says nothing when it doesn't open", () => {
    const logs: string[] = [];
    const never = () => {
      throw new Error("nothing should run");
    };
    expect(maybeOpen({ ...YES, isTTY: false, run: never, log: (m) => logs.push(m), link: never })).toBeNull();
    expect(logs).toEqual([]);
  });
});
