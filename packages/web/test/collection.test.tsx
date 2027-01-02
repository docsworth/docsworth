import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocsworthClient, DocsworthError } from "@docsworth/ui";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { acmeWithIncidents, INCIDENTS } from "../../../test/collections-fixture.js";
import { page } from "../../../test/helpers.js";
import { App } from "../src/app.js";
import { leave } from "./leave.js";

// A collection in the app, against the real `docsworth serve` CLI on a copy of examples/acme with incidents: the folder as
// a board and a table, what's in the address and what isn't, a page's fields, and setting them. The person is Sam, on
// devex and security, by their own local.yaml.

let origin = "";
let token = "";
let root = "";
beforeAll(async () => {
  const acme = acmeWithIncidents({ collections: [INCIDENTS, { folder: "security", fields: { rotated: { type: "date" } } }] });
  root = acme.root;
  const home = mkdtempSync(join(tmpdir(), "docsworth-web-collection-"));
  mkdirSync(join(home, "config", "docsworth"), { recursive: true });
  writeFileSync(join(home, "config", "docsworth", "local.yaml"), `name: Sam\nrepos:\n  - path: ${root}\n    teams: [devex, security]\n`);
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

/** Once the server's answers have page `id`, or no longer have it: it sees a file come and go in its own time, and a view that's open doesn't ask again. */
async function serves(id: string, there: boolean) {
  const client = new DocsworthClient({ url: origin, token });
  await until(async () => expect((await client.call<{ pages: { id: string }[] }>("ui_folder", { path: "incidents", view: "view--table" })).pages.some((p) => p.id === id)).toBe(there));
  await client.close();
}

async function tab(path: string, text: string | RegExp) {
  const client = new DocsworthClient({ url: origin, token });
  const calls: [string, Record<string, unknown>][] = [];
  const call = client.call.bind(client);
  client.call = (async (tool: string, args: Record<string, unknown> = {}) => (calls.push([tool, args]), call(tool, args))) as typeof client.call;
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);
  const el = document.createElement("div");
  document.body.appendChild(el);
  containers.push(el);
  render(<App client={client} />, el);
  await until(() => expect(el.querySelector("main")?.textContent).toMatch(text)); // not the tree, which lists a folder's pages too
  return { el, client, asked: (tool: string) => calls.filter(([t]) => t === tool).map(([, a]) => a) };
}
const texts = (el: Element, selector: string) => [...el.querySelectorAll(selector)].map((x) => x.textContent!.replace(/\s+/g, " ").trim());
const labelled = <T extends HTMLElement = HTMLSelectElement>(el: Element, label: string) => [...el.querySelectorAll("label")].find((l) => l.textContent!.startsWith(label))!.querySelector<T>("select, input, textarea")!;
const choose = (select: HTMLSelectElement, words: string) =>
  void act(() => {
    select.value = [...select.options].find((o) => o.textContent === words)!.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
const press = (el: Element, words: string) => void act(() => [...el.querySelectorAll<HTMLElement>("main button, main a")].find((b) => b.textContent!.trim() === words)!.click());
const here = () => location.hash;
/** What the client was told trying to edit a page for everyone: null when it could. */
const refused = (client: DocsworthClient) => client.call("propose_edit", { id: "rb-deploy-prod", edits: [{ old: "no such text", new: "x" }], reason: "r" }).then(() => null, (e: DocsworthError) => e.message);

describe("a collection's folder", () => {
  it("opens as the board its config says, a card for each page, each opening it", async () => {
    const { el } = await tab("/folder?path=incidents", "The payout queue stuck");
    expect(texts(el, ".dw-board h3")).toEqual(["sev1 2", "sev2 0", "sev3 1", "Not set 2"]);
    expect([...el.querySelectorAll(".dw-board section")].map((s) => texts(s, "li > a"))).toEqual([["The payout queue stuck", "The database failed over"], [], ["Slow logins"], ["An odd one", "Not written up yet"]]);
    expect(texts(el, ".dw-board section:last-child li:first-child dd")).toEqual(["sev9 not an option", "last week not a date", "payments not a list", "an hour not a number", "maybe not true or false", "a, b not one line of text"]);
    // The index page's own text is above it, as in any folder.
    // The page it opens with is a call of its own.
    await until(() => expect(el.textContent).toContain("What went wrong, and when."));
    press(el, "The payout queue stuck");
    await until(() => expect(location.pathname).toBe("/p/in-queue-stuck"));
    await until(() => expect(texts(el, ".dw-page-fields div")).toEqual(["Severitysev1", "Started2026-10-12", "Servicespaymentsledger", "Minutes95", "ReviewedYes", "CauseA poison message"]));
  });

  it("shows another view by its address, which holds only what the config declares", async () => {
    const { el, asked } = await tab("/folder?path=incidents", "The payout queue stuck");
    choose(labelled(el, "Show as"), "Table");
    await until(() => expect(texts(el, "tbody th")).toEqual(["The payout queue stuck", "Slow logins", "The database failed over", "An odd one", "Not written up yet draft"]));
    expect(here()).toBe("#view--table");
    expect(texts(el, "thead th")).toEqual(["Page", "Severity", "Started", "Services", "Minutes", "Reviewed", "Cause", "Owner", "Verified"]);
    expect(texts(el, "thead th[aria-sort]")).toEqual(["Started"]);
    press(el, "Minutes");
    await until(() => expect(texts(el, "tbody th").slice(0, 2)).toEqual(["The database failed over", "Slow logins"]));
    expect(here()).toBe("#view--table--up-minutes");
    choose(labelled(el, "Only where"), "sev1");
    await until(() => expect(texts(el, "tbody th")).toEqual(["The database failed over", "The payout queue stuck"]));
    expect(here()).toBe("#view--table--up-minutes--is-severity--sev1");
    // A list's value is words of a page: kept by the view, sent beside it, and never in the address.
    choose(labelled(el, "Only where"), "ledger");
    await until(() => expect(texts(el, "tbody th")).toEqual(["The payout queue stuck"]));
    expect(here()).toBe("#view--table--up-minutes--is-severity--sev1");
    expect(asked("ui_folder").at(-1)).toEqual({ path: "incidents", view: "view--table--up-minutes--is-severity--sev1", where: { services: "ledger" } });
    expect(texts(el, ".dw-only-where button")).toEqual(["Severity: sev1 ×", "Services: ledger ×"]);
    press(el, "Services: ledger ×");
    press(el, "Severity: sev1 ×");
    await until(() => expect(texts(el, "tbody th")).toHaveLength(5));
    expect(here()).toBe("#view--table--up-minutes");
  });

  it("takes a value that's typed, of a field with more than the list offers", async () => {
    const long = `Ran out of ${"connections, ".repeat(9)}and stopped`;
    const file = join(root, "knowledge/incidents/long.md");
    writeFileSync(file, page({ id: "in-long", title: "A long one", owner_team: "devex", fields: { cause: long } }));
    try {
      await serves("in-long", true);
      const { el, asked } = await tab("/folder?path=incidents#view--table", "A long one");
      choose(labelled(el, "Only where"), "Another…");
      const typed = labelled<HTMLInputElement>(el, "Cause is");
      expect(document.activeElement).toBe(typed);
      typed.value = ` ${long} `;
      press(el, "Show");
      await until(() => expect(texts(el, "tbody th")).toEqual(["A long one"]));
      // Words of a page: sent beside the view, and never in the address.
      expect(asked("ui_folder").at(-1)).toEqual({ path: "incidents", view: "view--table", where: { cause: long } });
      expect(here()).toBe("#view--table");
      expect(el.querySelector(".dw-typed")).toBeNull();
      choose(labelled(el, "Only where"), "Another…");
      press(el, "Cancel");
      expect(el.querySelector(".dw-typed")).toBeNull();
    } finally {
      rmSync(file);
      await serves("in-long", false);
    }
  });

  it("keeps a first change where a second is made before its answer comes", async () => {
    const { el, asked } = await tab("/folder?path=incidents#view--table", "The payout queue stuck");
    await until(() => expect(texts(el, "tbody th")).toHaveLength(5));
    choose(labelled(el, "Sort by"), "Minutes");
    choose(labelled(el, "Only where"), "sev1");
    choose(labelled(el, "Only where"), "payments");
    await until(() => expect(asked("ui_folder").at(-1)).toEqual({ path: "incidents", view: "view--table--up-minutes--is-severity--sev1", where: { services: "payments" } }));
    await until(() => expect(texts(el, "tbody th")).toEqual(["The payout queue stuck"]));
    expect(here()).toBe("#view--table--up-minutes--is-severity--sev1");
    // Once each: the address and the list ask for one view, not two.
    expect(asked("ui_folder").map((a) => [a.view, a.where])).toEqual([["view--table", undefined], ["view--table--up-minutes", undefined], ["view--table--up-minutes--is-severity--sev1", undefined], ["view--table--up-minutes--is-severity--sev1", { services: "payments" }]]);
  });

  it("opens at a view that's shared, and at the collection's own where the address says what it hasn't", async () => {
    const { el } = await tab("/folder?path=incidents#view--table--is-reviewed--true", "The payout queue stuck");
    await until(() => expect(texts(el, "tbody th")).toEqual(["The payout queue stuck"]));
    expect(texts(el, ".dw-only-where button")).toEqual(["Reviewed: Yes ×"]);
    leave(...containers.splice(0));
    const stale = await tab("/folder?path=incidents#view--is-colour--red", "The payout queue stuck");
    expect(texts(stale.el, ".dw-board h3")).toHaveLength(4);
  });

  it("counts a team's pages, which show on a click, and mark the tab then alone", async () => {
    const { el, client } = await tab("/folder?path=incidents", "Another page or folder is here");
    expect(el.textContent).not.toContain("A leaked key");
    expect(await refused(client)).not.toContain("restricted to");
    press(el, "Show it");
    await until(() => expect(texts(el, ".dw-board section:nth-child(2) li > a")).toEqual(["A leaked key"]));
    expect(await refused(client)).toContain("restricted to @acme/security");
  });

  it("is a folder like any other where the config names none", async () => {
    const { el } = await tab("/folder?path=runbooks", "Deploy to production");
    expect(el.querySelector(".dw-board, .dw-collection, .dw-collection-tools, .dw-page-fields")).toBeNull();
    expect(el.querySelector(".dw-folder-pages li")).not.toBeNull();
  });
});

describe("setting a page's fields", () => {
  it("changes those values alone in its file, and the page shows them", async () => {
    const file = join(root, "knowledge/incidents/slow-login.md");
    const before = readFileSync(file, "utf8");
    const { el } = await tab("/p/in-slow-login/edit", "Edit “Slow logins”");
    press(el, "Details");
    choose(labelled(el, "Severity"), "sev2");
    const services = labelled<HTMLTextAreaElement>(el, "Services");
    void act(() => {
      services.value = "web\nlogin, new";
      services.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await until(() => expect(el.textContent).toContain("Ready to save."));
    press(el, "Save");
    await until(() => expect(location.pathname).toBe("/p/in-slow-login"));
    expect(readFileSync(file, "utf8")).toBe(before.replace("status: canonical", "status: draft").replace("severity: sev3", "severity: sev2").replace(/services:\n(\s+- web\n)/, 'services: [web, "login, new"]\n'));
    await until(() => expect(texts(el, ".dw-page-fields dd").slice(0, 3)).toEqual(["sev2", "2026-09-02", "weblogin, new"]));
  });

  it("a new page there is asked for them, a team's own collection once the page is for that team", async () => {
    const { el, asked } = await tab("/capture?dir=incidents&type=guide", "Fields");
    choose(labelled(el, "Severity"), "sev3");
    const fill = (label: string, value: string) =>
      void act(() => {
        const input = labelled<HTMLInputElement>(el, label);
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    fill("Title", "The cache emptied");
    choose(labelled(el, "Owning team"), "devex");
    expect(labelled(el, "Severity").value).toBe("sev3");
    fill("Directory", "security");
    expect(el.textContent).not.toContain("Rotated");
    expect(asked("ui_capabilities")).toEqual([{}]);
    fill("Audience", "security");
    await until(() => expect(el.textContent).toContain("Rotated"));
    expect(asked("ui_capabilities").at(-1)).toEqual({ with_acl: "security" });
  });
});
