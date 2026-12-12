import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DocsworthClient } from "@docsworth/ui";
import { render } from "preact";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadRepo } from "../../../src/core/repo.js";
import { copyAcme, page } from "../../../test/helpers.js";
import { App } from "../src/app.js";

// Quick open and the search page, rendered with happy-dom against the real `docsworth serve` CLI
// (as views.test.tsx does for the other views): the client, transport, ACL, gate and ui_search
// are the real ones. Its own file, so the presentation and editor work can add views beside it.

type Served = { origin: string; token: string; stop: () => Promise<void> };

/** `docsworth serve` on `root` in local mode, as its own process. */
async function serve(root: string): Promise<Served> {
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "serve", root, "--port", "0"], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? "", DOCSWORTH_NO_GH_CLI: "1" },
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
  return {
    origin: url.origin,
    token: url.hash.slice(3),
    // SIGTERM, then SIGKILL if it hasn't gone 15 s later: on a loaded machine its shutdown can
    // outlast the hook, and a server left running holds a port and a temporary copy.
    stop: () =>
      new Promise<void>((r) => {
        if (child.exitCode !== null || child.signalCode !== null) return r();
        const kill = setTimeout(() => child.kill("SIGKILL"), 15_000);
        child.once("exit", () => {
          clearTimeout(kill);
          r();
        });
        child.kill("SIGTERM");
      }),
  };
}

let acme: Served;
let many: Served;
let hidden: { id: string; title: string; path: string }[] = [];
const temp: (() => void)[] = [];

beforeAll(async () => {
  const copy = copyAcme();
  temp.push(copy.cleanup);
  hidden = loadRepo(copy.root).pages.filter((p) => p.acl !== "internal");
  // Sixty pages that all match `widget`: more than one page of results.
  const root = mkdtempSync(join(tmpdir(), "docsworth-many-"));
  temp.push(() => rmSync(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    ".knowledge/config.yaml": "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n",
    CODEOWNERS: "/knowledge/ @acme/platform\n",
    "knowledge/index.md": page({ id: "index", title: "Index" }),
  };
  for (let i = 0; i < 60; i++) files[`knowledge/w-${i}.md`] = page({ id: `w-${i}`, title: `Widget ${i}` }, `# Widget ${i}\n\nThe widget number ${i}.\n`);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  [acme, many] = await Promise.all([serve(copy.root), serve(root)]);
}, 60_000);

afterAll(async () => {
  await Promise.all([acme?.stop(), many?.stop()]);
  for (const t of temp) t();
}, 30_000);

let container: HTMLElement | null = null;
afterEach(() => {
  if (container) {
    render(null, container);
    container.remove();
    container = null;
  }
  document.body.innerHTML = "";
});

const setURL = (s: Served, path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${s.origin}${path}`);

/** The app at `path` as a tab of `s`'s origin, once it shows `text`. */
async function open(s: Served, path: string, text: string | RegExp) {
  setURL(s, path);
  container = document.createElement("div");
  document.body.appendChild(container);
  render(<App client={new DocsworthClient({ url: s.origin, token: s.token })} />, container);
  await vi.waitFor(() => expect(container!.textContent).toMatch(text), { timeout: 10_000 });
  return container;
}

/** No page the viewer can't see may be named anywhere on the screen. */
function assertNoHiddenPage() {
  expect(hidden.length).toBeGreaterThan(0);
  const html = document.body.innerHTML;
  for (const p of hidden) for (const needle of [p.id, p.title, p.path]) expect(html, `${p.id}: ${needle}`).not.toContain(needle);
}

const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** The quick-open key, as this platform's reader presses it. */
const quickKey = (target: EventTarget = document.body) => {
  const e = new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true, composed: true, ...(mac ? { metaKey: true } : { ctrlKey: true }) });
  target.dispatchEvent(e);
  return e;
};
const keyIn = (target: EventTarget, key: string) => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const type = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const dialogInput = () => document.querySelector<HTMLInputElement>("[role=dialog] input");
const options = () => [...document.querySelectorAll<HTMLElement>("[role=dialog] [role=option]")];
/** What `get` finds, once it does. */
const found = <T,>(get: () => T | null | undefined): Promise<T> =>
  vi.waitFor(
    () => {
      const v = get();
      if (v === null || v === undefined) throw new Error("not there yet");
      return v;
    },
    { timeout: 10_000 },
  );

describe("quick open against a real serve", () => {
  it("opens from the overview, lists only pages the reader can see, and opens one with Enter", async () => {
    const root = await open(acme, "/", "Knowledge overview");
    expect(quickKey().defaultPrevented).toBe(true);
    const input = await found(dialogInput);
    await vi.waitFor(() => expect(options().length).toBeGreaterThan(5));
    assertNoHiddenPage();
    type(input, "rollback");
    await vi.waitFor(() => expect(options()[0]!.textContent).toContain("Roll back a deploy"));
    keyIn(input, "Enter");
    await vi.waitFor(() => expect(location.pathname).toBe("/p/rb-rollback-deploy"));
    await vi.waitFor(() => expect(root.querySelector("h1")?.textContent).toBe("Roll back a deploy"));
    expect(dialogInput()).toBeNull();
  });

  it("opens from a page and from the edit screen, but leaves the key to the editor inside it", async () => {
    await open(acme, "/p/rb-deploy-prod", "Deploy to production");
    quickKey();
    await found(dialogInput);
    keyIn(dialogInput()!, "Escape");
    await vi.waitFor(() => expect(dialogInput()).toBeNull());
    render(null, container!);
    container!.remove();

    const root = await open(acme, "/p/rb-deploy-prod/edit", /Edit/);
    // The editor sits in its host's shadow root, as the app mounts it.
    const editor = await found(() => root.querySelector(".dw-editor-host")?.shadowRoot?.querySelector(".cm-content"));
    // The editor keeps Mod-K for itself, a link, so it takes the key and quick open stays shut.
    expect(quickKey(editor).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(editor.textContent).toContain("](url)"));
    await new Promise((r) => setTimeout(r, 50));
    expect(dialogInput()).toBeNull();
    quickKey();
    await found(dialogInput);
  });

  it("ends with a search of the pages' text, which opens the search page", async () => {
    await open(acme, "/", "Knowledge overview");
    quickKey();
    const input = await found(dialogInput);
    type(input, "insufficient balance");
    await vi.waitFor(() => expect(options().at(-1)!.textContent).toContain("insufficient balance"));
    keyIn(input, "ArrowUp"); // up from the first row wraps to the last
    keyIn(input, "Enter");
    await vi.waitFor(() => expect(`${location.pathname}${location.search}`).toBe("/search?q=insufficient+balance"));
    await vi.waitFor(() => expect(container!.textContent).toContain("Refund failures"));
  });
});

describe("the search page against a real serve", () => {
  it("searches as you type, keeps every character and the focus, and the URL follows", async () => {
    const root = await open(acme, "/search", "Results come as you type");
    const box = root.querySelector<HTMLInputElement>("input[type=search]")!;
    box.focus();
    for (const prefix of ["r", "ro", "rol", "roll", "rollb"]) type(box, prefix);
    await vi.waitFor(() => expect(root.textContent).toContain("Roll back a deploy"));
    expect(box.value).toBe("rollb");
    expect(document.activeElement).toBe(box);
    expect(`${location.pathname}${location.search}`).toBe("/search?q=rollb");
    // The words it matched are marked, as text.
    const marks = [...root.querySelectorAll(".dw-result mark")].map((m) => m.textContent ?? "");
    expect(marks.length).toBeGreaterThan(0);
    for (const m of marks) expect(m.toLowerCase()).toMatch(/^rollb/);
    assertNoHiddenPage();
  });

  it("holds its filters in the URL: they survive a reload, and Back puts the last search back", async () => {
    const root = await open(acme, "/search?q=refund&team=payments&stale=1", "Refund failures");
    expect(root.querySelector<HTMLInputElement>("input[type=search]")!.value).toBe("refund");
    expect(root.querySelector<HTMLSelectElement>("select[aria-label=Team]")!.value).toBe("payments");
    expect(root.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(true);
    for (const meta of root.querySelectorAll(".dw-result .dw-meta")) expect(meta.textContent).toContain("payments");

    const type = root.querySelector<HTMLSelectElement>("select[aria-label=Type]")!;
    type.value = "runbook";
    type.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(location.search).toBe("?q=refund&type=runbook&team=payments&stale=1"));
    // Open a result, then Back: the search as it was, filters and all.
    const result = await found(() => root.querySelector<HTMLAnchorElement>(".dw-result h3 a"));
    result.click();
    await vi.waitFor(() => expect(location.pathname).toMatch(/^\/p\//));
    setURL(acme, "/search?q=refund&type=runbook&team=payments&stale=1");
    dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() => expect(root.querySelector<HTMLSelectElement>("select[aria-label=Type]")?.value).toBe("runbook"));
    expect(root.querySelector<HTMLInputElement>("input[type=search]")!.value).toBe("refund");
  });

  it("shows more than one page of results, a More at a time", async () => {
    const root = await open(many, "/search?q=widget", /of 60 pages/);
    expect(root.querySelectorAll(".dw-result")).toHaveLength(25);
    root.querySelector<HTMLButtonElement>("button.dw-more")!.click();
    await vi.waitFor(() => expect(root.querySelectorAll(".dw-result")).toHaveLength(50));
    (await found(() => root.querySelector<HTMLButtonElement>("button.dw-more:not([disabled])"))).click();
    await vi.waitFor(() => expect(root.querySelectorAll(".dw-result")).toHaveLength(60));
    expect(root.querySelector("button.dw-more")).toBeNull();
    expect(new Set([...root.querySelectorAll(".dw-result h3")].map((h) => h.textContent)).size).toBe(60);
  });

  it("links a result to the heading it matched under, and the page opens with that heading", async () => {
    const into = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    try {
      // Words only its Rollback section holds.
      const root = await open(acme, "/search?q=resume%20paused%20merchants", "Webhook backlog");
      const link = [...root.querySelectorAll<HTMLAnchorElement>(".dw-result h3 a")].find((a) => a.textContent === "Webhook backlog")!;
      expect(link.getAttribute("href")).toBe("/p/rb-payments-webhook-backlog#rollback");
      expect(link.closest(".dw-result")!.textContent).toContain("In Rollback");
      link.click();
      const heading = await found(() => root.querySelector<HTMLElement>("#dw-h-rollback"));
      expect(location.hash).toBe("#rollback");
      await vi.waitFor(() => expect(into.mock.contexts).toContain(heading));
    } finally {
      into.mockRestore();
    }
  });
});
