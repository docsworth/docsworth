import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocsworthClient, DocsworthError, type MyChanges, type OpenTaskList } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyAcme, page } from "../../../test/helpers.js";
import { png } from "../../../test/image-fixtures.js";
import { App } from "../src/app.js";
import { parseRoute } from "../src/router.js";
import { leave } from "./leave.js";

// The overview's open tasks and open changes, and a folder's page, against the real `docsworth
// serve` CLI on a copy of examples/acme. The person is Luke, on platform and security by their own
// local.yaml: they see the security pages, and not the ledger, which is for payments alone. GitHub's
// answers, which local mode can't give, are given in its place.

const EDIT = { id: "rb-deploy-prod", edits: [{ old: "30 minutes", new: "31 minutes" }], reason: "a check of what this tab has read" };
const WHO = png();
const XSS = "<b onmouseover=alert(1)>Bold</b>";

let origin = "";
let token = "";
let root = "";

beforeAll(async () => {
  const acme = copyAcme();
  root = acme.root;
  const write = (path: string, text: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write("knowledge/handbook/index.md", page({ id: "hb", title: "Handbook" }, "# Handbook\n\nStart [with the payments API](../services/payments/index.md), or [below](#second-part).\n\n## Second part\n\nMore of it.\n\n![Who does what](index.assets/who.png)\n"));
  mkdirSync(join(root, "knowledge/handbook/index.assets"));
  writeFileSync(join(root, "knowledge/handbook/index.assets/who.png"), WHO);
  write("knowledge/handbook/tasks.md", page({ id: "hb-tasks", title: "Quarterly plan", description: "What we said we'd do with `docsworth serve` and <b>" }, "# Quarterly plan\n\n- [ ] before any heading\n- [x] done already\n\n## Next up {#next}\n\n- [ ] write [the guide](index.md)\n- [ ] \\<b onmouseover=alert(1)\\>Bold\\</b\\>\n- [ ] a fourth\n"));
  write("knowledge/handbook/marked.md", page({ id: "hb-marked", title: XSS, status: "draft", owner_team: "devex", description: XSS }));
  write("knowledge/handbook/keys.md", page({ id: "hb-keys", title: "Where the keys are", acl: "security" }, "- [ ] rotate the signing key\n"));
  write("knowledge/handbook/more/deep.md", page({ id: "hb-deep", title: "Deep" }));
  write("knowledge/handbook/v1.2/notes.md", page({ id: "hb-notes", title: "Version notes" }));
  // Owned, so none is on the overview's stale list, which taints for what it shows.
  const owners = join(root, "CODEOWNERS");
  writeFileSync(owners, `${readFileSync(owners, "utf8")}\n/knowledge/handbook/ @acme/platform\n`);
  const home = mkdtempSync(join(tmpdir(), "docsworth-web-finding-"));
  mkdirSync(join(home, "config", "docsworth"), { recursive: true });
  writeFileSync(join(home, "config", "docsworth", "local.yaml"), `name: Luke\nrepos:\n  - path: ${root}\n    teams: [platform, security]\n`);
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "serve", root, "--port", "0"], {
    env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), GIT_CONFIG_NOSYSTEM: "1", DOCSWORTH_NO_GH_CLI: "1" },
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
  return async () => {
    await new Promise<void>((r) => {
      child.once("exit", () => r());
      child.kill("SIGTERM");
    });
    acme.cleanup();
    rmSync(home, { recursive: true, force: true });
  };
}, 60_000);

let containers: HTMLElement[] = [];
afterEach(() => {
  leave(...containers);
  containers = [];
});

/** Longer than vitest's second: a slow machine takes that long for a view and its lists. */
const until = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 8000 });
const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);
type Over = Record<string, (args: Record<string, unknown>) => unknown>;

/** The app at `path` in a session of its own, with the calls it made; `over` answers some tools itself. */
async function tab(path: string, text: string | RegExp, over: Over = {}) {
  const client = new DocsworthClient({ url: origin, token });
  const calls: [string, Record<string, unknown>][] = [];
  const call = client.call.bind(client);
  client.call = (async (tool: string, args: Record<string, unknown> = {}) => {
    calls.push([tool, args]);
    return tool in over ? over[tool]!(args) : call(tool, args);
  }) as typeof client.call;
  setURL(path);
  const el = document.createElement("div");
  document.body.appendChild(el);
  containers.push(el);
  render(<App client={client} />, el);
  await until(() => expect(el.querySelector("main")?.textContent).toMatch(text)); // not the tree, which lists a folder's pages too
  return { el, client, calls, asked: (tool: string) => calls.filter(([t]) => t === tool).map(([, a]) => a) };
}
const button = (el: Element, name: string) => {
  const b = [...el.querySelectorAll("button")].find((x) => x.textContent?.trim() === name);
  if (!b) throw new Error(`no button "${name}" in: ${el.textContent}`);
  return b;
};
const section = (el: Element, id: string) => el.querySelector<HTMLElement>(`section[aria-labelledby="${id}"]`);
const rows = (el: Element | null, selector: string) => [...(el?.querySelectorAll(selector) ?? [])].map((x) => x.textContent!.replace(/\s+/g, " ").trim());
/** What the client was told trying to edit an internal page: null when it could. */
const refused = (client: DocsworthClient) => client.call("propose_edit", { ...EDIT, edits: [{ old: "no such text", new: "x" }] }).then(() => null, (e: DocsworthError) => e.message);

describe("the pages whose files changed, on the overview", () => {
  const row = (id: string, title: string, changed: number, waiting: unknown) => ({ id, title, path: `knowledge/${id}.md`, type: "runbook", status: "canonical", owner_team: "platform", last_verified: "2026-06-01", due: null, sla_state: "fresh", citable: true, changed, waiting });
  const first = {
    checked: true,
    pages: [row("rb-deploy-prod", XSS, 1, { since: "2026-09-05", days: 58 }), row("rb-rollback-deploy", "Roll back", 2, { since: "2026-01-02", days: 304, before: true }), row("index", "Home", 1, null), row("glossary", "Words", 1, { since: "2026-11-02", days: 0 }), row("svc", "Old", 1, { since: "2026-11-02", days: 0, before: true })],
    total: 6,
    others: 1,
    unchecked: 2,
  };

  it("say how many changed and how long each page has waited, and lead to it; more only once asked for", async () => {
    const { el, asked } = await tab("/", "Pages whose files changed", { ui_source_changes: (args) => (args.all ? { ...first, pages: [...first.pages, row("sec", "Keys", 1, null)], total: 7, others: 0 } : first) });
    const its = section(el, "dw-sources-changed")!;
    expect(rows(its, "li")).toEqual([`${XSS} · platform · 1 file changed, waiting 58 days`, "Roll back · platform · 2 files changed, waiting 304 days or more", "Home · platform · 1 file changed, since when, GitHub doesn't say", "Words · platform · 1 file changed, since today", "Old · platform · 1 file changed, since today or earlier"]);
    expect(its.querySelector("b")).toBeNull();
    expect(its.querySelector("a")!.getAttribute("href")).toBe("/p/rb-deploy-prod");
    expect([...its.querySelectorAll("span[title]")].map((s) => s.getAttribute("title"))).toEqual(["since 2026-09-05", "since 2026-01-02 or earlier"]);
    expect(its.textContent).toContain("The first 5 of 6.");
    expect(its.textContent).toContain("2 files weren't checked, so they may have changed.");
    expect(asked("ui_source_changes")).toEqual([{ limit: 20 }]);
    [...its.querySelectorAll("button")].find((b) => /show/i.test(b.textContent!) && !/all 6/.test(b.textContent!))!.click();
    await until(() => expect(rows(section(el, "dw-sources-changed"), "li")).toHaveLength(6));
    expect(asked("ui_source_changes")).toEqual([{ limit: 20 }, { limit: 20, all: true }]);
  });

  it("say nothing of how long where the server doesn't, as in local mode", async () => {
    const { waiting: _, ...page } = row("index", "Home", 1, null);
    const { el } = await tab("/", "Pages whose files changed", { ui_source_changes: () => ({ ...first, pages: [page], total: 1, others: 0, unchecked: 0 }) });
    expect(rows(section(el, "dw-sources-changed"), "li")).toEqual(["Home · platform · 1 file changed"]);
  });

  it("say so when GitHub couldn't be asked for them, and take no room where there's nothing to say", async () => {
    const { el } = await tab("/", "Pages whose files changed", {
      ui_source_changes: () => {
        throw new DocsworthError("unavailable", "GitHub is out");
      },
    });
    expect(section(el, "dw-sources-changed")!.textContent).toBe("Pages whose files changedCouldn't check: GitHub is out");
    for (const answer of [{ ...first, pages: [], total: 0, others: 0, unchecked: 0 }, { checked: false, why: "no token" }]) {
      const quiet = await tab("/", "Open tasks", { ui_source_changes: () => answer });
      await until(() => expect(quiet.asked("ui_source_changes")).toHaveLength(1));
      expect(section(quiet.el, "dw-sources-changed")).toBeNull();
    }
    // The real server's, which has no GitHub: nothing, and no error.
    const real = await tab("/", "Open tasks");
    await until(() => expect(real.asked("ui_source_changes")).toHaveLength(1));
    expect(section(real.el, "dw-sources-changed")).toBeNull();
  });
});

describe("open tasks on the overview", () => {
  it("lists each page's first tasks, each linked to its heading, as text", async () => {
    const { el } = await tab("/", "before any heading");
    const tasks = section(el, "dw-open-tasks")!;
    expect(rows(tasks, ".dw-task-pages > li > a")).toEqual(["Quarterly plan"]);
    expect(rows(tasks, ".dw-task-pages ul li")).toEqual(["before any heading", "write the guide Next up", `${XSS} Next up`, "1 more on the page"]);
    expect([...tasks.querySelectorAll(".dw-task-text")].map((a) => a.getAttribute("href"))).toEqual(["/p/hb-tasks", "/p/hb-tasks#next", "/p/hb-tasks#next"]);
    expect(tasks.querySelector("b")).toBeNull();
    expect(tasks.textContent).toContain("4 open");
  });

  it("counts a team's pages, whose tasks show on a click, and taint then alone", async () => {
    const { el, client, asked } = await tab("/", "Another page has open tasks");
    const tasks = () => section(el, "dw-open-tasks")!;
    expect(el.textContent).not.toContain("rotate the signing key");
    expect(await refused(client)).not.toContain("restricted to");
    button(tasks(), "Show it").click();
    await until(() => expect(rows(tasks(), ".dw-task-pages > li > a").sort()).toEqual(["Quarterly plan", "Where the keys are"]));
    expect(tasks().textContent).not.toContain("Another page has open tasks");
    expect(asked("ui_tasks")).toEqual([{ limit: 10 }, { limit: 10, all: true }]);
    expect(await refused(client)).toContain("this session read pages restricted to @acme/security");
  });

  const answer = (over: Partial<OpenTaskList>): OpenTaskList => ({ pages: [], total: 0, others: 0, unread: 0, ...over });
  const one = (id: string) => ({ id, title: `Page ${id}`, path: `knowledge/${id}.md`, type: "guide", status: "canonical", owner_team: "platform", last_verified: "2026-10-20", due: "2027-01-18", sla_state: "fresh", citable: true, open: 1, tasks: [{ text: "" }], headings: [] }) as OpenTaskList["pages"][number];

  it("says which are late, before their words", async () => {
    const late = { ...one("a"), open: 2, headings: ["Actions"], tasks: [{ text: "Tell legal by 2026-10-30", heading: 0, late: true as const }, { text: "Alert on lag, by 2026-11-12" }] };
    const { el } = await tab("/", "Tell legal", { ui_tasks: () => answer({ pages: [late], total: 1 }) });
    expect(rows(section(el, "dw-open-tasks"), ".dw-task-pages ul li")).toEqual(["late Tell legal by 2026-10-30 Actions", "Alert on lag, by 2026-11-12"]);
  });

  it("goes on through the pages left at one click, and shows all of a long list, asking for no more audiences than before", async () => {
    const answers = [answer({ pages: [one("a")], total: 1, unread: 7 }), answer({ pages: [one("a")], total: 1, unread: 3 }), answer({ pages: [one("a"), one("b")], total: 12, unread: 0 }), answer({ pages: [one("a"), one("b"), one("c")], total: 3 })];
    const { el, asked } = await tab("/", "7 pages haven't been looked through yet", { ui_tasks: () => answers.shift() });
    const tasks = () => section(el, "dw-open-tasks")!;
    expect(rows(tasks(), ".dw-task-text")).toEqual(["(no text)"]);
    button(tasks(), "Look further").click();
    await until(() => expect(tasks().textContent).toContain("The first 2 of 12."));
    button(tasks(), "Show all 12").click();
    await until(() => expect(rows(tasks(), ".dw-task-pages > li > a")).toHaveLength(3));
    // `others` was 0 all along: that's no leave to ask for a team's pages.
    expect(asked("ui_tasks")).toEqual([{ limit: 10 }, { limit: 10 }, { limit: 10 }, { limit: 1000 }]);
  });

  it("goes on while the overview draws itself again for another of its lists", async () => {
    let land!: (a: OpenTaskList) => void;
    const answers = [() => answer({ unread: 7 }), () => new Promise<OpenTaskList>((r) => (land = r)), () => answer({ unread: 0, pages: [one("a")], total: 1 })];
    const { el, asked } = await tab("/", "7 pages haven't been looked through yet", { ui_tasks: () => answers.shift()!() });
    button(section(el, "dw-open-tasks")!, "Look further").click();
    await until(() => expect(asked("ui_tasks")).toHaveLength(2));
    const overviews = asked("ui_overview").length;
    button(el, "Show it").click();
    await until(() => expect(asked("ui_overview")).toHaveLength(overviews + 1));
    await until(() => expect(section(el, "dw-open-tasks")?.textContent).toContain("Looking…"));
    land(answer({ unread: 3 }));
    await until(() => expect(rows(section(el, "dw-open-tasks"), ".dw-task-pages > li > a")).toEqual(["Page a"]));
    expect(asked("ui_tasks")).toHaveLength(3);
  });

  it("stops going on where a call gets no further, or fails", async () => {
    for (const second of [() => answer({ unread: 7 }), () => Promise.reject(new DocsworthError("unavailable", "try again"))]) {
      const answers = [() => answer({ unread: 7 }), second];
      const { el, asked } = await tab("/", "7 pages haven't been looked through yet", { ui_tasks: () => answers.shift()!() });
      button(section(el, "dw-open-tasks")!, "Look further").click();
      await until(() => expect(asked("ui_tasks")).toHaveLength(2));
      await until(() => expect(button(section(el, "dw-open-tasks")!, "Look further").disabled).toBe(false));
      await new Promise((r) => setTimeout(r, 100));
      expect(asked("ui_tasks")).toHaveLength(2);
      // The button asks again, and goes on from there.
      answers.push(() => answer({ unread: 3 }), () => answer({ unread: 0 }));
      button(section(el, "dw-open-tasks")!, "Look further").click();
      await until(() => expect(asked("ui_tasks")).toHaveLength(4));
      await until(() => expect(section(el, "dw-open-tasks")?.textContent ?? "").not.toMatch(/looked through|Couldn't/));
    }
  });

  it("shows nothing where there's no open task or no such tool, and says why where it failed", async () => {
    for (const [tool, shows] of [
      [() => answer({}), false],
      [() => Promise.reject(new DocsworthError("error", "Tool ui_tasks not found")), false],
      [() => Promise.reject(new DocsworthError("forbidden", "the policy says no")), true],
    ] as const) {
      const { el, asked } = await tab("/", "By team", { ui_tasks: tool });
      await until(() => expect(asked("ui_tasks")).toHaveLength(1));
      if (shows) await until(() => expect(section(el, "dw-open-tasks")!.textContent).toBe("Open tasksCouldn't look for open tasks: the policy says no"));
      else {
        await new Promise((r) => setTimeout(r, 100));
        expect(section(el, "dw-open-tasks")).toBeNull();
      }
    }
  });
});

describe("the person's open changes on the overview", () => {
  const change = (number: number, over: Record<string, unknown> = {}) => ({ number, url: `https://github.com/acme/knowledge/pull/${number}`, kind: "propose", opened: "2026-10-30T09:00:00Z", draft: false, page: { id: "rb-deploy-prod", title: "Deploy to production" }, more: 0, ...over });
  const github = (over: Record<string, unknown>): MyChanges => ({ checked: true, changes: [], total: 0, others: 0, truncated: false, ...over }) as MyChanges;

  it("in a folder, are the drafts another team verifies, beside the ones the person's teams do", async () => {
    const { el, asked } = await tab("/", "Waiting to be verified");
    const waiting = section(el, "dw-your-changes")!;
    expect(rows(waiting, "li").sort()).toEqual([expect.stringMatching(/^<b onmouseover=alert\(1\)>Bold<\/b> · devex · a draft/), expect.stringMatching(/^Respond to a chargeback dispute · payments · a draft/)]);
    expect(waiting.querySelector("li b")).toBeNull();
    // One reading of GitHub, for these and what waits for the person's review (reviewing.test.tsx).
    expect(asked("ui_my_changes")).toEqual([{ reviews: true }]);
  });

  it("on GitHub, are the pull requests, by page, kind, number and date", async () => {
    const { el } = await tab("/", "Your open changes", {
      ui_my_changes: () => github({ changes: [change(12, { more: 2 }), change(11, { kind: "draft", draft: true, page: { title: "Drain a node" } }), change(10, { kind: "verify", url: "javascript:alert(1)" })], total: 3 }),
    });
    const mine = section(el, "dw-your-changes")!;
    expect(rows(mine, "li")).toEqual([
      "Deploy to production and 2 more pages · change · #12 · opened 2026-10-30",
      "Drain a node · new page · #11 · opened 2026-10-30 · draft",
      "Deploy to production · verification · #10 · opened 2026-10-30",
    ]);
    // A page only its pull request has is no link here, and neither is an address that isn't https.
    expect([...mine.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/p/rb-deploy-prod", "https://github.com/acme/knowledge/pull/12", "https://github.com/acme/knowledge/pull/11", "/p/rb-deploy-prod"]);
  });

  it("asks once, after the overview is drawn, and not again when the overview is asked for more", async () => {
    let drawn: boolean | null = null;
    const { el, calls, asked } = await tab("/", "Your open changes", {
      ui_my_changes: () => {
        drawn ??= document.body.textContent!.includes("Knowledge overview");
        return github({ changes: [change(12)], total: 1 });
      },
    });
    expect(drawn).toBe(true);
    expect(calls.findIndex(([t]) => t === "ui_my_changes")).toBeGreaterThan(calls.findIndex(([t]) => t === "ui_overview"));
    // The overview's own "Show them": it's drawn again from another answer, and the list stays.
    [...el.querySelectorAll("button")].find((b) => /^Show (it|them)$/.test(b.textContent!) && b.closest("p")!.textContent!.includes("changed recently"))!.click();
    await until(() => expect(asked("ui_overview").some((a) => a.recent_all)).toBe(true));
    await until(() => expect(section(el, "dw-your-changes")?.textContent).toContain("#12"));
    await new Promise((r) => setTimeout(r, 200));
    expect(asked("ui_my_changes")).toEqual([{ reviews: true }]);
    expect(asked("ui_tasks")).toEqual([{ limit: 10 }]);
  });

  it("counts those about a team's pages, and asks for them on a click, then keeps the choice", async () => {
    const { el, asked } = await tab("/", "2 more are open, about pages not shown here. Only some teams can see them, or pages they name.", {
      ui_my_changes: ({ all, limit }) => (all ? github({ changes: limit ? [change(1), change(2)] : [change(1)], total: 2 }) : github({ others: 2 })),
    });
    button(section(el, "dw-your-changes")!, "Show them").click();
    await until(() => expect(section(el, "dw-your-changes")!.textContent).toContain("The first 1 of 2."));
    button(section(el, "dw-your-changes")!, "Show all 2").click();
    await until(() => expect(rows(section(el, "dw-your-changes"), "li")).toHaveLength(2));
    expect(asked("ui_my_changes")).toEqual([{ reviews: true }, { reviews: true, all: true }, { reviews: true, all: true, limit: 1000 }]);
  });

  it.each([
    ["GitHub couldn't be asked", () => ({ checked: false, why: "your token can't read pull requests in acme/knowledge: grant it Pull requests: read" }), "Your open changesNot checked: your token can't read pull requests in acme/knowledge: grant it Pull requests: read."],
    ["GitHub didn't answer", () => Promise.reject(new DocsworthError("unavailable", "GitHub didn't answer while listing open pull requests; try again")), "Your open changesCouldn't check: GitHub didn't answer while listing open pull requests; try again"],
    ["none is among the newest", () => github({ truncated: true }), "Your open changesNone of yours is among the newest 100 open pull requests, the ones checked."],
    ["only the newest were checked", () => github({ changes: [change(12)], total: 1, truncated: true }), /#12 · opened 2026-10-30Only the newest 100 open pull requests were checked\.$/],
  ] as [string, () => unknown, string | RegExp][])("says so where %s", async (_what, answer, says) => {
    const { el } = await tab("/", "Your open changes", { ui_my_changes: answer });
    if (typeof says === "string") expect(section(el, "dw-your-changes")!.textContent).toBe(says);
    else expect(section(el, "dw-your-changes")!.textContent).toMatch(says);
  });

  it("shows nothing where there are none, or no such tool", async () => {
    for (const answer of [() => github({}), () => Promise.reject(new DocsworthError("error", "Tool ui_my_changes not found"))]) {
      const { el, asked } = await tab("/", "By team", { ui_my_changes: answer });
      await until(() => expect(asked("ui_my_changes")).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 100));
      expect(section(el, "dw-your-changes")).toBeNull();
    }
  });
});

describe("a folder's page", () => {
  it("shows the index page's text, the folders, and the pages with their descriptions", async () => {
    const { el } = await tab("/folder?path=handbook", "More of it.");
    expect(el.querySelector("h1")!.textContent).toBe("Handbook");
    // Its own title line is dropped, as on its page.
    expect(rows(el, ".dw-folder .dw-prose h1")).toEqual([]);
    expect([...el.querySelectorAll(".dw-folder .dw-prose p a")].map((a) => a.getAttribute("href"))).toEqual(["/p/svc-payments", "#second-part"]);
    // Its own images are drawn, as on its page.
    await until(() => expect(el.querySelector(".dw-folder .dw-prose img")!.getAttribute("src")).toBe(`data:image/png;base64,${WHO.toString("base64")}`));
    expect([...el.querySelectorAll(".dw-folder-dirs a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["more", "/folder?path=handbook%2Fmore"], ["v1.2", "/folder?path=handbook%2Fv1.2"]]);
    expect(rows(el, ".dw-folder-pages li")).toEqual([`${XSS} · draft${XSS}`, "Quarterly planWhat we said we'd do with docsworth serve and <b>"]);
    expect(rows(el, ".dw-folder-pages li code")).toEqual(["docsworth serve"]);
    expect(el.querySelector(".dw-folder-pages b")).toBeNull();
    expect(rows(el, ".dw-crumbs li")).toEqual(["Pages", "handbook"]);
    expect(el.querySelector(".dw-new-here")!.getAttribute("href")).toBe("/capture?dir=handbook");
    expect(el.querySelector(".dw-folder a[href='/pages?path=handbook']")).not.toBeNull();
  });

  it("opens from a page's breadcrumbs, and one folder from another", async () => {
    const { el } = await tab("/p/hb-notes", "Version notes");
    await until(() => expect(rows(el, ".dw-crumbs li")).toEqual(["Pages", "handbook", "v1.2", "Version notes"]));
    [...el.querySelectorAll<HTMLAnchorElement>(".dw-crumbs a")].find((a) => a.textContent === "v1.2")!.click();
    await until(() => expect(rows(el, ".dw-folder-pages li")).toEqual(["Version notes"]));
    expect(`${location.pathname}${location.search}`).toBe("/folder?path=handbook%2Fv1.2");
    expect(el.querySelector("h1")!.textContent).toBe("v1.2");
    [...el.querySelectorAll<HTMLAnchorElement>(".dw-crumbs a")].find((a) => a.textContent === "handbook")!.click();
    await until(() => expect(el.querySelector("h1")!.textContent).toBe("Handbook"));
  });

  it("scrolls to a heading of its index's text, and stays on the folder", async () => {
    const { el } = await tab("/folder?path=handbook", "More of it.");
    const heading = el.querySelector<HTMLElement>("#dw-h-second-part")!;
    const scrolled = vi.spyOn(heading, "scrollIntoView").mockImplementation(() => {});
    [...el.querySelectorAll<HTMLAnchorElement>(".dw-prose p a")].find((a) => a.textContent === "below")!.click();
    await until(() => expect(scrolled).toHaveBeenCalledTimes(1));
    expect(`${location.pathname}${location.search}${location.hash}`).toBe("/folder?path=handbook#second-part");
    expect(document.activeElement).toBe(heading);
  });

  it("counts a team's pages, which show on a click without the text above going, and taint then alone", async () => {
    const { el, client, asked } = await tab("/folder?path=handbook", "More of it.");
    expect(el.textContent).toContain("Another page or folder is here. Only some teams can see it, or a page it names.");
    expect(el.textContent).not.toContain("Where the keys are");
    expect(await refused(client)).not.toContain("restricted to");
    const prose = el.querySelector(".dw-folder .dw-prose");
    button(el.querySelector(".dw-folder")!, "Show it").click();
    await until(() => expect(rows(el, ".dw-folder-pages li")).toContain("Where the keys are"));
    expect(el.querySelector(".dw-folder .dw-prose")).toBe(prose);
    expect(asked("ui_folder")).toEqual([{ path: "handbook" }, { path: "handbook", all: true }]);
    expect(asked("ui_page")).toEqual([{ id: "hb" }]);
    expect(await refused(client)).toContain("this session read pages restricted to @acme/security");
  });

  it("answers for a folder of hidden pages as for one that isn't there, and for the root", async () => {
    // Ledger alone is in services/ledger, for payments.
    const hidden = await tab("/folder?path=services/ledger", "no directory");
    const none = await tab("/folder?path=services/never-was", "no directory");
    const said = (el: Element) => el.querySelector("main")!.innerHTML.replaceAll("never-was", "ledger");
    expect(said(hidden.el)).toBe(said(none.el));
    const { el } = await tab("/folder", "Folders");
    expect(rows(el, ".dw-folder-dirs a")).toContain("handbook");
    expect(rows(el, ".dw-crumbs li")).toEqual(["Pages", "The root folder"]);
    expect(el.querySelector(".dw-new-here")).toBeNull();
  });

  it("leaves /pages?path= as it was, with a way to the folder's page", async () => {
    const { el } = await tab("/pages?path=handbook", "Quarterly plan");
    expect(el.querySelector("h1")!.textContent).toBe("All pages");
    expect(rows(el, ".dw-index tbody td:first-child").sort()).toEqual([XSS, "Deep", "Handbook", "Quarterly plan", "Version notes", "Where the keys are"].sort());
    expect(el.querySelector("main a[href='/folder?path=handbook']")!.textContent).toBe("The folder's page");
  });

  it("is routed by its query, the root without one", () => {
    expect(parseRoute("/folder", "?path=a/v1.2")).toEqual({ name: "folder", path: "a/v1.2" });
    expect(parseRoute("/folder", "")).toEqual({ name: "folder", path: "." });
    expect(parseRoute("/folder/x", "")).toEqual({ name: "missing" });
  });
});
