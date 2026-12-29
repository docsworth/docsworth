import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EditorView } from "@codemirror/view";
import { DocsworthClient, type DocsworthError, forgetPersonal, type PersonalPlace } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyAcme, page } from "../../../test/helpers.js";
import { App } from "../src/app.js";
import { leave } from "./leave.js";

// Reading and finding, in the whole app against the real `docsworth serve` CLI on a copy of examples/acme: links
// that lead to no page the reader can see, working through a runbook, a long table, and an empty search. The person
// is Luke, on platform and payments by their own local.yaml: they see the ledger, and not the security pages.

const VAULT = "../security/rotate-db-credentials.md";
const HOSTS = Array.from({ length: 24 }, (_, i) => `| host-${i + 1} | ${8000 + i} | ${i % 2 ? "eu" : "us"} |`).join("\n");

let origin = "";
let token = "";
let root = "";
const write = (path: string, text: string) => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};

beforeAll(async () => {
  const acme = copyAcme();
  root = acme.root;
  write("knowledge/handbook/both.md", page({ id: "hb-both", title: "Two links" }, `# Two links\n\n## Before you start\n\nRead [the old guide](./deploy-old-guide.md) and [the vault](${VAULT}).\n`));
  write("knowledge/handbook/ledger.md", page({ id: "hb-ledger", title: "Ledger notes", acl: "payments" }, "Read [the old notes](./old-notes.md).\n"));
  write("knowledge/runbooks/drain.md", page({ id: "rb-drain", title: "Drain a host", type: "runbook" }, `# Drain a host\n\n1. Tell the channel\n2. Drain it\n3. Check the table\n\n| Host | Port | Region |\n| --- | --- | --- |\n${HOSTS}\n`));
  write("knowledge/handbook/steps.md", page({ id: "hb-steps", title: "Set up" }, "# Set up\n\n1. One\n2. Two\n"));
  write("knowledge/handbook/later.md", page({ id: "hb-later", title: "Later", status: "draft" }, "# Later\n\nThe quokka plan.\n"));
  const owners = join(root, "CODEOWNERS");
  writeFileSync(owners, `${readFileSync(owners, "utf8")}\n/knowledge/handbook/ @acme/platform\n`);
  const home = mkdtempSync(join(tmpdir(), "docsworth-web-reading-"));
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
  localStorage.clear();
  sessionStorage.clear();
});

/** Longer than vitest's second: a slow machine takes that long for a view and its lists. */
const until = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 8000 });
const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);

/** The app at `path` in a session of its own, in a browser that remembers, with the calls it made. */
async function tab(path: string, text: string | RegExp) {
  const client = new DocsworthClient({ url: origin, token });
  const calls: [string, Record<string, unknown>][] = [];
  const call = client.call.bind(client);
  client.call = (async (tool: string, args: Record<string, unknown> = {}) => {
    calls.push([tool, args]);
    return call(tool, args);
  }) as typeof client.call;
  setURL(path);
  const el = document.createElement("div");
  document.body.appendChild(el);
  containers.push(el);
  const personal: PersonalPlace = { storage: localStorage, token, connected: () => true };
  render(<App client={client} personal={personal} />, el);
  await until(() => expect(el.textContent).toMatch(text));
  return { el, client, asked: (tool: string) => calls.filter(([t]) => t === tool).map(([, a]) => a) };
}
const button = (el: Element, name: string) => {
  const b = [...el.querySelectorAll("button")].find((x) => x.textContent?.trim() === name);
  if (!b) throw new Error(`no button "${name}" in: ${el.textContent}`);
  return b;
};
const rows = (el: Element | null | undefined, selector: string) => [...(el?.querySelectorAll(selector) ?? [])].map((x) => x.textContent!.replace(/\s+/g, " ").trim());
/** What the client was told trying to edit an internal page: a refusal for what this tab has read, or for the edit. */
const refused = (client: DocsworthClient) => client.call("propose_edit", { id: "rb-deploy-prod", edits: [{ old: "no such text", new: "x" }], reason: "a check of what this tab has read" }).then(() => null, (e: DocsworthError) => e.message);
/** Puts `text` in the editor in place of what's there, as typed. */
const typeIn = async (el: Element, text: string) => {
  const view = await until(() => {
    const cm = el.querySelector(".dw-editor-host")?.shadowRoot?.querySelector<HTMLElement>(".cm-editor");
    const found = cm && EditorView.findFromDOM(cm);
    expect(found).toBeTruthy();
    return found!;
  });
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
};
/** A field of a form, by its label's first words. */
const labelled = (el: Element, label: string) => [...el.querySelectorAll("label")].find((l) => l.querySelector("span")?.textContent?.startsWith(label))?.querySelector("input");

describe("links that lead to no page the reader can see", () => {
  const list = (el: Element) => el.querySelector('section[aria-labelledby="dw-dead-links"]');

  it("are listed for a page's owners, a missing one as a hidden one, and mark nothing until more is asked for", async () => {
    const { el, client, asked } = await tab("/", "Links that lead to no page you can see");
    await until(() => expect(rows(list(el), ".dw-task-pages > li > a")).toContain("Two links"));
    const mine = [...list(el)!.querySelectorAll(".dw-task-pages > li")].find((li) => li.textContent!.includes("Two links"))!;
    expect(rows(mine, ".dw-task-text")).toEqual(["Before you start Read [restricted page] and\u2026", "\u2026and [restricted page]."]);
    expect([...mine.querySelectorAll(".dw-task-text")].map((a) => a.getAttribute("href"))).toEqual(["/p/hb-both#before-you-start", "/p/hb-both#before-you-start"]);
    expect(el.innerHTML).not.toMatch(/deploy-old-guide|rotate-db-credentials|old-notes/);
    expect(await refused(client)).not.toContain("restricted to");
    button(list(el)!, "Show it").click();
    await until(() => expect(rows(list(el), ".dw-task-pages > li > a")).toContain("Ledger notes"));
    expect(asked("ui_dead_links")).toEqual([{ limit: 10 }, { limit: 10, all: true }]);
    expect(await refused(client)).toContain("restricted to @acme/payments");
  });

  it("are told to whoever is editing, by the text and as they type, in the same words for both", async () => {
    const { el, client, asked } = await tab("/p/hb-both/edit", "Edit \u201cTwo links\u201d");
    await until(() => expect(rows(el, ".dw-link-check p")).toEqual(["2 links here read [restricted page]: they lead to no page you can see, for another team or not there at all. Such a line is changed in the file itself: docsworth lint names the links to nothing."]));
    await typeIn(el, `See [old](./deploy-old-guide.md), [vault](${VAULT}), [on call](../onboarding/on-call.md) and [ledger](../services/ledger/index.md).\n`);
    await until(() =>
      expect(rows(el, ".dw-link-check p")).toEqual([
        `\u201cold\u201d (./deploy-old-guide.md) and \u201cvault\u201d (${VAULT}) lead to no page you can see.`,
        "One link leads to a page not everyone who reads this one can see. They'll see [restricted page] there.",
      ]),
    );
    expect(asked("ui_link_check")).toEqual([{ paths: ["knowledge/handbook/deploy-old-guide.md", "knowledge/onboarding/on-call.md", "knowledge/security/rotate-db-credentials.md", "knowledge/services/ledger/index.md"], with_acl: "internal" }]);
    // Asking marked nothing: the page can still be saved here.
    expect(await refused(client)).not.toContain("restricted to");
  });

  it("are told in Capture too, asked as for everyone's page whatever audience the form has", async () => {
    const { el, client, asked } = await tab("/capture", "Capture a page");
    await typeIn(el, "See [old](./deploy-old-guide.md) and [ledger](../services/ledger/index.md).\n");
    await until(() => expect(rows(el, ".dw-link-check p")[0]).toBe("\u201cold\u201d (./deploy-old-guide.md) leads to no page you can see."));
    for (const args of asked("ui_link_check")) expect(Object.keys(args)).toEqual(["paths"]);
    expect(await refused(client)).not.toContain("restricted to");
  });
});

describe("working through a runbook", () => {
  const boxes = (el: Element) => [...el.querySelectorAll<HTMLElement>(".dw-step")];
  const ticked = (el: Element) => boxes(el).map((b) => b.getAttribute("aria-checked"));

  it("ticks its steps in this browser alone, across visits, and asks the server for nothing", async () => {
    const first = await tab("/p/rb-drain", "Work through the steps");
    const before = first.asked("ui_page").length;
    button(first.el, "Work through the steps").click();
    await until(() => expect(boxes(first.el)).toHaveLength(3));
    boxes(first.el)[1]!.click();
    await until(() => expect(first.el.textContent).toContain("1 of 3 steps done."));
    expect(first.asked("ui_page")).toHaveLength(before);
    // Ids, a hash and numbers: none of the page's words.
    const kept = Object.values({ ...localStorage }).join();
    expect(kept).toMatch(/"worked":\[\["rb-drain","\d+:[0-9a-f]+",1,\[1\]\]\]/);
    expect(kept).not.toMatch(/Drain|channel/);
    const again = await tab("/p/rb-drain", "1 of 3 steps done.");
    expect(ticked(again.el)).toEqual(["false", "true", "false"]);
    // Disconnect forgets it with the rest.
    forgetPersonal(localStorage);
    const after = await tab("/p/rb-drain", "Work through the steps");
    expect(boxes(after.el)).toEqual([]);
  });

  it("starts again where the page has changed, and says so", async () => {
    const { el } = await tab("/p/rb-drain", "Work through the steps");
    button(el, "Work through the steps").click();
    await until(() => expect(boxes(el)).toHaveLength(3));
    boxes(el)[0]!.click();
    await until(() => expect(ticked(el)[0]).toBe("true"));
    const file = join(root, "knowledge/runbooks/drain.md");
    const was = readFileSync(file, "utf8");
    writeFileSync(file, was.replace("1. Tell the channel", "1. Page the owner\n1. Tell the channel"));
    try {
      await vi.waitFor(async () => {
        const next = await tab("/p/rb-drain", "Drain a host");
        await until(() => expect(boxes(next.el).length).toBeGreaterThan(0));
        expect(ticked(next.el)).toEqual(["false", "false", "false", "false"]);
        expect(next.el.textContent).toContain("This page has changed since you started, so its steps start again.");
      }, { timeout: 40_000, interval: 500 });
    } finally {
      writeFileSync(file, was);
    }
  }, 60_000);

  it("is in More on a page that's no runbook", async () => {
    const { el } = await tab("/p/hb-steps", "Set up");
    await until(() => expect(el.querySelector(".dw-more-panel")?.textContent).toContain("Work through the steps"));
    expect(el.querySelector(".dw-steps")).toBeNull();
    el.querySelector<HTMLElement>(".dw-more-toggle")!.click();
    await until(() => expect(el.querySelector<HTMLElement>(".dw-more-panel")!.hidden).toBe(false));
    const start = [...el.querySelectorAll<HTMLElement>(".dw-more-panel button")].find((b) => b.textContent === "Work through the steps")!;
    start.focus();
    start.click();
    await until(() => expect(boxes(el)).toHaveLength(2));
    // It goes to the first step, and the menu is out of the way.
    await until(() => expect([document.activeElement, el.querySelector<HTMLElement>(".dw-more-panel")!.hidden]).toEqual([boxes(el)[0], true]));
    expect(el.querySelector(".dw-more-panel")!.textContent).not.toContain("Work through the steps");
  });
});

describe("a long table", () => {
  it("filters its rows, says how many are left out, and prints and copies whole", async () => {
    const { el } = await tab("/p/rb-drain", "Drain a host");
    const field = el.querySelector<HTMLInputElement>(".dw-table-filter > input")!;
    field.value = "HOST-2";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => expect(rows(el, ".dw-unseen")).toContain("6 of 24 rows, 18 left out"));
    expect(rows(el, "tbody tr:not([data-dw-out]) td:first-child")).toEqual(["host-2", "host-20", "host-21", "host-22", "host-23", "host-24"]);
    expect(el.querySelectorAll(".dw-prose tbody tr")).toHaveLength(24);
  });
});

describe("a search that finds nothing", () => {
  it("offers the drafts it left out, and a page of that name, which Capture opens with", async () => {
    const { el } = await tab("/search?q=quokka", "No page matched.");
    expect(rows(el, ".dw-instead li")).toEqual(["1 draft or page past review matches. Include it", "Start a page called \u201cquokka\u201d"]);
    button(el, "Include it").click();
    await until(() => expect(rows(el, ".dw-result h3")).toEqual(["Later"]));
    const none = await tab("/search?q=wombat+plan&type=guide&folder=handbook", "No page matched.");
    none.el.querySelector<HTMLElement>(".dw-instead a")!.click();
    await until(() => expect(labelled(none.el, "Title")?.value).toBe("wombat plan"));
    expect(location.search).toBe("?dir=handbook&type=guide&title=wombat+plan");
  });
});
