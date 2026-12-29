import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocsworthClient, DocsworthError, type MyChanges } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyAcme, page } from "../../../test/helpers.js";
import { App } from "../src/app.js";
import { leave } from "./leave.js";

// Reviewing pages in the web app: the overview's lists of what's due and past its date, going through
// one of them a page at a time, and what waits for the person's review, against the real `docsworth
// serve` CLI on a copy of examples/acme. The person is Luke, on platform and payments by their own
// local.yaml: the ledger, which only payments sees, is past its review date. Each test that verifies
// has a folder of drafts of its own.

const EDIT = { id: "rb-deploy-prod", edits: [{ old: "no such text", new: "x" }], reason: "a check of what this tab has read" };
/** The folders of three drafts each, platform's, whose titles order them. */
const FOLDERS = ["walk", "verify", "bar", "held", "two", "stopped", "gone", "refused"] as const;
const file = (folder: string, n: number) => join(root, `knowledge/${folder}/${n}.md`);
const DRAFT = (folder: string, n: number) => page({ id: `${folder}-${n}`, title: `Draft ${n} to ${folder}`, status: "draft" });

let origin = "";
let token = "";
let root = "";

beforeAll(async () => {
  const acme = copyAcme();
  root = acme.root;
  for (const folder of FOLDERS) {
    mkdirSync(join(root, "knowledge", folder));
    for (const n of [1, 2, 3]) writeFileSync(file(folder, n), DRAFT(folder, n));
  }
  mkdirSync(join(root, "knowledge/others"));
  for (const n of [1, 2]) writeFileSync(file("others", n), page({ id: `others-${n}`, title: `Draft ${n} to others`, status: "draft", owner_team: "devex" }));
  const owners = join(root, "CODEOWNERS");
  writeFileSync(owners, `${readFileSync(owners, "utf8")}\n${FOLDERS.map((f) => `/knowledge/${f}/ @acme/platform`).join("\n")}\n/knowledge/others/ @acme/devex\n`);
  const home = mkdtempSync(join(tmpdir(), "docsworth-web-reviewing-"));
  mkdirSync(join(home, "config", "docsworth"), { recursive: true });
  writeFileSync(join(home, "config", "docsworth", "local.yaml"), `name: Luke\nrepos:\n  - path: ${root}\n    teams: [platform, payments]\n`);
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
  sessionStorage.clear();
});

/** Longer than vitest's second: a slow machine takes that long for a view and its lists. */
const until = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 8000 });
const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);
type Over = Record<string, (args: Record<string, unknown>, real: () => Promise<unknown>) => unknown>;

/** The app at `path` in a session of its own, with the calls it made; `over` answers some tools itself. */
async function tab(path: string, text: string | RegExp, over: Over = {}, client = new DocsworthClient({ url: origin, token })) {
  const calls: [string, Record<string, unknown>][] = [];
  const call = client.call.bind(client);
  client.call = (async (tool: string, args: Record<string, unknown> = {}) => {
    calls.push([tool, args]);
    return tool in over ? over[tool]!(args, () => call(tool, args)) : call(tool, args);
  }) as typeof client.call;
  setURL(path);
  const el = document.createElement("div");
  document.body.appendChild(el);
  containers.push(el);
  render(<App client={client} />, el);
  await until(() => expect(el.textContent).toMatch(text));
  return { el, client, calls, asked: (tool: string) => calls.filter(([t]) => t === tool).map(([, a]) => a) };
}
const button = (el: Element, name: string | RegExp) => {
  const b = [...el.querySelectorAll("button")].find((x) => (typeof name === "string" ? x.textContent?.trim() === name : name.test(x.textContent!.trim())));
  if (!b) throw new Error(`no button "${name}" in: ${el.textContent}`);
  return b;
};
/** What the server tells this tab trying to edit an internal page: of the taint, or, when it could, of the edit alone. */
const editing = (client: DocsworthClient) => client.call("propose_edit", EDIT).then(() => "", (e: DocsworthError) => e.message);
/** The list under the overview's heading `name`, up to the next. */
const under = (el: Element, name: string) => {
  const out: string[] = [];
  const h2 = [...el.querySelectorAll("h2")].find((h) => h.textContent === name);
  for (let at = h2?.nextElementSibling; at && at.tagName !== "H2"; at = at.nextElementSibling) out.push(at.textContent!);
  return out.join("\n");
};

describe("the overview's lists of pages to review", () => {
  it("count a team's own page past its date, which a click shows, and only then does the tab stop saving", async () => {
    const { el, client, asked } = await tab("/", "Stale, unowned or changed");
    const stale = () => under(el, "Stale, unowned or changed");
    expect(stale()).toContain("Scale the Kubernetes cluster");
    expect(stale()).toContain("Another page is past its review date, or has no owner. Only some teams can see it, or a page it names.");
    expect(el.textContent).not.toContain("Ledger service");
    expect(await editing(client)).toContain("not found in the current page");
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Show it" && b.closest("p")!.textContent!.includes("past its review date"))!.click();
    await until(() => expect(stale()).toContain("Ledger service"));
    expect(stale()).not.toContain("Another page is past");
    expect(asked("ui_overview")).toEqual([{ list_limit: 20 }, { list_limit: 20, stale_all: true }]);
    expect(await editing(client)).toContain("this session read pages restricted to @acme/payments");
  });

  it("never say there's nothing when they've left something out", async () => {
    const none = { due_soon: [], due_soon_total: 0, stale: [], stale_total: 0, changed_others: 0 };
    for (const [left, due, stale] of [
      [{ due_soon_others: 2, stale_others: 1 }, "No internal page is due in the next two weeks.\n2 more pages are due for review soon. Only some teams can see them, or pages they name. Show them", "No internal page is past its review date, or changed since it was verified."],
      [{ due_soon_others: 0, stale_others: 0, changed_others: 1 }, "Nothing is due in the next two weeks.", "No internal page is past its review date, or changed since it was verified."],
      [{ due_soon_others: 0, stale_others: 0 }, "Nothing is due in the next two weeks.", "Nothing is past its review date, or changed since it was verified."],
    ] as const) {
      const { el } = await tab("/", "Stale, unowned or changed", { ui_overview: async (_args, real) => ({ ...((await real()) as object), ...none, ...left }) });
      expect(under(el, "Due soon")).toBe(due);
      expect(under(el, "Stale, unowned or changed").split("\n")[0]).toBe(stale);
    }
  });
});

describe("going through a list, a page at a time", () => {
  const bar = (el: Element) => el.querySelector<HTMLElement>(".dw-pile");
  const at = (el: Element) => bar(el)?.querySelector(".dw-pile-at")?.textContent ?? null;
  const heading = (el: Element) => el.querySelector(".dw-page h1")?.textContent ?? null;
  const kept = () => {
    const key = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)!).find((k) => k.startsWith("docsworth-pile:"));
    return key ? (JSON.parse(sessionStorage.getItem(key)!) as unknown) : null;
  };
  const press = (el: Element, name: string) => button(bar(el)!, name).click();
  const stop = (el: Element) => bar(el)!.querySelector<HTMLButtonElement>("button[aria-label='Stop going through the list']")!;
  const onPage = (el: Element, folder: string, n: number) =>
    until(() => {
      expect(heading(el)).toBe(`Draft ${n} to ${folder}`);
      expect(at(el)).toBe(`Page ${n} of 3`);
    });
  /** The drafts of `folder`, being gone through from the index filtered to it. */
  async function going(folder: (typeof FOLDERS)[number], over: Over = {}) {
    const t = await tab(`/pages?path=${folder}`, `Draft 3 to ${folder}`, over);
    button(t.el, "Go through these 3, one at a time").click();
    await onPage(t.el, folder, 1);
    return t;
  }
  const back = (path: string) => {
    setURL(path);
    dispatchEvent(new PopStateEvent("popstate"));
  };
  const verify = async (el: Element) => {
    const above = () => el.querySelector(".dw-status-action")!;
    // Off until the app has heard what this server allows.
    await until(() => expect(button(above(), "Verify (still true)").disabled).toBe(false));
    button(above(), "Verify (still true)").click();
    await until(() => button(above(), "Verify it").click());
  };

  it("goes in the list's order, keeps ids alone, and asks for nothing a click on the list wouldn't", async () => {
    const plain = await tab("/p/walk-2", "Draft 2 to walk");
    await until(() => expect(plain.calls.length).toBeGreaterThan(6));
    await new Promise((r) => setTimeout(r, 500));
    const clicked = new Set(plain.calls.map((c) => JSON.stringify(c)));
    leave(plain.el);

    const { el, calls } = await going("walk");
    expect(kept()).toEqual({ v: 1, ids: ["walk-1", "walk-2", "walk-3"], done: [] });
    // What this page asks for itself comes first: where the tree is slow to answer, that's after the page shows.
    await until(() => expect(calls).toContainEqual(["ui_tree", { path: "walk", with_acl: "internal", current: "walk-1" }]));
    const from = calls.length;
    press(el, "Next");
    await onPage(el, "walk", 2);
    expect(location.pathname).toBe("/p/walk-2");
    await new Promise((r) => setTimeout(r, 500));
    expect(calls.slice(from).map((c) => JSON.stringify(c)).filter((c) => !clicked.has(c))).toEqual([]);
    press(el, "Skip");
    await onPage(el, "walk", 3);
    expect(kept()).toEqual({ v: 1, ids: ["walk-1", "walk-2", "walk-3"], done: ["walk-1"] });
    // The last: back to the list as it was filtered, which says what's left, and goes to it.
    press(el, "Finish");
    await until(() => expect(el.textContent).toContain("That's the end of the list. 1 of its 3 pages is left: skipped, or not opened."));
    expect(`${location.pathname}${location.search}`).toBe("/pages?path=walk");
    expect(kept()).toBeNull();
    button(el, "Go to it").click();
    await until(() => expect([heading(el), at(el)]).toEqual(["Draft 2 to walk", "Page 1 of 1"]));
    press(el, "Finish");
    await until(() => expect(el.textContent).toContain("You've been through it."));
  });

  it("finds its place again after Back, a reload and another page, and Stop ends it", async () => {
    const { el } = await going("walk");
    press(el, "Next");
    await onPage(el, "walk", 2);
    back("/p/walk-1");
    await onPage(el, "walk", 1);
    // Another page isn't in it.
    back("/p/rb-deploy-prod");
    await until(() => expect(heading(el)).toBe("Deploy to production"));
    expect(bar(el)).toBeNull();
    leave(el);
    const again = await tab("/p/walk-3", "Draft 3 to walk");
    expect(at(again.el)).toBe("Page 3 of 3");
    stop(again.el).click();
    await until(() => expect(bar(again.el)).toBeNull());
    expect([heading(again.el), kept()]).toEqual(["Draft 3 to walk", null]);
  });

  it("starts from the overview's lists too, each of what's on screen, and from the index only once it's filtered", async () => {
    const { el } = await tab("/", "Drafts waiting on your teams");
    // The drafts' own list, the button's: open tasks, which come a moment later, are in one drawn the same.
    const drafts = [...el.querySelectorAll<HTMLAnchorElement>(".dw-go-through ~ .dw-drafts a")].map((a) => a.getAttribute("href")!.slice(3));
    expect(drafts.length).toBeGreaterThan(9);
    const starts = [...el.querySelectorAll("button")].filter((b) => /^Go through these/.test(b.textContent!));
    // Drafts, due soon (2) and stale (2, the ledger only counted).
    expect(starts.map((b) => b.textContent)).toEqual([`Go through these ${drafts.length}, one at a time`, "Go through these 2, one at a time", "Go through these 2, one at a time"]);
    starts[0]!.click();
    await until(() => expect(at(el)).toBe(`Page 1 of ${drafts.length}`));
    expect(kept()).toMatchObject({ ids: drafts });
    leave(el);
    const index = await tab("/pages", "Draft 3 to walk");
    expect(index.el.textContent).not.toContain("Go through these");
  });

  it("moves on after a Verify, with what it said above the next page, and after the last, on the list", async () => {
    const { el, asked } = await going("verify");
    expect(el.querySelectorAll(".dw-pile-said")).toHaveLength(0);
    await verify(el);
    await onPage(el, "verify", 2);
    const said = () => el.querySelector(".dw-pile-said")?.textContent ?? "";
    expect(said()).toContain("The page before this, Draft 1 to verify:");
    expect(said()).toContain("Verified: “Draft 1 to verify” is canonical, reviewed today.");
    expect(said()).not.toContain("Reload");
    expect(readFileSync(file("verify", 1), "utf8")).toContain("status: canonical");
    // The page it left wasn't asked for again.
    expect(asked("ui_page").map((a) => a.id)).toEqual(["verify-1", "verify-2"]);
    expect(kept()).toMatchObject({ done: ["verify-1"] });
    press(el, "Next");
    await onPage(el, "verify", 3);
    expect(said()).toBe("");
    await verify(el);
    await until(() => expect(said()).toContain("You've been through all 3 pages."));
    expect(said()).toContain("The last page, Draft 3 to verify:");
    expect(said()).toContain("Verified: “Draft 3 to verify”");
    // Said once: gone with the next screen.
    back("/settings");
    await until(() => expect(el.textContent).toContain("Keyboard shortcuts"));
    back("/pages?path=verify");
    await until(() => expect(el.textContent).toContain("Draft 3 to verify"));
    expect(said()).toBe("");
  });

  it("has a Verify in the bar too, for someone who can, which asks above the text and verifies nothing by itself", async () => {
    const { el, asked } = await going("bar");
    await until(() => button(bar(el)!, "Verify…"));
    press(el, "Verify…");
    const above = () => el.querySelector(".dw-status-action")!;
    await until(() => expect(document.activeElement).toBe(button(above(), "Verify it")));
    // Pressed again, with the question open: it's still the question.
    press(el, "Verify…");
    await new Promise((r) => setTimeout(r, 200));
    expect(asked("verify")).toEqual([]);
    button(above(), "Verify it").click();
    await onPage(el, "bar", 2);
    expect(asked("verify")).toHaveLength(1);
    leave(el);
    // A draft of devex's: its own Verify is there, as for everyone, and the bar has none.
    const others = await tab("/pages?path=others", "Draft 2 to others");
    button(others.el, /^Go through these 2/).click();
    await until(() => expect(others.el.querySelector(".dw-status-action")?.textContent).toContain("Verify (still true)"));
    expect([...bar(others.el)!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Skip", "Next", ""]);
  });

  it("waits for a verify that's being written, and moves nothing once its page was left", async () => {
    let answer!: (v: unknown) => void;
    const { el } = await going("held", { verify: () => new Promise((r) => (answer = r)) });
    await verify(el);
    await until(() => expect(button(bar(el)!, "Next").disabled).toBe(true));
    expect([button(bar(el)!, "Skip").disabled, stop(el).disabled]).toEqual([true, false]);
    back("/p/rb-deploy-prod");
    await until(() => expect(heading(el)).toBe("Deploy to production"));
    answer({ id: "held-1", path: "knowledge/held/1.md", applied: true, status: "canonical" });
    await new Promise((r) => setTimeout(r, 300));
    expect([location.pathname, heading(el)]).toEqual(["/p/rb-deploy-prod", "Deploy to production"]);
    back("/p/held-1");
    await onPage(el, "held", 1);
    expect(button(bar(el)!, "Next").disabled).toBe(false);
    expect(kept()).toMatchObject({ done: [] });
  });

  it("waits for each verify by itself: an older one's answer, from a page since left, ends no other's wait", async () => {
    const answers: (() => void)[] = [];
    const { el } = await going("two", { verify: ({ id }) => new Promise((r) => answers.push(() => r({ id, path: "x", applied: true, status: "canonical" }))) });
    const waits = () => button(bar(el)!, "Skip").disabled;
    await verify(el);
    await until(() => expect(waits()).toBe(true));
    back("/p/two-2");
    await onPage(el, "two", 2);
    // The first is still being written, and isn't this page's.
    expect(waits()).toBe(false);
    await verify(el);
    await until(() => expect(answers).toHaveLength(2));
    answers[0]!();
    await new Promise((r) => setTimeout(r, 200));
    expect([waits(), at(el)]).toEqual([true, "Page 2 of 3"]);
    answers[1]!();
    await onPage(el, "two", 3);
    expect(waits()).toBe(false);
    expect(kept()).toMatchObject({ done: ["two-2"] });
  });

  it("stays where it was when it's stopped before the verify answers, and says what that did there", async () => {
    let let_: () => void = () => {};
    const { el } = await going("stopped", { verify: (_args, real) => new Promise<void>((r) => (let_ = r)).then(real) });
    await verify(el);
    await until(() => expect(button(bar(el)!, "Next").disabled).toBe(true));
    stop(el).click();
    await until(() => expect(bar(el)).toBeNull());
    let_();
    await until(() => expect(el.querySelector(".dw-status-action")!.textContent).toContain("Verified: “Draft 1 to stopped” is canonical, reviewed today."));
    expect([location.pathname, kept()]).toEqual(["/p/stopped-1", null]);
    // Still in the place it was pressed in, not behind More.
    expect(el.querySelector(".dw-more-panel")!.textContent).not.toContain("Verified");
  });

  it("stays on the page whose verify was refused", async () => {
    const { el } = await going("refused");
    writeFileSync(file("refused", 1), `${DRAFT("refused", 1)}\nChanged since it was opened.\n`);
    await verify(el);
    await until(() => expect(el.querySelector(".dw-status-action [role=alert]")?.textContent).toContain("changed since you opened it"));
    expect([at(el), location.pathname, button(bar(el)!, "Next").disabled]).toEqual(["Page 1 of 3", "/p/refused-1", false]);
    expect(kept()).toMatchObject({ done: [] });
  });

  it("goes on past a page that can't be opened now", async () => {
    const { el, client } = await going("gone");
    rmSync(file("gone", 2));
    await until(async () => expect(await client.call("ui_page", { id: "gone-2" }).then(() => null, (e: DocsworthError) => e.code)).toBe("not_found"));
    press(el, "Next");
    await until(() => expect(el.querySelector("[role=alert]")?.textContent).toContain("no page with id"));
    expect(at(el)).toBe("Page 2 of 3");
    press(el, "Next");
    await onPage(el, "gone", 3);
  });
});

describe("Verify in sight", () => {
  const inSight = (el: Element) => [Boolean(el.querySelector(".dw-status-action")?.textContent?.includes("Verify (still true)")), Boolean(el.querySelector(".dw-more-panel")?.textContent?.includes("Verify (still true)"))];
  /** What the page view gets, with `over` in place of some of it. */
  const shown = (over: Record<string, unknown>): Over => ({ ui_page: async (_args, real) => ({ ...((await real()) as object), ...over }) });

  it("on a page past its review date, for someone who can verify it, and in More for anyone else", async () => {
    // Platform's, past its date; and devex's, which Luke isn't on.
    expect(inSight((await tab("/p/rb-scale-cluster", /Verify \(still true\)/)).el)).toEqual([true, false]);
    expect(inSight((await tab("/p/onb-on-call", /Verify \(still true\)/)).el)).toEqual([false, true]);
  });

  it("in More on a page within its date, unless it changed since, or it's in the list being gone through", async () => {
    const DEPLOY = "/p/rb-deploy-prod";
    const says = /Verify \(still true\)/;
    expect(inSight((await tab(DEPLOY, says)).el)).toEqual([false, true]);
    expect(inSight((await tab(DEPLOY, says, shown({ changed_since_verified: true }))).el)).toEqual([true, false]);
    sessionStorage.setItem("docsworth-pile:", JSON.stringify({ v: 1, ids: ["rb-deploy-prod", "onb-on-call"], done: [] }));
    expect(inSight((await tab(DEPLOY, says)).el)).toEqual([true, false]);
    expect(inSight((await tab("/p/onb-on-call", says)).el)).toEqual([false, true]);
  });

  it("stays where it was pressed, with what it did, on a page that had it in sight only for the list", async () => {
    sessionStorage.setItem("docsworth-pile:", JSON.stringify({ v: 1, ids: ["rb-rotate-tls", "rb-deploy-prod"], done: [] }));
    let let_: () => void = () => {};
    const { el } = await tab("/p/rb-rotate-tls", /Verify \(still true\)/, { verify: (_args, real) => new Promise<void>((r) => (let_ = r)).then(real) });
    const above = () => el.querySelector(".dw-status-action")!;
    await until(() => expect(button(above(), "Verify (still true)").disabled).toBe(false));
    button(above(), "Verify (still true)").click();
    await until(() => button(above(), "Verify it").click());
    await until(() => expect(button(above(), "Verifying…")).toBeTruthy());
    el.querySelector<HTMLButtonElement>(".dw-pile-stop")!.click();
    await until(() => expect(el.querySelector(".dw-pile")).toBeNull());
    let_();
    await until(() => expect(above().textContent).toContain("Verified: “Rotate TLS certificates” is canonical, reviewed today."));
    expect(location.pathname).toBe("/p/rb-rotate-tls");
  });
});

describe("what waits for the person's review, on the overview", () => {
  const section = (el: Element, id: string) => el.querySelector<HTMLElement>(`section[aria-labelledby="${id}"]`);
  const rows = (el: Element | null) => [...(el?.querySelectorAll("li") ?? [])].map((x) => x.textContent!.replace(/\s+/g, " ").trim());
  type Reviews = NonNullable<Extract<MyChanges, { truncated: boolean }>["reviews"]>;
  const change = (number: number, over: Record<string, unknown> = {}) => ({ number, url: `https://github.com/acme/knowledge/pull/${number}`, kind: "propose", opened: "2026-10-30T09:00:00Z", draft: false, page: { id: "rb-deploy-prod", title: "Deploy to production" }, more: 0, ...over });
  /** GitHub's answer, which a folder can't give: the person's own open changes, and `reviews`. */
  const github = (reviews: Partial<Extract<Reviews, { checked: true }>> | Extract<Reviews, { checked: false }> | null, over: Record<string, unknown> = {}) =>
    ({ checked: true, changes: [], total: 0, others: 0, truncated: false, ...(reviews ? { reviews: { checked: true, changes: [], total: 0, others: 0, ...reviews } } : {}), ...over }) as MyChanges;
  const list = (...changes: unknown[]) => ({ changes: changes as Extract<Reviews, { checked: true }>["changes"], total: changes.length });

  it("is each pull request by its page, kind, number, date and who opened it, all as text, above the person's own", async () => {
    const { el, asked } = await tab("/", "Waiting for your review", {
      ui_my_changes: () => github(list(change(12, { by: "sam", more: 2 }), change(11, { by: "<b>ben</b>", kind: "draft", draft: true, page: { title: "<i>Drain</i> a node" } }), change(10, { by: null, kind: "verify", url: "javascript:alert(1)" })), { changes: [change(9)], total: 1 }),
    });
    const its = section(el, "dw-to-review")!;
    expect(rows(its)).toEqual([
      "Deploy to production and 2 more pages · change · #12 · opened 2026-10-30 by sam",
      "<i>Drain</i> a node · new page · #11 · opened 2026-10-30 by <b>ben</b> · draft",
      "Deploy to production · verification · #10 · opened 2026-10-30",
    ]);
    expect([...its.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/p/rb-deploy-prod", "https://github.com/acme/knowledge/pull/12", "https://github.com/acme/knowledge/pull/11", "/p/rb-deploy-prod"]);
    expect(its.querySelector("button")).toBeNull(); // read only
    const own = section(el, "dw-your-changes")!;
    expect(rows(own)).toEqual(["Deploy to production · change · #9 · opened 2026-10-30"]);
    expect(its.compareDocumentPosition(own)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(asked("ui_my_changes")).toEqual([{ reviews: true }]);
  });

  it("counts those about a team's pages, and asks for them, or for all of a long list, apart from the person's own", async () => {
    const { el, asked } = await tab("/", "2 more wait, about pages not shown here. Only some teams can see them, or pages they name.", {
      ui_my_changes: ({ reviews_all, reviews_limit }) => (reviews_all ? github({ ...list(...[1, 2].slice(0, reviews_limit ? 2 : 1).map((n) => change(n, { by: "sam" }))), total: 2 }) : github({ others: 2 })),
    });
    const its = () => section(el, "dw-to-review")!;
    button(its(), "Show them").click();
    await until(() => expect(its().textContent).toContain("The first 1 of 2."));
    button(its(), "Show all 2").click();
    await until(() => expect(rows(its())).toHaveLength(2));
    expect(asked("ui_my_changes")).toEqual([{ reviews: true }, { reviews: true, reviews_all: true }, { reviews: true, reviews_all: true, reviews_limit: 1000 }]);
  });

  it.each([
    ["they alone couldn't be read", github({ checked: false, why: "your token can't read contents in acme/knowledge: grant it Contents: read" }, { changes: [change(9)], total: 1 }), "Waiting for your reviewNot checked: your token can't read contents in acme/knowledge: grant it Contents: read."],
    ["none is among the newest", github({}, { truncated: true }), "Waiting for your reviewNone for your teams is among the newest 100 open pull requests, the ones checked."],
    ["only the newest were checked", github(list(change(12, { by: "sam" })), { truncated: true }), /by samOnly the newest 100 open pull requests were checked\.$/],
  ] as [string, MyChanges, string | RegExp][])("says so where %s", async (_what, answer, says) => {
    const { el } = await tab("/", "Waiting for your review", { ui_my_changes: () => answer });
    if (typeof says === "string") expect(section(el, "dw-to-review")!.textContent).toBe(says);
    else expect(section(el, "dw-to-review")!.textContent).toMatch(says);
  });

  it("isn't there where there are none, for someone on no team, in a folder, or where GitHub couldn't be asked, which is said once", async () => {
    for (const [answer, own] of [
      [() => github({}), null],
      [() => github(null), null],
      [null, null], // the folder's own answer
      [() => ({ checked: false, why: "no GitHub" }), "Your open changesNot checked: no GitHub."],
      [() => Promise.reject(new DocsworthError("unavailable", "try again")), "Your open changesCouldn't check: try again"],
    ] as [(() => unknown) | null, string | null][]) {
      const { el, asked } = await tab("/", "By team", answer ? { ui_my_changes: answer } : {});
      await until(() => expect(asked("ui_my_changes")).toHaveLength(1));
      if (own) await until(() => expect(section(el, "dw-your-changes")?.textContent).toContain(own));
      else await new Promise((r) => setTimeout(r, 100));
      expect(section(el, "dw-to-review")).toBeNull();
      leave(el);
    }
  });
});
