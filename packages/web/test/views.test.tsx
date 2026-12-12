import { type ChildProcess, spawn } from "node:child_process";
import { type Capabilities, DocsworthClient, DocsworthError, type MirrorReadResponse, type ReadResponse, resolveRelative, type WriteResult } from "@docsworth/ui";
import { acceptCompletion, currentCompletions } from "@codemirror/autocomplete";
import { EditorView } from "@codemirror/view";
import { render, type VNode } from "preact";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRepo } from "../../../src/core/repo.js";
import { PAGE_TEMPLATES } from "../../../src/core/templates.js";
import { copyAcme } from "../../../test/helpers.js";
import { App, Connecting, LEAVE_KEEPING_DRAFT, LEAVE_WHILE_SAVING_KEPT, LEAVE_WITH_CHANGES, NoToken } from "../src/app.js";
import { fingerprint } from "@docsworth/ui/drafts";
import { booter, memoryStorage, tabStorage } from "../src/boot.js";
import { setLeaveGuard } from "../src/router.js";
import { claimCode, keepToken, pastedToken, reloadOnNewToken, takeCode, takeToken } from "../src/auth.js";
import { renderMarkdown } from "../../ui/src/markdown.js";

// Counted, so a test can see a page render its markdown once however often its view renders.
vi.mock("../../ui/src/markdown.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../ui/src/markdown.js")>();
  return { ...real, renderMarkdown: vi.fn(real.renderMarkdown) };
});

// R13: each view, rendered with happy-dom, against the real `docsworth serve` CLI on a copy
// of examples/acme in local mode, over HTTP. The server runs as its own process, as it does
// for a browser (inside this test environment, happy-dom's Request and Response would
// replace the ones the server's transport needs). Nothing is faked between the app and the
// server: the client, transport, ACL and gate are the real ones.

let origin = "";
let TOKEN = "";
let hidden: { id: string; title: string; path: string }[] = [];

beforeAll(async () => {
  const acme = copyAcme();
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
  return async () => {
    await new Promise<void>((r) => {
      child.once("exit", () => r());
      child.kill("SIGTERM");
    });
    acme.cleanup();
  };
}, 30_000);

let container: HTMLElement;
afterEach(async () => {
  render(null, container);
  container.remove();
  // Drafts the edit and capture screens kept in this tab: each test starts without one. A screen
  // keeps its draft as it goes, in an effect cleanup Preact runs a frame later: clear after it.
  await new Promise((r) => setTimeout(r, 50));
  sessionStorage.clear();
});

const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);

/** Renders the app at `path`, as a tab of the server's origin, and waits for `text`. */
async function open(path: string, text: string | RegExp, client = new DocsworthClient({ url: origin, token: TOKEN })) {
  setURL(path);
  container = document.createElement("div");
  document.body.appendChild(container);
  render(<App client={client} />, container);
  await vi.waitFor(() => expect(container.textContent).toMatch(text), { timeout: 8000 });
  return container;
}

/** No page the viewer can't see may be named anywhere in what the app shows. */
function assertNoHiddenPage(root: HTMLElement) {
  expect(hidden.length).toBeGreaterThan(0);
  const html = root.innerHTML;
  for (const p of hidden) for (const needle of [p.id, p.title, p.path]) expect(html, `${p.id}: ${needle}`).not.toContain(needle);
}

describe("web app views against a real serve (R13)", () => {
  it("overview: counts, teams, due soon, stale, and the pro note", async () => {
    const root = await open("/", "Knowledge overview");
    await vi.waitFor(() => expect(root.textContent).toContain("Refund failures"));
    expect(root.querySelectorAll(".dw-tile")).toHaveLength(4);
    expect(root.querySelector(".dw-tile b")?.textContent).toBe("21"); // 24 pages, 3 of them team-only
    expect(root.textContent).toContain("Joining on-call");
    expect(root.textContent).toContain("Scale the Kubernetes cluster");
    // The pro note shows exactly when this server has no pro. From source, pro loads once it's
    // built, so which it is depends on the checkout; both sides are pinned with a stub below.
    const caps = new DocsworthClient({ url: origin, token: TOKEN });
    const { pro_commands: pro = [] } = await caps.call<Capabilities>("ui_capabilities");
    await caps.close();
    // The note waits on the app's own capabilities, which can answer after the overview does:
    // wait for the header they fill in, or a check here without them proves nothing. The
    // header stands in for the note because both read the app's one ui_capabilities answer.
    await vi.waitFor(() => expect(root.querySelector("header")?.textContent).toContain("acme (local)"));
    expect(root.textContent?.includes("Docsworth pro adds"), JSON.stringify(pro)).toBe(pro.length === 0);
    expect([...root.querySelectorAll(".dw-table th[scope=row]")].map((th) => th.textContent)).toEqual(expect.arrayContaining(["payments", "platform", "devex"]));
    assertNoHiddenPage(root);
  });

  it("search: citable results, then what the gate left out and why", async () => {
    const root = await open("/search?q=deploy%20to%20production", "Deploy to production");
    await vi.waitFor(() => expect(root.textContent).toContain("Matched, but not citable"));
    expect(root.textContent).toContain("Deploy with Jenkins (legacy)");
    expect(root.querySelector(".dw-results a")?.getAttribute("href")).toBe("/p/rb-deploy-prod");
    // Snippets read as text, not markdown.
    expect(root.querySelector(".dw-result p")?.textContent).not.toMatch(/\]\(|^#/);
    assertNoHiddenPage(root);
  });

  it("search: snippets cut from the page as a reader sees it, names as written", async () => {
    const root = await open("/search?q=insufficient%20balance%20refund", "Refund failures");
    // Asked as text: `insufficient_balance` keeps its underscore (a markdown snippet lost it).
    await vi.waitFor(() => expect(root.querySelector(".dw-result p")?.textContent).toContain("For insufficient_balance, do not retry"));
  });

  it("page: rendered safely, links routed in-app, the hidden link shown as a placeholder, and Edit", async () => {
    const root = await open("/p/svc-payments", "Payments API");
    await vi.waitFor(() => expect(root.querySelector(".dw-prose")).not.toBeNull());
    expect(root.querySelector(".dw-prose")?.textContent).toContain("[restricted page]");
    // The title shows once: the body's own "# Payments API" is dropped.
    expect([...root.querySelectorAll("h1")].map((h) => h.textContent)).toEqual(["Payments API"]);
    expect([...root.querySelectorAll(".dw-prose a")].map((a) => a.getAttribute("href"))).toContain("/p/adr-0001");
    // Editing replaced "Suggest an addition", which only appended.
    expect(root.querySelector(".dw-actions a")?.getAttribute("href")).toBe("/p/svc-payments/edit");
    expect(root.textContent).not.toContain("Suggest an addition");
    // Verify's reason comes from the capabilities, which can answer after the page does: until
    // then it reads "checking what this server allows…". So wait for the reason they give here.
    await vi.waitFor(() => expect(root.querySelector(".dw-actions")?.textContent).toContain("Verifying is off here: writes need github.repo in .knowledge/config.yaml and a GitHub token."));
    // Where its file is and when it's reviewed; no GitHub link, as this server has no repository.
    // Below the wait: the link comes from the capabilities' repo, so before them it's never there.
    expect(root.querySelector(".dw-details")?.textContent).toBe("Fileknowledge/services/payments/index.mdReviewevery 90d, next due 2026-12-30");
    // Verify is the owners' "still true": off here, for that reason.
    expect([...root.querySelectorAll<HTMLButtonElement>(".dw-actions button")].find((b) => b.textContent === "Verify (still true)")!.disabled).toBe(true);
    assertNoHiddenPage(root);
  });

  it("page: an id that isn't there, or is hidden, reads the same", async () => {
    const missing = await open("/p/no-such-page", "no page with id `no-such-page`");
    render(null, missing);
    missing.remove();
    const hiddenOne = await open("/p/rb-rotate-db-creds", "no page with id `rb-rotate-db-creds`");
    expect(hiddenOne.textContent).not.toContain("Rotate database credentials");
  });

  it("team: that team's visible pages only", async () => {
    const root = await open("/t/payments", "pages owned by this team");
    await vi.waitFor(() => expect(root.textContent).toContain("Refund failures"));
    expect(root.textContent).not.toContain("Ledger service");
    assertNoHiddenPage(root);
  });

  it("team: what needs review first, retired pages last, and a link to its graph", async () => {
    const root = await open("/t/platform", "pages owned by this team");
    await vi.waitFor(() => expect(root.querySelectorAll(".dw-result").length).toBeGreaterThan(5));
    const titles = [...root.querySelectorAll(".dw-result h3")].map((h) => h.textContent);
    // As of 2026-11-02: overdue since 10-30, then due 11-14, then the rest by due date (2027-01-03,
    // 2027-01-06, …; by title the ADRs would come first); the deprecated Jenkins page last.
    expect(titles.slice(0, 4)).toEqual(["Scale the Kubernetes cluster", "Rotate TLS certificates", "Restore a Postgres backup", "Cut a hotfix"]);
    expect(titles.at(-1)).toBe("Deploy with Jenkins (legacy)");
    const graph = [...root.querySelectorAll<HTMLAnchorElement>("main a")].find((a) => a.textContent === "Its link graph");
    expect(graph?.getAttribute("href")).toBe("/graph?team=platform");
  });

  it("graph: a node per visible page, none hidden", async () => {
    const root = await open("/graph", "Link graph");
    await vi.waitFor(() => expect(root.querySelectorAll("svg circle[data-id]").length).toBe(21));
    assertNoHiddenPage(root);
  });

  it("graph: one team's pages, with the other teams a click away", async () => {
    const acme = copyAcme();
    const platform = loadRepo(acme.root).pages.filter((p) => p.owner_team === "platform" && p.acl === "internal");
    acme.cleanup();
    const root = await open("/graph?team=platform", "Link graph: platform");
    await vi.waitFor(() => expect(root.querySelectorAll("svg circle[data-id]").length).toBe(platform.length));
    expect(root.textContent).toContain(`${platform.length} pages owned by platform`);
    const links = [...root.querySelectorAll<HTMLAnchorElement>(".dw-teams a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links[0]).toEqual(["All teams", "/graph"]);
    expect(links).toContainEqual(["devex (4)", "/graph?team=devex"]);
    expect(root.querySelector(".dw-teams strong")?.textContent).toBe(`platform (${platform.length})`);
    assertNoHiddenPage(root);
  });

  it("graph: past the limit, asks the server for the most-linked pages and offers each team", async () => {
    // A stand-in server with a repo far past the limit: what the view asks for and says.
    const asked: [string, Record<string, unknown>][] = [];
    const nodes = ["a", "b"].map((id) => ({ id, title: `Page ${id}`, path: `knowledge/${id}.md`, type: "runbook", status: "canonical", owner_team: "data", last_verified: "2026-10-01", due: null, sla_state: "ok", citable: true, has_restricted_links: false }));
    const answers: Record<string, unknown> = {
      ui_capabilities: { mode: "local", login: null, org: "acme", repo: null, writes: false, write_tools: [], teams: [], pro: [] },
      ui_graph: { nodes, edges: [{ from: "a", to: "b" }], total: 2700, teams: [{ team: "data", pages: 300 }, { team: "web", pages: 2400 }] },
    };
    const stub = { call: async (tool: string, args: Record<string, unknown> = {}) => (asked.push([tool, args]), answers[tool]) } as unknown as DocsworthClient;
    (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL("http://127.0.0.1:1/graph");
    container = document.createElement("div");
    document.body.appendChild(container);
    render(<App client={stub} />, container);
    await vi.waitFor(() => expect(container.textContent).toContain("The 2 most-linked of the 2700 pages you can see, and the 1 link among them."));
    expect(asked).toContainEqual(["ui_graph", { max_nodes: 150 }]);
    expect([...container.querySelectorAll<HTMLAnchorElement>(".dw-teams a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["data (300)", "/graph?team=data"],
      ["web (2400)", "/graph?team=web"],
    ]);
    expect(container.querySelectorAll("svg circle[data-id]")).toHaveLength(2);
  });

  it("overview: past 20, the first of each list and a way to see all of them", async () => {
    const asked: Record<string, unknown>[] = [];
    const entry = (i: number) => ({ id: `old-${i}`, title: `Old ${i}`, path: `knowledge/old-${i}.md`, owner_team: "data", status: "canonical", due: "2026-07-01", reason: "overdue", detail: "due 2026-07-01, 134 days ago" });
    const overview = (n: number) => ({
      as_of: "2026-11-12",
      totals: { pages: 2700, citable: 2200, overdue: 300, due_soon: 0, draft: 0, deprecated: 0 },
      teams: [{ team: "data", pages: 2700, citable: 2200, overdue: 300, due_soon: 0 }],
      due_soon: [],
      stale: Array.from({ length: n }, (_, i) => entry(i)),
      due_soon_total: 0,
      stale_total: 300,
    });
    const stub = {
      call: async (tool: string, args: Record<string, unknown> = {}) => {
        if (tool === "ui_capabilities") return { mode: "local", login: null, org: "acme", repo: null, writes: false, write_tools: [], teams: [], pro: [] };
        asked.push(args);
        return overview(args.list_limit === undefined ? 300 : (args.list_limit as number));
      },
    } as unknown as DocsworthClient;
    (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL("http://127.0.0.1:1/");
    container = document.createElement("div");
    document.body.appendChild(container);
    render(<App client={stub} />, container);
    await vi.waitFor(() => expect(container.textContent).toContain("The first 20 of 300."));
    expect(asked).toEqual([{ list_limit: 20 }]);
    expect(container.querySelectorAll(".dw-table tbody tr").length).toBe(20 + 1); // and the team row
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Show all 300")!.click();
    await vi.waitFor(() => expect(container.querySelectorAll(".dw-table tbody tr").length).toBe(300 + 1));
    expect(asked).toEqual([{ list_limit: 20 }, {}]);
    expect(container.textContent).not.toContain("The first 20");
  });

  it("overview: says how many files couldn't be read as pages, and where to find out why", async () => {
    const overview = (skipped: number) => ({
      as_of: "2026-11-12",
      totals: { pages: 21, citable: 16, overdue: 0, due_soon: 0, draft: 0, deprecated: 0 },
      teams: [],
      due_soon: [],
      stale: [],
      skipped_files: skipped,
    });
    for (const [skipped, says] of [
      [3, "3 files under the knowledge root couldn't be read as pages, so nothing here shows them. docsworth lint lists them and says why."],
      [1, "1 file under the knowledge root couldn't be read as a page, so nothing here shows it. docsworth lint lists it and says why."],
      [0, null],
    ] as const) {
      const stub = {
        call: async (tool: string) =>
          tool === "ui_capabilities" ? { mode: "local", login: null, org: "acme", repo: null, writes: false, write_tools: [], teams: [], pro: [] } : overview(skipped),
      } as unknown as DocsworthClient;
      (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL("http://127.0.0.1:1/");
      container = document.createElement("div");
      document.body.appendChild(container);
      render(<App client={stub} />, container);
      await vi.waitFor(() => expect(container.textContent).toContain("Knowledge overview"));
      const note = [...container.querySelectorAll(".dw-note")].map((n) => n.textContent).find((t) => /couldn't be read/.test(t ?? ""));
      expect(note ?? null).toBe(says);
      render(null, container);
      container.remove();
    }
    container = document.createElement("div"); // for afterEach
    document.body.appendChild(container);
  });

  it("overview and settings: what pro adds, only without pro; with it, pro's commands", async () => {
    const overview = { as_of: "2026-11-12", totals: { pages: 21, citable: 16, overdue: 0, due_soon: 0, draft: 0, deprecated: 0 }, teams: [], due_soon: [], stale: [] };
    const note = "Docsworth pro adds each team's review digest, an ownership dashboard, admin reports (audit, access review, usage), runbooks compiled into agent skills, and a read-only Confluence and Notion mirror.";
    for (const [pro, shown, row] of [
      [[], note, "not installed"],
      [["digest", "coverage --html", "compile"], null, "installed: digest, coverage --html, compile"],
    ] as const) {
      const stub = {
        call: async (tool: string) => (tool === "ui_capabilities" ? { mode: "local", login: null, org: "acme", repo: null, writes: false, write_tools: [], teams: [], pro: [], pro_commands: pro } : overview),
      } as unknown as DocsworthClient;
      for (const path of ["/", "/settings"]) {
        (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`http://127.0.0.1:1${path}`);
        container = document.createElement("div");
        document.body.appendChild(container);
        render(<App client={stub} />, container);
        if (path === "/") {
          await vi.waitFor(() => expect(container.textContent).toContain("Knowledge overview"));
          expect([...container.querySelectorAll(".dw-note")].map((n) => n.textContent).find((t) => /Docsworth pro/.test(t ?? "")) ?? null, JSON.stringify(pro)).toBe(shown);
        } else {
          await vi.waitFor(() => expect(container.textContent).toContain("Settings"));
          const th = [...container.querySelectorAll(".dw-table th[scope=row]")].find((t) => t.textContent === "Docsworth pro");
          expect(th?.nextElementSibling?.textContent, JSON.stringify(pro)).toBe(row);
        }
        render(null, container);
        container.remove();
      }
    }
    container = document.createElement("div"); // for afterEach
    document.body.appendChild(container);
  });

  it("capture: the body in the Markdown editor, previewed as it will read", async () => {
    const root = await open("/capture", "Capture a page");
    const view = await editorView(root);
    view.dispatch({ changes: { from: 0, insert: "## When to use\n\n- The queue backs up.\n" } });
    await vi.waitFor(() => expect(root.querySelector(".dw-edit-preview h2")?.textContent).toBe("When to use"));
    expect(root.querySelector(".dw-edit-preview li")?.textContent).toBe("The queue backs up.");
    // The file preview shows the body as it will be written.
    expect(root.querySelector(".dw-preview")?.textContent).toContain("- The queue backs up.");
  });

  it("capture: a runbook starts from core's runbook template, and a guide from the guide's", async () => {
    const root = await open("/capture", "Capture a page");
    const view = await editorView(root);
    expect(view.state.doc.toString()).toBe(PAGE_TEMPLATES.runbook);
    await vi.waitFor(() => expect([...root.querySelectorAll(".dw-edit-preview h2")].map((h) => h.textContent)).toEqual(["When to use", "Steps", "Checks", "Rollback"]));
    const type = root.querySelector<HTMLSelectElement>("select")!;
    type.value = "guide";
    type.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe(PAGE_TEMPLATES.guide));
    await vi.waitFor(() => expect([...root.querySelectorAll(".dw-edit-preview h2")].map((h) => h.textContent)).toEqual(["Before you start", "Steps", "Next"]));
  });

  it("capture: owners offered, and why drafting is off in local mode", async () => {
    const root = await open("/capture", "Capture a page");
    await vi.waitFor(() => expect(root.textContent).toContain("Drafting is off here: writes need github.repo"));
    const owners = [...root.querySelectorAll("select")[1]!.querySelectorAll("option")].map((o) => o.textContent);
    expect(owners).toEqual(["devex", "payments", "platform", "security", "sre"]);
    await vi.waitFor(() => expect((root.querySelectorAll("select")[1] as HTMLSelectElement).value).toBe("devex"));
    expect((root.querySelector("button[type=submit]") as HTMLButtonElement).disabled).toBe(true);
  });

  it("settings: mode, repository and writes", async () => {
    const root = await open("/settings", "Settings");
    await vi.waitFor(() => expect(root.textContent).toContain("local: internal pages only, no writes"));
  });

  it("a view whose session ended says so and reloads, so a new session reads it again", async () => {
    // The server forgets a session (idle, or restarted); a new one wouldn't carry this tab's
    // taint, so the client refuses and the app reloads instead (packages/ui/src/client.ts).
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
    try {
      let session = "";
      (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}/`);
      container = document.createElement("div");
      document.body.appendChild(container);
      render(<App client={new DocsworthClient({ url: origin, token: TOKEN, onSession: (id) => (session = id) })} />, container);
      await vi.waitFor(() => expect(container.textContent).toContain("Refund failures"), { timeout: 8000 });
      const ended = await fetch(new URL("/mcp", origin), { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}`, "mcp-session-id": session } });
      expect(ended.ok).toBe(true);
      expect(reload).not.toHaveBeenCalled();
      [...container.querySelectorAll<HTMLAnchorElement>(".dw-nav a")].find((a) => a.textContent === "All pages")!.click();
      await vi.waitFor(() => expect(container.textContent).toContain("This tab's session with docsworth serve ended"), { timeout: 8000 });
      expect(reload).toHaveBeenCalled();
    } finally {
      reload.mockRestore();
    }
  });

  it("a wrong token shows how to get the right one, with the field to paste it", async () => {
    setURL("/");
    container = document.createElement("div");
    document.body.appendChild(container);
    render(<App client={new DocsworthClient({ url: origin, token: "x".repeat(43) })} />, container);
    await vi.waitFor(() => expect(container.textContent).toContain("This tab's token no longer works."));
    expect(container.textContent).toContain("--rotate-token");
    expect(container.querySelector(".dw-connect input")).not.toBeNull();
  });
});

describe("the connect screen against a real serve", () => {
  // happy-dom has no `spellcheck` property, so Preact would drop `spellcheck={false}` as an
  // attribute. Browsers reflect it, as the HTML spec says: "true" or "false", from a boolean
  // (so a string "false" becomes true). This does the same, so the field's attribute is checked.
  beforeAll(() => {
    if ("spellcheck" in HTMLElement.prototype) return;
    Object.defineProperty(HTMLElement.prototype, "spellcheck", {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute("spellcheck") !== "false";
      },
      set(this: HTMLElement, v: unknown) {
        this.setAttribute("spellcheck", v ? "true" : "false");
      },
    });
    return () => void delete (HTMLElement.prototype as { spellcheck?: boolean }).spellcheck;
  });
  const printedLine = () => `docsworth: serving /x/acme (local) at ${origin}/#t=${TOKEN}`;
  /** The screen, in a tab at a page of the server's origin, with a spy for the token it connects with. */
  function connectScreen(reason?: "refused" | "expired") {
    setURL("/p/svc-payments?x=1");
    container = document.createElement("div");
    document.body.appendChild(container);
    const onToken = vi.fn();
    render(<NoToken reason={reason} onToken={onToken} />, container);
    const field = container.querySelector<HTMLInputElement>(".dw-connect input")!;
    const paste = async (text: string) => {
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      // Connect is enabled once the field's value has rendered.
      const connect = container.querySelector<HTMLButtonElement>(".dw-connect button[type=submit]")!;
      await vi.waitFor(() => expect(connect.disabled).toBe(false));
      connect.click();
    };
    return { field, paste, onToken };
  }

  it("says what to do, with a field no browser offers to save", () => {
    const { field } = connectScreen();
    expect(container.textContent).toContain("Connect this tab to docsworth serve.");
    expect(container.textContent).toContain("docsworth serve <dir> --print-token");
    expect(container.textContent).toContain(`at http://127.0.0.1:${new URL(origin).port}/#t=`);
    // Plain text, unnamed, and opted out of password managers: a password field would be offered for saving.
    expect(field.getAttribute("type")).toBe("text");
    expect(field.hasAttribute("name")).toBe(false);
    expect(field.getAttribute("autocomplete")).toBe("off");
    expect(field.getAttribute("spellcheck")).toBe("false");
    expect(field.getAttribute("autocapitalize")).toBe("off");
    expect(field.hasAttribute("data-1p-ignore")).toBe(true);
    expect(field.getAttribute("data-lpignore")).toBe("true");
  });

  it("connects with the printed link, or the whole line, in place, and clears the field", async () => {
    const { field, paste, onToken } = connectScreen();
    await paste(`${origin}/#t=${TOKEN}`);
    await vi.waitFor(() => expect(onToken).toHaveBeenCalledWith(TOKEN));
    expect(field.value).toBe("");
    await paste(printedLine());
    await vi.waitFor(() => expect(onToken).toHaveBeenCalledTimes(2));
    expect(onToken).toHaveBeenLastCalledWith(TOKEN);
    // Nothing navigated: the tab is still where it was.
    expect(location.href).toBe(`${origin}/p/svc-payments?x=1`);
    // And the token works against the real server.
    const caps = await new DocsworthClient({ url: origin, token: onToken.mock.calls[0]![0] as string }).call<{ mode: string }>("ui_capabilities");
    expect(caps.mode).toBe("local");
  });

  it("doesn't follow another server's link, and offers its bare address instead", async () => {
    const { paste, onToken } = connectScreen();
    await paste(`http://127.0.0.1:1/#t=${TOKEN}`);
    await vi.waitFor(() => expect(container.querySelector("[role=alert]")?.textContent ?? "").toContain("for the server on port 1"));
    expect(onToken).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLAnchorElement>("[role=alert] a")!.getAttribute("href")).toBe("http://127.0.0.1:1/");
    expect(container.innerHTML).not.toContain(TOKEN);
  });

  it("refuses what isn't a link or token without repeating it, and clears the field", async () => {
    const { field, paste, onToken } = connectScreen();
    const junk = `https://evil.example/#t=${TOKEN}`;
    await paste(junk);
    await vi.waitFor(() => expect(container.querySelector("[role=alert]")).not.toBeNull());
    // Not repeated anywhere: not in the alert, and not left in the field.
    expect(container.innerHTML).not.toContain("evil.example");
    expect(container.innerHTML).not.toContain(TOKEN);
    expect(field.value).toBe("");
    expect(container.querySelector("[role=alert]")!.textContent).toContain("isn't a link");
    expect(onToken).not.toHaveBeenCalled();
  });

  it("says when the link serve opened was used or has expired", () => {
    connectScreen("expired");
    expect(container.textContent).toContain("The link docsworth serve opened has expired, or was already used.");
    expect(container.querySelector(".dw-connect input")).not.toBeNull();
  });
});

/** The edit screen's CodeMirror view, once it has loaded. */
async function editorView(root: HTMLElement): Promise<EditorView> {
  let view: EditorView | null = null;
  await vi.waitFor(() => {
    const editor = root.querySelector(".dw-editor-host")?.shadowRoot?.querySelector(".cm-editor");
    view = editor ? EditorView.findFromDOM(editor as HTMLElement) : null;
    expect(view).not.toBeNull();
  }, { timeout: 8000 });
  return view!;
}

/** A client that answers some tools itself and sends the rest to the real server. */
function clientWith(answers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const client = new DocsworthClient({ url: origin, token: TOKEN });
  const real = client.call.bind(client);
  client.call = (async (name: string, args?: Record<string, unknown>) => (name in answers ? answers[name]!(args ?? {}) : real(name, args))) as typeof client.call;
  return client;
}

const clickNav = (root: HTMLElement, label: string) => [...root.querySelectorAll<HTMLAnchorElement>(".dw-nav a")].find((a) => a.textContent === label)!.click();
const button = (root: HTMLElement, label: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;

describe("the edit screen against a real serve", () => {
  let confirm: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    // happy-dom has no confirm(); the leave guard asks through it.
    confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
  });
  afterEach(() => vi.unstubAllGlobals());

  /** Opens svc-payments in the editor and changes a line, so leaving would lose it. */
  async function editing(client?: DocsworthClient) {
    const root = await open("/p/svc-payments/edit", "Edit “Payments API”", client);
    const view = await editorView(root);
    // The leave guard is set an effect or two after the change; its beforeunload listener says when.
    const listen = vi.spyOn(window, "addEventListener");
    const at = view.state.doc.toString().indexOf("under 400 ms");
    view.dispatch({ changes: { from: at, to: at + "under 400 ms".length, insert: "under 350 ms" } });
    await vi.waitFor(() => expect(root.querySelector(".dw-edit-preview")?.textContent).toContain("under 350 ms"));
    await vi.waitFor(() => expect(listen.mock.calls.some(([type]) => type === "beforeunload")).toBe(true));
    listen.mockRestore();
    return { root, view };
  }

  it("holds the page exactly as ui_page returns it, hidden link as a placeholder, and says saving is off in local mode", async () => {
    const root = await open("/p/svc-payments/edit", "Edit “Payments API”");
    const view = await editorView(root);
    const client = new DocsworthClient({ url: origin, token: TOKEN });
    const page = await client.call<ReadResponse>("ui_page", { id: "svc-payments" });
    await client.close();
    expect(view.state.doc.toString()).toBe(page.content);
    expect(page.content).toContain("[restricted page]");
    // The reason comes from the capabilities, which can answer after the page does: until then
    // it reads "checking what this server allows…". So wait for the reason they give here.
    await vi.waitFor(() => expect(root.textContent).toContain("Saving is off here: writes need github.repo in .knowledge/config.yaml and a GitHub token."));
    // Off even with a change and a reason: local mode can't write.
    const at = page.content.indexOf("under 400 ms");
    view.dispatch({ changes: { from: at, to: at + "under 400 ms".length, insert: "under 350 ms" } });
    const reason = root.querySelector<HTMLInputElement>("input[name=reason]")!;
    reason.value = "r";
    reason.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(root.querySelector(".dw-edit-preview")?.textContent).toContain("under 350 ms"));
    await new Promise((r) => setTimeout(r, 0));
    expect(button(root, "Open a PR").disabled).toBe(true);
    assertNoHiddenPage(root);
    for (const p of hidden) for (const needle of [p.id, p.title, p.path]) expect(view.state.doc.toString()).not.toContain(needle);
  });

  it("asks before an in-app link leaves unsaved changes, and stays when told to", async () => {
    const { root } = await editing();
    clickNav(root, "Overview");
    expect(confirm).toHaveBeenCalledWith(LEAVE_KEEPING_DRAFT);
    expect(location.pathname).toBe("/p/svc-payments/edit");
    expect(root.textContent).toContain("Edit “Payments API”");
    confirm.mockReturnValue(true);
    clickNav(root, "Overview");
    await vi.waitFor(() => expect(root.textContent).toContain("Knowledge overview"));
    expect(location.pathname).toBe("/");
  });

  it("asks before Back leaves unsaved changes, and puts the address back when told to stay", async () => {
    const { root } = await editing();
    // Back: the browser has already moved the address when it says so.
    setURL("/p/svc-payments");
    dispatchEvent(new PopStateEvent("popstate"));
    expect(confirm).toHaveBeenCalledWith(LEAVE_KEEPING_DRAFT);
    expect(location.pathname).toBe("/p/svc-payments/edit");
    expect(root.textContent).toContain("Edit “Payments API”");
    confirm.mockReturnValue(true);
    setURL("/p/svc-payments");
    dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() => expect(root.querySelector(".dw-actions a")?.textContent).toBe("Edit"));
    expect(location.pathname).toBe("/p/svc-payments");
  });

  it("asks before Cancel drops changes; a #fragment in the page doesn't ask; nothing asks without changes", async () => {
    const { root } = await editing();
    button(root, "Cancel").click();
    expect(confirm).toHaveBeenCalledOnce();
    expect(location.pathname).toBe("/p/svc-payments/edit");
    setURL("/p/svc-payments/edit#dependencies");
    dispatchEvent(new PopStateEvent("popstate"));
    expect(confirm).toHaveBeenCalledOnce();
    expect(root.textContent).toContain("Edit “Payments API”");
    render(null, container);
    container.remove();
    confirm.mockClear();
    const fresh = await open("/p/svc-payments/edit", "Edit “Payments API”");
    await editorView(fresh);
    button(fresh, "Cancel").click();
    await vi.waitFor(() => expect(location.pathname).toBe("/p/svc-payments"));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("after a PR opens, goes back to the page, says so, and leaving doesn't ask", async () => {
    const pr: WriteResult = { pr_url: "https://github.com/acme/knowledge/pull/7", pr_number: 7, branch: "docsworth/propose/svc-payments-x" };
    const sent: Record<string, unknown>[] = [];
    // The server here is local (no writes): writes are switched on, and the PR answered, at the client.
    const client = clientWith({
      ui_capabilities: async () => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Capabilities>("ui_capabilities")), writes: true, write_tools: ["propose_edit"] }),
      propose_edit: (args) => (sent.push(args), pr),
    });
    const { root } = await editing(client);
    const reason = root.querySelector<HTMLInputElement>("input[name=reason]")!;
    reason.value = "The SLO is now 350 ms.";
    reason.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(false));
    button(root, "Open a PR").click();
    await vi.waitFor(() => expect(location.pathname).toBe("/p/svc-payments"));
    await vi.waitFor(() => expect(root.textContent).toContain("Proposed: PR #7"));
    // One edit: the changed line, widened to a line the frontmatter can't have (packages/ui's
    // edits tests pin the exact widening), and never the hidden link's placeholder.
    expect(sent).toHaveLength(1);
    const [{ edits, ...rest }] = sent as [{ edits: { old: string; new: string }[] }];
    expect(rest).toEqual({ id: "svc-payments", reason: "The SLO is now 350 ms." });
    expect(edits).toHaveLength(1);
    expect(edits[0]!.old).toContain("\n- Authorisation p99 latency under 400 ms.\n");
    expect(edits[0]!.new).toBe(edits[0]!.old.replace("under 400 ms", "under 350 ms"));
    expect(edits[0]!.old).not.toContain("[restricted page]");
    clickNav(root, "Overview");
    await vi.waitFor(() => expect(location.pathname).toBe("/"));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("leaving while the PR is being opened says so, and the PR finishing later doesn't pull the person back", async () => {
    const pr: WriteResult = { pr_url: "https://github.com/acme/knowledge/pull/8", pr_number: 8, branch: "docsworth/propose/svc-payments-y" };
    let finish!: (r: WriteResult) => void;
    const client = clientWith({
      ui_capabilities: async () => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Capabilities>("ui_capabilities")), writes: true, write_tools: ["propose_edit"] }),
      propose_edit: () => new Promise<WriteResult>((r) => (finish = r)),
    });
    const { root } = await editing(client);
    const reason = root.querySelector<HTMLInputElement>("input[name=reason]")!;
    reason.value = "The SLO is now 350 ms.";
    reason.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(false));
    button(root, "Open a PR").click();
    await vi.waitFor(() => expect(button(root, "Opening the PR…")).toBeDefined());
    confirm.mockReturnValue(true);
    clickNav(root, "Overview");
    // The draft was kept before sending: if the PR fails, the changes come back with Edit.
    expect(confirm).toHaveBeenCalledWith(LEAVE_WHILE_SAVING_KEPT);
    await vi.waitFor(() => expect(root.textContent).toContain("Knowledge overview"));
    finish(pr);
    await new Promise((r) => setTimeout(r, 100));
    expect(location.pathname).toBe("/");
    expect(root.textContent).not.toContain("Proposed: PR #8");
    // No guard was left behind.
    confirm.mockClear();
    clickNav(root, "All pages");
    await vi.waitFor(() => expect(location.pathname).toBe("/pages"));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("holds the page's details from ui_page, the description included, with saving off in local mode", async () => {
    const root = await open("/p/svc-payments/edit", "Edit “Payments API”");
    const fields = root.querySelector<HTMLFieldSetElement>("fieldset.dw-fields")!;
    const value = (name: string) => fields.querySelector<HTMLInputElement & HTMLSelectElement>(`[name=${name}]`)!.value;
    expect([value("title"), value("type"), value("status"), value("review_n"), value("review_unit"), value("description")]).toEqual([
      "Payments API",
      "service",
      "canonical",
      "90",
      "d",
      "What the Payments API does, its dependencies, SLOs and on-call.",
    ]);
    expect(fields.querySelector(".dw-fixed")?.textContent).toBe("OwnerpaymentsAudienceinternalLast verified2026-10-01");
    // From the capabilities, which can answer after the page does ("checking what this server
    // allows…" until then): wait for it.
    await vi.waitFor(() => expect(root.textContent).toContain("Saving is off here: writes need github.repo in .knowledge/config.yaml and a GitHub token."));
    assertNoHiddenPage(root);
  });

  it("offers Retire this page on a page that isn't retired, and not on one that is", async () => {
    const live = await open("/p/svc-payments", "Payments API");
    await vi.waitFor(() => expect(live.querySelector(".dw-actions")).not.toBeNull());
    const retire = [...live.querySelectorAll<HTMLAnchorElement>(".dw-actions a")].find((a) => a.textContent === "Retire this page");
    expect(retire?.getAttribute("href")).toBe("/p/svc-payments/edit?retire");
    render(null, container);
    container.remove();
    const retired = await open("/p/rb-deploy-legacy", "Deploy with Jenkins (legacy)");
    await vi.waitFor(() => expect(retired.querySelector(".dw-actions")).not.toBeNull());
    expect(retired.querySelector(".dw-actions")?.textContent).not.toContain("Retire this page");
    expect(retired.querySelector(".dw-actions a")?.getAttribute("href")).toBe("/p/rb-deploy-legacy/edit");
  });

  it("Retire this page opens the edit screen set to retire, and sends the status alone", async () => {
    const pr: WriteResult = { pr_url: "https://github.com/acme/knowledge/pull/8", pr_number: 8, branch: "docsworth/propose/svc-payments-y" };
    const sent: Record<string, unknown>[] = [];
    const client = clientWith({
      ui_capabilities: async () => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Capabilities>("ui_capabilities")), writes: true, write_tools: ["propose_edit"] }),
      propose_edit: (args) => (sent.push(args), pr),
    });
    const root = await open("/p/svc-payments", "Payments API", client);
    await vi.waitFor(() => expect(root.querySelector(".dw-actions")).not.toBeNull());
    [...root.querySelectorAll<HTMLAnchorElement>(".dw-actions a")].find((a) => a.textContent === "Retire this page")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Edit “Payments API”"));
    expect(`${location.pathname}${location.search}`).toBe("/p/svc-payments/edit?retire");
    const status = root.querySelector<HTMLSelectElement>("select[name=status]")!;
    await vi.waitFor(() => expect(status.value).toBe("deprecated"));
    expect(root.textContent).toContain("Retired: agents never cite it, search lists it as excluded, and stale stops listing it.");
    const reason = root.querySelector<HTMLInputElement>("input[name=reason]")!;
    reason.value = "Payments moved to the new API.";
    reason.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(false));
    button(root, "Open a PR").click();
    await vi.waitFor(() => expect(location.pathname).toBe("/p/svc-payments"));
    expect(sent).toEqual([{ id: "svc-payments", frontmatter: { status: "deprecated" }, reason: "Payments moved to the new API." }]);
  });

  const DRAFT = "docsworth-draft:edit:svc-payments";
  const drafts = () => Object.keys(sessionStorage).filter((k) => k.startsWith("docsworth-draft:"));
  const writes = () => clientWith({
    ui_capabilities: async () => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Capabilities>("ui_capabilities")), writes: true, write_tools: ["propose_edit"] }),
    propose_edit: () => ({ pr_url: "https://github.com/acme/knowledge/pull/8", pr_number: 8, branch: "docsworth/propose/svc-payments-y" }),
  });
  const giveReason = async (root: HTMLElement, text: string) => {
    const reason = root.querySelector<HTMLInputElement>("input[name=reason]")!;
    reason.value = text;
    reason.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
  };

  it("keeps a change for this tab: after a reload it's offered back, and restored into the editor, preview and reason", async () => {
    // A reload: a new client with the session the tab kept, as the app boots one.
    const client = new DocsworthClient({ url: origin, token: TOKEN });
    const { root } = await editing(client);
    await giveReason(root, "The SLO is now 350 ms.");
    await vi.waitFor(() => expect(drafts()).toEqual([DRAFT]), { timeout: 3000 });
    expect(JSON.parse(sessionStorage.getItem(DRAFT)!)).toMatchObject({ text: expect.stringContaining("under 350 ms"), reason: "The SLO is now 350 ms.", acl: "internal" });
    // A reload: the app starts again, in the same tab.
    render(null, container);
    container.remove();
    const reloaded = new DocsworthClient({ url: origin, token: TOKEN, session: client.sessionId });
    const again = await open("/p/svc-payments/edit", "Edit “Payments API”", reloaded);
    const view = await editorView(again);
    expect(reloaded.sessionId).toBe(client.sessionId);
    expect(view.state.doc.toString()).not.toContain("under 350 ms");
    await vi.waitFor(() => expect(again.textContent).toContain("You changed this page in this tab at"));
    button(again, "Restore those changes").click();
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("under 350 ms"));
    await vi.waitFor(() => expect(again.querySelector(".dw-edit-preview")?.textContent).toContain("under 350 ms"));
    expect(again.querySelector<HTMLInputElement>("input[name=reason]")!.value).toBe("The SLO is now 350 ms.");
    expect(again.textContent).not.toContain("You changed this page in this tab at");
    expect(localStorage.length).toBe(0);
  });

  it("only offers to discard a draft kept in another session (the last one ended), and shows none of it", async () => {
    const { root } = await editing();
    await vi.waitFor(() => expect(drafts()).toEqual([DRAFT]), { timeout: 3000 });
    render(null, container);
    container.remove();
    await new Promise((r) => setTimeout(r, 50));
    // A new client: a new session, as after the old one expired or the server restarted.
    const again = await open("/p/svc-payments/edit", "Edit “Payments API”");
    await editorView(again);
    await vi.waitFor(() => expect(again.textContent).toContain("but this tab's session with the server has ended since, so those changes can't be restored here"));
    expect(again.textContent).not.toContain("Restore");
    expect(again.innerHTML).not.toContain("under 350 ms");
  });

  it("drops the draft once the PR opens, even with a change typed just before", async () => {
    const { root, view } = await editing(writes());
    await giveReason(root, "The SLO is now 350 ms.");
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(false));
    // A keystroke, then the button, before the draft's pause is over.
    view.dispatch({ changes: { from: 0, insert: " " } });
    button(root, "Open a PR").click();
    await vi.waitFor(() => expect(root.textContent).toContain("Proposed: PR #8"));
    await new Promise((r) => setTimeout(r, 1000));
    expect(drafts()).toEqual([]);
    expect(localStorage.length).toBe(0);
  });

  it("drops the draft when the PR opens after the person has left", async () => {
    let finish!: (r: WriteResult) => void;
    const client = clientWith({
      ui_capabilities: async () => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Capabilities>("ui_capabilities")), writes: true, write_tools: ["propose_edit"] }),
      propose_edit: () => new Promise<WriteResult>((r) => (finish = r)),
    });
    const { root } = await editing(client);
    await giveReason(root, "The SLO is now 350 ms.");
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(false));
    button(root, "Open a PR").click();
    await vi.waitFor(() => expect(button(root, "Opening the PR…")).toBeDefined());
    // Sent, so kept until it's known to have opened.
    expect(drafts()).toEqual([DRAFT]);
    confirm.mockReturnValue(true);
    clickNav(root, "Overview");
    await vi.waitFor(() => expect(root.textContent).toContain("Knowledge overview"));
    expect(drafts()).toEqual([DRAFT]);
    finish({ pr_url: "https://github.com/acme/knowledge/pull/8", pr_number: 8, branch: "b" });
    await new Promise((r) => setTimeout(r, 500));
    expect(drafts()).toEqual([]);
  });

  it("drops the draft on Cancel, even with a change typed just before; keeps it when the person stays", async () => {
    const { root, view } = await editing();
    await vi.waitFor(() => expect(drafts()).toEqual([DRAFT]), { timeout: 3000 });
    // Told to stay: the change and its draft stay.
    button(root, "Cancel").click();
    expect(location.pathname).toBe("/p/svc-payments/edit");
    view.dispatch({ changes: { from: 0, insert: " " } });
    await new Promise((r) => setTimeout(r, 600));
    expect(drafts()).toEqual([DRAFT]);
    // Told to leave, a keystroke after the last write: gone.
    view.dispatch({ changes: { from: 0, insert: " " } });
    confirm.mockReturnValue(true);
    button(root, "Cancel").click();
    await vi.waitFor(() => expect(location.pathname).toBe("/p/svc-payments"));
    await new Promise((r) => setTimeout(r, 1000));
    expect(drafts()).toEqual([]);
  });

  it("only offers to discard a draft made from other text, and shows none of it", async () => {
    // With no session named, as a draft kept before drafts named theirs: discard only too.
    sessionStorage.setItem(DRAFT, JSON.stringify({ v: 1, saved: new Date().toISOString(), base: "older text", acl: "internal", text: "SECRET DRAFT TEXT", fields: {}, reason: "SECRET REASON" }));
    const root = await open("/p/svc-payments/edit", "Edit “Payments API”");
    await editorView(root);
    await vi.waitFor(() => expect(root.textContent).toContain("but the page has changed since, so those changes can't be restored here; changing anything here discards them."));
    expect(root.textContent).not.toContain("Restore");
    expect(root.innerHTML).not.toContain("SECRET");
    button(root, "Discard them").click();
    await vi.waitFor(() => expect(drafts()).toEqual([]));
  });

  it("a change made instead of answering the offer declines it, and is the one kept", async () => {
    // A draft that fits (made from the page as it is) and one that doesn't: either way, typing
    // instead of choosing keeps what's typed now, not the old draft.
    for (const fits of [true, false]) {
      // One client: the same session, so a draft that fits is offered to restore.
      const client = new DocsworthClient({ url: origin, token: TOKEN });
      const first = await open("/p/svc-payments/edit", "Edit “Payments API”", client);
      const content = (await editorView(first)).state.doc.toString();
      render(null, container);
      container.remove();
      await new Promise((r) => setTimeout(r, 50));
      sessionStorage.setItem(
        DRAFT,
        JSON.stringify({ v: 1, saved: new Date().toISOString(), base: fits ? fingerprint(content) : "0:0", acl: "internal", session: client.sessionId, text: `${content}\nOLD DRAFT\n`, fields: {}, reason: "old" }),
      );
      const root = await open("/p/svc-payments/edit", "Edit “Payments API”", client);
      const view = await editorView(root);
      await vi.waitFor(() => expect(root.querySelector(".dw-draft")).not.toBeNull());
      expect(Boolean(button(root, "Restore those changes"))).toBe(fits);
      const at = view.state.doc.toString().indexOf("under 400 ms");
      view.dispatch({ changes: { from: at, to: at + "under 400 ms".length, insert: "under 350 ms" } });
      await vi.waitFor(() => expect(root.querySelector(".dw-draft")).toBeNull());
      await vi.waitFor(() => expect(JSON.parse(sessionStorage.getItem(DRAFT) ?? "{}").text).toContain("under 350 ms"), { timeout: 3000 });
      expect(sessionStorage.getItem(DRAFT)).not.toContain("OLD DRAFT");
      expect(JSON.parse(sessionStorage.getItem(DRAFT)!).base).toBe(fingerprint(content));
      render(null, container);
      container.remove();
      sessionStorage.clear();
      container = document.createElement("div");
      document.body.appendChild(container);
    }
  });

  it("where the browser keeps nothing for the tab, says leaving loses the changes", async () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked, removeItem: blocked, key: blocked, clear: blocked, length: 0 });
    const { root } = await editing();
    clickNav(root, "Overview");
    expect(confirm).toHaveBeenCalledWith(LEAVE_WITH_CHANGES);
  });

  it("when the session has ended, says to copy the changes before reloading", async () => {
    const client = clientWith({
      ui_capabilities: async () => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Capabilities>("ui_capabilities")), writes: true, write_tools: ["propose_edit"] }),
      propose_edit: () => {
        throw new DocsworthError("session_expired", "This tab's session with docsworth serve ended.");
      },
    });
    const { root } = await editing(client);
    await giveReason(root, "The SLO is now 350 ms.");
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(false));
    button(root, "Open a PR").click();
    await vi.waitFor(() => expect(root.textContent).toContain("so a reload starts a new one, where these changes can't be restored. Copy them first"));
  });

  it("says when pages can't be suggested, and why", async () => {
    const client = clientWith({
      ui_link_targets: () => {
        throw new Error("policy disables `list` for everyone");
      },
    });
    const root = await open("/p/svc-payments/edit", "Edit “Payments API”", client);
    const view = await editorView(root);
    vi.spyOn(view, "focus").mockImplementation(() => {});
    root.querySelector<HTMLButtonElement>('[aria-label="Link to a page"]')!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Pages can't be suggested here: policy disables `list` for everyone"));
  });

  it("capture: keeps what's written for this tab, offers it back, and Cancel drops it", async () => {
    const client = new DocsworthClient({ url: origin, token: TOKEN });
    const root = await open("/capture", "Capture a page", client);
    await vi.waitFor(() => expect(client.sessionId).not.toBeNull());
    await editorView(root);
    const title = [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith("Title"))!.querySelector("input")!;
    title.value = "Drain a Kafka partition";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(drafts()).toEqual(["docsworth-draft:capture"]), { timeout: 3000 });
    render(null, container);
    container.remove();
    const again = await open("/capture", "Capture a page", new DocsworthClient({ url: origin, token: TOKEN, session: client.sessionId }));
    await vi.waitFor(() => expect(again.textContent).toContain("You were writing a page here at"));
    button(again, "Restore it").click();
    const titleAgain = () => [...again.querySelectorAll("label")].find((l) => l.textContent?.startsWith("Title"))!.querySelector("input")!;
    await vi.waitFor(() => expect(titleAgain().value).toBe("Drain a Kafka partition"));
    titleAgain().value = "Drain a Kafka partition now";
    titleAgain().dispatchEvent(new Event("input", { bubbles: true }));
    button(again, "Cancel").click();
    await vi.waitFor(() => expect(location.pathname).toBe("/"));
    await new Promise((r) => setTimeout(r, 1000));
    expect(drafts()).toEqual([]);
    expect(localStorage.length).toBe(0);
  });

  it("says nothing of open PRs where there's no GitHub (local mode)", async () => {
    const root = await open("/p/svc-payments/edit", "Edit “Payments API”");
    await editorView(root);
    await vi.waitFor(() => expect(root.textContent).toContain("Saving is off here"));
    await new Promise((r) => setTimeout(r, 300));
    expect(root.querySelector(".dw-pending")).toBeNull();
    expect(root.textContent).not.toContain("open pull request");
  });

  it("names the open PRs that already change the page, each linked, as text", async () => {
    const client = clientWith({
      ui_page_prs: () => ({
        id: "svc-payments",
        checked: true,
        prs: [
          { number: 12, url: "https://github.com/acme/knowledge/pull/12", kind: "propose", author: "alice", opened: "2026-11-01T09:01:00Z", draft: false },
          { number: 14, url: null, kind: "verify", author: "<b>sam</b>", opened: "2026-11-02T10:00:00Z", draft: true },
        ],
        truncated: true,
      }),
    });
    const root = await open("/p/svc-payments/edit", "Edit “Payments API”", client);
    await vi.waitFor(() => expect(root.querySelector(".dw-pending")).not.toBeNull());
    const note = root.querySelector(".dw-pending")!;
    expect(note.textContent).toBe(
      "2 open pull requests already change this page: PR #12 (a change, opened by @alice on 2026-11-01); PR #14 (a verification, opened by @<b>sam</b> on 2026-11-02, a draft). A change here to the same lines may conflict with them; you can look first. Only the newest open pull requests were checked.",
    );
    const links = [...note.querySelectorAll("a")];
    expect(links.map((a) => [a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")])).toEqual([["https://github.com/acme/knowledge/pull/12", "_blank", "noopener noreferrer"]]);
    expect(note.querySelector("b")).toBeNull();
  });

  it("says when it couldn't check for open PRs, for a reason other than no GitHub", async () => {
    const client = clientWith({
      ui_page_prs: () => {
        throw new Error("the network went away");
      },
    });
    const root = await open("/p/svc-payments/edit", "Edit “Payments API”", client);
    await vi.waitFor(() => expect(root.textContent).toContain("Couldn't check for open pull requests on this page: the network went away"));
  });

  it("opens at a section: /p/<id>/edit#<heading id> puts the cursor on that heading's line", async () => {
    const root = await open("/p/rb-deploy-prod/edit#rollback", "Edit “Deploy to production”");
    const view = await editorView(root);
    const head = view.state.selection.main.head;
    expect(view.state.doc.lineAt(head).text).toBe("## Rollback");
    expect(head).toBe(view.state.doc.lineAt(head).from);
    // The preview has the same heading, by the id the page view gives it.
    await vi.waitFor(() => expect(root.querySelector(".dw-edit-preview #dw-h-rollback")?.textContent).toBe("Rollback"));
    // A heading the page doesn't have opens at the top, as no heading does.
    render(null, container);
    container.remove();
    const top = await editorView(await open("/p/rb-deploy-prod/edit#no-such-heading", "Edit “Deploy to production”"));
    expect(top.state.selection.main.head).toBe(0);
  });

  it("won't edit a mirrored page", async () => {
    const mirror: MirrorReadResponse & { links: Record<string, string> } = {
      id: "mirror:confluence:ENG:1",
      title: "Old wiki page",
      source: "confluence",
      space: "ENG",
      source_url: "https://acme.atlassian.net/wiki/x",
      owner_team: null,
      last_edited: null,
      acl: "internal",
      citable: false,
      flags: ["mirrored"],
      gate_reason: "mirrored",
      content: "Old text.\n",
      links: {},
    };
    const root = await open("/p/mirror%3Aconfluence%3AENG%3A1/edit", "Mirrored pages are copies of the old wiki and can't be edited here.", clientWith({ ui_page: () => mirror }));
    expect(root.querySelector(".dw-editor")).toBeNull();
  });
});

type UiPage = ReadResponse & { links: Record<string, string> };

/** A client whose `ui_page` answers are changed by `edit`, around the real server's. */
function editedPages(edit: (page: UiPage) => UiPage, over: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const client = new DocsworthClient({ url: origin, token: TOKEN });
  const real = client.call.bind(client);
  const tools: string[] = [];
  client.call = (async (name: string, args?: Record<string, unknown>) => {
    tools.push(name);
    if (name in over) return over[name]!(args ?? {});
    const answer = await real(name, args);
    return name === "ui_page" ? edit(answer as UiPage) : answer;
  }) as typeof client.call;
  return { client, tools };
}

/** svc-payments with links to its own sections and to another page's, and a heading in German. */
const LINKED = (page: UiPage): UiPage => {
  if (page.id !== "svc-payments") return page;
  const rollback = "../../runbooks/rollback-deploy.md";
  return {
    ...page,
    content: `${page.content}\n## Größe\n\n[the SLOs](#slos) · [missing](#missing) · [roll back](${rollback}#rollback) · [the runbook](${rollback}) · [this page](index.md) · [this section](index.md#slos)\n`,
    links: { ...page.links, [resolveRelative(page.path, rollback)!]: "rb-rollback-deploy", [page.path]: page.id },
  };
};

describe("headings: ids, links to them, and where the page scrolls", () => {
  let into: ReturnType<typeof vi.spyOn>;
  let top: ReturnType<typeof vi.spyOn>;
  let pushed: string[];
  let confirm: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    into = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    top = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    pushed = [];
    const push = history.pushState.bind(history);
    vi.spyOn(history, "pushState").mockImplementation((state, title, url) => (pushed.push(String(url)), push(state, title, url)));
    confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setLeaveGuard(null);
    // Every hash the app writes is `#` or one hashFor wrote: never the token's `#t=`.
    for (const url of pushed) {
      const hash = new URL(url, origin).hash;
      expect(hash, url).toMatch(/^(?:#(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-F]{2})*)?$/);
      expect(hash, url).not.toMatch(/^#t=/);
    }
  });
  const scrolled = () => into.mock.contexts.map((el: unknown) => (el as Element).id);
  const toTop = () => top.mock.calls.filter((c: unknown[]) => c[0] === 0 && c[1] === 0).length;
  const prose = (root: HTMLElement) => root.querySelector<HTMLElement>(".dw-prose");
  const link = (root: HTMLElement, text: string) => [...root.querySelectorAll<HTMLAnchorElement>(".dw-prose a")].find((a) => a.textContent === text)!;

  it("gives a page's headings ids and hash links, and scrolls to the one a loaded URL names", async () => {
    const root = await open("/p/svc-payments#slos", "Payments API");
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-slos"]));
    expect([...prose(root)!.querySelectorAll("h2")].map((h) => [h.id, h.querySelector("a.dw-hash-link")?.getAttribute("href")])).toEqual([
      ["dw-h-dependencies", "#dependencies"],
      ["dw-h-slos", "#slos"],
      ["dw-h-on-call", "#on-call"],
    ]);
    expect(toTop()).toBe(0);
  });

  it("scrolls to a heading named in another script, from its encoded fragment", async () => {
    await open("/p/svc-payments#gr%C3%B6%C3%9Fe", "Payments API", editedPages(LINKED).client);
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-größe"]));
  });

  it.each([
    ["an escape that isn't UTF-8", "/p/svc-payments#%C3"],
    ["the token's fragment", `/p/svc-payments#t=${"A".repeat(43)}`],
    ["no heading's", "/p/svc-payments#missing"],
  ])("loads with %s and scrolls nowhere", async (_what, path) => {
    const root = await open(path, "Payments API");
    await vi.waitFor(() => expect(prose(root)).not.toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect([scrolled(), toTop()]).toEqual([[], 0]);
  });

  it("goes to a heading in the page: the URL takes the hash, nothing asks, nothing is fetched again, and again scrolls again", async () => {
    const { client, tools } = editedPages(LINKED);
    const root = await open("/p/svc-payments", "Payments API", client);
    await vi.waitFor(() => expect(link(root, "the SLOs")).toBeDefined());
    const fetched = tools.length;
    const rendered = vi.mocked(renderMarkdown).mock.calls.length;
    expect(rendered).toBeGreaterThan(0); // the count is the app's: the mock is in its path
    // A page that would ask before leaving (cleared after each test): a link within it doesn't
    // leave, so nothing asks until the last link, to another page.
    setLeaveGuard(() => window.confirm("leave?"));
    link(root, "the SLOs").click();
    expect([location.pathname, location.hash]).toEqual(["/p/svc-payments", "#slos"]);
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-slos"]));
    expect(document.activeElement?.id).toBe("dw-h-slos");
    link(root, "the SLOs").click();
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-slos", "dw-h-slos"]));
    // A link to this page's own section, where the address already is: no new entry, and again a scroll.
    (document.activeElement as HTMLElement | null)?.blur();
    link(root, "this section").click();
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-slos", "dw-h-slos", "dw-h-slos"]));
    expect(document.activeElement?.id).toBe("dw-h-slos");
    // A heading's own hash link goes there too.
    prose(root)!.querySelector<HTMLAnchorElement>("#dw-h-dependencies a.dw-hash-link")!.click();
    await vi.waitFor(() => expect([location.hash, scrolled().at(-1)]).toEqual(["#dependencies", "dw-h-dependencies"]));
    // A fragment no heading has: the hash, and no scroll, now or on a later render.
    link(root, "missing").click();
    await new Promise((r) => setTimeout(r, 50));
    expect([location.hash, scrolled().length]).toEqual(["#missing", 4]);
    // A plain link to the page itself: the address loses its fragment; the reader stays put.
    link(root, "this page").click();
    await new Promise((r) => setTimeout(r, 50));
    expect([location.pathname, location.hash, scrolled().length]).toEqual(["/p/svc-payments", "", 4]);
    link(root, "this page").click();
    // And to its section from there: a new entry, a scroll, and focus (on the hash link's heading till then).
    expect(document.activeElement?.id).toBe("dw-h-dependencies");
    link(root, "this section").click();
    await vi.waitFor(() => expect(scrolled().length).toBe(5));
    expect([location.hash, scrolled().at(-1), document.activeElement?.id]).toEqual(["#slos", "dw-h-slos", "dw-h-slos"]);
    expect(pushed).toEqual(["#slos", "#dependencies", "#missing", "/p/svc-payments", "/p/svc-payments#slos"]);
    expect([toTop(), confirm.mock.calls.length, tools.length - fetched]).toEqual([0, 0, 0]);
    // Setting a target and settling it renders the view again, but not the page's markdown.
    expect(vi.mocked(renderMarkdown).mock.calls.length).toBe(rendered);
    // The guard is live: a link to another page asks, and stays when told to.
    link(root, "the runbook").click();
    expect([confirm.mock.calls.length, location.pathname]).toEqual([1, "/p/svc-payments"]);
  });

  it("goes to another page's heading: that page, scrolled there once it's loaded", async () => {
    const root = await open("/p/svc-payments", "Payments API", editedPages(LINKED).client);
    await vi.waitFor(() => expect(link(root, "roll back")).toBeDefined());
    expect(link(root, "roll back").getAttribute("href")).toBe("/p/rb-rollback-deploy#rollback");
    link(root, "roll back").click();
    await vi.waitFor(() => expect(root.querySelector(".dw-page h1")?.textContent).toBe("Roll back a deploy"));
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-rollback"]));
    expect(toTop()).toBe(1);
    expect(document.activeElement?.id).not.toBe("dw-h-rollback");
  });

  it("drops a target a later navigation overtook: back on that page without its fragment, it scrolls nowhere", async () => {
    const root = await open("/p/svc-payments", "Payments API", editedPages(LINKED).client);
    await vi.waitFor(() => expect(link(root, "roll back")).toBeDefined());
    // Away before the page it named loaded, so it never settled.
    link(root, "roll back").click();
    clickNav(root, "Overview");
    await vi.waitFor(() => expect(root.textContent).toContain("Knowledge overview"));
    setURL("/p/rb-rollback-deploy");
    dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() => expect(prose(root)?.querySelector("#dw-h-rollback")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect(scrolled()).toEqual([]);
  });

  it("scrolls nowhere for a plain link to a page with the same heading, or for Back within a page", async () => {
    const root = await open("/p/rb-deploy-prod#rollback", "Deploy to production");
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-rollback"]));
    // Back within the page: the browser puts the reader back; the app doesn't scroll.
    setURL("/p/rb-deploy-prod#steps");
    dispatchEvent(new PopStateEvent("popstate"));
    await new Promise((r) => setTimeout(r, 50));
    expect(scrolled()).toEqual(["dw-h-rollback"]);
    link(root, "Roll back a deploy").click();
    await vi.waitFor(() => expect(root.querySelector(".dw-page h1")?.textContent).toBe("Roll back a deploy"));
    await vi.waitFor(() => expect(prose(root)?.querySelector("#dw-h-rollback")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect(scrolled()).toEqual(["dw-h-rollback"]);
    // Back to the first page, from another: its fragment, once it's loaded again.
    setURL("/p/rb-deploy-prod#steps");
    dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() => expect(root.querySelector(".dw-page h1")?.textContent).toBe("Deploy to production"));
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-rollback", "dw-h-steps"]));
  });

  it("scrolls the edit preview within itself, leaving the URL; and Save goes back to the page without scrolling", async () => {
    const pr: WriteResult = { pr_url: "https://github.com/acme/knowledge/pull/8", pr_number: 8, branch: "docsworth/propose/svc-payments-y" };
    const { client } = editedPages(LINKED, {
      ui_capabilities: async () => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Capabilities>("ui_capabilities")), writes: true, write_tools: ["propose_edit"] }),
      propose_edit: () => pr,
    });
    const root = await open("/p/svc-payments#slos", "Payments API", client);
    await vi.waitFor(() => expect(scrolled()).toEqual(["dw-h-slos"]));
    root.querySelector<HTMLAnchorElement>(".dw-actions a")!.click();
    const view = await editorView(root);
    const preview = () => root.querySelector<HTMLElement>(".dw-edit-preview")!;
    await vi.waitFor(() => expect(preview().querySelector("#dw-h-slos")).not.toBeNull());
    [...preview().querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent === "the SLOs")!.click();
    expect([location.pathname, location.hash, scrolled()]).toEqual(["/p/svc-payments/edit", "", ["dw-h-slos", "dw-h-slos"]]);
    expect(into.mock.contexts.at(-1)).toBe(preview().querySelector("#dw-h-slos"));
    const at = view.state.doc.toString().indexOf("under 400 ms");
    view.dispatch({ changes: { from: at, to: at + "under 400 ms".length, insert: "under 350 ms" } });
    const reason = root.querySelector<HTMLInputElement>("input[name=reason]")!;
    reason.value = "The SLO is now 350 ms.";
    reason.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(false));
    button(root, "Open a PR").click();
    await vi.waitFor(() => expect(root.textContent).toContain("Proposed: PR #8"));
    expect([location.pathname, location.hash]).toEqual(["/p/svc-payments", ""]);
    await new Promise((r) => setTimeout(r, 50));
    expect(scrolled()).toEqual(["dw-h-slos", "dw-h-slos"]);
  });
});

describe("drafts and the token", () => {
  beforeEach(() => {
    container = document.createElement("div"); // for afterEach
    document.body.appendChild(container);
  });

  it("a new token drops the drafts this tab kept, and nothing else of its; the same token keeps them", () => {
    for (const storage of [memoryStorage(), sessionStorage]) {
      storage.setItem("docsworth-token", "a".repeat(43));
      storage.setItem("docsworth-draft:edit:rb-x", "{}");
      storage.setItem("docsworth-draft:capture", "{}");
      storage.setItem("other", "kept");
      keepToken(storage, "a".repeat(43));
      expect(storage.getItem("docsworth-draft:capture")).toBe("{}");
      keepToken(storage, "b".repeat(43));
      expect([storage.getItem("docsworth-draft:edit:rb-x"), storage.getItem("docsworth-draft:capture"), storage.getItem("other"), storage.getItem("docsworth-token")]).toEqual([null, null, "kept", "b".repeat(43)]);
      storage.clear();
    }
  });
});

describe("token handoff", () => {
  const ORIGIN = "http://127.0.0.1:4747";
  const memoryStorage = () => {
    const store = new Map<string, string>();
    return { store, storage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } as Storage };
  };
  const recorder = () => {
    const replaced: string[] = [];
    return { replaced, history: { replaceState: (_s: unknown, _t: string, url: string) => void replaced.push(url) } };
  };

  it("takes the token out of the URL, keeps it for the tab, and starts a fresh session for a new token", () => {
    const { store, storage } = memoryStorage();
    const { replaced, history } = recorder();
    store.set("docsworth-session", "old-session");
    store.set("docsworth-token", "a".repeat(43));
    expect(takeToken({ hash: `#t=${"b".repeat(43)}`, origin: ORIGIN, pathname: "/p/x", search: "?q=1" }, storage, history)).toBe("b".repeat(43));
    expect(replaced).toEqual([`${ORIGIN}/p/x?q=1`]);
    expect(store.get("docsworth-token")).toBe("b".repeat(43));
    expect(store.has("docsworth-session")).toBe(false);
    // Later loads read it back; a fragment that isn't a token is ignored.
    expect(takeToken({ hash: "#t=short", origin: ORIGIN, pathname: "/", search: "" }, storage, history)).toBe("b".repeat(43));
    expect(replaced).toHaveLength(1);
  });

  it("strips a fragment with this tab's own absolute URL, even at a path starting with //", () => {
    // serve answers //evil.example/x with the app; that path alone would name another host.
    const at = { origin: ORIGIN, pathname: "//evil.example/x", search: "?q=1" };
    const { replaced, history } = recorder();
    takeToken({ ...at, hash: `#t=${"b".repeat(43)}` }, memoryStorage().storage, history);
    takeCode({ ...at, hash: `#c=${"c".repeat(22)}` }, history);
    expect(replaced).toEqual([`${ORIGIN}//evil.example/x?q=1`, `${ORIGIN}//evil.example/x?q=1`]);
    for (const url of replaced) expect(new URL(url, `${ORIGIN}/`).origin).toBe(ORIGIN);
  });

  it("takes a single-use code out of the URL, and nothing else", () => {
    const { replaced, history } = recorder();
    const at = { origin: ORIGIN, pathname: "/", search: "" };
    expect(takeCode({ ...at, hash: `#c=${"c".repeat(22)}` }, history)).toBe("c".repeat(22));
    expect(replaced).toEqual([`${ORIGIN}/`]);
    for (const hash of ["#c=short", `#c=${"c".repeat(23)}`, `#t=${"b".repeat(43)}`, "#section", ""]) expect(takeCode({ ...at, hash }, history)).toBeNull();
    expect(replaced).toHaveLength(1);
  });

  it("reads a pasted link, printed line or token for this server, and nothing else", () => {
    const t = "b".repeat(43);
    const here = { origin: ORIGIN };
    const line = (link: string) => `docsworth: serving /srv/kb (local) at ${link}`;
    for (const input of [`${ORIGIN}/#t=${t}`, `http://localhost:4747/#t=${t}`, `  ${ORIGIN}/p/x?q=1#t=${t}\n`, t, line(`${ORIGIN}/#t=${t}`), line(`http://localhost:4747/#t=${t}`)])
      expect(pastedToken(input, here), input).toEqual({ kind: "here", token: t });
    expect(pastedToken(`${ORIGIN}/#t=${t}`, { origin: "http://localhost:4747" })).toEqual({ kind: "here", token: t });
    // Another server on this computer: its address, never its token.
    expect(pastedToken(`http://127.0.0.1:4748/#t=${t}`, here)).toEqual({ kind: "elsewhere", server: "http://127.0.0.1:4748" });
    expect(pastedToken(line(`http://localhost:4748/#t=${t}`), here)).toEqual({ kind: "elsewhere", server: "http://127.0.0.1:4748" });
    for (const input of [
      `https://127.0.0.1:4747/#t=${t}`,
      `http://evil.example:4747/#t=${t}`,
      `http://user:pass@127.0.0.1:4747/#t=${t}`,
      `http://[::1]:4747/#t=${t}`,
      `${ORIGIN}/#t=${"b".repeat(42)}`,
      `${ORIGIN}/#t=${"b".repeat(44)}`,
      `${ORIGIN}/#t=${"b".repeat(42)}=`,
      `${ORIGIN}/#t=${t}junk`,
      `${ORIGIN}/#c=${"c".repeat(22)}`,
      `${line(`${ORIGIN}/#t=${t}`)} trailing`,
      "b".repeat(42),
      "",
    ])
      expect(pastedToken(input, here), input).toBeNull();
  });

  it("trades a code for the token with a plain same-origin POST, and gets null for anything else", async () => {
    const calls: [string, RequestInit][] = [];
    const answer = (status: number, body: unknown) => async (url: string | URL | Request, init?: RequestInit) => {
      calls.push([String(url), init!]);
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    };
    const t = "b".repeat(43);
    expect(await claimCode("c".repeat(22), answer(200, { token: t }) as typeof fetch)).toBe(t);
    // The default mode, "cors", is what sends this page's Origin under its no-referrer policy.
    expect(calls[0]).toEqual(["/connect", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "c".repeat(22) }) }]);
    expect(await claimCode("c".repeat(22), answer(404, { error: { code: "not_found" } }) as typeof fetch)).toBeNull();
    expect(await claimCode("c".repeat(22), answer(200, { token: "short" }) as typeof fetch)).toBeNull();
    expect(await claimCode("c".repeat(22), (async () => { throw new TypeError("network"); }) as typeof fetch)).toBeNull();
  });

  it("reloads a tab when a token or a code arrives in its fragment, and not for any other fragment", () => {
    const listeners: (() => void)[] = [];
    const location = { hash: "", reload: vi.fn() };
    reloadOnNewToken({ addEventListener: ((_: string, fn: () => void) => void listeners.push(fn)) as Window["addEventListener"], location });
    location.hash = "#section";
    listeners.forEach((fn) => fn());
    expect(location.reload).not.toHaveBeenCalled();
    location.hash = `#t=${"c".repeat(43)}`;
    listeners.forEach((fn) => fn());
    expect(location.reload).toHaveBeenCalledOnce();
    location.hash = `#c=${"c".repeat(22)}`;
    listeners.forEach((fn) => fn());
    expect(location.reload).toHaveBeenCalledTimes(2);
  });
});

describe("booting a tab", () => {
  // These render nothing, but the file's afterEach unmounts `container`: give it one.
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });
  const ORIGIN = "http://127.0.0.1:4747";
  const KEPT = "k".repeat(43);
  const CLAIMED = "c".repeat(43);
  const CODE = "q".repeat(22);
  type AppProps = { client: DocsworthClient | null; reason?: string; onToken?: (token: string) => void };
  /** What a client was made with: its options are private, read here only. */
  const made = (client: DocsworthClient | null) => (client as unknown as { opts: { token: string; session: string | null } } | null)?.opts ?? null;

  /** A tab at /p/x with `hash`, its storage holding `kept` (token and session), and a claim that answers `answer`. */
  function tab(hash: string, kept: { token?: string; session?: string } = {}, answer: string | null = null) {
    const storage = memoryStorage();
    if (kept.token) storage.setItem("docsworth-token", kept.token);
    if (kept.session) storage.setItem("docsworth-session", kept.session);
    const steps: string[] = [];
    const shown: VNode<AppProps>[] = [];
    const t = booter({
      storage,
      location: { hash, origin: ORIGIN, pathname: "/p/x", search: "" },
      history: { replaceState: (_s: unknown, _t: string, url: string) => void steps.push(`strip ${url}`) },
      show: (view) => void shown.push(view as VNode<AppProps>),
      claim: async (code) => (steps.push(`claim ${code}`), answer),
    });
    return { t, storage, steps, shown, last: () => shown.at(-1)! };
  }

  it("takes the code out of the address bar, then trades it, and starts with the token it gets", async () => {
    const { t, steps, shown, last, storage } = tab(`#c=${CODE}`, {}, CLAIMED);
    await t.start();
    expect(steps).toEqual([`strip ${ORIGIN}/p/x`, `claim ${CODE}`]);
    expect(shown[0]!.type).toBe(Connecting);
    expect(last().type).toBe(App);
    expect(made(last().props.client)).toMatchObject({ token: CLAIMED, session: null });
    expect(storage.getItem("docsworth-token")).toBe(CLAIMED);
  });

  it("falls back to a token the tab kept when the claim fails, and says expired only without one", async () => {
    const kept = tab(`#c=${CODE}`, { token: KEPT, session: "s1" });
    await kept.t.start();
    expect(made(kept.last().props.client)).toMatchObject({ token: KEPT, session: "s1" });
    expect(kept.last().props.reason).toBeUndefined();

    const none = tab(`#c=${CODE}`);
    await none.t.start();
    expect(none.last().props.client).toBeNull();
    expect(none.last().props.reason).toBe("expired");
  });

  it("treats a claim that throws as one that failed", async () => {
    const rejecting = async () => {
      throw new TypeError("Failed to fetch");
    };
    for (const [kept, expected] of [[{ token: KEPT }, { token: KEPT }], [{}, null]] as const) {
      const storage = memoryStorage();
      if ("token" in kept) storage.setItem("docsworth-token", kept.token);
      const shown: VNode<AppProps>[] = [];
      const t = booter({ storage, location: { hash: `#c=${CODE}`, origin: ORIGIN, pathname: "/", search: "" }, history: { replaceState: () => {} }, show: (v) => void shown.push(v as VNode<AppProps>), claim: rejecting });
      await expect(t.start()).resolves.toBeUndefined();
      const last = shown.at(-1)!;
      if (expected) expect(made(last.props.client)).toMatchObject(expected);
      else expect(last.props.reason).toBe("expired");
    }
  });

  it("starts a pasted token in a new session, remounting the app, even when it's the token it had", async () => {
    const { t, storage, shown, last } = tab("", { token: KEPT, session: "s1" });
    await t.start();
    expect(made(last().props.client)).toMatchObject({ token: KEPT, session: "s1" });
    const before = last().key;
    last().props.onToken!(KEPT);
    expect(storage.getItem("docsworth-session")).toBeNull();
    expect(shown).toHaveLength(2);
    expect(last().key).not.toBe(before);
    expect(made(last().props.client)).toMatchObject({ token: KEPT, session: null });
  });

  it("keeps working where the browser blocks session storage, until the tab is reloaded", () => {
    const blocked = tabStorage(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    blocked.setItem("docsworth-token", KEPT);
    expect(blocked.getItem("docsworth-token")).toBe(KEPT);
    // Given, but unreadable: replaced, not used.
    const refusing = { getItem: () => { throw new DOMException("denied", "SecurityError"); }, setItem: () => {}, removeItem: () => {} } as unknown as Storage;
    const unreadable = tabStorage(() => refusing);
    expect(unreadable).not.toBe(refusing);
    unreadable.setItem("docsworth-token", KEPT);
    expect(unreadable.getItem("docsworth-token")).toBe(KEPT);
    const real = memoryStorage();
    expect(tabStorage(() => real)).toBe(real);
  });
});

describe("links to pages in the editor against a real serve", () => {
  /** Opens `[[` from the toolbar and waits for the suggestions; focus is only recorded (happy-dom reports a focused editor's selection mid-update). */
  async function suggest(root: HTMLElement, view: EditorView) {
    vi.spyOn(view, "focus").mockImplementation(() => {});
    root.querySelector<HTMLButtonElement>('[aria-label="Link to a page"]')!.click();
    await vi.waitFor(() => expect(currentCompletions(view.state).length).toBeGreaterThan(5), { timeout: 8000 });
    const shadow = root.querySelector(".dw-editor-host")!.shadowRoot!;
    await vi.waitFor(() => expect(shadow.querySelector(".cm-tooltip-autocomplete")).not.toBeNull());
    return shadow;
  }

  /** Types `text` after the `[[`, waits for the one suggestion left, and takes it. */
  async function choose(view: EditorView, text: string, label: string) {
    const at = view.state.selection.main.head;
    view.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length }, userEvent: "input.type" });
    // The best match first, which Enter takes.
    await vi.waitFor(() => expect(currentCompletions(view.state)[0]?.label).toBe(label));
    await new Promise((r) => setTimeout(r, 100)); // CodeMirror's interactionDelay
    expect(acceptCompletion(view)).toBe(true);
  }

  it("edit: suggests visible pages by title, names no hidden one, and the preview routes the link it writes", async () => {
    const root = await open("/p/svc-payments/edit", "Edit “Payments API”");
    const view = await editorView(root);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const shadow = await suggest(root, view);
    const labels = currentCompletions(view.state).map((c) => c.label);
    for (const p of hidden) expect(labels).not.toContain(p.title);
    assertNoHiddenPage(shadow as unknown as HTMLElement);
    await choose(view, "Roll back a dep", "Roll back a deploy");
    expect(view.state.doc.toString()).toMatch(/\[Roll back a deploy\]\(\.\.\/\.\.\/runbooks\/rollback-deploy\.md\)$/);
    await vi.waitFor(() => expect([...root.querySelectorAll(".dw-edit-preview a")].map((a) => a.getAttribute("href"))).toContain("/p/rb-rollback-deploy"));
    assertNoHiddenPage(root);
  });

  it("capture: suggests internal pages, writes a link relative to where the page will land, and previews it", async () => {
    const root = await open("/capture", "Capture a page");
    const view = await editorView(root);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const shadow = await suggest(root, view);
    assertNoHiddenPage(shadow as unknown as HTMLElement);
    await choose(view, "Payments A", "Payments API");
    // A runbook lands in knowledge/runbooks/.
    expect(view.state.doc.toString()).toContain("[Payments API](../services/payments/index.md)");
    await vi.waitFor(() => expect([...root.querySelectorAll(".dw-edit-preview a")].map((a) => a.getAttribute("href"))).toContain("/p/svc-payments"));
  });
});
