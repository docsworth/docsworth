import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocsworthClient } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyAcme, page } from "../../../test/helpers.js";
import { App } from "../src/app.js";
import { leave } from "./leave.js";

// A tab that has shown a team's pages can't save where other people read. What it says of that, and the
// way on it offers, against the real `docsworth serve` CLI on a copy of examples/acme. The person is
// Luke, on platform and security: the example's home page links to security's.

const KEYS = "rb-rotate-db-creds"; // security's

let origin = "";
let token = "";
let root = "";

beforeAll(async () => {
  const acme = copyAcme();
  root = acme.root;
  mkdirSync(join(root, "knowledge/teamed"));
  writeFileSync(join(root, "knowledge/teamed/open.md"), page({ id: "teamed-open", title: "Open", owner_team: "platform" }));
  writeFileSync(join(root, "knowledge/teamed/keys.md"), page({ id: "teamed-keys", title: "Where the keys are", owner_team: "security", acl: "security" }));
  const home = mkdtempSync(join(tmpdir(), "docsworth-web-again-"));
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

let containers: HTMLElement[] = [];
afterEach(() => {
  leave(...containers);
  containers = [];
  sessionStorage.clear();
  vi.restoreAllMocks();
});

const until = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000 });
const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);
const KEPT = "test-session";
/** This tab at `path`, in the session it keeps, as boot.tsx makes its client: a reload is another call of it. */
async function tab(path: string, text: string | RegExp, before?: (client: DocsworthClient) => Promise<unknown>) {
  const client = new DocsworthClient({
    url: origin,
    token,
    session: sessionStorage.getItem(KEPT),
    onSession: (id) => sessionStorage.setItem(KEPT, id),
    onSessionLost: () => sessionStorage.removeItem(KEPT),
  });
  await before?.(client);
  setURL(path);
  const el = document.createElement("div");
  document.body.appendChild(el);
  containers.push(el);
  render(<App client={client} />, el);
  await until(() => expect(el.textContent).toMatch(text));
  return { el, client };
}
const main = (el: HTMLElement) => el.querySelector("main")!.textContent!.replace(/\s+/g, " ");
const button = (el: Element, name: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === name);
const field = (el: Element, label: string) => [...el.querySelectorAll("label")].find((l) => l.textContent?.trim().startsWith(label))!.querySelector<HTMLInputElement>("input, select, textarea")!;
const type = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const SAID = "You can't save this from this tab: it has shown you pages that only the security team can see, and other people would see this.";
/** Every page, security's among them, as All pages lists them. */
const allPages = (client: DocsworthClient) => client.call("ui_pages", {});
/** The edit screen's form, filled in to save a new description. */
async function changed(el: HTMLElement, description: string) {
  await until(() => expect(field(el, "Description")).toBeTruthy());
  type(field(el, "Description"), description);
  type(field(el, "What changed and why"), "clearer");
  await until(() => expect(button(el, "Save")!.disabled).toBe(false));
  button(el, "Save")!.click();
}
/** Clicks Start again, and says which session the tab was in; the reload itself is the browser's. */
async function startAgain(el: HTMLElement, client: DocsworthClient) {
  const reload = vi.spyOn(location, "reload").mockImplementation(() => {});
  const was = client.sessionId;
  expect(was).toBeTruthy();
  button(el, "Start again")!.click();
  await until(() => expect(reload).toHaveBeenCalled());
  expect(sessionStorage.getItem(KEPT)).toBeNull();
  reload.mockRestore();
  return was!;
}

describe("the edit screen", () => {
  it("saves the home page, whose links to security's pages it shows, with nothing said", async () => {
    const { el } = await tab("/p/index/edit", "What changed and why");
    await changed(el, "Where to start.");
    await until(() => expect(readFileSync(join(root, "knowledge/index.md"), "utf8")).toContain("description: Where to start."));
    expect(document.body.textContent).not.toContain("You can't save this");
  });

  it("says at once that this tab can't save, and starts again in one that can", async () => {
    const { el, client } = await tab("/p/rb-rollback-deploy/edit", "You can't save this", allPages);
    expect(main(el)).toContain(`${SAID} Start again for a clean tab. What you've typed here won't come with you: copy it first, but nothing that came from those pages.`);
    // Save is off, whatever's changed, and the line beside it says why.
    type(field(el, "What changed and why"), "clearer");
    type(field(el, "Description"), "Undo a deploy.");
    await until(() => expect(el.querySelector("#dw-edit-why")!.textContent).toBe("You can't save from this tab: see the note at the top."));
    expect(button(el, "Save")!.disabled).toBe(true);
    const was = await startAgain(el, client);
    // Where the person stays after all (the browser asks before a reload that loses changes), nothing can be saved there.
    await expect(client.call("propose_edit", { id: "rb-rollback-deploy", edits: [{ old: "a", new: "b" }], reason: "r" })).rejects.toThrow("session with docsworth");
    // The old session is over on the server too: a tab made by duplicating this one can't go on in it.
    const old = new DocsworthClient({ url: origin, token, session: was });
    await expect(old.call("ui_page", { id: "index" }).then(() => old.sessionId)).resolves.not.toBe(was);
    const after = await tab("/p/rb-rollback-deploy/edit", "What changed and why");
    await changed(after.el, "Undo a deploy.");
    await until(() => expect(readFileSync(join(root, "knowledge/runbooks/rollback-deploy.md"), "utf8")).toContain("description: Undo a deploy."));
    expect(after.client.sessionId).not.toBe(was);
  });

  it("says it on a refused save, where the tab read a team's page after the screen opened, and what was typed isn't restored", async () => {
    const { el, client } = await tab("/p/rb-deploy-prod/edit", "What changed and why");
    expect(main(el)).not.toContain("You can't save this");
    await client.call("ui_page", { id: KEYS });
    await changed(el, "Pasted from the security page.");
    await until(() => expect(el.querySelector("[role=alert]")?.textContent).toContain("You can't save this from this tab"));
    expect(main(el)).not.toContain("propose_edit");
    await startAgain(el, client);
    const after = await tab("/p/rb-deploy-prod/edit", "What changed and why");
    await until(() => expect(main(after.el)).toContain("so those changes can't be restored here"));
    expect(field(after.el, "Description").value).not.toContain("Pasted");
  });
});

describe("a comment and a new page", () => {
  it("offer the same on a refusal", async () => {
    const { el, client } = await tab("/p/rb-rollback-deploy", "Comments", allPages);
    await until(() => expect(el.querySelector("textarea")).toBeTruthy());
    type(el.querySelector("textarea")!, "Is this right?");
    await until(() => expect(button(el, "Comment")!.disabled).toBe(false));
    button(el, "Comment")!.click();
    await until(() => expect(main(el)).toContain(SAID));
    const refused = await client.call("draft_page", { type: "guide", title: "x", owner_team: "platform", body: "# x\n", reason: "r" }).catch((e: Error) => e.message);
    expect(refused).toMatch(/^this session read pages restricted to @acme\/security;/);
    const capture = await tab("/capture", "Why");
    type(field(capture.el, "Title"), "A new page");
    type(field(capture.el, "Why"), "new");
    await until(() => expect(capture.el.querySelector<HTMLButtonElement>("form.dw-form button[type=submit]")!.disabled).toBe(false));
    capture.el.querySelector<HTMLButtonElement>("form.dw-form button[type=submit]")!.click();
    await until(() => expect(main(capture.el)).toContain(SAID));
    expect(button(capture.el, "Start again")).toBeTruthy();
  });
});

describe("moving a folder", () => {
  it("whose Reload ends the session: a reload alone goes on in it, refused the same", async () => {
    const { el, client } = await tab("/folder?path=teamed", "Open");
    await until(() => expect(button(el, "Move folder…")).toBeTruthy());
    button(el, "Move folder…")!.click();
    await until(() => expect(field(el, "New path")).toBeTruthy());
    type(field(el, "New path"), "team/teamed");
    await until(() => expect(button(el, "Show what would move")!.disabled).toBe(false));
    el.querySelector(".dw-move-folder")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await until(() => expect(main(el)).toContain("would go from"));
    // The folder's own list may have a button of the same name.
    button(el.querySelector(".dw-move-folder")!, "Show them")!.click();
    await until(() => expect(button(el, "Reload")).toBeTruthy());
    const reload = vi.spyOn(location, "reload").mockImplementation(() => {});
    const was = client.sessionId;
    button(el, "Reload")!.click();
    await until(() => expect(reload).toHaveBeenCalled());
    expect(sessionStorage.getItem(KEPT)).toBeNull();
    const old = new DocsworthClient({ url: origin, token, session: was });
    await old.call("ui_page", { id: "index" });
    expect(old.sessionId).not.toBe(was);
  });
});
