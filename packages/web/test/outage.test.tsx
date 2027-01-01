import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EditorView } from "@codemirror/view";
import { DocsworthClient } from "@docsworth/ui";
import { render } from "preact";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acmeWithOutages } from "../../../test/github-down-fixture.js";
import { App } from "../src/app.js";
import { leave } from "./leave.js";

// The web app while GitHub can't be reached, against the real `docsworth serve` and a GitHub that goes
// away and comes back. A write asks GitHub at once, so the tests make one where a person would wait the
// half minute for the server to ask by itself.

const EDIT = { id: "rb-deploy-prod", edits: [{ old: "no such text", new: "x" }], reason: "asks GitHub who this is" };
let w: ReturnType<typeof acmeWithOutages>;
let home = "";
let origin = "";
let token = "";
let stop = async () => {};

async function serve(): Promise<void> {
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "serve", w.root, "--port", "0"], {
    env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), GITHUB_TOKEN: "alice", DOCSWORTH_GITHUB_API_URL: api },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const url = await new Promise<URL>((done, fail) => {
    let err = "";
    child.stderr!.on("data", (d: Buffer) => {
      err += d;
      const m = / at (http:\/\/127\.0\.0\.1:\d+\/#t=[A-Za-z0-9_-]{43})\n/.exec(err);
      if (m) done(new URL(m[1]!));
    });
    child.on("exit", (code) => fail(new Error(`serve exited ${code}: ${err}`)));
  });
  [origin, token] = [url.origin, url.hash.slice(3)];
  stop = async () => {
    const gone = new Promise<void>((r) => child.once("exit", () => r()));
    child.kill("SIGTERM");
    await gone;
  };
}

let api = "";
beforeAll(async () => {
  w = acmeWithOutages();
  home = mkdtempSync(join(tmpdir(), "docsworth-web-outage-"));
  api = await w.gh.listen();
  await serve(); // GitHub confirms alice here
}, 60_000);
afterAll(async () => {
  await stop();
  w.cleanup();
  rmSync(home, { recursive: true, force: true });
});

const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);
/** Has the server ask GitHub now, as every write does: refused either way, for GitHub or for the edit itself. */
async function askGitHub(client?: DocsworthClient): Promise<void> {
  if (!client) setURL("/"); // the page's own origin, or the browser refuses the call
  const said = await (client ?? new DocsworthClient({ url: origin, token })).call("propose_edit", EDIT).then(() => "", (e: Error) => e.message);
  expect(said).toMatch(w.gh.rest === "up" ? /not found in the current page/ : /could not resolve identity from GitHub/);
}

let containers: HTMLElement[] = [];
/** GitHub there, and the server knowing it. */
beforeEach(async () => {
  w.gh.up();
  await askGitHub();
});
afterEach(() => {
  leave(...containers);
  containers = [];
  sessionStorage.clear();
});

const until = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 8000 });
async function tab(path: string, text: string | RegExp) {
  const client = new DocsworthClient({ url: origin, token });
  setURL(path);
  const el = document.createElement("div");
  document.body.appendChild(el);
  containers.push(el);
  render(<App client={client} />, el);
  await until(() => expect(el.textContent).toMatch(text));
  const ask = () => askGitHub(client);
  return { el, client, ask };
}
const DOWN = /GitHub can't be reached \(since .+\)\. Until it answers, you see only the pages everyone may read, as they are on this computer\. Your teams' own pages are closed, and nothing can be changed\./;
const OFF = "GitHub can't be reached, so nothing can be changed until it answers";
const AGAIN = "GitHub answers again. This screen was read without it.";
const button = (el: Element, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent!.trim() === name);

describe("the web app while GitHub can't be reached", () => {
  it("says so on every screen, offers no edits, and reads the screen again once GitHub is back", async () => {
    w.gh.down();
    await askGitHub();
    for (const [path, text] of [
      ["/pages", "Roll back"],
      ["/search?q=deploy", "Deploy to production"],
      ["/settings", OFF],
    ] as const) {
      const { el } = await tab(path, text);
      await until(() => expect(el.querySelector(".dw-outage")?.textContent ?? `${path}: ${el.textContent}`).toMatch(DOWN));
      leave(...containers.splice(0));
    }
    const { el, ask } = await tab("/", "Overview");
    await until(() => expect(el.textContent).toContain("pages @alice can see"));
    const few = Number(/the (\d+) pages @alice can see/.exec(el.textContent!)![1]);
    expect(el.querySelector(".dw-outage")!.textContent).toMatch(DOWN);
    w.gh.up();
    await ask();
    await until(() => expect(el.textContent).toContain(AGAIN));
    expect(el.querySelector(".dw-outage")).toBeNull();
    button(el, "Read it again")!.click();
    await until(() => expect(Number(/the (\d+) pages @alice can see/.exec(el.textContent!)?.[1])).toBe(few + 3));
    expect(el.textContent).not.toContain(AGAIN);
  }, 40_000);

  it("saving is offered again with GitHub, on an edit screen opened while it was away", async () => {
    w.gh.down();
    await askGitHub();
    const { el, ask } = await tab("/p/rb-deploy-prod/edit", OFF);
    await until(() => expect(el.querySelector(".dw-outage")).not.toBeNull());
    w.gh.up();
    await ask();
    await until(() => expect(el.textContent).not.toContain(OFF));
    expect(el.querySelector(".dw-editor-host")).not.toBeNull();
  }, 40_000);

  it("leaves an open editor and what's in it alone, as GitHub goes and as it comes back", async () => {
    const { el, ask } = await tab("/p/rb-deploy-prod/edit", "Edit “");
    // The page's text, in CodeMirror's own document, which a screen drawn again would lose.
    const host = await until(() => {
      const cm = el.querySelector(".dw-editor-host")?.shadowRoot?.querySelector<HTMLElement>(".cm-editor");
      const view = cm ? EditorView.findFromDOM(cm) : null;
      expect(view).not.toBeNull();
      return view!;
    });
    host.dispatch({ changes: { from: 0, insert: "Typed before the outage. " } });
    w.gh.down();
    await ask();
    await until(() => expect(el.querySelector(".dw-outage")).not.toBeNull());
    expect(host.dom.isConnected).toBe(true);
    w.gh.up();
    await ask();
    await until(() => expect(el.querySelector(".dw-outage")).toBeNull());
    await new Promise((r) => setTimeout(r, 300)); // who this is, read again
    expect(host.dom.isConnected).toBe(true);
    expect(host.state.doc.toString()).toMatch(/^Typed before the outage\. /);
    expect(el.textContent).not.toContain(AGAIN);
  }, 40_000);
});
