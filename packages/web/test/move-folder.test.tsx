import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocsworthClient, DocsworthError } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyAcme, page } from "../../../test/helpers.js";
import { App } from "../src/app.js";
import { leave } from "./leave.js";

// Moving a folder from its page, against the real `docsworth serve` CLI on a copy of examples/acme.
// The person is Luke, on platform and security. What GitHub adds, which local mode can't give, is
// given in its place.

let origin = "";
let token = "";
let root = "";
const XSS = "<b onmouseover=alert(1)>Bold</b>";

beforeAll(async () => {
  const acme = copyAcme();
  root = acme.root;
  const write = (path: string, text: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const dir of ["hb", "marked", "teamed"]) {
    write(`knowledge/${dir}/index.md`, page({ id: dir, title: dir === "marked" ? XSS : `About ${dir}` }, "# About\n\n[one](one.md)\n"));
    write(`knowledge/${dir}/one.md`, page({ id: `${dir}-one`, title: `One of ${dir}` }, `# One\n\n<a href="../glossary.md">g</a>\n`));
  }
  write("knowledge/teamed/keys.md", page({ id: "teamed-keys", title: "Where the keys are", acl: "security" }));
  write("knowledge/guides/out.md", page({ id: "g-out", title: "Links in" }, "[one](../hb/one.md)\n"));
  const owners = join(root, "CODEOWNERS");
  writeFileSync(owners, `${readFileSync(owners, "utf8")}${["hb", "marked", "teamed", "guides", "team"].map((d) => `/knowledge/${d}/ @acme/platform\n`).join("")}/knowledge/held/ @acme/sre\n`);
  const home = mkdtempSync(join(tmpdir(), "docsworth-web-move-"));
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
type Over = Record<string, (args: Record<string, unknown>, real: () => Promise<unknown>) => unknown>;

/** The app at `path` in a session of its own, with the moves it asked for; `over` answers some tools itself. */
async function tab(path: string, text: string | RegExp, over: Over = {}) {
  const client = new DocsworthClient({ url: origin, token });
  const moves: Record<string, unknown>[] = [];
  const call = client.call.bind(client);
  client.call = (async (tool: string, args: Record<string, unknown> = {}) => {
    if (tool === "ui_move_folder") moves.push(args);
    return tool in over ? over[tool]!(args, () => call(tool, args)) : call(tool, args);
  }) as typeof client.call;
  setURL(path);
  const el = document.createElement("div");
  document.body.appendChild(el);
  containers.push(el);
  render(<App client={client} />, el);
  await until(() => expect(el.querySelector("main")?.textContent).toMatch(text)); // not the tree, which lists a folder's pages too
  return { el, client, moves };
}
const button = (el: Element, name: string) => {
  const b = [...el.querySelectorAll("button")].find((x) => x.textContent?.trim() === name);
  if (!b) throw new Error(`no button "${name}" in: ${el.textContent}`);
  return b;
};
const has = (el: Element, name: string) => [...el.querySelectorAll("button")].some((x) => x.textContent?.trim() === name);
const type = (el: Element, label: string, value: string) => {
  const input = [...el.querySelectorAll(".dw-move-folder label")].find((l) => l.textContent!.startsWith(label))!.querySelector("input")!;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const form = (el: Element) => el.querySelector<HTMLFormElement>(".dw-move-folder")!;
const words = (el: Element) => form(el).textContent!.replace(/\s+/g, " ");
const submit = (el: Element) => form(el).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
/** The form open on `folder`, with `to` typed and what would move shown. */
async function looked(folder: string, to: string, over: Over = {}) {
  const t = await tab(`/folder?path=${encodeURIComponent(folder)}`, "Pages", over);
  await until(() => button(t.el, "Move folder…"));
  button(t.el, "Move folder…").click();
  await until(() => expect(form(t.el)).toBeTruthy());
  type(t.el, "New path", to);
  await until(() => expect(button(t.el, "Show what would move").disabled).toBe(false));
  submit(t.el);
  await until(() => expect(words(t.el)).toContain("would go from"));
  return t;
}
const SENTENCE = "Only pages you can see move, with their attachments. Anything else in the folder stays. Links to these pages from pages you can't see will break. If this folder might hold pages you can't see, ask someone who can see them to move it.";

describe("moving a folder from its page (R12)", () => {
  it("isn't offered on the root folder, says why where writes are refused, and closes back to its button", async () => {
    const { el } = await tab("/folder", "The root folder");
    await until(() => expect(el.textContent).toContain("Pages"));
    expect(has(el, "Move folder…")).toBe(false);
    const off = await tab("/folder?path=hb", "About hb", { ui_capabilities: async (_, real) => ({ ...((await real()) as object), write_tools: [] }) });
    await until(() => button(off.el, "Move folder…"));
    button(off.el, "Move folder…").click();
    await until(() => expect(off.el.textContent).toContain("You can't move this folder here: the policy doesn't allow you `ui_move_folder`."));
    const { el: open } = await tab("/folder?path=hb", "About hb");
    await until(() => button(open, "Move folder…"));
    button(open, "Move folder…").click();
    await until(() => expect(form(open)).toBeTruthy());
    await until(() => expect(document.activeElement).toBe(form(open).querySelector("input")));
    expect(words(open)).toContain(SENTENCE);
    expect(button(open, "Show what would move").disabled).toBe(true); // where it is already
    button(open, "Not now").click();
    await until(() => expect(document.activeElement).toBe(button(open, "Move folder…")));
  });

  it("shows what would move, writing nothing, then moves just that", async () => {
    const { el, moves } = await looked("hb", "/team/handbook/");
    expect(words(el)).toContain("2 pages would go from hb to team/handbook, and links to them would be updated in 1 other page. The files move at once, and no page's status changes.");
    expect([...form(el).querySelectorAll("details li")].map((li) => li.textContent!.replace(/\s+/g, " "))).toEqual(["About hb to team/handbook/index.md", "One of hb to team/handbook/one.md", "Links in"]);
    expect(words(el)).toContain("1 link to these pages, or on them, written as HTML or as a whole URL");
    expect(words(el)).toContain(SENTENCE);
    expect(existsSync(join(root, "knowledge/hb/one.md"))).toBe(true);
    expect(button(el, "Move it").disabled).toBe(false); // with no reason asked for, which a folder wouldn't keep
    expect(form(el).querySelectorAll("input")).toHaveLength(1);
    const tree = () => [...el.querySelectorAll(".dw-tree-folder")].map((b) => b.textContent);
    await until(() => expect(tree()).toContain("hb"));
    expect(tree()).not.toContain("team");
    submit(el);
    await until(() => expect(el.textContent).toContain("Moved 2 pages, with links updated in 1 other page."));
    expect(moves).toEqual([
      { from: "hb", to: "team/handbook" },
      { from: "hb", to: "team/handbook", reason: expect.stringMatching(/\S/), seen: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    expect(existsSync(join(root, "knowledge/hb"))).toBe(false);
    // The sidebar lists the folder where it is now.
    await until(() => expect(tree()).toContain("team"));
    expect(tree()).not.toContain("hb");
    expect(readFileSync(join(root, "knowledge/guides/out.md"), "utf8")).toContain("[one](../team/handbook/one.md)");
    el.querySelector<HTMLAnchorElement>('a[href="/folder?path=team%2Fhandbook"]')!.click();
    // The folder's page at its new path, with its own index and a move of its own.
    await until(() => button(el, "Move folder…"));
    expect(location.search).toBe("?path=team%2Fhandbook");
    expect(el.querySelector("h1")!.textContent).toBe("About hb");
    expect(form(el)).toBeNull();
  });

  it("asks again where the folder changed since, and shows a title as text", async () => {
    const { el, moves } = await looked("marked", "team/marked");
    expect(words(el)).toContain(`${XSS} to team/marked/index.md`);
    expect(form(el).querySelector("b")).toBeNull();
    writeFileSync(join(root, "knowledge/marked/two.md"), page({ id: "marked-two", title: "Two" }));
    // Once the server has it: a move sent before that is refused as "changed on disk", to try again.
    const client = new DocsworthClient({ url: origin, token });
    await until(() => client.call("ui_page", { id: "marked-two" }));
    submit(el);
    await until(() => expect(words(el)).toContain("The folder changed since you looked, so nothing was moved. This is what would move now."));
    expect(words(el)).toContain("3 pages would go");
    expect(existsSync(join(root, "knowledge/marked/one.md"))).toBe(true);
    expect(moves).toHaveLength(2);
    // What's shown now can be sent.
    expect(button(el, "Move it").disabled).toBe(false);
  });

  it("says what stops it, with the CODEOWNERS lines to add, and offers no move", async () => {
    const { el } = await looked("marked", "held/marked");
    expect(words(el)).toContain("It can't move yet:");
    expect(words(el)).toMatch(/CODEOWNERS gives [23] of these pages to another team there\. Add this line at the end of it first:/);
    expect(form(el).querySelector("pre")!.textContent).toBe("/knowledge/held/marked/ @acme/platform");
    expect(has(el, "Move it")).toBe(false);
    expect(button(el, "Look again").disabled).toBe(false);
    // Another path is another question.
    type(el, "New path", "team/x");
    await until(() => expect(words(el)).not.toContain("It can't move yet"));
    button(el, "Show what would move");
    type(el, "New path", "../out");
    await until(() => expect(button(el, "Show what would move").disabled).toBe(false));
    submit(el);
    await until(() => expect(words(el)).toContain("a folder's new path must be under the knowledge root"));
  });

  it("counts a team's page, names it on a click, and must then be reloaded (R13)", async () => {
    const { el, client, moves } = await looked("teamed", "team/teamed");
    const edit = () => client.call("propose_edit", { id: "glossary", edits: [{ old: "no such text", new: "x" }], reason: "a check of what this tab has read" }).then(() => null, (e: DocsworthError) => e.message);
    expect(words(el)).toContain("3 pages would go");
    expect(words(el)).toContain("One thing here isn't listed. Only some teams can see it, or a page it names.");
    expect(el.textContent).not.toContain("Where the keys are");
    expect(await edit()).not.toContain("restricted to");
    expect(has(el, "Reload")).toBe(false);
    button(form(el), "Show it").click();
    await until(() => expect(words(el)).toContain("Where the keys are"));
    expect(moves.at(-1)).toEqual({ from: "teamed", to: "team/teamed", all: true });
    expect(words(el)).toContain("Reload the tab, then move the folder");
    expect(has(el, "Move it")).toBe(false);
    button(el, "Reload");
    expect(await edit()).toContain("restricted to @acme/security");
  });

  it("on GitHub: who reviews, the open pull requests, what it leaves, and the pull request", async () => {
    const preview = {
      preview: true, from: "teamed", to: "team/teamed", ready: true, reload: false, seen: "a".repeat(64), pages: [{ id: "a", title: "A", path: "teamed/a.md", to: "team/teamed/a.md" }], others: 0, attachments: 2,
      linking: [], linking_others: 0, files: 6, teams: ["platform", "sre"], problems: [], problems_others: 0, owners: null, left: { links: 0, templates: { linking: ["runbook"], starting: ["guide", "adr"] } },
      prs: { checked: true, list: [{ number: 7, url: "https://github.com/a/b/pull/7", kind: "move", yours: true }, { number: 8, url: null, kind: "verify", yours: false }], others: 2, truncated: true },
    };
    const { el } = await looked("teamed", "team/teamed", {
      ui_capabilities: async (_, real) => ({ ...((await real()) as object), mode: "github" }),
      ui_move_folder: (args) => (args.seen ? { pr_url: "https://github.com/a/b/pull/9", pr_number: 9, branch: "b", to: args.to, moved: { pages: 1, attachments: 2, linking: 0 } } : preview),
    });
    const said = words(el);
    for (const part of [
      "1 page and 2 attachments would go from teamed to team/teamed. One pull request, of 6 files. Owned by platform, sre.",
      "PR #7, a folder's move, yours",
      "PR #8, a verification",
      "links in the page templates runbook, which won't be offered until they're changed",
      "where the page templates guide, adr start new pages: still the old folder",
      "More pull requests are open than were looked at.",
      "2 things here aren't listed. Only some teams can see them, or pages they name.",
    ])
      expect(said).toContain(part);
    expect(button(el, "Propose the move").disabled).toBe(true); // no reason yet
    type(el, "Why", "r");
    await until(() => expect(button(el, "Propose the move").disabled).toBe(false));
    submit(el);
    await until(() => expect(el.textContent).toContain("Move proposed: PR #9, moving 1 page and 2 attachments. The pages' owners review it there; nothing moves until they merge it."));
  });

  it("drops an answer to a path that's no longer the one typed", async () => {
    let answer = (_: unknown) => {};
    const t = await tab("/folder?path=teamed", "About teamed", { ui_move_folder: () => new Promise((r) => (answer = r)) });
    await until(() => button(t.el, "Move folder…"));
    button(t.el, "Move folder…").click();
    await until(() => expect(form(t.el)).toBeTruthy());
    type(t.el, "New path", "one");
    await until(() => expect(button(t.el, "Show what would move").disabled).toBe(false));
    submit(t.el);
    await until(() => button(t.el, "Looking…"));
    type(t.el, "New path", "two");
    await until(() => button(t.el, "Show what would move"));
    answer({ preview: true, from: "teamed", to: "one", ready: true, reload: false, seen: "", pages: [], others: 1, attachments: 0, linking: [], linking_others: 0, files: 2, teams: [], problems: [], problems_others: 0, owners: null, left: { links: 0, templates: { linking: [], starting: [] } }, prs: null });
    await new Promise((r) => setTimeout(r, 50));
    expect(words(t.el)).not.toContain("would go from");
    button(t.el, "Show what would move");
  });
});
