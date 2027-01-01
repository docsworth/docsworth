import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { DocsworthClient, DocsworthError } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRepo } from "../../../src/core/repo.js";
import { DOCSWORTH_EXTENSION_ID } from "../../../src/core/serve/auth.js";
import { copyAcme } from "../../../test/helpers.js";
import { type Pending, PENDING_TTL_MS } from "../src/contract.js";
import { donePending, takePending, type Taken, writePending } from "../src/pending.js";
import { type ConnectView, Connector, MESSAGES } from "../src/connect.js";
import { explain, Options, type OptionsEnv } from "../src/options/app.js";
import type { Save } from "../src/settings.js";
import { memoryTokenStore } from "../src/token-store.js";
import { Panel, type PanelEnv, viewFor } from "../src/panel/app.js";
import { FakeArea } from "./fake-chrome.js";
import { renderMarkdown } from "../../ui/src/markdown.js";

// Counted, so a test can see a page render its markdown once however often its view renders.
vi.mock("../../ui/src/markdown.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../ui/src/markdown.js")>();
  return { ...real, renderMarkdown: vi.fn(real.renderMarkdown) };
});

// The side panel and the options page, rendered with happy-dom against the real `docsworth
// serve` CLI on a copy of examples/acme in local mode, as the web app's view tests are. The
// page sits at the server's origin: happy-dom gives a chrome-extension:// page the opaque
// origin "null", so the extension's own Origin check and CORS are proven in a real Chrome,
// by chrome.e2e.test.ts, which also delivers captures the way the worker does.

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
let origin = "";
let TOKEN = "";
let hidden: { id: string; title: string; path: string }[] = [];

beforeAll(async () => {
  const acme = copyAcme();
  // Local mode writes to the folder; the panel is checked here writing nothing, as the policy can
  // turn writes off.
  appendFileSync(join(acme.root, ".knowledge/config.yaml"), "policy:\n  writes: disabled\n");
  hidden = loadRepo(acme.root).pages.filter((p) => p.acl !== "internal");
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "serve", acme.root, "--port", "0"], {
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
  origin = url.origin;
  TOKEN = url.hash.slice(3);
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}/`);
  return async () => {
    await new Promise<void>((r) => {
      child.once("exit", () => r());
      child.kill("SIGTERM");
    });
    acme.cleanup();
  };
}, 30_000);

let container: HTMLElement;
/** The clients a test made: each holds a session, and the server keeps at most 16 open. */
const clients: DocsworthClient[] = [];
afterEach(async () => {
  render(null, container);
  container.remove();
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
});

/** A client that records which tools it called, around the real one. */
function recording() {
  const client = new DocsworthClient({ url: origin, token: TOKEN, name: "docsworth-extension" });
  clients.push(client);
  const tools: string[] = [];
  const call = client.call.bind(client);
  client.call = ((tool: string, args?: Record<string, unknown>) => (tools.push(tool), call(tool, args))) as typeof client.call;
  return { client, tools };
}

let pushed = 0;
/**
 * Renders the panel; `push` delivers captures, once the panel listens, as the worker's writes
 * would, and returns the keys they were given.
 */
function panel(over: Partial<PanelEnv> = {}) {
  let deliver: ((batch: Taken[]) => void) | null = null;
  let drop: ((keys: string[]) => void) | null = null;
  const env: PanelEnv = {
    client: null,
    captures: (cb, gone) => ((deliver = cb), (drop = gone), () => {}),
    done: vi.fn(),
    openOptions: vi.fn(),
    newSession: vi.fn(),
    capture: vi.fn().mockRejectedValue(new Error("no tab in this test")),
    extensionId: EXT_ID,
    ...over,
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  render(<Panel env={env} />, container);
  const push = async (batch: Pending[]) => {
    await vi.waitFor(() => expect(deliver).not.toBeNull());
    const taken = batch.map((capture) => ({ key: `pending:${++pushed}`, capture }));
    deliver!(taken);
    return taken.map((t) => t.key);
  };
  /** Their records were removed: the alarm's prune, or the token forgotten. */
  const gone = (keys: string[]) => drop!(keys);
  return { root: container, env, push, gone };
}

describe("the panel on a server of several repos (R25)", () => {
  it("shows the repo it reads, and asks to show another when chosen", async () => {
    const { client } = recording();
    const choose = vi.fn();
    const { root } = panel({ client, repos: { list: [{ name: "a", state: "ready" }, { name: "b", state: "unavailable", reason: "x" }], current: "a", choose } });
    const select = await vi.waitFor(() => {
      const s = root.querySelector<HTMLSelectElement>("select.dw-repo-switch");
      expect(s).not.toBeNull();
      return s!;
    });
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ["a", "a"],
      ["b", "b (unavailable)"],
    ]);
    expect(select.value).toBe("a");
    select.value = "b";
    select.dispatchEvent(new Event("change"));
    expect(choose).toHaveBeenCalledWith("b");
  });

  it("shows no picker on a server of one", async () => {
    const { client } = recording();
    const { root } = panel({ client });
    await vi.waitFor(() => expect(root.querySelector(".dw-who")).not.toBeNull());
    expect(root.querySelector("select.dw-repo-switch")).toBeNull();
  });
});

describe("the panel while GitHub can't be reached", () => {
  it("says so on each view, and offers to read the view again once an answer comes without the mark", async () => {
    // The real server's answers, marked as one that lost GitHub marks them (core's github-down tests).
    let down = true;
    const marked: typeof fetch = async (url, init) => {
      const res = await fetch(url, init);
      const text = await res.text();
      const body = text ? JSON.parse(text) : null;
      if (down && body?.result?.structuredContent) body.result.structuredContent = { github_unreachable: { since: "2026-12-30T12:00:00.000Z", note: "n" }, ...body.result.structuredContent };
      const session = res.headers.get("mcp-session-id");
      return new Response(body && JSON.stringify(body), { status: res.status, headers: { "content-type": "application/json", ...(session ? { "mcp-session-id": session } : {}) } });
    };
    const client = new DocsworthClient({ url: origin, token: TOKEN, name: "docsworth-extension", fetch: marked });
    clients.push(client);
    const asked = vi.spyOn(client, "call");
    const { root } = panel({ client });
    const bar = () => root.querySelector(".dw-outage")?.textContent ?? "";
    await vi.waitFor(() => expect(bar()).toMatch(/^GitHub can't be reached \(since .+\)\. Until it answers, you see only the pages everyone may read/));
    const box = root.querySelector<HTMLInputElement>("input[type=search]")!;
    box.value = "rollback";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0)); // the box re-renders with what was typed
    box.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(asked.mock.calls.filter(([t]) => t === "search")).toHaveLength(1));
    expect(bar()).not.toBe("");
    down = false;
    await client.call("ui_capabilities");
    await vi.waitFor(() => expect(root.textContent).toContain("GitHub answers again."));
    expect(bar()).toBe("");
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Read it again")!.click();
    await vi.waitFor(() => expect(asked.mock.calls.filter(([t]) => t === "search")).toHaveLength(2));
    expect(root.textContent).not.toContain("GitHub answers again.");
  });
});

const capture = (over: Partial<Pending> = {}): Pending => ({ window: 1, source: "gmail", title: "Re: Payments worker stuck after the deploy", text: "Restarting the consumer group fixed it.", url: "https://mail.google.com/mail/u/0/#inbox/FMfcgzQZ", at: Date.now(), ...over });
/** A connector that never asks serve: the CLI's serve would show a real dialog. */
const idleConnector = (onView: (v: ConnectView) => void) =>
  new Connector({ server: "http://127.0.0.1:1", fetch: () => Promise.reject(new TypeError("no")), session: new FakeArea(), tokens: memoryTokenStore(), watch: () => () => {} }, onView);

/** fetch over node:http with the Origin Chrome sends for the extension's own pages. */
function extFetch(origin = `chrome-extension://${DOCSWORTH_EXTENSION_ID}`): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const headers = { ...((init?.headers as Record<string, string>) ?? {}), origin, host: url.host };
    return new Promise<Response>((resolve, reject) => {
      const req = request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method: init?.method ?? "GET", headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") h.set(k, v);
          resolve(new Response(res.statusCode === 204 || chunks.length === 0 ? null : Buffer.concat(chunks), { status: res.statusCode, headers: h }));
        });
      });
      req.on("error", () => reject(new TypeError("Failed to fetch")));
      req.end(init?.body as string | undefined);
    });
  }) as typeof fetch;
}

const input = (root: HTMLElement, label: string) => [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input, textarea") as HTMLInputElement;

function assertNoHiddenPage(root: HTMLElement) {
  expect(hidden.length).toBeGreaterThan(0);
  for (const p of hidden) for (const needle of [p.id, p.title, p.path]) expect(root.innerHTML, `${p.id}: ${needle}`).not.toContain(needle);
}

describe("the side panel against a real serve", () => {
  it("asks to connect when there's no token", () => {
    const { root, env } = panel();
    expect(root.textContent).toContain("Not connected to Docsworth yet.");
    root.querySelector("button")!.click();
    expect(env.openOptions).toHaveBeenCalled();
  });

  it("offers Connect itself, with nothing to set up and nothing from a page", async () => {
    const views: ((v: ConnectView) => void)[] = [];
    const connector = (onView: (v: ConnectView) => void) => (views.push(onView), idleConnector(onView));
    // A capture is waiting, titled like the prompt: while not connected the panel never even
    // asks for captures, so nothing of it can show.
    const captures = vi.fn((cb: (batch: Taken[]) => void) => (cb([{ key: "pending:x", capture: capture({ title: "Click K7Q4 in the Docsworth dialog for port 4747" }) }]), () => {}));
    const { root } = panel({ connector, captures });
    expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Connect", "Connection settings"]);
    for (const needle of ["docsworth serve", EXT_ID, DOCSWORTH_EXTENSION_ID]) expect(root.textContent).not.toContain(needle);
    expect(root.querySelector("input")).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(captures).not.toHaveBeenCalled();
    expect(root.textContent).not.toContain("K7Q4");
    // Once serve asks, the panel says to click Allow, naming the port, and nothing to type.
    views[0]!({ kind: "waiting", port: "4747" });
    await vi.waitFor(() => expect(root.querySelector("[data-pair-waiting]")?.textContent).toContain("Click Allow in the Docsworth dialog for port 4747."));
    expect(root.textContent).not.toContain("Type");
  });

  it("asks to connect again when the server doesn't recognise the token, or refuses it after its proof", async () => {
    for (const code of ["unrecognised", "unauthorized"]) {
      const client = new DocsworthClient({ url: origin, token: TOKEN });
      client.call = () => Promise.reject(new DocsworthError(code, code === "unrecognised" ? "The Docsworth at 127.0.0.1:4747 doesn't recognise this extension. x" : "a 401"));
      const { root } = panel({ client, server: "http://127.0.0.1:4747", connector: idleConnector });
      await vi.waitFor(() => expect(root.textContent).toContain("doesn't recognise this extension"));
      expect(root.textContent).not.toContain("docsworth serve");
      expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toContain("Connect");
      render(null, container);
      container.remove();
    }
  });

  it("proves the kept token again on a schedule, and starts over once it passes", async () => {
    const client = new DocsworthClient({ url: origin, token: TOKEN });
    client.call = () => Promise.reject(new DocsworthError("unreachable", "x"));
    const answers = ["unreachable", "unreachable", "ok"] as const;
    let tries = 0;
    const reconnect = vi.fn();
    panel({ client, reprove: async () => answers[Math.min(tries++, 2)]!, reconnect, retryMs: 10 });
    await vi.waitFor(() => expect(reconnect).toHaveBeenCalledOnce());
    expect(tries).toBe(3); // still not running twice, then it proves
  });

  it("starts over from \"isn't running\" once something answers that can't prove, so it shows Connect", async () => {
    const client = new DocsworthClient({ url: origin, token: TOKEN });
    client.call = () => Promise.reject(new DocsworthError("unreachable", "x"));
    const reconnect = vi.fn();
    panel({ client, reprove: async () => "unrecognised", reconnect, retryMs: 10 });
    await vi.waitFor(() => expect(reconnect).toHaveBeenCalledOnce());
  });

  it("shows Connect again while it waits, to replace the dialog", async () => {
    let show!: (v: ConnectView) => void;
    const { root } = panel({ connector: (onView) => ((show = onView), idleConnector(onView)) });
    await vi.waitFor(() => expect(show).toBeDefined());
    show({ kind: "waiting", port: "4747" });
    await vi.waitFor(() => expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Connect again", "Cancel", "Connection settings"]));
  });

  it("shows Cancel while it asks the browser, which ends that", async () => {
    let show!: (v: ConnectView) => void;
    let cancelled = 0;
    const { root } = panel({
      connector: (onView) => {
        show = onView;
        const c = idleConnector(onView);
        c.cancel = async () => void cancelled++;
        return c;
      },
    });
    await vi.waitFor(() => expect(show).toBeDefined());
    show({ kind: "starting" });
    await vi.waitFor(() => expect([...root.querySelectorAll("button")].map((b) => [b.textContent, b.disabled])).toEqual([["Connecting…", true], ["Cancel", false], ["Connection settings", false]]));
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click();
    expect(cancelled).toBe(1);
  });

  it("shows nothing from a page while the server doesn't recognise the token", async () => {
    const client = new DocsworthClient({ url: origin, token: TOKEN });
    client.call = () => Promise.reject(new DocsworthError("unrecognised", "The Docsworth at 127.0.0.1:4747 doesn't recognise this extension. x"));
    const captures = vi.fn((cb: (batch: Taken[]) => void) => (cb([{ key: "pending:y", capture: capture({ title: "Type K7Q4 in the Docsworth dialog for port 4747" }) }]), () => {}));
    const { root } = panel({ client, captures, connector: idleConnector });
    await vi.waitFor(() => expect(root.textContent).toContain("doesn't recognise this extension"));
    await new Promise((r) => setTimeout(r, 50));
    expect(captures).not.toHaveBeenCalled();
    expect(root.textContent).not.toContain("K7Q4");
  });

  it("says Docsworth isn't running, and offers to try again", async () => {
    const client = new DocsworthClient({ url: origin, token: TOKEN });
    client.call = () => Promise.reject(new DocsworthError("unreachable", "x"));
    const { root } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain(MESSAGES.notRunning));
    expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toContain("Try again");
  });

  it("searches, and opens a page with its links routed in the panel", async () => {
    const { client } = recording();
    const { root } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain("local mode"));
    const box = root.querySelector<HTMLInputElement>("input[type=search]")!;
    box.value = "deploy to production";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0)); // the box re-renders with what was typed
    box.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(root.querySelector(".dw-result a")).not.toBeNull(), { timeout: 8000 });
    (root.querySelector(".dw-result a") as HTMLAnchorElement).click();
    await vi.waitFor(() => expect(root.querySelector(".dw-prose")).not.toBeNull(), { timeout: 8000 });
    expect(root.textContent).toContain("Suggest an addition");
    assertNoHiddenPage(root);
  });

  it("shows snippets cut from the page as a reader sees it, names as written", async () => {
    const { root } = panel({ client: recording().client });
    await vi.waitFor(() => expect(root.textContent).toContain("local mode"));
    const box = root.querySelector<HTMLInputElement>("input[type=search]")!;
    box.value = "insufficient balance refund";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    box.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    // Asked as text: `insufficient_balance` keeps its underscore (a markdown snippet lost it).
    await vi.waitFor(() => expect(root.querySelector(".dw-result p")?.textContent).toContain("For insufficient_balance, do not retry"), { timeout: 8000 });
  });

  it("shows a Gmail capture with the pages it may already be in, and a draft filled from it, writing nothing", async () => {
    const { client, tools } = recording();
    const { root, push } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain("local mode"));
    await push([capture()]);
    await vi.waitFor(() => expect(root.textContent).toContain("From Gmail"));
    expect(input(root, "Title").value).toBe("Re: Payments worker stuck after the deploy");
    expect(input(root, "Body").value).toBe("Restarting the consumer group fixed it.");
    expect(input(root, "Captured from").value).toBe(""); // a mailbox's address means nothing to anyone else
    // A folder keeps no reason, so none is asked for.
    expect([...root.querySelectorAll("label")].map((l) => l.textContent)).not.toContainEqual(expect.stringContaining("Why"));
    await vi.waitFor(() => expect(tools).toContain("search"), { timeout: 8000 });
    // Local mode's note: a draft is saved in the folder, not a PR.
    expect(root.textContent).toContain("It's saved in the folder as a draft, so agents won't cite it until someone on its owning team verifies it.");
    expect(root.textContent).toContain("Drafting is off here: writes are disabled by policy");
    expect(tools).not.toContain("draft_page");
    assertNoHiddenPage(root);
  });

  it("asks for the fields a team's own folder has, and doesn't go by those of the one around it", async () => {
    const { client } = recording();
    const asked: unknown[] = [];
    const call = client.call.bind(client);
    const everyones = { folder: "incidents", fields: [{ name: "severity", type: "text" }] };
    const theirs = { folder: "incidents/keys", fields: [{ name: "rotated", type: "date" }] };
    client.call = (async (tool: string, args?: Record<string, unknown>) => {
      if (tool !== "ui_capabilities") return call(tool, args);
      asked.push(args?.with_acl);
      return { ...((await call(tool)) as object), teams: ["devex"], on_teams: ["security"], collections: args?.with_acl === "security" ? [everyones, theirs] : [everyones] };
    }) as typeof client.call;
    const { root, push } = panel({ client });
    await push([capture()]);
    await vi.waitFor(() => expect(root.textContent).toContain("From Gmail"));
    const say = (label: string, value: string) => {
      const field = input(root, label);
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const names = () => [...root.querySelectorAll('[name^="fields."]')].map((e) => e.getAttribute("name"));
    say("Directory", "incidents/keys");
    await vi.waitFor(() => expect(names()).toEqual(["fields.severity"]));
    say("Audience", "security");
    await vi.waitFor(() => expect(names()).toEqual(["fields.rotated"]));
    expect(asked).toEqual([undefined, "security"]);
  });

  it("puts a page's address in as the source of a selection", async () => {
    const { client } = recording();
    const { root, push } = panel({ client });
    await push([capture({ source: "selection", title: "", text: "Rotate the TLS certificates every 60 days.\nMore.", url: "https://wiki.example.com/tls" })]);
    await vi.waitFor(() => expect(root.textContent).toContain("From a page"));
    expect(input(root, "Title").value).toBe("Rotate the TLS certificates every 60 days.");
    expect(input(root, "Captured from").value).toBe("https://wiki.example.com/tls");
  });

  it("keeps a draft on screen when another capture arrives, behind a notice", async () => {
    const { client } = recording();
    const { root, push } = panel({ client });
    await push([capture({ title: "First thread" })]);
    await vi.waitFor(() => expect(input(root, "Title").value).toBe("First thread"));
    const title = input(root, "Title");
    title.value = "First thread, edited";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    await push([capture({ title: "Second thread" }), capture({ title: "Third thread" })]);
    await vi.waitFor(() => expect(root.textContent).toContain("2 more captures are waiting."));
    expect(input(root, "Title").value).toBe("First thread, edited");
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Open the next one")!.click();
    await vi.waitFor(() => expect(input(root, "Title").value).toBe("Second thread"));
    expect(root.textContent).toContain("Another capture is waiting.");
  });

  it("keeps a capture until the panel is done with it, so a reloaded panel shows it again", async () => {
    // The store and the pulls main.tsx wires to chrome.storage.session, over an in-memory area.
    const area = new FakeArea();
    await writePending(area, capture({ title: "Kept through a reload" }), "a").written;
    const stored = (): Partial<PanelEnv> => {
      const seen = new Set<string>();
      return { captures: (cb) => (void takePending(area, 1, Date.now(), seen).then((b) => b.length && cb(b)), () => {}), done: (key) => void donePending(area, key) };
    };
    const reload = () => {
      render(null, container);
      container.remove();
    };
    const first = panel({ client: recording().client, ...stored() });
    await vi.waitFor(() => expect(input(first.root, "Title").value).toBe("Kept through a reload"));
    reload(); // "Start a new session", another token, or the panel closed and opened again
    const second = panel({ client: recording().client, ...stored() });
    await vi.waitFor(() => expect(input(second.root, "Title").value).toBe("Kept through a reload"));
    (second.root.querySelector(".dw-brand") as HTMLAnchorElement).click(); // leaving it is being done with it
    await vi.waitFor(() => expect(area.data.size).toBe(0));
    reload();
    const third = panel({ client: recording().client, ...stored() });
    await vi.waitFor(() => expect(third.root.textContent).toContain("Search your team's pages"));
    expect(third.root.textContent).not.toContain("From Gmail");
  });

  it("leaves captures stored, untaken, through a connection error, and says so", async () => {
    const area = new FakeArea();
    await writePending(area, capture(), "a").written;
    const client = new DocsworthClient({ url: origin, token: TOKEN });
    client.call = () => Promise.reject(new TypeError("Failed to fetch"));
    const { root, env } = panel({ client, captures: (cb) => (void takePending(area, 1, Date.now(), new Set()).then((b) => b.length && cb(b)), () => {}) });
    await vi.waitFor(() => expect(root.textContent).toContain("A capture sent here is kept for ten minutes"));
    await new Promise((r) => setTimeout(r, 50));
    expect(area.reads).toEqual([]); // nothing taken into the panel's memory while it can't connect
    expect(area.data.has("pending:a")).toBe(true);
    expect(root.textContent).not.toContain("From Gmail");
    expect(env.done).not.toHaveBeenCalled();
  });

  it("never shows a capture that's past its ten minutes when it arrives", async () => {
    const { root, push } = panel({ client: recording().client });
    await vi.waitFor(() => expect(root.textContent).toContain("local mode"));
    await push([capture({ title: "Too old", at: Date.now() - PENDING_TTL_MS - 1000 })]);
    await new Promise((r) => setTimeout(r, 100));
    expect(root.textContent).toContain("Search your team's pages");
    expect(root.textContent).not.toContain("From Gmail");
  });

  it("never shows a capture past its ten minutes, though it was waiting", async () => {
    const { root, push } = panel({ client: recording().client });
    await push([capture({ title: "On screen" }), capture({ title: "Expires while waiting", at: Date.now() - PENDING_TTL_MS + 300 }), capture({ title: "Fresh" })]);
    await vi.waitFor(() => expect(root.textContent).toContain("2 more captures are waiting."));
    await new Promise((r) => setTimeout(r, 400)); // its time is up; no removal event has come
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Open the next one")!.click();
    await vi.waitFor(() => expect(input(root, "Title").value).toBe("Fresh"));
    expect(root.textContent).not.toContain("waiting.");
  });

  it("is done with a capture when its draft is a PR, or when it opens the next one", async () => {
    const { client } = recording();
    const call = client.call.bind(client);
    client.call = (async (tool: string, args?: Record<string, unknown>) => {
      if (tool === "ui_capabilities") return { ...(await call<Record<string, unknown>>(tool, args)), writes: true, write_tools: ["draft_page"] };
      if (tool === "draft_page") return { pr_url: "https://github.com/acme/kb/pull/7", pr_number: 7, branch: "docsworth/draft/x", id: "rb-x", path: "knowledge/runbooks/rb-x.md" };
      return call(tool, args);
    }) as typeof client.call;
    const { root, env, push } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain("local mode"));
    const [first, second] = await push([capture({ title: "First thread" }), capture({ title: "Second thread" })]);
    await vi.waitFor(() => expect(input(root, "Title").value).toBe("First thread"));
    await vi.waitFor(() => expect((root.querySelector("button[type=submit]") as HTMLButtonElement).disabled).toBe(false));
    expect(env.done).not.toHaveBeenCalled();
    root.querySelector("form.dw-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(env.done).toHaveBeenCalledWith(first));
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Open the next one")!.click();
    await vi.waitFor(() => expect(input(root, "Title").value).toBe("Second thread"));
    expect(env.done).not.toHaveBeenCalledWith(second); // still on screen
    (root.querySelector(".dw-brand") as HTMLAnchorElement).click();
    await vi.waitFor(() => expect(env.done).toHaveBeenCalledWith(second));
  });

  it("is done with the capture on screen when it opens the next one, with no draft", async () => {
    const { root, env, push } = panel({ client: recording().client });
    const [first, second] = await push([capture({ title: "First thread" }), capture({ title: "Second thread" })]);
    await vi.waitFor(() => expect(input(root, "Title").value).toBe("First thread"));
    expect(env.done).not.toHaveBeenCalled();
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Open the next one")!.click();
    await vi.waitFor(() => expect(input(root, "Title").value).toBe("Second thread"));
    expect(env.done).toHaveBeenCalledWith(first);
    expect(env.done).not.toHaveBeenCalledWith(second);
  });

  it("keeps the capture when its draft fails", async () => {
    const { client } = recording();
    const call = client.call.bind(client);
    client.call = (async (tool: string, args?: Record<string, unknown>) => {
      if (tool === "ui_capabilities") return { ...(await call<Record<string, unknown>>(tool, args)), writes: true, write_tools: ["draft_page"] };
      if (tool === "draft_page") throw new DocsworthError("owner_mismatch", "CODEOWNERS gives knowledge/runbooks/x.md to another team");
      return call(tool, args);
    }) as typeof client.call;
    const { root, env, push } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain("local mode"));
    await push([capture()]);
    await vi.waitFor(() => expect((root.querySelector("button[type=submit]") as HTMLButtonElement | null)?.disabled).toBe(false));
    root.querySelector("form.dw-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(root.textContent).toContain("CODEOWNERS gives knowledge/runbooks/x.md to another team"));
    expect(env.done).not.toHaveBeenCalled();
  });

  it("drops a waiting capture whose record is gone, and keeps the draft on screen", async () => {
    const { root, push, gone } = panel({ client: recording().client });
    const [first, second] = await push([capture({ title: "On screen" }), capture({ title: "Expired" }), capture({ title: "Still waiting" })]);
    await vi.waitFor(() => expect(root.textContent).toContain("2 more captures are waiting."));
    gone([second!, first!]); // the alarm pruned the second; the first's record went too, but it's being written
    await vi.waitFor(() => expect(root.textContent).toContain("Another capture is waiting."));
    expect(input(root, "Title").value).toBe("On screen");
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Open the next one")!.click();
    await vi.waitFor(() => expect(input(root, "Title").value).toBe("Still waiting"));
    expect(root.textContent).not.toContain("waiting.");
  });

  it("says how to start the server for this extension when it refuses the extension's origin", async () => {
    const client = new DocsworthClient({ url: origin, token: TOKEN });
    client.call = () => Promise.reject(new DocsworthError("forbidden", "requests from this origin are not allowed; an extension must be allowed with --allow-extension"));
    const { root } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain(`docsworth serve --allow-extension ${EXT_ID}`));
  });

  it("says what replaced a retired page, and asks for another team's on a click", async () => {
    const { client } = recording();
    const asked: unknown[] = [];
    const call = client.call.bind(client);
    client.call = (async (tool: string, args?: Record<string, unknown>) => {
      const answer = await call<object>(tool, args);
      if (tool === "ui_page") asked.push(args);
      return tool === "ui_page" && !args?.all ? { ...answer, replaced_by: { pages: [], others: 1 } } : answer;
    }) as typeof client.call;
    const { root } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain("local mode"));
    const box = root.querySelector<HTMLInputElement>("input[type=search]")!;
    box.value = "jenkins deploy";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    box.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    const found = () => root.querySelector<HTMLAnchorElement>('a[href="/p/rb-deploy-legacy"]');
    await vi.waitFor(() => expect(found()).not.toBeNull(), { timeout: 8000 });
    found()!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Another page replaces this one."), { timeout: 8000 });
    [...root.querySelectorAll<HTMLButtonElement>(".dw-note button")].find((b) => b.textContent === "Show it")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Replaced by Deploy to production."), { timeout: 8000 });
    expect(asked).toEqual([{ id: "rb-deploy-legacy" }, { id: "rb-deploy-legacy", all: true }]);
  });

  it("routes the shared components' links", () => {
    expect(viewFor("/p/rb-deploy-prod")).toEqual({ name: "page", id: "rb-deploy-prod" });
    expect(viewFor("/t/platform")).toEqual({ name: "team", team: "platform" });
    expect(viewFor("/search?q=a%20b")).toEqual({ name: "search", q: "a b" });
    expect(viewFor("/graph")).toBeNull();
  });
});

describe("headings in the panel's page view", () => {
  let into: ReturnType<typeof vi.spyOn>;
  let top: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    into = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    top = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());
  const scrolled = () => into.mock.contexts.map((el: unknown) => (el as Element).id);
  const toTop = () => top.mock.calls.filter((c: unknown[]) => c[0] === 0 && c[1] === 0).length;
  const title = (root: HTMLElement) => root.querySelector(".dw-page h1")?.textContent;
  const link = (root: HTMLElement, text: string) => [...root.querySelectorAll<HTMLAnchorElement>(".dw-prose a")].find((a) => a.textContent === text)!;

  /** The panel, on Deploy to production with links to its own sections and to another page's. */
  async function onDeployPage() {
    const { client } = recording();
    const call = client.call.bind(client);
    client.call = (async (tool: string, args?: Record<string, unknown>) => {
      const answer = await call<{ id: string; path: string; content: string; links: Record<string, string> }>(tool, args);
      if (tool !== "ui_page" || answer.id !== "rb-deploy-prod") return answer;
      return {
        ...answer,
        content: `${answer.content}\n[the checks](#checks) · [top](#) · [their rollback](rollback-deploy.md#rollback) · [our rollback](deploy-production.md#rollback)\n`,
        links: { ...answer.links, [answer.path]: answer.id },
      };
    }) as typeof client.call;
    const { root } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain("local mode"));
    const box = root.querySelector<HTMLInputElement>("input[type=search]")!;
    box.value = "deploy to production";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    box.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(root.querySelector('.dw-result a[href="/p/rb-deploy-prod"]')).not.toBeNull(), { timeout: 8000 });
    root.querySelector<HTMLAnchorElement>('.dw-result a[href="/p/rb-deploy-prod"]')!.click();
    await vi.waitFor(() => expect(link(root, "the checks")).toBeDefined(), { timeout: 8000 });
    return root;
  }

  it("goes to a heading in the page, and `#` to the top; with no hash links", async () => {
    const root = await onDeployPage();
    expect(root.querySelector(".dw-prose h2")?.id).toBe("dw-h-when-to-use");
    expect(root.querySelector("a.dw-hash-link")).toBeNull();
    const rendered = vi.mocked(renderMarkdown).mock.calls.length;
    expect(rendered).toBeGreaterThan(0); // the count is the panel's: the mock is in its path
    link(root, "the checks").click();
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-checks"]));
    expect(document.activeElement?.id).toBe("dw-h-checks");
    link(root, "top").click();
    await vi.waitFor(() => expect(toTop()).toBe(1));
    expect(title(root)).toBe("Deploy to production");
    // A link to the page itself, with a fragment, is a link within the page: focus moves too.
    link(root, "our rollback").click();
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-checks", "dw-h-rollback"]));
    expect(document.activeElement?.id).toBe("dw-h-rollback");
    // Setting a target and settling it renders the view again, but not the page's markdown.
    expect(vi.mocked(renderMarkdown).mock.calls.length).toBe(rendered);
  });

  it("scrolls the page a link names to its heading, not the page it left that has one too", async () => {
    const root = await onDeployPage();
    expect(root.querySelector("#dw-h-rollback")).not.toBeNull();
    link(root, "their rollback").click();
    await vi.waitFor(() => expect(title(root)).toBe("Roll back a deploy"));
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-rollback"]));
    expect((into.mock.contexts[0] as Element).closest(".dw-page")?.querySelector("h1")?.textContent).toBe("Roll back a deploy");
  });

  it("drops a target a later link overtook: the same page, linked plainly before it loaded, scrolls nowhere", async () => {
    const root = await onDeployPage();
    link(root, "their rollback").click();
    link(root, "Roll back a deploy").click();
    await vi.waitFor(() => expect(title(root)).toBe("Roll back a deploy"));
    await vi.waitFor(() => expect(root.querySelector(".dw-prose #dw-h-rollback")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect(scrolled()).toEqual([]);
  });

  it("scrolls nowhere for a link to a page without a fragment", async () => {
    const root = await onDeployPage();
    link(root, "Roll back a deploy").click();
    await vi.waitFor(() => expect(title(root)).toBe("Roll back a deploy"));
    await vi.waitFor(() => expect(root.querySelector(".dw-prose #dw-h-rollback")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect(scrolled()).toEqual([]);
  });

  it("keeps a page link's fragment, if a heading could have it", () => {
    expect(viewFor("/p/rb-deploy-prod#rollback")).toEqual({ name: "page", id: "rb-deploy-prod", fragment: "rollback" });
    expect(viewFor("/p/rb-deploy-prod#gr%C3%B6%C3%9Fe")).toEqual({ name: "page", id: "rb-deploy-prod", fragment: "größe" });
    expect(viewFor(`/p/rb-deploy-prod#t=${"A".repeat(43)}`)).toEqual({ name: "page", id: "rb-deploy-prod" });
    expect(viewFor("#checks")).toBeNull();
  });
});

/** A client that answers writes as GitHub mode would, and records each write's arguments. */
function writing() {
  const { client, tools } = recording();
  const call = client.call.bind(client);
  const writes: [string, Record<string, unknown>][] = [];
  client.call = (async (tool: string, args?: Record<string, unknown>) => {
    if (tool === "ui_capabilities") return { ...(await call<Record<string, unknown>>(tool, args)), mode: "github", login: "alice", writes: true, write_tools: ["draft_page", "propose_edit"] };
    if (tool === "draft_page" || tool === "propose_edit") {
      writes.push([tool, args ?? {}]);
      return { pr_url: "https://github.com/acme/kb/pull/9", pr_number: 9, branch: "docsworth/x", id: "guide-x", path: "knowledge/guides/x.md" };
    }
    return call(tool, args);
  }) as typeof client.call;
  return { client, tools, writes };
}

const button = (root: HTMLElement, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text);
const page = (over: Partial<Pending> = {}) =>
  capture({ source: "page", title: "Deploying to production", text: "## Deploy\n\n```sh\nmake deploy\n```", url: "https://docs.example.com/deploy", ...over });

describe("saving a page or a selection from the panel", () => {
  it("reads the tab's page when asked, and opens it as a guide drafted from its markdown", async () => {
    const env = { capture: vi.fn(async () => page()) };
    const { root } = panel({ client: recording().client, ...env });
    await vi.waitFor(() => expect(button(root, "Save this page")).toBeDefined());
    button(root, "Save this page")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("From a page"));
    expect(env.capture).toHaveBeenCalledWith("page");
    expect(input(root, "Title").value).toBe("Deploying to production");
    expect(input(root, "Body").value).toBe("## Deploy\n\n```sh\nmake deploy\n```");
    expect(input(root, "Captured from").value).toBe("https://docs.example.com/deploy");
    expect((root.querySelector("select") as HTMLSelectElement).value).toBe("guide");
    button(root, "Save the selection")!.click();
    await vi.waitFor(() => expect(env.capture).toHaveBeenCalledWith("selection"));
  });

  it("says how to let it read a tab Chrome kept from it, and opens nothing", async () => {
    const capture = vi.fn().mockRejectedValue(new Error("Cannot access contents of the page. Extension manifest must request permission to access the respective host."));
    const { root } = panel({ client: recording().client, capture });
    await vi.waitFor(() => expect(button(root, "Save this page")).toBeDefined());
    button(root, "Save this page")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Docsworth can't read this tab yet"));
    expect(root.textContent).toContain("click the Docsworth button in the toolbar while you're on it");
    expect(root.textContent).toContain("Save page to Docsworth");
    expect(root.textContent).not.toContain("From a page");
  });

  it("passes on any other reason it couldn't read the tab", async () => {
    const { root } = panel({ client: recording().client, capture: vi.fn().mockRejectedValue(new Error("nothing is selected on this page")) });
    await vi.waitFor(() => expect(button(root, "Save the selection")).toBeDefined());
    button(root, "Save the selection")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("nothing is selected on this page"));
  });

  it("shows a capture's note", async () => {
    const { root, push } = panel({ client: recording().client });
    await push([page({ note: "Cut at 64 KB: the rest of the page isn't in the draft." })]);
    await vi.waitFor(() => expect(root.textContent).toContain("Cut at 64 KB: the rest of the page isn't in the draft."));
  });

  it("shows a capture only as form values: its markup makes no element", async () => {
    const { root, push } = panel({ client: recording().client });
    const evil = `<img src=x onerror="globalThis.pwned=1"><b id="evil">bold</b>`;
    await push([page({ title: evil, text: evil, note: evil })]);
    await vi.waitFor(() => expect(input(root, "Body").value).toBe(evil));
    expect(root.querySelector("img, #evil")).toBeNull();
    expect((globalThis as Record<string, unknown>).pwned).toBeUndefined();
  });

  it("adds a capture to a page it may already be in, with where it came from, as a PR", async () => {
    const { client, writes } = writing();
    const { root, env, push } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain("@alice"));
    const [key] = await push([page()]);
    await vi.waitFor(() => expect(root.querySelector("[data-add-to]")).not.toBeNull(), { timeout: 8000 });
    const target = root.querySelector<HTMLButtonElement>("[data-add-to]")!;
    const id = target.getAttribute("data-add-to")!;
    target.click();
    const form = await vi.waitFor(() => {
      const f = root.querySelector<HTMLFormElement>("form[aria-label^='Add to']");
      if (!f) throw new Error("no addition form yet");
      return f;
    });
    const text = form.querySelector("textarea")!;
    expect(text.value).toMatch(/^> Captured from <https:\/\/docs\.example\.com\/deploy> on \d{4}-\d{2}-\d{2}\.\n\n## Deploy\n\n```sh\nmake deploy\n```$/);
    const why = form.querySelector("input")!;
    why.value = "The vendor's steps changed";
    why.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(form.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual(["propose_edit", { id, append: text.value, reason: "The vendor's steps changed" }]);
    await vi.waitFor(() => expect(env.done).toHaveBeenCalledWith(key));
    await vi.waitFor(() => expect(root.textContent).toContain("Proposed: PR #9"));
  });

  it("drafts a new page from a capture with its source, as a PR", async () => {
    const { client, writes } = writing();
    const { root, push } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain("@alice"));
    await push([page()]);
    await vi.waitFor(() => expect((root.querySelector("form.dw-form button[type=submit]") as HTMLButtonElement | null)?.disabled).toBe(false));
    root.querySelector("form.dw-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]![0]).toBe("draft_page");
    expect(writes[0]![1]).toMatchObject({ type: "guide", title: "Deploying to production", body: "## Deploy\n\n```sh\nmake deploy\n```", source_url: "https://docs.example.com/deploy", reason: "Saved from a page" });
  });

  it("says a draft's reason for the PR: an email thread it was written down from", async () => {
    const { root, push } = panel({ client: writing().client });
    await vi.waitFor(() => expect(root.textContent).toContain("@alice"));
    await push([capture()]);
    await vi.waitFor(() => expect(input(root, "Why it's needed").value).toBe("Written down from an email thread"));
  });
});

describe("the options page against a real serve", () => {
  function options({ save = vi.fn().mockResolvedValue(true), ...over }: Partial<OptionsEnv> & { save?: Save } = {}) {
    container = document.createElement("div");
    document.body.appendChild(container);
    const env: OptionsEnv = { extensionId: EXT_ID, server: "", check: async () => "none", saving: async () => save, connector: idleConnector, fetch: extFetch(), ...over };
    render(<Options env={env} />, container);
    return { root: container, save: save as ReturnType<typeof vi.fn>, env };
  }
  const paste = async (root: HTMLElement, value: string) => {
    const field = input(root, "Link or token");
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false));
    root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  };
  /** What's on the page outside Advanced. */
  const outsideAdvanced = (root: HTMLElement) => {
    const copy = root.cloneNode(true) as HTMLElement;
    copy.querySelector("details")?.remove();
    return copy;
  };

  it("offers Connect, with no command, id or token field outside Advanced", async () => {
    const { root } = options();
    await vi.waitFor(() => expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toContain("Connect"));
    const outside = outsideAdvanced(root);
    for (const needle of ["docsworth serve", EXT_ID, DOCSWORTH_EXTENSION_ID]) expect(outside.textContent).not.toContain(needle);
    expect(outside.querySelector("input")).toBeNull();
    expect(root.querySelector("details")!.open).toBe(false);
  });

  it("opens Advanced, with the paste flow, when serve can't show a dialog", async () => {
    let show!: (v: ConnectView) => void;
    const { root } = options({ connector: (onView) => ((show = onView), idleConnector(onView)) });
    await vi.waitFor(() => expect(show).toBeDefined());
    show({ kind: "error", message: MESSAGES.cannotShow, advanced: true });
    await vi.waitFor(() => expect(root.querySelector("details")!.open).toBe(true));
    expect(root.textContent).toContain(MESSAGES.cannotShow);
  });

  it("says the kept token isn't recognised, and offers Connect", async () => {
    const { root } = options({ server: origin, check: async () => "unrecognised" });
    await vi.waitFor(() => expect(root.textContent).toContain("doesn't recognise this extension"));
    expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toContain("Connect");
  });

  it("proves the kept token again on a schedule, and shows Connected once it passes", async () => {
    const answers = ["unrecognised", "unreachable", "ok"] as const;
    let tries = 0;
    const { root } = options({ server: origin, check: async () => answers[Math.min(tries++, 2)]!, retryMs: 10 });
    await vi.waitFor(() => expect(root.textContent).toContain("Connected."));
    expect(tries).toBe(3);
  });

  it("says and disconnects for the address it proved, whatever the Server field holds", async () => {
    const { root, save } = options({ server: "http://127.0.0.1:4747", check: async () => "unrecognised" });
    await vi.waitFor(() => expect(root.textContent).toContain("doesn't recognise this extension"));
    for (const typed of ["", "h", "127.0.0.1:4747", "http://example.com"]) {
      input(root, "Server").value = typed;
      input(root, "Server").dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
      expect(root.textContent).toContain("The Docsworth at 127.0.0.1:4747 doesn't recognise this extension");
    }
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Disconnect")!.click();
    await vi.waitFor(() => expect(save).toHaveBeenCalledWith("http://127.0.0.1:4747", null));
  });

  it("offers Disconnect while the kept token's check hangs (a listener that never answers)", async () => {
    const { root, save } = options({ server: "http://127.0.0.1:4747", check: () => new Promise(() => {}) });
    await vi.waitFor(() => expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toContain("Disconnect"));
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Disconnect")!.click();
    await vi.waitFor(() => expect(save).toHaveBeenCalledWith("http://127.0.0.1:4747", null));
  });

  it("Disconnect cancels serve's dialog before it forgets the pairing records", async () => {
    const order: string[] = [];
    const { root } = options({
      server: origin,
      check: async () => "ok",
      save: vi.fn(async () => (order.push("save"), true)),
      connector: (onView) => {
        const c = idleConnector(onView);
        c.cancel = async () => (await new Promise((r) => setTimeout(r, 30)), void order.push("cancel"));
        return c;
      },
    });
    await vi.waitFor(() => expect(root.textContent).toContain("Connected."));
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Disconnect")!.click();
    await vi.waitFor(() => expect(order).toEqual(["cancel", "save"]));
  });

  it("tries again on its schedule without stacking a try that hasn't answered", async () => {
    let tries = 0;
    const { root } = options({ server: origin, check: () => (++tries === 1 ? Promise.resolve("unreachable" as const) : new Promise(() => {})), retryMs: 10 });
    await vi.waitFor(() => expect(root.textContent).toContain(MESSAGES.notRunning));
    await new Promise((r) => setTimeout(r, 120));
    expect(tries).toBe(2); // the first check, then one retry still waiting: no more
  });

  it("checks again when a token is saved in the panel", async () => {
    let paired!: () => void;
    let answer: "unrecognised" | "ok" = "unrecognised";
    const { root } = options({ server: origin, check: async () => answer, onPaired: (cb) => ((paired = cb), () => {}), retryMs: 60_000 });
    await vi.waitFor(() => expect(root.textContent).toContain("doesn't recognise this extension"));
    answer = "ok";
    paired();
    await vi.waitFor(() => expect(root.textContent).toContain("Connected."));
  });

  it("Disconnect forgets the token and cancels a pending request", async () => {
    let cancelled = 0;
    const { root, save } = options({
      server: origin,
      check: async () => "ok",
      connector: (onView) => {
        const c = idleConnector(onView);
        c.cancel = async () => void cancelled++;
        return c;
      },
    });
    await vi.waitFor(() => expect(root.textContent).toContain("Connected."));
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Disconnect")!.click();
    await vi.waitFor(() => expect(save).toHaveBeenCalledWith(origin, null));
    expect(cancelled).toBe(1);
  });

  it("connects with the printed link, saves the server and token, and clears the field", async () => {
    const { root, save } = options();
    expect(root.textContent).toContain(`docsworth serve --allow-extension ${EXT_ID}`); // under Advanced
    await paste(root, `${origin}/#t=${TOKEN}`);
    await vi.waitFor(() => expect(root.textContent).toContain("Connected to"), { timeout: 8000 });
    expect(save).toHaveBeenCalledWith(origin, TOKEN);
    expect(input(root, "Link or token").value).toBe("");
    expect(input(root, "Link or token").type).toBe("password");
  });

  it("sends a pasted token only to a server that proves it holds it", async () => {
    const seen: (string | undefined)[] = [];
    const fake = createServer((req, res) => {
      seen.push(req.headers.authorization);
      if (req.url === "/pair/prove") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ proof: "z".repeat(43) }));
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
    const at = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    try {
      const { root, save } = options({ server: at });
      await paste(root, `${at}/#t=${TOKEN}`);
      await vi.waitFor(() => expect(root.textContent).toContain("doesn't recognise this extension"), { timeout: 8000 });
      expect(save).not.toHaveBeenCalled();
      expect(seen.filter(Boolean)).toEqual([]);
    } finally {
      await new Promise((r) => fake.close(() => r(undefined)));
    }
  });

  it("closes the test's session before it saves anything", async () => {
    const order: string[] = [];
    const client = (url: string, token: () => Promise<string>) => {
      const c = new DocsworthClient({ url, token, fetch: extFetch() });
      const close = c.close.bind(c);
      c.close = async () => (await close(), void order.push("close"));
      return c;
    };
    const { root, save } = options({ client, save: vi.fn(async () => (order.push("save"), true)) });
    await paste(root, `${origin}/#t=${TOKEN}`);
    await vi.waitFor(() => expect(root.textContent).toContain("Connected to"), { timeout: 8000 });
    expect(order).toEqual(["close", "save"]);
    expect(save).toHaveBeenCalled();
  });

  it("closes the test's session before it says the test failed", async () => {
    const seen: boolean[] = [];
    const client = (url: string, token: () => Promise<string>) => {
      const c = new DocsworthClient({ url, token });
      c.call = () => Promise.reject(new DocsworthError("unauthorized", "no"));
      c.close = async () => {
        await new Promise((r) => setTimeout(r, 30));
        seen.push(container.textContent!.includes("didn't accept")); // shown before the close finished?
      };
      return c;
    };
    const { root } = options({ server: origin, client });
    await paste(root, "x".repeat(43));
    await vi.waitFor(() => expect(root.textContent).toContain("The server didn't accept that token."));
    expect(seen).toEqual([false]);
  });

  it("saves nothing when the server refuses the token", async () => {
    const { root, save } = options();
    input(root, "Server").value = origin;
    input(root, "Server").dispatchEvent(new Event("input", { bubbles: true }));
    await paste(root, "x".repeat(43));
    await vi.waitFor(() => expect(root.textContent).toContain("doesn't recognise this extension"), { timeout: 8000 });
    expect(save).not.toHaveBeenCalled();
  });

  it("explains each way a connection fails", () => {
    expect(explain(new DocsworthError("forbidden", "x"), origin, EXT_ID)).toBe(`The server doesn't answer this extension yet. Start it with: docsworth serve --allow-extension ${EXT_ID}`);
    expect(explain(new TypeError("Failed to fetch"), "http://127.0.0.1:1", EXT_ID)).toBe("No docsworth serve answered at http://127.0.0.1:1. Is it running, on that port?");
  });
});
