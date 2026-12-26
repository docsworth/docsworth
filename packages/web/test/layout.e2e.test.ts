// @vitest-environment node
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../../../src/core/acl.js";
import { LOCAL_IDENTITY } from "../../../src/core/identity.js";
import { type Serving, startServer } from "../../../src/core/serve/server.js";
import { copyAcme, fixedIdentity, NOW } from "../../../test/helpers.js";
import { Chrome, findChrome, until } from "../../extension/test/cdp.js";

// Where things are on the edit and capture screens, which happy-dom can't say: it lays nothing out. The
// app built from this checkout's source, served by the real `docsworth serve`, in a real Chrome.

const WEB = fileURLToPath(new URL("..", import.meta.url));
const CHROME = findChrome();
if (!CHROME && process.env.CI) throw new Error("CI needs a Chrome for the web app's layout test: set CHROME_PATH");
if (!CHROME) console.warn("layout.e2e.test.ts: skipped, no Chrome found (set CHROME_PATH)");

/** A person at their own folder, who can save to it. */
const ME: Identity = { ...LOCAL_IDENTITY, login: "sam", teams: new Set(["platform"]), canWrite: true };

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** How much of its height is on screen: in the window under the header, and in the area that scrolls. */
  seen: number;
}
interface Layout {
  /** The window's height, and the document's, more if the page scrolls. */
  window: number;
  page: number;
  text: Box;
  preview: Box;
  save: Box;
  line: Box;
}

describe.skipIf(!CHROME)("the edit and capture screens, laid out", () => {
  let chrome: Chrome;
  let serve: Serving;
  let acme: ReturnType<typeof copyAcme>;
  let webRoot = "";
  let origin = "";
  const token = randomBytes(32).toString("base64url");
  let context = "";
  let tab = "";

  beforeAll(async () => {
    webRoot = mkdtempSync(join(tmpdir(), "docsworth-web-layout-"));
    await build({ root: WEB, configFile: join(WEB, "vite.config.ts"), logLevel: "silent", build: { outDir: webRoot, emptyOutDir: true } });
    acme = copyAcme();
    serve = await startServer({
      root: acme.root,
      identity: fixedIdentity(ME),
      who: ME,
      audit: null,
      includeQueries: false,
      now: () => NOW,
      port: 0,
      token,
      extensions: new Set(),
      webRoot,
      log: () => {},
    });
    origin = `http://127.0.0.1:${serve.port}`;
    chrome = Chrome.launch(CHROME!);
  }, 180_000);

  afterAll(async () => {
    await chrome?.close();
    await serve?.close();
    acme?.cleanup();
    if (webRoot) rmSync(webRoot, { recursive: true, force: true });
  }, 60_000);

  const run = <T>(js: string) => chrome.eval<T>(tab, js);

  /**
   * The screen at `path` in a window of this size, or with `touch` on a phone of it, once the real editor is in place.
   * In a browser context of its own, the last one disposed of, which closes its page without asking about an unsaved
   * change. Chrome can hold a navigation for good where the page it leaves asks that, or has just stopped asking.
   */
  async function open(path: string, width: number, height: number, touch = false) {
    if (context) await chrome.send("Target.disposeBrowserContext", { browserContextId: context });
    ({ browserContextId: context } = await chrome.send("Target.createBrowserContext", {}, undefined, 60_000));
    const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank", browserContextId: context }, undefined, 60_000);
    tab = await chrome.attach(targetId);
    await chrome.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: touch }, tab);
    await chrome.send("Emulation.setTouchEmulationEnabled", { enabled: touch, maxTouchPoints: touch ? 5 : 1 }, tab);
    await chrome.send("Page.navigate", { url: `${origin}${path}#t=${token}` }, tab, 60_000);
    await until(`the editor at ${path}`, async () => ((await run(`location.pathname === ${JSON.stringify(path)} && !!document.querySelector(".dw-editor-host")?.shadowRoot?.querySelector(".cm-content")`)) ? true : undefined), 30_000);
  }

  const layout = () =>
    run<Layout>(`(() => {
      const under = document.querySelector("header").getBoundingClientRect().bottom;
      const box = (el) => {
        const { top, bottom, left, right } = el.getBoundingClientRect();
        // The editor's is in a shadow root, which closest() doesn't look out of.
        const area = (el.getRootNode().host ?? el).closest(".dw-edit-scroll")?.getBoundingClientRect() ?? { top: under, bottom: innerHeight };
        return { top, bottom, left, right, seen: Math.max(0, Math.min(bottom, area.bottom, innerHeight) - Math.max(top, area.top, under)) };
      };
      return {
        window: innerHeight,
        page: document.documentElement.scrollHeight,
        text: box(document.querySelector(".dw-editor-host").shadowRoot.querySelector(".cm-editor")),
        preview: box(document.querySelector(".dw-edit-preview")),
        save: box(document.querySelector("button[type=submit]")),
        line: box(document.querySelector("#dw-edit-why, #dw-capture-why")),
      };
    })()`);
  /** Cmd-S, or Ctrl-S on this system, as a person presses it. */
  async function pressSave() {
    const key = { key: "s", code: "KeyS", windowsVirtualKeyCode: 83, modifiers: process.platform === "darwin" ? 4 : 2 };
    await chrome.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key }, tab);
    await chrome.send("Input.dispatchKeyEvent", { type: "keyUp", ...key }, tab);
  }
  const TEXT = `document.querySelector(".dw-editor-host").shadowRoot.querySelector(".cm-content")`;

  /**
   * The page changed here and, meanwhile, on disk; then a save by `press`, from the top of the page. It's refused, and
   * what the refusal means, the form's last words, comes into view, with nothing over it.
   */
  async function refused(press: () => Promise<unknown>) {
    const file = join(acme.root, "knowledge/runbooks/deploy-production.md");
    const was = readFileSync(file, "utf8");
    try {
      await run(`${TEXT}.focus()`);
      await chrome.send("Input.insertText", { text: "New " }, tab);
      await run(`document.querySelector("input[name=reason]").focus()`);
      await chrome.send("Input.insertText", { text: "a reason" }, tab);
      await until("a change to save", async () => ((await run(`!document.querySelector("button[type=submit]").matches(":disabled, [aria-disabled=true]")`)) ? true : undefined));
      writeFileSync(file, was.replace("# Deploy to production\n", "# Deploying to production\n"));
      await run(`${TEXT}.focus({ preventScroll: true }), scrollTo(0, 0)`);
      await press();
      const means = `[...document.querySelectorAll(".dw-edit-save > .dw-note")].at(-1)`;
      await until("the refusal", async () => ((await run<string>(`${means}?.textContent ?? ""`)).includes("doesn't match") ? true : undefined), 20_000);
      await until("the refusal, in view", async () =>
        (await run(`((note) => {
          const { top, bottom, left } = note.getBoundingClientRect();
          return [top + 2, bottom - 2].every((y) => note.contains(document.elementFromPoint(left + 20, y)));
        })(${means})`)) ? true : undefined,
      );
    } finally {
      writeFileSync(file, was);
    }
  }

  /** All of it on screen. */
  const whole = (b: Box) => b.bottom > b.top && Math.abs(b.seen - (b.bottom - b.top)) < 1;

  it("editing on a desktop: the text and its preview take most of the window, side by side, and nothing scrolls to Save", async () => {
    await open("/p/rb-deploy-prod/edit", 1440, 900);
    const at = await layout();
    expect(at.page).toBeLessThanOrEqual(at.window);
    expect(at.text.seen).toBeGreaterThan(at.window / 2);
    expect(at.preview.seen).toBeGreaterThan(at.window / 2);
    expect(at.preview.left).toBeGreaterThanOrEqual(at.text.right);
    expect([whole(at.text), whole(at.preview), whole(at.save), whole(at.line)]).toEqual([true, true, true, true]);

    // Details open: less of it, but the text and Save are both still there.
    await run(`document.querySelector(".dw-title-field button").click()`);
    await until("the fields", async () => ((await run(`!document.querySelector("#dw-edit-fields").hidden`)) ? true : undefined));
    const open_ = await layout();
    expect(open_.text.top).toBeGreaterThan(at.text.top);
    expect(open_.text.seen).toBeGreaterThan(200);
    expect(whole(open_.save)).toBe(true);
  }, 90_000);

  it("editing in a narrow window: the text is on the first screen, its preview under it, and Save in reach", async () => {
    await open("/p/rb-deploy-prod/edit", 390, 844);
    const at = await layout();
    expect(at.page).toBeLessThanOrEqual(at.window);
    expect(at.text.seen).toBeGreaterThan(200);
    // A box of its own, 55% of the window, however long the text.
    expect(at.text.bottom - at.text.top).toBeLessThan(at.window * 0.6);
    expect(at.preview.top).toBeGreaterThanOrEqual(at.text.bottom);
    expect([whole(at.save), whole(at.line)]).toEqual([true, true]);
  }, 90_000);

  it("editing in a short window, under many messages: the text keeps its height, and the messages scroll to above Save", async () => {
    await open("/p/rb-deploy-prod/edit", 1024, 500);
    const last = await run<number>(`(() => {
      const section = document.querySelector(".dw-edit > section");
      for (let i = 0; i < 5; i++) {
        const note = section.appendChild(document.createElement("div"));
        note.className = "dw-note dw-error";
        note.textContent = "A message about the text, long enough to take a line or two of a column this narrow.";
      }
      section.lastElementChild.scrollIntoView({ block: "end" });
      return section.lastElementChild.getBoundingClientRect().bottom;
    })()`);
    const at = await layout();
    expect(at.text.bottom - at.text.top).toBeGreaterThan(100);
    expect(at.preview.bottom - at.preview.top).toBeGreaterThan(290);
    expect(whole(at.save)).toBe(true);
    expect(last).toBeLessThanOrEqual(at.save.top);
  }, 90_000);

  it("editing at 400% zoom: one page, with room for the text and Save at its end", async () => {
    await open("/p/rb-deploy-prod/edit", 360, 225);
    const top = await layout();
    expect(top.page).toBeGreaterThan(top.window);
    // In view, most of the window is the text's: nothing keeps a strip of it for itself.
    await run(`document.querySelector(".dw-editor-host").scrollIntoView({ block: "center" })`);
    expect((await layout()).text.seen).toBeGreaterThan(100);
    await run("scrollTo(0, document.documentElement.scrollHeight)");
    expect(whole((await layout()).save)).toBe(true);

    await refused(pressSave);
  }, 90_000);

  // Where the rest of a phone's edit screen is, phone.e2e.test.ts has.
  it("editing on a phone: a refused save comes into view, a long way down from where Save was pressed", async () => {
    await open("/p/rb-deploy-prod/edit", 375, 812, true);
    await refused(() => run(`document.querySelector("button[type=submit]").click()`));
  }, 90_000);

  it("writing a new page: the text and its preview keep a height of their own, and Cmd-S brings what's missing into view", async () => {
    await open("/capture", 1440, 900);
    const at = await layout();
    // 70% of the window, whatever the edit screen's are.
    expect([at.text.bottom - at.text.top, at.preview.bottom - at.preview.top].map(Math.round)).toEqual([expect.closeTo(630, -1), expect.closeTo(630, -1)]);
    expect(at.line.seen).toBe(0);
    const needs = "A title is needed. Say why it's needed.";
    await until("the owning teams, one picked", async () => ((await run<string>(`document.querySelector("#dw-capture-why").textContent`)) === needs ? true : undefined));
    await run(`${TEXT}.focus()`);
    await pressSave();
    await until("the line, in view", async () => (whole((await layout()).line) ? true : undefined));
    expect(await run<string>(`document.querySelector("#dw-capture-why[role=alert]")?.textContent`)).toBe(needs);
  }, 90_000);
});
