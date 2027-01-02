import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocsworthClient, type PersonalPlace } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRepo } from "../../../src/core/repo.js";
import { copyAcme, page } from "../../../test/helpers.js";
import { App } from "../src/app.js";
import { memoryStorage } from "../src/boot.js";
import { leave } from "./leave.js";

// Getting around the wiki: the tree's filter, the recent, starred and watched pages this browser
// keeps, and New page here, against the real `docsworth serve` CLI on a copy of examples/acme. The
// person is Luke, on platform and security by their own local.yaml, with writes on: they see the
// security pages, and not the ledger, which is for payments alone.

const DEPLOY = "rb-deploy-prod";
const KEYS = "rb-rotate-keys"; // for security, among the runbooks
const LEDGER = { id: "svc-ledger", title: "Ledger" };

let origin = "";
let token = "";
let root = "";
let all: { id: string; title: string; path: string }[] = [];

beforeAll(async () => {
  const acme = copyAcme();
  root = acme.root;
  writeFileSync(join(root, "knowledge/runbooks/rotate-keys.md"), page({ id: KEYS, title: "Rotate the signing keys", owner_team: "platform", acl: "security", last_verified: "2026-10-20" }));
  all = loadRepo(root).pages;
  const home = mkdtempSync(join(tmpdir(), "docsworth-web-around-"));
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
}, 30_000);

let browser: Storage;
let containers: HTMLElement[] = [];
beforeEach(() => {
  browser = memoryStorage();
});
afterEach(() => {
  leave(...containers);
  containers = [];
  sessionStorage.clear();
});

/** Waits longer than vitest's second: a slow machine takes that long for a page, its lists and their titles. */
const until = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 8000 });
const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);
const place = (over: Partial<PersonalPlace> = {}): PersonalPlace => ({ storage: browser, token, connected: () => true, ...over });

/** A tab of this browser at `path`, with its own session, and the calls it made. */
async function tab(path: string, text: string | RegExp, personal = place()) {
  const client = new DocsworthClient({ url: origin, token });
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const call = client.call.bind(client);
  let underWay = 0;
  client.call = ((tool: string, args: Record<string, unknown> = {}) => {
    calls.push({ tool, args });
    underWay++;
    return call(tool, args).finally(() => underWay--);
  }) as typeof client.call;
  setURL(path);
  const el = document.createElement("div");
  document.body.appendChild(el);
  containers.push(el);
  render(<App client={client} personal={personal} />, el);
  await until(() => expect(el.textContent).toMatch(text));
  /** Waits for 200 ms with no call under way and none begun: the app has drawn all it asks for. */
  const quiet = async () => {
    for (let seen = -1; underWay || seen !== calls.length; await new Promise((r) => setTimeout(r, 200))) seen = underWay ? -1 : calls.length;
  };
  return { el, client, calls, quiet, titles: () => calls.filter((c) => c.tool === "ui_titles").map((c) => c.args) };
}
/** The tab, moved to another page, as the browser's Back and Forward do. */
const go = async (el: HTMLElement, href: string, h1: string) => {
  setURL(href);
  dispatchEvent(new PopStateEvent("popstate"));
  await until(() => expect(el.querySelector("h1")?.textContent).toBe(h1));
};

const kept = () => {
  const keys = Array.from({ length: browser.length }, (_, i) => browser.key(i)!);
  return keys.length ? (JSON.parse(browser.getItem(keys[0]!)!) as { recent: string[]; starred: string[]; watched: [string, string][] }) : null;
};
/** Another tab's lists, as this browser holds them. */
const keep = (lists: Record<string, unknown>) => {
  browser.setItem(`docsworth.personal:~${keyOf()}`, JSON.stringify({ v: 1, ...lists }));
};
let keyed = "";
const keyOf = () => keyed;
beforeAll(async () => {
  const { personalKey } = await import("@docsworth/ui");
  keyed = personalKey(token, "").slice("docsworth.personal:~".length);
});

const group = (el: HTMLElement, label: string) => [...el.querySelectorAll<HTMLElement>(".dw-side-group")].find((g) => g.querySelector("summary")?.textContent === label);
const linksIn = (el: Element | undefined | null) => [...(el?.querySelectorAll("a") ?? [])].map((a) => a.textContent);
const button = (el: Element, name: string) => {
  const b = [...el.querySelectorAll("button")].find((x) => x.textContent?.trim() === name || x.getAttribute("aria-label") === name);
  if (!b) throw new Error(`no button "${name}" in: ${el.textContent}`);
  return b;
};
const EDIT = { id: DEPLOY, edits: [{ old: "30 minutes", new: "31 minutes" }], reason: "a check of what this tab has read" };

describe("recently viewed, starred, and what the browser keeps", () => {
  it("lists the pages opened, last first, in the sidebar and on the overview, in any tab of this browser", async () => {
    const { el } = await tab("/p/svc-payments", "Payments API");
    await until(() => expect(kept()?.recent).toEqual(["svc-payments"]));
    await go(el, "/p/adr-0001", "ADR-0001: Postgres as the primary store");
    await go(el, `/p/${DEPLOY}`, "Deploy to production");
    // Not the page being read, which is right there.
    await until(() => expect(linksIn(group(el, "Recently viewed"))).toEqual(["ADR-0001: Postgres as the primary store", "Payments API"]));
    const other = await tab("/", "Pick up where you left off");
    await until(() => expect(linksIn(other.el.querySelector(".dw-pick-up"))).toEqual(["Deploy to production", "ADR-0001: Postgres as the primary store", "Payments API"]));
    expect(other.el.querySelector(".dw-pick-up li")!.textContent).toBe("Deploy to productionrunbooks");
  });

  it("stars a page, which stays starred in another tab, and stops", async () => {
    const { el } = await tab(`/p/${DEPLOY}`, "Deploy to production");
    const star = await until(() => button(el, "Star this page"));
    expect(star.getAttribute("aria-pressed")).toBe("false");
    expect(group(el, "Starred")).toBeUndefined();
    star.click();
    await until(() => expect(linksIn(group(el, "Starred"))).toEqual(["Deploy to production"]));
    expect(button(el, "Star this page").getAttribute("aria-pressed")).toBe("true");
    const other = await tab("/pages", "All pages");
    await until(() => expect(linksIn(group(other.el, "Starred"))).toEqual(["Deploy to production"]));
    button(el, "Star this page").click();
    await until(() => expect(kept()?.starred).toEqual([]));
    await until(() => expect(group(el, "Starred")).toBeUndefined());
  });

  it("keeps ids and versions only: no title, path or text of any page", async () => {
    const { el } = await tab(`/p/${DEPLOY}`, "Deploy to production");
    (await until(() => button(el, "Star this page"))).click();
    button(el, "Watch").click();
    await go(el, `/p/${KEYS}`, "Rotate the signing keys");
    await until(() => expect(kept()?.recent).toEqual([KEYS, DEPLOY]));
    const { starred, watched } = kept()!;
    expect([starred, watched]).toEqual([[DEPLOY], [[DEPLOY, expect.stringMatching(/^[0-9a-f]{40,64}$/)]]]);
    // Everything there: one entry, whose words are its fields, ids and versions.
    const everything = Array.from({ length: browser.length }, (_, i) => `${browser.key(i)} ${browser.getItem(browser.key(i)!)}`).join("\n");
    expect(browser.length).toBe(1);
    expect(everything).not.toContain(token);
    for (const p of all) for (const text of [p.title, p.path]) expect(everything, text).not.toContain(text);
    expect(everything.replace(/^\S+ /, "").match(/[A-Za-z0-9-]+/g)!.filter((w) => ![KEYS, DEPLOY, "v", "1", "recent", "starred", "watched", "seen"].includes(w) && !/^[0-9a-f]{40,64}$/.test(w))).toEqual([]);
  });

  it("says nothing of a kept page the person can't see, exactly as of one that was never there", async () => {
    const shown = async (id: string) => {
      keep({ recent: [id, DEPLOY], starred: [id], watched: [[id, "a".repeat(40)]] });
      const { el, titles, quiet } = await tab("/", "Pick up where you left off");
      await until(() => expect(linksIn(group(el, "Recently viewed"))).toEqual(["Deploy to production"]));
      await until(() => expect(titles()).toHaveLength(4)); // starred, recent, pick up, watched
      await quiet(); // the rest of the overview too: the two are compared whole
      return el.innerHTML.replaceAll(/\bdw-[a-z]+-\d+\b/g, "");
    };
    const hidden = await shown(LEDGER.id);
    expect(hidden).toBe(await shown("svc-never-there"));
    for (const needle of [LEDGER.id, LEDGER.title, "Starred", "Changed since", "nother page"]) expect(hidden, needle).not.toContain(needle);
  });

  it("shows nothing for lists it can't keep: no buttons that do nothing, where the token isn't kept either", async () => {
    keep({ recent: [DEPLOY], starred: [DEPLOY] });
    const { el, titles } = await tab(`/p/${DEPLOY}`, "Deploy to production", place({ connected: () => false }));
    await until(() => expect(el.querySelector(".dw-page-tools")).not.toBeNull());
    expect(el.querySelector(".dw-star, .dw-watch, .dw-side-group")).toBeNull();
    expect(titles()).toEqual([]);
  });

  it("goes on when storage throws at every turn", async () => {
    const blocked = () => {
      throw new DOMException("denied", "SecurityError");
    };
    const { el } = await tab(`/p/${DEPLOY}`, "Deploy to production", place({ storage: { getItem: blocked, setItem: blocked } }));
    (await until(() => button(el, "Star this page"))).click();
    await new Promise((r) => setTimeout(r, 50));
    expect(button(el, "Star this page").getAttribute("aria-pressed")).toBe("false");
    expect(el.querySelector(".dw-prose")).not.toBeNull();
  });

  it("asks for no titles on the edit and capture screens, which have no sidebar", async () => {
    keep({ recent: [KEYS, DEPLOY], starred: [KEYS], watched: [[KEYS, ""]] });
    for (const [path, text] of [[`/p/${DEPLOY}/edit`, "Edit “Deploy to production”"], ["/capture?dir=runbooks&type=runbook", "Capture a page"]] as const) {
      const { el, titles } = await tab(path, text);
      await until(() => expect(el.querySelector("input[name=reason], input, textarea")).not.toBeNull());
      await new Promise((r) => setTimeout(r, 200));
      expect(titles(), path).toEqual([]);
      expect(el.querySelector(".dw-sidebar, .dw-side-group"), path).toBeNull();
    }
  });
});

describe("the lists drawn unasked leave the page editable", () => {
  it("counts a starred security page instead of showing it; showing it is what stops the edit", async () => {
    keep({ recent: [KEYS, "svc-payments"], starred: [KEYS, "adr-0001"], watched: [[KEYS, ""]] });
    const { el, client } = await tab(`/p/${DEPLOY}`, "Deploy to production");
    await until(() => expect(linksIn(group(el, "Starred"))).toEqual(["ADR-0001: Postgres as the primary store"]));
    await until(() => expect(linksIn(group(el, "Recently viewed"))).toEqual(["Payments API"]));
    await go(el, "/", "Knowledge overview");
    await until(() => expect(el.textContent).toContain("Another page you watch isn't listed. Only some teams can see it, or a page it names."));
    await go(el, `/p/${DEPLOY}`, "Deploy to production");
    expect(el.innerHTML).not.toContain("Rotate the signing keys");
    await expect(client.call("propose_edit", EDIT)).resolves.toMatchObject({ applied: true });
    button(group(el, "Starred")!, "Show 1 more").click();
    await until(() => expect(linksIn(group(el, "Starred"))).toEqual(["ADR-0001: Postgres as the primary store", "Rotate the signing keys"]));
    await expect(client.call("propose_edit", { ...EDIT, edits: [{ old: "31 minutes", new: "30 minutes" }] })).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("restricted to @acme/security") });
  });

  it("shows the rest of the list asked about only: a page starred since, in another tab, isn't shown unasked", async () => {
    keep({ starred: [KEYS] });
    const { el, titles } = await tab(`/p/${DEPLOY}`, "Deploy to production");
    (await until(() => button(group(el, "Starred")!, "Show 1 more"))).click();
    await until(() => expect(linksIn(group(el, "Starred"))).toEqual(["Rotate the signing keys"]));
    const asked = titles().length;
    const dbId = all.find((p) => p.path === "knowledge/security/rotate-db-credentials.md")!.id;
    keep({ starred: [dbId, KEYS] });
    dispatchEvent(new StorageEvent("storage", { key: null }));
    await until(() => expect(titles().length).toBeGreaterThan(asked));
    expect(titles().slice(asked).map((a) => a.with_acl)).toEqual(titles().slice(asked).map(() => "internal"));
    await until(() => expect(button(group(el, "Starred")!, "Show 2 more")).toBeDefined());
    expect(linksIn(group(el, "Starred"))).toEqual([]);
  });

  it("asks again before showing the rest, once the person has been elsewhere: another audience's page, or an emptied filter", async () => {
    keep({ starred: [KEYS, "adr-0001"] });
    const { el, titles } = await tab(`/p/${DEPLOY}`, "Deploy to production");
    const more = () => until(() => button(group(el, "Starred")!, "Show 1 more"));
    (await more()).click();
    await until(() => expect(linksIn(group(el, "Starred"))).toContain("Rotate the signing keys"));
    // Another internal page asks the same question: still answered in full.
    await go(el, "/p/rb-hotfix", "Cut a hotfix");
    await new Promise((r) => setTimeout(r, 200));
    expect(linksIn(group(el, "Starred"))).toContain("Rotate the signing keys");
    await go(el, `/p/${KEYS}`, "Rotate the signing keys");
    await until(() => expect(titles().at(-1)).toMatchObject({ with_acl: "security" }));
    const asked = titles().length;
    await go(el, `/p/${DEPLOY}`, "Deploy to production");
    await more();
    expect(titles().slice(asked).filter((a) => a.with_acl !== "internal")).toEqual([]);
    const box = el.querySelector<HTMLInputElement>(".dw-tree-filter")!;
    const type = (q: string) => ((box.value = q), box.dispatchEvent(new Event("input", { bubbles: true })));
    const look = () => until(() => [...el.querySelectorAll<HTMLButtonElement>(".dw-sidebar button")].find((b) => /^Look through/.test(b.textContent!)) ?? Promise.reject(new Error("no button")));
    type("rotate");
    (await look()).click();
    await until(() => expect(linksIn(el.querySelector(".dw-sidebar"))).toContain("Rotate the signing keys"));
    type("");
    await until(() => expect(group(el, "Starred")).toBeDefined());
    type("rotate");
    await look();
    expect(titles().at(-1)).toMatchObject({ with_acl: "internal" });
  });

  it("lists the page's own audience beside it, as the tree does", async () => {
    keep({ starred: [KEYS, "adr-0001"] });
    const { el } = await tab(`/p/${KEYS}`, "Rotate the signing keys");
    await until(() => expect(linksIn(group(el, "Starred"))).toEqual(["ADR-0001: Postgres as the primary store", "Rotate the signing keys"]));
  });
});

describe("watching a page", () => {
  const FILE = () => join(root, "knowledge/runbooks/rollback-deploy.md");

  it("lists it on the overview once it isn't the version last opened here, until it's opened again", async () => {
    const { el } = await tab("/p/rb-rollback-deploy", "Roll back a deploy");
    (await until(() => button(el, "Watch"))).click();
    await until(() => expect(button(el, "Watching")).toBeDefined());
    await go(el, "/", "Knowledge overview");
    await until(() => expect(el.querySelector(".dw-watched")?.textContent).toContain("None of the pages you watch has changed."));
    writeFileSync(FILE(), `${readFileSync(FILE(), "utf8")}\nOne more line.\n`);
    // Another tab, or this one after a reload.
    const later = await tab("/", "Changed since you last opened them");
    await until(() => expect(linksIn(later.el.querySelector(".dw-watched"))).toEqual(["Roll back a deploy"]));
    await go(later.el, "/p/rb-rollback-deploy", "Roll back a deploy");
    await until(() => expect(later.el.querySelector(".dw-prose")?.textContent).toContain("One more line."));
    await go(later.el, "/", "Knowledge overview");
    await until(() => expect(later.el.querySelector(".dw-watched")?.textContent).toContain("None of the pages you watch has changed."));
    await go(later.el, "/p/rb-rollback-deploy", "Roll back a deploy");
    (await until(() => button(later.el, "Watching"))).click();
    await until(() => expect(kept()?.watched).toEqual([]));
  });
});

describe("the tree's filter", () => {
  const box = (el: HTMLElement) => el.querySelector<HTMLInputElement>(".dw-tree-filter")!;
  const type = (el: HTMLElement, q: string) => {
    box(el).value = q;
    box(el).dispatchEvent(new Event("input", { bubbles: true }));
  };
  const press = (key: string, over: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...over });
    (document.activeElement ?? document.body).dispatchEvent(e);
    return e;
  };
  const found = (el: HTMLElement) => linksIn(el.querySelector(".dw-sidebar"));

  it("narrows to the titles that match, under their folders, and Escape brings the tree back", async () => {
    keep({ starred: ["svc-payments"] });
    const { el, titles } = await tab("/pages", "All pages");
    await until(() => expect(group(el, "Starred")).toBeDefined());
    const before = titles().length;
    box(el).focus();
    type(el, "deploy");
    await until(() => expect(found(el)).toEqual(["ADR-0002: Argo Rollouts for deploys", "Deploy to production", "Deploy with Jenkins (legacy)", "Roll back a deploy"]));
    expect([...el.querySelectorAll(".dw-tree-where")].map((p) => p.textContent)).toEqual(["decisions", "runbooks"]);
    expect(el.querySelector(".dw-sidebar [role=status]")?.textContent).toBe("4 pages");
    expect([...el.querySelectorAll(".dw-sidebar mark")].map((m) => m.textContent)).toEqual(["deploy", "Deploy", "Deploy", "deploy"]);
    expect(group(el, "Starred")).toBeUndefined();
    type(el, "payments");
    await until(() => expect([...el.querySelectorAll(".dw-tree-where")].map((p) => p.textContent)).toContain("services / payments"));
    // Asked once for all of it, within what the tree would show; the ledger isn't there to find.
    expect(titles().slice(before)).toEqual([{ with_acl: "internal" }]);
    type(el, "ledger");
    await until(() => expect(el.querySelector(".dw-sidebar [role=status]")?.textContent).toBe("No title matches"));
    expect(press("Escape").defaultPrevented).toBe(true);
    await until(() => expect(group(el, "Starred")).toBeDefined());
    expect([box(el).value, document.activeElement]).toEqual(["", box(el)]);
  });

  it("opens the best match on Enter, and moves among the matches with the arrows", async () => {
    const { el } = await tab("/pages", "All pages");
    box(el).focus();
    type(el, "deploy");
    await until(() => expect(found(el)).toHaveLength(4));
    expect(el.querySelector(".dw-tree-best")?.textContent).toBe("Deploy to production");
    press("ArrowDown");
    expect(document.activeElement?.textContent).toBe("ADR-0002: Argo Rollouts for deploys");
    press("ArrowDown");
    expect(document.activeElement?.textContent).toBe("Deploy to production");
    press("ArrowDown");
    expect(document.activeElement?.textContent).toBe("Deploy with Jenkins (legacy)");
    for (let i = 0; i < 3; i++) press("ArrowUp");
    expect(document.activeElement).toBe(box(el));
    press("ArrowUp"); // round to the last
    expect(document.activeElement?.textContent).toBe("Roll back a deploy");
    press("Escape");
    expect(document.activeElement).toBe(box(el));
    type(el, "roll back");
    await until(() => expect(found(el)).toEqual(["Roll back a deploy"]));
    // An input method's Enter takes its own suggestion, and opens nothing.
    expect(press("Enter", { isComposing: true } as KeyboardEventInit).defaultPrevented).toBe(false);
    press("Enter");
    await until(() => expect(el.querySelector("h1")?.textContent).toBe("Roll back a deploy"));
    expect(location.pathname).toBe("/p/rb-rollback-deploy");
  });

  it("leaves the page editable, and looks through other audiences' titles only on a click", async () => {
    const { el, client } = await tab("/p/rb-hotfix", "hotfix");
    box(el).focus();
    type(el, "rotate");
    await until(() => expect(el.querySelector(".dw-sidebar [role=status]")?.textContent).toMatch(/page|No title/));
    expect(el.querySelector(".dw-sidebar")!.textContent).not.toContain("Rotate the signing keys");
    await expect(client.call("propose_edit", { id: "rb-hotfix", edits: [{ old: "one approval from the owning team is enough", new: "one approval from the owning team is needed" }], reason: "a check" })).resolves.toMatchObject({ applied: true });
    const more = [...el.querySelectorAll<HTMLButtonElement>(".dw-sidebar button")].find((b) => /^Look through \d+ more$/.test(b.textContent!))!;
    more.click();
    await until(() => expect(found(el)).toContain("Rotate the signing keys"));
    expect(el.querySelector(".dw-sidebar")!.textContent).not.toContain("Look through");
  });
});

describe("New page here", () => {
  it("opens Capture with the folder and its type filled in, from the tree and from the page's own folder", async () => {
    const { el } = await tab(`/p/${DEPLOY}`, "Deploy to production");
    await until(() => expect(el.querySelector(".dw-tree-new")).not.toBeNull());
    const plus = Object.fromEntries([...el.querySelectorAll<HTMLAnchorElement>(".dw-tree-new")].map((a) => [a.getAttribute("aria-label"), a.getAttribute("href")]));
    expect(plus).toMatchObject({ "New page in runbooks": "/capture?dir=runbooks&type=runbook", "New page in services": "/capture?type=service" });
    expect(Object.keys(plus).filter((k) => /decisions|in \.$/.test(k))).toEqual([]);
    const here = [...el.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent === "New page here")!;
    here.click();
    await until(() => expect(el.querySelector("h1")?.textContent).toBe("Capture a page"));
    expect(location.pathname + location.search).toBe("/capture?dir=runbooks&type=runbook");
    const dir = await until(() => el.querySelector<HTMLInputElement>("input[placeholder=runbooks]")!);
    expect([dir.value, dir.disabled, el.querySelector("select")!.value]).toEqual(["runbooks", false, "runbook"]);
    // Another place, from another page's link: a fresh form for it.
    await go(el, "/pages", "All pages");
    await go(el, "/capture?dir=onboarding&type=guide", "Capture a page");
    await until(() => expect([el.querySelector<HTMLInputElement>("input[placeholder=runbooks]")!.value, el.querySelector("select")!.value]).toEqual(["onboarding", "guide"]));
    // A folder in the root with the root's own name, as this app's link says it: given in full, or it would be the root.
    await go(el, "/pages", "All pages");
    await go(el, "/capture?dir=knowledge", "Capture a page");
    await until(() => expect(el.querySelector<HTMLInputElement>("input[placeholder=runbooks]")!.value).toBe("knowledge/knowledge"));
    await go(el, "/pages", "All pages");
    await go(el, "/capture?dir=..%2F..&type=adr", "Capture a page");
    await until(() => expect([el.querySelector<HTMLInputElement>("input[placeholder=runbooks]")!.value, el.querySelector("select")!.value]).toEqual(["", "runbook"]));
  });

  it("keeps what's being written when Capture is opened again from the form itself", async () => {
    const { el } = await tab("/capture?dir=runbooks&type=runbook", "Capture a page");
    await until(() => expect(el.querySelector("header")?.textContent).toContain("(local)"));
    const title = () => el.querySelector<HTMLInputElement>("input[maxlength='200']")!;
    title().value = "Drain a node";
    title().dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60)); // drawn, and not yet written to storage
    [...el.querySelectorAll<HTMLAnchorElement>(".dw-nav a")].find((a) => a.textContent === "Capture")!.click();
    await until(() => expect(location.search).toBe(""));
    await new Promise((r) => setTimeout(r, 600)); // past the draft's own delay
    expect([title().value, el.querySelector<HTMLInputElement>("input[placeholder=runbooks]")!.value]).toEqual(["Drain a node", "runbooks"]);
    expect(Object.values({ ...sessionStorage }).join("\n")).toContain('"title":"Drain a node"');
  });

  it("isn't the person's writing: a form it only filled in keeps no draft, and doesn't pass the folder to one restored", async () => {
    const drafts = () => Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)!).filter((k) => k.includes("draft"));
    const dir = () => el.querySelector<HTMLInputElement>("input[placeholder=runbooks]")!.value;
    const { el } = await tab("/capture?dir=runbooks&type=runbook", "Capture a page");
    await until(() => expect(el.querySelector("header")?.textContent).toContain("(local)")); // the app has its answers
    // Nor once Capture is opened again from the form, whose address then names no folder.
    [...el.querySelectorAll<HTMLAnchorElement>(".dw-nav a")].find((a) => a.textContent === "Capture")!.click();
    await until(() => expect(location.search).toBe(""));
    await new Promise((r) => setTimeout(r, 600)); // past the draft's own delay
    expect(drafts()).toEqual([]);
    await go(el, "/pages", "All pages");
    await new Promise((r) => setTimeout(r, 100));
    expect(drafts()).toEqual([]);
    // Written with no folder, then met by a link that fills one in: restored, it has none again.
    await go(el, "/capture", "Capture a page");
    const title = el.querySelector<HTMLInputElement>("input[maxlength='200']")!;
    title.value = "Drain a node";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => expect(drafts()).toHaveLength(1));
    await go(el, "/pages", "All pages");
    await go(el, "/capture?dir=onboarding&type=guide", "Capture a page");
    const restore = await until(() => button(el, "Restore it"));
    expect(dir()).toBe("onboarding");
    restore.click();
    await until(() => expect(el.querySelector<HTMLInputElement>("input[maxlength='200']")!.value).toBe("Drain a node"));
    expect(dir()).toBe("");
  });
});
