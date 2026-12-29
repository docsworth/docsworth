import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { redo, undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { DocsworthClient } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyAcme, page } from "../../../test/helpers.js";
import { App } from "../src/app.js";
import { leave } from "./leave.js";

// The page changes on disk while someone edits it: the web app on the real `docsworth serve` CLI, on a copy of
// examples/acme with no GitHub. The person is Pat, on platform and not on security.

let origin = "";
let token = "";
let root = "";

const file = (path: string) => join(root, "knowledge", path);
const read = (path: string) => readFileSync(file(path), "utf8");
const STEPS = "runbooks/drain-node.md";
const PAGE = page(
  { id: "rb-drain", title: "Drain a node", type: "runbook", status: "draft", owner_team: "platform", last_verified: "2026-10-20", review_every: "90d", description: "Take a node out." },
  "# Drain a node\n\nRead this first.\n\n## Steps\n1. Cordon the node.\n2. Drain it.\n3. Wait for the pods.\n4. Tell the channel.\n\n## After\nPut it back.\n",
);
const SECRET = "The vault's break-glass words";

beforeAll(async () => {
  const acme = copyAcme();
  root = acme.root;
  writeFileSync(file("vault-words.md"), page({ id: "gd-vault-words", title: SECRET, type: "guide", owner_team: "security", acl: "security" }));
  writeFileSync(file(STEPS), PAGE);
  const home = mkdtempSync(join(tmpdir(), "docsworth-web-clash-"));
  mkdirSync(join(home, "config", "docsworth"), { recursive: true });
  writeFileSync(join(home, "config", "docsworth", "local.yaml"), `name: Pat\nrepos:\n  - path: ${root}\n    teams: [platform]\n`);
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

// A change on disk may be seen only by the server's 5-second look, where its watcher misses it: several to a test.
vi.setConfig({ testTimeout: 90_000 });
const until = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: Number(process.env.UNTIL ?? 20_000) });
const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);
const words = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const button = (el: Element, name: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => words(b) === name);
const type = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

let el: HTMLElement;
let client: DocsworthClient;
/** Every propose_edit sent, as it was. */
let sent: Record<string, unknown>[] = [];
const KEPT = "test-session";

/** This tab at the page's edit screen, in the session it keeps: a reload is another call of it. */
async function edit(id = "rb-drain", title = "Drain a node") {
  client = new DocsworthClient({ url: origin, token, session: sessionStorage.getItem(KEPT), onSession: (s) => sessionStorage.setItem(KEPT, s), onSessionLost: () => sessionStorage.removeItem(KEPT) });
  const call = client.call.bind(client);
  client.call = ((name: string, args?: Record<string, unknown>) => {
    if (name === "propose_edit") sent.push(args!);
    return call(name, args as never);
  }) as typeof client.call;
  setURL(`/p/${id}/edit`);
  el = document.createElement("div");
  document.body.appendChild(el);
  render(<App client={client} />, el);
  await until(() => expect(el.textContent).toContain(`Edit “${title}”`));
  return editor();
}
async function editor(): Promise<EditorView> {
  let found: EditorView | null = null;
  await until(() => {
    const cm = el.querySelector(".dw-editor-host")?.shadowRoot?.querySelector<HTMLElement>(".cm-editor");
    found = cm ? EditorView.findFromDOM(cm) : null;
    expect(found).not.toBeNull();
  });
  return found!;
}
const put = (view: EditorView, was: string, now: string) => {
  const at = view.state.doc.toString().indexOf(was);
  expect(at, `"${was}" in the text`).toBeGreaterThan(-1);
  view.dispatch({ changes: { from: at, to: at + was.length, insert: now } });
};
const text = (view: EditorView) => view.state.doc.toString();
/** Undone once the text can be changed again: it's held still till a save has ended, a moment after what came of it shows. */
const undone = async (view: EditorView) => {
  await until(() => expect(view.state.readOnly).toBe(false));
  undo(view);
};
const field = (name: string) => el.querySelector<HTMLInputElement>(`input[name=${name}]`)!;
/** Someone else's change, on disk. */
const onDisk = (was: string, now: string, path = STEPS) => {
  const before = read(path);
  expect(before).toContain(was);
  writeFileSync(file(path), before.replace(was, now));
};
async function save() {
  type(field("reason"), "clearer");
  await until(() => expect(button(el, "Save")!.disabled).toBe(false));
  button(el, "Save")!.click();
}
const saved = () => until(() => expect(location.pathname).toBe("/p/rb-drain"));
const dialog = async () => {
  await until(() => expect(el.querySelector("dialog[open]")).toBeTruthy());
  return el.querySelector("dialog")!;
};
const pick = (box: Element, name: string, value: string) => (box.querySelector<HTMLInputElement>(`input[name="${name}"][value=${value}]`)!.checked = true);
const useThese = (box: Element) => box.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
const alertSays = (what: string) => until(() => expect(words(el.querySelector(".dw-edit-save [role=alert]"))).toContain(what));
const noteSays = (what: string) => until(() => expect(words(el.querySelector(".dw-edit-save [role=status]"))).toContain(what));
/** Nothing on the screen but the app's own words for a folder: no tool's, no GitHub. The page's own text is left out. */
const plainWords = () => {
  const said = el.cloneNode(true) as HTMLElement;
  for (const x of said.querySelectorAll(".dw-edit, .dw-sidebar, pre")) x.remove();
  expect(said.textContent).not.toMatch(/GitHub|pull request|\bPR\b|`old`|propose_edit|edit \d:|checkout|default branch/i);
};

/** The page as someone else is given it now: one client asks each time, as a new one would start a session each time. */
let other: DocsworthClient | null = null;
const served = () => (other ??= new DocsworthClient({ url: origin, token })).call<{ content: string; title: string; acl: string; description: string }>("ui_page", { id: "rb-drain" });
beforeEach(async () => {
  writeFileSync(file(STEPS), PAGE);
  setURL("/"); // asked from the server's own origin
  await until(async () => expect({ ...(await served()) }).toMatchObject({ content: PAGE.slice(PAGE.indexOf("# Drain")), title: "Drain a node", acl: "internal", description: "Take a node out." }));
  sent = [];
  vi.stubGlobal("confirm", () => true);
}, 30_000);
afterEach(() => {
  leave(el);
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a save that no longer fits the page", () => {
  it("joins changes to other lines, sends nothing till Save is pressed again, and then saves both", async () => {
    const view = await edit();
    put(view, "## After", "## Afterwards");
    // A heading is placed by the line under it, so with that changed too the change can't be placed as it is.
    onDisk("Read this first.", "Read all of this first.");
    onDisk("Put it back.", "Put it back, and check it.");
    await save();
    await noteSays("This page changed while you were editing it. What changed there is in the text here now, with what you changed. Nothing is saved yet: read it over, then save.");
    expect(text(view)).toBe(PAGE.slice(PAGE.indexOf("# Drain")).replace("## After", "## Afterwards").replace("Read this first.", "Read all of this first.").replace("Put it back.", "Put it back, and check it."));
    plainWords();
    expect(sent).toHaveLength(1);
    expect(read(STEPS)).not.toContain("Afterwards");
    // The change on the page, to read.
    button(el, "See what changed")!.click();
    await until(() => expect([...el.querySelectorAll("dialog .dw-add")].map((x) => x.textContent!.trim())).toEqual(["+ Read all of this first.", "+ Put it back, and check it."]));
    el.querySelector("dialog")!.close();
    button(el, "Save")!.click();
    await saved();
    expect(read(STEPS)).toContain("Read all of this first.\n\n## Steps\n1. Cordon the node.");
    expect(read(STEPS)).toContain("## Afterwards\nPut it back, and check it.");
  });

  it("shows both where both changed the same line, and has what's chosen in the text, unsaved", async () => {
    const view = await edit();
    put(view, "2. Drain it.", "2. Drain it, slowly.");
    onDisk("2. Drain it.", "2. Drain it with --force.");
    await save();
    let box = await dialog();
    expect([...box.querySelectorAll(".dw-clash legend")].map(words)).toEqual(["Under “Steps”"]);
    expect([...box.querySelectorAll(".dw-clash pre")].map((p) => p.textContent)).toEqual(["2. Drain it with --force.", "2. Drain it, slowly."]);
    plainWords();
    // Closed without a choice: nothing is changed, and Save asks again.
    box.close();
    await alertSays("Nothing is changed or saved.");
    expect(text(view)).toContain("2. Drain it, slowly.");
    button(el, "Save")!.click();
    box = await dialog();
    pick(box, "clash-0", "both");
    useThese(box);
    await until(() => expect(text(view)).toContain("1. Cordon the node.\n2. Drain it with --force.\n2. Drain it, slowly.\n3. Wait"));
    await noteSays("Nothing is saved yet");
    expect(read(STEPS)).not.toContain("slowly");
    expect(sent).toHaveLength(2);
    button(el, "Save")!.click();
    await saved();
    expect(read(STEPS)).toContain("2. Drain it with --force.\n2. Drain it, slowly.");
  });

  it("asks again from the page as it was joined, where it changes once more meanwhile", async () => {
    const view = await edit();
    put(view, "2. Drain it.", "2. Drain it, slowly.");
    onDisk("2. Drain it.", "2. Drain it with --force.");
    await save();
    let box = await dialog();
    onDisk("2. Drain it with --force.", "2. Drain it with --grace-period=60.");
    pick(box, "clash-0", "mine");
    useThese(box);
    await noteSays("Nothing is saved yet");
    button(el, "Save")!.click();
    box = await dialog();
    expect([...box.querySelectorAll(".dw-clash pre")].map((p) => p.textContent)).toEqual(["2. Drain it with --grace-period=60.", "2. Drain it, slowly."]);
    pick(box, "clash-0", "mine");
    useThese(box);
    await until(() => expect(el.querySelector("dialog")).toBeNull());
    await until(() => expect(button(el, "Save")!.disabled).toBe(false));
    button(el, "Save")!.click();
    await saved();
    expect(read(STEPS)).toContain("1. Cordon the node.\n2. Drain it, slowly.\n3. Wait");
  });

  it("undone past a join, is a change to the page as it was opened again: never one that puts back what someone else changed", async () => {
    const view = await edit();
    put(view, "## After", "## Afterwards");
    type(field("title"), "Drain a node, slowly");
    onDisk("Put it back.", "Put it back, and check it.");
    onDisk("description: Take a node out.", "description: Take a node out of its pool.");
    await save();
    await noteSays("Nothing is saved yet");
    await until(() => expect(field("description").value).toBe("Take a node out of its pool."));
    await undone(view);
    await until(() => expect(field("description").value).toBe("Take a node out."));
    expect([text(view).includes("Put it back."), text(view).includes("## Afterwards"), field("title").value]).toEqual([true, true, "Drain a node, slowly"]);
    expect(el.querySelector(".dw-edit-save [role=status]")).toBeNull();
    button(el, "Save")!.click();
    await noteSays("Nothing is saved yet");
    expect(text(view)).toContain("Put it back, and check it.");
    // And redo goes the other way.
    await undone(view);
    await until(() => expect(field("description").value).toBe("Take a node out."));
    redo(view);
    await until(() => expect(field("description").value).toBe("Take a node out of its pool."));
    button(el, "Save")!.click();
    await saved();
    const now = read(STEPS);
    expect([now.includes("Put it back, and check it."), now.includes("Take a node out of its pool."), now.includes("## Afterwards"), now.includes("title: Drain a node, slowly")]).toEqual([true, true, true, true]);
  });

  it("asks about a field someone else changed too, before it's replaced", async () => {
    await edit();
    type(field("title"), "Drain a node safely");
    type(field("description"), "Take a node out, safely.");
    onDisk("title: Drain a node", "title: Drain and cordon a node");
    // As the server sees it: the app asks once, and a folder's change is seen a moment later.
    await until(async () => expect((await served()).title).toBe("Drain and cordon a node"));
    await save();
    const box = await dialog();
    expect([...box.querySelectorAll(".dw-clash")].map((f) => [words(f.querySelector("legend")), ...[...f.querySelectorAll("label p")].map(words)])).toEqual([["Title", "Drain and cordon a node", "Drain a node safely"]]);
    expect(sent).toEqual([]);
    pick(box, "field-title", "now");
    useThese(box);
    await until(() => expect(field("title").value).toBe("Drain and cordon a node"));
    expect(field("description").value).toBe("Take a node out, safely.");
    await until(() => expect(button(el, "Save")!.disabled).toBe(false));
    button(el, "Save")!.click();
    await saved();
    expect(sent).toEqual([{ id: "rb-drain", frontmatter: { description: "Take a node out, safely." }, reason: "clearer" }]);
  });

  it("says when there's nothing left to save", async () => {
    const view = await edit();
    put(view, "2. Drain it.", "2. Drain it, slowly.");
    onDisk("2. Drain it.", "2. Drain it, slowly.");
    await save();
    await noteSays("It says what you changed already, so there's nothing left to save.");
    expect(text(view)).toContain("slowly");
    expect(words(el.querySelector("#dw-edit-why"))).toBe("Nothing is changed yet.");
    expect(sessionStorage.getItem("docsworth-draft:edit:rb-drain")).toBeNull();
  });
});

describe("what someone else changed, for a person who can't see all of it", () => {
  it("shows a link to a hidden page as the page does, and lets it be neither taken out nor put in", async () => {
    const view = await edit();
    put(view, "3. Wait for the pods.", "3. Wait for all of the pods.");
    onDisk("3. Wait for the pods.", `3. Wait for the pods, then see [${SECRET}](../vault-words.md).`);
    await save();
    const box = await dialog();
    expect([...box.querySelectorAll(".dw-clash pre")].map((p) => p.textContent)).toEqual(["3. Wait for the pods, then see [restricted page].", "3. Wait for all of the pods."]);
    expect([...box.querySelectorAll<HTMLInputElement>("input[type=radio]")].map((r) => r.value)).toEqual(["now", "both"]);
    expect(words(box)).toContain("The page's own has to stay: it links to a page you can't see.");
    expect(document.documentElement.outerHTML).not.toMatch(/break-glass|vault-words/);
    pick(box, "clash-0", "both");
    useThese(box);
    await noteSays("Nothing is saved yet");
    button(el, "Save")!.click();
    await saved();
    expect(read(STEPS)).toContain(`3. Wait for the pods, then see [${SECRET}](../vault-words.md).\n3. Wait for all of the pods.\n`);
  });

  it("says the same of a page that's gone and of one they can't see any more, and gives them their text to copy", async () => {
    const copied: string[] = [];
    vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (t) => void copied.push(t));
    const said: string[] = [];
    for (const gone of [() => rmSync(file(STEPS)), () => onDisk("owner_team: platform", "owner_team: security\nacl: security")]) {
      writeFileSync(file(STEPS), PAGE);
      await until(served);
      const view = await edit();
      put(view, "2. Drain it.", "2. Drain it, slowly.");
      gone();
      await save();
      await alertSays("This page isn't here any more, or you can't see it now");
      plainWords();
      button(el, "Copy your text")!.click();
      await alertSays("Copied.");
      said.push(words(el.querySelector(".dw-edit-save")));
      expect(text(view)).toContain("slowly");
      leave(el);
      sessionStorage.clear();
    }
    expect(said[1]).toBe(said[0]);
    expect(copied).toHaveLength(2);
    expect(copied[0]).toContain("2. Drain it, slowly.");
  });

  it("says who can read the page now, where that changed", async () => {
    const view = await edit();
    put(view, "## After", "## Afterwards");
    onDisk("Put it back.", "Put it back, and check it.");
    onDisk("owner_team: platform", "owner_team: platform\nacl: platform");
    await save();
    await noteSays("with what you changed. Its audience is platform now; it was internal. Nothing is saved yet");
    button(el, "Save")!.click();
    await saved();
    expect(read(STEPS)).toMatch(/acl: platform[^]*## Afterwards\nPut it back, and check it\./);
  });

  it("doesn't save what was typed on a team's page to one that's everyone's now, and gives it them to copy", async () => {
    onDisk("owner_team: platform", "owner_team: platform\nacl: platform");
    await until(async () => expect((await served()).acl).toBe("platform"));
    const view = await edit();
    put(view, "2. Drain it.", "2. Drain it, slowly.");
    onDisk("\nacl: platform", "");
    await save();
    await until(() => expect(words(el)).toContain("You can't save this from this tab: it has shown you pages that only the platform team can see"));
    expect(button(el, "Copy your text")).toBeTruthy();
    expect(read(STEPS)).not.toContain("slowly");
    expect(text(view)).toContain("slowly");
  });

  it("says that a change can't be placed, where the page reads the same and what it's beside is hidden", async () => {
    // A link's definition, which shows here as an empty line: taking out the empty lines takes it out.
    writeFileSync(file(STEPS), PAGE.replace("Read this first.\n\n", "Read this first.\n\n[words]: ../vault-words.md\n\n"));
    await until(async () => expect((await served()).content).toContain("Read this first.\n\n\n\n## Steps"));
    const view = await edit();
    put(view, "first.\n\n\n\n## Steps", "first.\n## Steps");
    await save();
    await alertSays("What you changed can't be placed on the page. It may be next to a link to a page you can't see: change less around that spot, then save again.");
    plainWords();
    expect(text(view)).toContain("first.\n## Steps");
  });
});

describe("a draft of a page that changed since", () => {
  const KEY = "docsworth-draft:edit:rb-drain";
  const reload = async () => {
    leave(el);
    return edit();
  };
  /** Typed, kept, and the page changed on disk after. */
  async function kept(change: () => void) {
    const view = await edit();
    put(view, "2. Drain it.", "2. Drain it, slowly.");
    type(field("reason"), "slower");
    await until(() => expect(sessionStorage.getItem(KEY)).toContain("slower"));
    change();
    await until(async () => expect(read(STEPS).endsWith((await served()).content)).toBe(true));
  }

  it("comes back joined with what changed", async () => {
    await kept(() => onDisk("Put it back.", "Put it back, and check it."));
    const view = await reload();
    await until(() => expect(words(el.querySelector(".dw-draft"))).toContain("The page has changed since: restored, your changes are joined with it."));
    button(el, "Restore those changes")!.click();
    await until(() => expect(text(view)).toContain("2. Drain it, slowly."));
    expect(text(view)).toContain("Put it back, and check it.");
    expect(field("reason").value).toBe("slower");
    await noteSays("Nothing is saved yet");
    button(el, "Save")!.click();
    await saved();
    expect([read(STEPS).includes("slowly"), read(STEPS).includes("and check it")]).toEqual([true, true]);
  });

  it("is still kept where its choices are closed unanswered, over a second reload too", async () => {
    await kept(() => onDisk("2. Drain it.", "2. Drain it with --force."));
    for (let again = 0; again < 2; again++) {
      const view = await reload();
      await until(() => expect(button(el, "Restore those changes")).toBeTruthy());
      button(el, "Restore those changes")!.click();
      (await dialog()).close();
      await alertSays("Nothing is changed or saved.");
      expect(text(view)).toContain("2. Drain it, slowly.");
      await until(() => expect(sessionStorage.getItem(KEY)).toContain("slowly"));
    }
    // And joined from there, by Save.
    await until(() => expect(button(el, "Save")!.disabled).toBe(false));
    button(el, "Save")!.click();
    const box = await dialog();
    pick(box, "clash-0", "mine");
    useThese(box);
    await until(() => expect(button(el, "Save")!.disabled).toBe(false));
    button(el, "Save")!.click();
    await saved();
    expect(read(STEPS)).toContain("2. Drain it, slowly.");
  });

  it("joins the title too, where that alone changed", async () => {
    const view = await edit();
    type(field("title"), "Drain a node safely");
    await until(() => expect(sessionStorage.getItem(KEY)).toContain("safely"));
    onDisk("title: Drain a node", "title: Drain and cordon a node");
    await until(async () => expect((await served()).title).toBe("Drain and cordon a node"));
    expect(text(view)).toContain("# Drain a node");
    leave(el);
    await edit("rb-drain", "Drain and cordon a node");
    await until(() => expect(button(el, "Restore those changes")).toBeTruthy());
    button(el, "Restore those changes")!.click();
    const box = await dialog();
    expect([...box.querySelectorAll("label p")].map(words)).toEqual(["Drain and cordon a node", "Drain a node safely"]);
  });

  it("keeps a title they typed that can't be saved any more, over a reload where nothing was chosen", async () => {
    const view = await edit();
    put(view, "2. Drain it.", "2. Drain it, slowly.");
    type(field("title"), "My own title");
    await until(() => expect(sessionStorage.getItem(KEY)).toContain("My own title"));
    onDisk("2. Drain it.", "2. Drain it with --force.");
    onDisk("title: Drain a node", `title: "Drain, by [${SECRET}](../vault-words.md)"`);
    await until(async () => expect((await served()).title).toContain("[restricted page]"));
    const again = async () => {
      leave(el);
      await edit("rb-drain", "Drain, by [restricted page]");
      await until(() => expect(button(el, "Restore those changes")).toBeTruthy());
      button(el, "Restore those changes")!.click();
      return dialog();
    };
    (await again()).close();
    await until(() => expect(field("title").value).toBe("My own title"));
    await new Promise((r) => setTimeout(r, 600)); // as the draft is written again
    const box = await again();
    pick(box, "clash-0", "mine");
    useThese(box);
    const typed = () => until(() => expect(words(el.querySelector(".dw-edit-save"))).toContain("The title names a page you can't see now, so it can't be changed here. You'd typed: My own title"));
    await typed();
    expect(field("title").value).toBe("Drain, by [restricted page]");
    // Joined, it's still theirs, and nowhere else: a reload has it too.
    await until(() => expect(JSON.parse(sessionStorage.getItem(KEY)!)).toMatchObject({ fields: {}, dropped: [["title", "My own title"]] }));
    leave(el);
    const last = await edit("rb-drain", "Drain, by [restricted page]");
    await until(() => expect(button(el, "Restore those changes")).toBeTruthy());
    button(el, "Restore those changes")!.click();
    await typed();
    expect(text(last)).toContain("2. Drain it, slowly.");
  });

  it("keeps the fields it was made from where there's no room for the page, so a title isn't replaced unasked", async () => {
    await edit();
    type(field("title"), "Drain a node safely");
    await until(() => expect(sessionStorage.getItem(KEY)).toContain("safely"));
    const draft = JSON.parse(sessionStorage.getItem(KEY)!) as { was: { page?: unknown } };
    expect(draft.was.page).toBeTruthy();
    delete draft.was.page; // as DraftKeeper leaves it in a full storage (drafts.test.ts)
    onDisk("title: Drain a node", "title: Drain and cordon a node");
    await until(async () => expect((await served()).title).toBe("Drain and cordon a node"));
    leave(el);
    sessionStorage.setItem(KEY, JSON.stringify(draft));
    await edit("rb-drain", "Drain and cordon a node");
    await until(() => expect(button(el, "Restore those changes")).toBeTruthy());
    button(el, "Restore those changes")!.click();
    const box = await dialog();
    expect([...box.querySelectorAll("label p")].map(words)).toEqual(["Drain and cordon a node", "Drain a node safely"]);
  });

  it("isn't shown to another session, nor once a team's page is no longer that team's; without its page it can only be copied", async () => {
    const open = async (change: (d: Record<string, unknown>) => void) => {
      const d = JSON.parse(sessionStorage.getItem(KEY)!) as Record<string, unknown>;
      change(d);
      sessionStorage.setItem(KEY, JSON.stringify(d));
      await reload();
      await until(() => expect(el.querySelector(".dw-draft")).toBeTruthy());
      const offered = [button(el, "Restore those changes"), button(el, "Copy your text"), button(el, "Discard them")].map(Boolean);
      expect(el.querySelector("main")!.innerHTML).not.toContain("slowly");
      return offered;
    };
    await kept(() => onDisk("Put it back.", "Put it back, and check it."));
    const draft = sessionStorage.getItem(KEY)!;
    expect(await open(() => {})).toEqual([true, false, true]);
    expect(await open((d) => (d.session = "another"))).toEqual([false, false, true]);
    sessionStorage.setItem(KEY, draft);
    expect(await open((d) => (d.acl = "platform"))).toEqual([false, false, true]);
    sessionStorage.setItem(KEY, draft);
    expect(await open((d) => delete (d.was as { page?: unknown }).page)).toEqual([false, true, true]);
    sessionStorage.setItem(KEY, draft);
    // One that doesn't come to the page it says it was made from.
    expect(await open((d) => ((d.was as { page: { text: string } }).page.text = "x"))).toEqual([false, true, true]);
  });
});

describe("a page that moved while it was edited", () => {
  it("takes the change where it is now, with the files attached to it", async () => {
    const view = await edit();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const picker = el.querySelector<HTMLInputElement>(".dw-toolbar input[type=file]")!;
    view.dispatch({ selection: { anchor: text(view).indexOf("Put it back.") } });
    Object.defineProperty(picker, "files", { value: [new File([png], "pool.png", { type: "image/png" })], configurable: true });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await until(() => expect(text(view)).toContain("![pool](drain-node.assets/pool.png)"));
    const moved = "guides/nodes/drain.md";
    mkdirSync(dirname(file(moved)), { recursive: true });
    renameSync(file(STEPS), file(moved));
    try {
      await save();
      await noteSays("It has moved to knowledge/guides/nodes/drain.md: check any link you added.");
      expect(text(view)).toContain("![pool](drain.assets/pool.png)");
      button(el, "Save")!.click();
      await saved();
      expect(read(moved)).toContain("![pool](drain.assets/pool.png)");
      expect(readFileSync(file("guides/nodes/drain.assets/pool.png")).length).toBe(png.length);
    } finally {
      rmSync(file("guides/nodes"), { recursive: true, force: true });
    }
  });
});
