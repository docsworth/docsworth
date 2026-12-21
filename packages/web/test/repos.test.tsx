import { type ChildProcess, fork, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAppBase } from "@docsworth/ui";
import { render } from "preact";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { serviceStateDir } from "../../../src/core/service/paths.js";
import { addRepo } from "../../../src/core/service/registry.js";
import { copyAcme } from "../../../test/helpers.js";
import { NoToken } from "../src/app.js";
import { booter, memoryStorage } from "../src/boot.js";
import { WebConnector } from "../src/pair.js";

// The web app on the login service (R19–R24): each repo's app under /r/<name>/, against the
// real `docsworth service run` serving two copies of examples/acme; and Connect, end to end,
// against a real server whose dialog this test answers.

const setURL = (url: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(url);

let container: HTMLElement;
afterEach(async () => {
  render(null, container);
  container.remove();
  await new Promise((r) => setTimeout(r, 50));
  sessionStorage.clear();
  setAppBase("");
});

/**
 * Boots the app at `url` as a tab would (main.tsx's booter), with `token` kept in the browser, and
 * waits for `text`. `storage` is the tab's.
 */
async function boot(url: string, token: string | null, text: string | RegExp, storage = memoryStorage(), browser = memoryStorage()) {
  setURL(url);
  if (token) browser.setItem("docsworth-token", token);
  container = document.createElement("div");
  document.body.appendChild(container);
  const tab = booter({ tab: storage, browser, location, history, show: (view) => render(view, container) });
  await tab.start();
  await vi.waitFor(() => expect(container.textContent).toMatch(text), { timeout: 8000 });
  return { root: container, storage, browser, tab };
}

describe("on the login service, each repo's app is under /r/<name>/ (R19–R22)", () => {
  let origin = "";
  let token = "";
  let child: ChildProcess;
  const dirs: (() => void)[] = [];

  beforeAll(async () => {
    const state = mkdtempSync(join(tmpdir(), "docsworth-web-svc-"));
    dirs.push(() => rmSync(state, { recursive: true, force: true }));
    const env = { PATH: process.env.PATH ?? "", HOME: state, XDG_CONFIG_HOME: join(state, "config"), XDG_STATE_HOME: join(state, "state"), DOCSWORTH_NO_GH_CLI: "1" };
    for (const name of ["one", "two"]) {
      const a = copyAcme();
      dirs.push(a.cleanup);
      addRepo(a.root, { env, name });
    }
    child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "service", "run", "--port", "0"], { env, stdio: ["ignore", "ignore", "pipe"] });
    const port = await new Promise<number>((done, fail) => {
      let err = "";
      child.stderr!.on("data", (d: Buffer) => {
        err += d;
        const m = /serving 2 repos at http:\/\/127\.0\.0\.1:(\d+)\/\n/.exec(err);
        if (m) done(Number(m[1]));
      });
      child.on("exit", (code) => fail(new Error(`service run exited ${code}: ${err}`)));
    });
    origin = `http://127.0.0.1:${port}`;
    token = readFileSync(join(serviceStateDir(env), "serve-token"), "utf8").trim();
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((r) => {
      child.once("exit", () => r());
      child.kill("SIGTERM");
    });
    for (const d of dirs.reverse()) d();
  });

  it("reads a repo's page through its own MCP route, and every link it writes keeps the repo", async () => {
    const { root, storage } = await boot(`${origin}/r/two/p/svc-payments`, token, "Payments API");
    const hrefs = [...root.querySelectorAll<HTMLAnchorElement>("a[href^='/']")].map((a) => a.getAttribute("href")!);
    expect(hrefs.length).toBeGreaterThan(10);
    expect(hrefs.filter((h) => !h.startsWith("/r/two/"))).toEqual([]);
    expect(hrefs).toContain("/r/two/p/adr-0001"); // a link inside the page's markdown
    expect(storage.getItem("docsworth-session:two")).toMatch(/^[0-9a-f-]{36}$/);
    expect(storage.getItem("docsworth-session")).toBeNull();

    // A click on a link in the page's text is routed in the app, under the repo, not loaded again.
    const link = root.querySelector<HTMLAnchorElement>(".dw-prose a[href='/r/two/p/adr-0001']")!;
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(location.pathname).toBe("/r/two/p/adr-0001"));
    await vi.waitFor(() => expect(root.querySelector("h1")?.textContent).toMatch(/Postgres/i), { timeout: 8000 });
  });

  it("offers the other repos in a switcher, the current one chosen", async () => {
    const { root } = await boot(`${origin}/r/one/`, token, /Overview|pages/);
    const select = await vi.waitFor(() => {
      const s = root.querySelector<HTMLSelectElement>("select.dw-repo-switch");
      expect(s).not.toBeNull();
      return s!;
    });
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ["one", "one"],
      ["two", "two"],
    ]);
    expect(select.value).toBe("one");
  });

  it("lists the repos at the root, where no repo is named", async () => {
    const { root } = await boot(`${origin}/`, token, "Knowledge repositories");
    await vi.waitFor(() => expect(root.querySelectorAll(".dw-repos li")).toHaveLength(2));
    expect([...root.querySelectorAll<HTMLAnchorElement>(".dw-repos a")].map((a) => [a.getAttribute("href"), a.textContent])).toEqual([
      ["/r/one/", "one"],
      ["/r/two/", "two"],
    ]);
    expect(root.textContent).toContain("local");
  });

  it("says a repo it doesn't serve isn't there", async () => {
    const { root } = await boot(`${origin}/r/three/`, token, "There's no repository named three on this server.");
    expect(root.querySelector("a")?.getAttribute("href")).toBe("/");
  });
});

/** Fetch over node:http, sending `Origin` as a browser does on a POST (happy-dom's fetch sends none). */
function browserFetch(origin: string): typeof fetch {
  return ((input: string | URL, init: RequestInit = {}) =>
    new Promise<Response>((done, fail) => {
      const url = new URL(String(input), origin);
      const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: init.method ?? "GET", headers: { ...(init.headers as Record<string, string>), host: url.host, origin } }, (res) => {
        let body = "";
        res.on("data", (d: Buffer) => (body += d));
        res.on("end", () => done(new Response(body, { status: res.statusCode, headers: { "content-type": "application/json" } })));
      });
      req.on("error", fail);
      req.end(init.body as string | undefined);
    })) as typeof fetch;
}

describe("Connect, from a tab with no token (R23)", () => {
  const TOKEN = "p".repeat(43);
  let child: ChildProcess;
  let origin = "";
  const dialogs: string[] = [];

  beforeAll(async () => {
    child = fork(join(process.cwd(), "packages/web/test/pair-server.ts"), [], { execArgv: ["--import", "tsx"], env: { ...process.env, PAIR_TOKEN: TOKEN }, cwd: process.cwd(), stdio: ["ignore", "ignore", "inherit", "ipc"] });
    child.on("message", (m: { dialog?: string }) => void (m.dialog && dialogs.push(m.dialog)));
    const port = await new Promise<number>((done) => child.on("message", (m: { port?: number }) => m.port && done(m.port)));
    origin = `http://127.0.0.1:${port}`;
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((r) => {
      child.once("exit", () => r());
      child.disconnect();
    });
  });

  it("waits for Allow in the dialog, which names this page as asking, then connects the browser and reads the repo", async () => {
    setURL(`${origin}/`);
    const storage = memoryStorage();
    const browser = memoryStorage();
    container = document.createElement("div");
    document.body.appendChild(container);
    const tab = booter({ tab: storage, browser, location, history, show: (view) => render(view, container) });
    render(<NoToken onToken={tab.pasted} onPaired={tab.paired} connector={(d) => new WebConnector({ fetch: browserFetch(origin), pollMs: 50, ...d })} />, container);
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Connect")!.click();
    await vi.waitFor(() => expect(container.querySelector("[data-pair-waiting]")?.textContent).toContain("Click Allow in the Docsworth dialog."));
    await vi.waitFor(() => expect(dialogs).toHaveLength(1));
    expect(dialogs[0]).toContain(`Docsworth in your browser asks to connect to \\"acme\\" on port ${new URL(origin).port}.`);
    expect(dialogs[0]).not.toContain("default answer"); // nothing to type
    child.send({ allow: true });
    // Connected: the browser keeps the token for every tab, and this tab reads the overview over MCP.
    await vi.waitFor(() => expect(container.textContent).toMatch(/runbook/i), { timeout: 8000 });
    expect(browser.getItem("docsworth-token")).toBe(TOKEN);
    expect(storage.getItem("docsworth-token")).toBe(TOKEN); // this tab's marker
    expect(storage.getItem("docsworth-session")).toMatch(/^[0-9a-f-]{36}$/);
  });
});
