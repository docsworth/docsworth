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
import { copyAcme, fixedIdentity, NOW, page } from "../../../test/helpers.js";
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
    // Long enough that the editor draws only some of it.
    const long = Array.from({ length: 200 }, (_, n) => `\n## Part ${n + 1}\n\nSome words.\n`).join("");
    writeFileSync(join(acme.root, "knowledge/long.md"), page({ id: "gd-long", title: "A long page", type: "guide", owner_team: "platform" }, `# A long page\n${long}`));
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
   * what came of that, the form's last words, comes into view, with nothing over it.
   */
  async function refused(press: () => Promise<unknown>) {
    const file = join(acme.root, "knowledge/runbooks/deploy-production.md");
    const was = readFileSync(file, "utf8");
    try {
      await run(`${TEXT}.focus()`);
      await chrome.send("Input.insertText", { text: "New " }, tab);
      await until("a change to save", async () => ((await run(`!document.querySelector("button[type=submit]").matches(":disabled, [aria-disabled=true]")`)) ? true : undefined));
      writeFileSync(file, was.replace("Production deploys go", "All production deploys go"));
      await run(`${TEXT}.focus({ preventScroll: true }), scrollTo(0, 0)`);
      await press();
      const means = `[...document.querySelectorAll(".dw-edit-save > .dw-note")].at(-1)`;
      await until("the refusal", async () => ((await run<string>(`${means}?.textContent ?? ""`)).includes("Nothing is saved yet") ? true : undefined), 20_000);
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

  it("the header: the logo by the name, alone where a repository switch needs the name's room, and all of it in one row", async () => {
    await open("/p/gd-long/edit", 1400, 800);
    const logo = await run<{ type: string | null; svg: string }>(`fetch(/url\\("(.+)"\\)/.exec(getComputedStyle(document.querySelector(".dw-brand"), "::before").backgroundImage)[1]).then(async (r) => ({ type: r.headers.get("content-type"), svg: await r.text() }))`);
    expect(logo).toEqual({ type: "image/svg+xml", svg: readFileSync(join(WEB, "../ui/src/logo-small.svg"), "utf8") });
    // This server has one repository, so the switch is put in by hand, where the app has it.
    const header = async (width: number, several: boolean) => {
      await chrome.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false }, tab);
      return run<{ brand: number; over: string[] }>(`(() => {
        const header = document.querySelector(".dw-header"), brand = header.querySelector(".dw-brand");
        header.querySelector(".dw-repo-switch")?.remove();
        if (${several}) {
          const choice = Object.assign(document.createElement("select"), { className: "dw-repo-switch" });
          choice.add(new Option("engineering-knowledge-base"));
          brand.after(choice);
        }
        const parts = [...header.children].map((e) => ({ name: e.className, at: e.getBoundingClientRect() })).filter((p) => p.at.width);
        return { brand: brand.getBoundingClientRect().width, over: parts.filter((p, i) => p.at.right > (parts[i + 1]?.at.left ?? innerWidth) + 0.5).map((p) => p.name) };
      })()`);
    };
    for (const [width, several, shows] of [[1400, false, "both"], [1000, false, "both"], [800, false, "both"], [1400, true, "both"], [1199, true, "logo"], [1000, true, "logo"], [999, true, "neither"], [800, true, "neither"]] as const) {
      const { brand, over } = await header(width, several);
      expect([brand > 90 ? "both" : brand === 24 ? "logo" : brand === 0 ? "neither" : brand, over], `${width} px, ${several ? "several repositories" : "one"}`).toEqual([shows, []]);
    }
  }, 60_000);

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

  it("writing HTML in a page: its links' anchors are looked for there, and nothing it names is fetched or run", async () => {
    await open("/p/rb-deploy-prod/edit", 1440, 900);
    const asked: string[] = [];
    chrome.on("Network.requestWillBeSent", (p, sessionId) => {
      if (sessionId === tab) asked.push(new URL(p.request.url).pathname);
    });
    await chrome.send("Network.enable", {}, tab);
    // The control: a picture asked for in the app's own page is seen here.
    await run(`void (new Image().src = "/seen-control.png")`);
    await until("the control's request", async () => (asked.includes("/seen-control.png") ? true : undefined));
    // On this server, so its Content-Security-Policy would let each of them through.
    const html = `<a name="here"></a> <img src="/seen-image.png" srcset="/seen-srcset.png 2x" onerror="fetch('/seen-error')"> <iframe src="/seen-frame"></iframe> <video poster="/seen-poster.png" src="/seen-video"></video> <link rel="stylesheet" href="/seen-style.css"> <script src="/seen-script.js"></script>`;
    await run(`${TEXT}.focus()`);
    await chrome.send("Input.insertText", { text: `[a](#gone) [b](#here) ${html} ` }, tab);
    const line = `document.querySelector(".dw-link-check").textContent`;
    await until("the line about its links", async () => ((await run<string>(line)).includes("(#gone)") ? true : undefined));
    // The HTML was read: its anchor is found.
    expect(await run(line)).toBe("\u201ca\u201d (#gone) leads to no heading on this page.");
    await new Promise((r) => setTimeout(r, 500));
    expect(asked.filter((path) => path.startsWith("/seen-"))).toEqual(["/seen-control.png"]);
  }, 60_000);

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

  it("someone else's change to the same line: both sides beside each other, all of it on screen, and the text goes on from there", async () => {
    const file = join(acme.root, "knowledge/runbooks/deploy-production.md");
    const was = readFileSync(file, "utf8");
    try {
      await open("/p/rb-deploy-prod/edit", 1440, 900);
      await run(`${TEXT}.focus()`);
      await chrome.send("Input.insertText", { text: "New " }, tab);
      writeFileSync(file, was.replace("# Deploy to production\n", "# Deploying to production\n"));
      await until("a change to save", async () => ((await run(`!document.querySelector("button[type=submit]").disabled`)) ? true : undefined));
      await run(`${TEXT}.focus()`);
      await pressSave();
      await until("the choices", async () => ((await run(`!!document.querySelector("dialog[open] .dw-clash")`)) ? true : undefined), 20_000);
      const [now, mine, dialog] = await run<DOMRect[]>(`[...document.querySelectorAll("dialog .dw-clash pre"), document.querySelector("dialog")].map((e) => e.getBoundingClientRect().toJSON())`);
      expect([now!.top === mine!.top, now!.right < mine!.left, dialog!.top >= 0, dialog!.bottom <= 900]).toEqual([true, true, true, true]);
      // Nothing chosen: the browser says which, and it stays.
      await run(`document.querySelector("dialog button[type=submit]").click()`);
      expect(await run(`!!document.querySelector("dialog[open]")`)).toBe(true);
      await run(`document.querySelector("dialog input[value=mine]").click(), document.querySelector("dialog button[type=submit]").click()`);
      await until("the note", async () => ((await run<string>(`document.querySelector(".dw-edit-save > .dw-note")?.textContent ?? ""`)).includes("Nothing is saved yet") ? true : undefined));
      // The focus is in the text again, where it was, and typing goes on there.
      await chrome.send("Input.insertText", { text: "and better " }, tab);
      expect(await run(`${TEXT}.querySelector(".cm-line").textContent`)).toBe("New and better # Deploy to production");
    } finally {
      writeFileSync(file, was);
    }
  }, 90_000);

  it("finds what the editor hasn't drawn: by Cmd-F, over the text, and gives the text back its focus", async () => {
    await open("/p/gd-long/edit", 1440, 900);
    await run(`${TEXT}.focus()`);
    expect(await run(`${TEXT}.textContent.includes("## Part 180")`)).toBe(false);
    const key = { key: "f", code: "KeyF", windowsVirtualKeyCode: 70, modifiers: process.platform === "darwin" ? 4 : 2 };
    await chrome.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key }, tab);
    await chrome.send("Input.dispatchKeyEvent", { type: "keyUp", ...key }, tab);
    await chrome.send("Input.insertText", { text: "Part 180" }, tab);
    const ROOT = `document.querySelector(".dw-editor-host").shadowRoot`;
    // Drawn in one frame and brought into view in the next.
    await until("what's found, in view", async () => ((await run(`${ROOT}.querySelector(".cm-searchMatch-selected")?.getBoundingClientRect().top < innerHeight`)) ? true : undefined));
    const [bar, found, text] = await run<DOMRect[]>(`[".cm-find", ".cm-searchMatch-selected", ".cm-scroller"].map((s) => ${ROOT}.querySelector(s).getBoundingClientRect().toJSON())`);
    expect([bar!.bottom <= text!.top + 1, bar!.height < 50, found!.top > text!.top, found!.bottom < text!.bottom], JSON.stringify({ bar, found, text })).toEqual([true, true, true, true]);
    const escape = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
    await chrome.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...escape }, tab);
    await chrome.send("Input.dispatchKeyEvent", { type: "keyUp", ...escape }, tab);
    await chrome.send("Input.insertText", { text: "Section 180" }, tab);
    await until("it in the text", async () => ((await run<string>(`${TEXT}.textContent`)).includes("## Section 180") ? true : undefined));
    expect(await run(`${ROOT}.querySelector(".cm-find")`)).toBeNull();
  }, 90_000);

  // Where an input method puts text in, or a text expander may, the browser changes the page itself and the editor reads it back.
  // What the editor hasn't drawn is one element there, and the line break after that was lost: two lines became one, and were saved so.
  it.each<{ name: string; near: string; way: "at once" | "by an input method"; scrolledTo?: string }>([
    { name: "at the page's end", near: "Part 200\n\nSome words.\n", way: "at once" },
    { name: "at the end of a line half way", near: "Part 100", way: "at once" },
    { name: "at the page's end, by an input method", near: "Part 200\n\nSome words.\n", way: "by an input method" },
    { name: "at a line scrolled out of sight, which is drawn by itself", near: "Part 60", way: "at once", scrolledTo: "Part 150" },
  ])("takes several lines the browser puts in $name, and loses no line break elsewhere; one undo takes them out", async ({ near, way, scrolledTo }) => {
    await open("/p/gd-long/edit", 1440, 900);
    const VIEW = `(${TEXT}.cmTile?.view ?? ${TEXT}.cmView?.view)`;
    const text = () => run<string>(`${VIEW}.state.doc.toString()`);
    /** The top of the page not drawn, and `what` drawn under it, by `getThere` each time it's looked for. */
    const drawn = (what: string, getThere = "") => until(`${what} on screen`, async () => ((await run(`${getThere}; ${TEXT}.firstElementChild.className === "cm-gap" && [...${TEXT}.children].some((e) => e.textContent.includes(${JSON.stringify(what)}))`)) ? true : undefined));
    const before = await text();
    const at = before.indexOf(near) + near.length;
    expect(at).toBeGreaterThan(near.length);
    await run(`${TEXT}.focus(), ${VIEW}.dispatch({ selection: { anchor: ${at} }, scrollIntoView: true })`);
    await drawn(near.split("\n")[0]!);
    if (scrolledTo) {
      // Not once: on a busy machine the editor hasn't measured its lines yet, or its own scroll to the cursor is still to come.
      await drawn(scrolledTo, `${VIEW}.scrollDOM.scrollTop = ${VIEW}.lineBlockAt(${before.indexOf(scrolledTo)}).top`);
      expect(await run(`[...${TEXT}.children].map((e) => e.className === "cm-gap" ? "gap" : e.textContent).join("|")`)).toMatch(/^gap\|## Part 60\|gap\|/);
    }

    const lines = "See one.\n\nSee two.";
    if (way === "by an input method") await chrome.send("Input.imeSetComposition", { text: "See", selectionStart: 3, selectionEnd: 3 }, tab);
    await chrome.send("Input.insertText", { text: lines }, tab);
    await until("the lines", async () => ((await text()).includes("See two.") ? true : undefined));
    // Each line with its number, so a failure names the first that isn't as it was.
    const numbered = (t: string) => t.split("\n").map((line, n) => `${n + 1}: ${line}`);
    const [is, want] = [await text(), before.slice(0, at) + lines + before.slice(at)].map(numbered) as [string[], string[]];
    expect(is.find((line, n) => line !== want[n])).toBeUndefined();
    expect(is).toEqual(want);
    await chrome.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: process.platform === "darwin" ? 4 : 2 }, tab);
    await until("the page as it was", async () => ((await text()) === before ? true : undefined));
  }, 60_000);

  // In a real browser, whose clipboard, parser and Content-Security-Policy happy-dom hasn't.
  it("pastes what's copied from another page as Markdown, running and asking for nothing in it; undo gives the plain text, and so does pasting without formatting", async () => {
    await open("/p/gd-long/edit", 1440, 900);
    const editor = tab;
    // With Shift where the command is the one that has it: off a Mac, Chrome goes by those keys too, and with the command named would paste twice.
    const key = (session: string, letter: string, commands: string[], shift = false) => chrome.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: shift ? letter.toUpperCase() : letter, code: `Key${letter.toUpperCase()}`, windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0), modifiers: (process.platform === "darwin" ? 4 : 2) + (shift ? 8 : 0), commands: shift && process.platform !== "darwin" ? [] : commands }, session);
    const other = `<h2>Drain <em>a</em> node</h2><p>Read <a href="/runbook">this</a> and <a href="https://example.com/ask">ask</a>.<img src="https://example.com/tracker.png" alt=""></p><ul><li>one<ul><li><b>two</b></li></ul></li></ul><script>document.title = "ran"</script>`;
    const { targetId } = await chrome.send("Target.createTarget", { url: `data:text/html,${encodeURIComponent(other)}`, browserContextId: context }, undefined, 60_000);
    const from = await chrome.attach(targetId);
    await until("the other page", async () => ((await chrome.eval(from, `!!document.querySelector("ul ul")`)) ? true : undefined));
    await chrome.send("Emulation.setFocusEmulationEnabled", { enabled: true }, from);
    await chrome.eval(from, "getSelection().selectAllChildren(document.body)");
    await key(from, "c", ["copy"]);

    await chrome.send("Emulation.setFocusEmulationEnabled", { enabled: true }, editor);
    await chrome.send("Network.enable", {}, editor);
    const asked: string[] = [];
    chrome.on("Network.requestWillBeSent", (p: { request: { url: string } }, session) => void (session === editor && !p.request.url.startsWith(origin) && asked.push(p.request.url)));
    await run(`window.refused = []; addEventListener("securitypolicyviolation", (e) => window.refused.push(e.violatedDirective)); ${TEXT}.focus()`);
    const text = () => run<string>(`[...${TEXT}.querySelectorAll(".cm-line")].map((l) => l.textContent).join("\\n")`);
    const clear = async () => (await key(editor, "a", ["selectAll"]), await chrome.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }, editor));
    const plain = "Drain a node\nRead this and ask.\n\none\ntwo";
    await clear();
    await key(editor, "v", ["paste"]);
    await until("the Markdown", async () => ((await text()) === "## Drain _a_ node\n\nRead this and [ask](https://example.com/ask).\n\n- one\n  - **two**" ? true : undefined)).catch(async (e: Error) => { throw new Error(`${e.message}: ${await text()}`); });
    await key(editor, "z", []);
    await until("the plain text", async () => ((await text()) === plain ? true : undefined)).catch(async (e: Error) => { throw new Error(`${e.message}: ${JSON.stringify(await text())}`); });
    await clear();
    await key(editor, "v", ["pasteAndMatchStyle"], true);
    await until("the plain text again", async () => ((await text()) === plain ? true : undefined)).catch(async (e: Error) => { throw new Error(`${e.message}: ${JSON.stringify(await text())}`); });
    expect([asked, await run("window.refused"), await run("document.title")]).toEqual([[], [], "Docsworth"]);
  }, 90_000);

  // Here, as happy-dom's parser takes all but its cells out of a row, and doesn't read a style as a browser does.
  it("keeps each value under its heading where a row holds more than cells, or cells hidden in any way", async () => {
    await open("/p/gd-long/edit", 1440, 900);
    await run(`${TEXT}.focus()`);
    await chrome.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: process.platform === "darwin" ? 4 : 2, commands: ["selectAll"] }, tab);
    await chrome.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }, tab);
    await run(`(() => {
      const data = new DataTransfer();
      data.setData("text/html", '<table><tr><th>A</th><th>B</th></tr><tr><td>a</td><td rowspan="2">b</td></tr><tr><style></style><td style="display:/**/none">no</td><td style="display:none;display:bogus"></td><td style="display:none !important;display:table-cell"></td><td style="d\\\\69splay:none"></td><td>c</td></tr></table>');
      data.setData("text/plain", "A\\nB\\na\\nb\\nc");
      ${TEXT}.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    })()`);
    await until("the table", async () => ((await run<string>(`[...${TEXT}.querySelectorAll(".cm-line")].map((l) => l.textContent).join("\\n")`)).includes("| A | B |\n| --- | --- |\n| a | b |\n| c |  |") ? true : undefined)).catch(async (e: Error) => { throw new Error(`${e.message}: ${await run(`${TEXT}.textContent.slice(0, 300)`)}`); });
    // Drawn as another part of the table than it's written as, or as its own. (happy-dom doesn't know these.)
    const paste = async (html: string, plain: string) => {
      await run(`(() => {
        const view = ${TEXT}.cmTile?.view ?? ${TEXT}.cmView?.view;
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "" } });
        const data = new DataTransfer();
        data.setData("text/html", ${JSON.stringify(html)});
        data.setData("text/plain", ${JSON.stringify(plain)});
        ${TEXT}.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      })()`);
      return run<string>(`(${TEXT}.cmTile?.view ?? ${TEXT}.cmView?.view).state.doc.toString()`);
    };
    const drawn = (first: string, last: string) => `<table><tbody style="display: ${first}"><tr><td>1</td></tr></tbody><thead style="display: ${last}"><tr><th><b>A</b></th></tr></thead></table>`;
    expect(await paste(drawn("table-header-group", "table-header-group"), "1\nA")).toBe("1\nA");
    expect(await paste(drawn("table-row-group", "table-row-group"), "A\n1")).toBe("A\n1");
    expect((await paste(drawn("table-row-group", "table-header-group"), "A\n1")).trim()).toBe("| **A** |\n| --- |\n| 1 |");
    const cell = (style: string) => `<table><tr><th>A</th><th>B</th></tr><tr><td style="${style}">1</td><td><b>2</b></td></tr></table>`;
    for (const style of ["position: relative; inset-inline-start: 90px", "offset-path: path('M90 0 L99 0')"]) expect(await paste(cell(style), "A\nB\n1\n2"), style).toBe("A\nB\n1\n2");
    // A cell its style puts back, though it says it's hidden, has its column.
    expect((await paste('<table><tr><th>A</th><th>B</th></tr><tr><td hidden style="display: table-cell"></td><td><b>2</b></td></tr></table>', "A\nB\n2")).trim()).toBe("| A | B |\n| --- | --- |\n|  | **2** |");
    expect((await paste(cell("inset-inline-start: 0px; position: relative; offset-path: none"), "A\nB\n1\n2")).trim()).toBe("| A | B |\n| --- | --- |\n| 1 | **2** |");
  }, 90_000);

  // Here too: happy-dom's own cost would hide the paste's. Each on a page of its own, with a time limit of its own: all in one
  // test took 125 of its 150 seconds on CI, and a slow runner ran out (2026-12-31).
  const took = (html: string, plain: string) =>
    run<number>(`new Promise((done) => {
      const data = new DataTransfer();
      data.setData("text/html", ${html});
      data.setData("text/plain", ${plain});
      ${TEXT}.focus();
      const from = performance.now();
      ${TEXT}.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      done(performance.now() - from);
    })`);
  /** What some 115,000 tags of any kind take, which is nearly all that's read: these, as many side by side as are joined. */
  let any = 0;
  it("reads as much HTML of any kind, to hold the slow kinds to", async () => {
    const ANY = [`"<p><b>x</b> y</p>".repeat(28000)`, `"x y\\n".repeat(28000)`] as const;
    await open("/p/gd-long/edit", 1440, 900);
    any = Math.min(await took(...ANY), await took(...ANY));
    expect(any).toBeGreaterThan(0);
  }, 60_000);
  it.each([
    ["looks with nothing in them", `"<p><b>x</b>" + "<b></b><i></i>".repeat(8000) + "y</p>"`, `"xy"`],
    ["looks inside words", `"<b>x</b>a".repeat(28000)`, `"xa".repeat(28000)`],
    ["links in one line", `'<a href="https://example.com/a">x</a> '.repeat(28000)`, `"x ".repeat(28000)`],
    ["a word in many texts, before many words", `"<p><b>" + "<i>x</i>".repeat(20000) + "</b>" + " y".repeat(900000) + "</p>"`, `"x ".repeat(20000) + "y ".repeat(900000)`],
    ["tables in captions", `"<table><caption>".repeat(30) + "c" + "</caption><tr><td>x</td></tr></table>".repeat(30)`, `"c" + " x".repeat(30)`],
    ["spaces of another kind", `"<b>x</b><table><tr><td>a" + "\\u2003".repeat(300000) + "b</td></tr></table>"`, `"x a b"`],
    ["lines in code", `"<b>x</b><pre>a" + "\\n".repeat(300000) + "b</pre>"`, `"x\\na" + "\\n".repeat(300000) + "b"`],
    ["long numbered lists", `("<ol>" + "<li>x</li>".repeat(7000) + "</ol>").repeat(8)`, `"x\\n".repeat(56000)`],
    ["drawings in drawings", `"<b>y</b>" + "<svg>".repeat(70) + "<text>x</text>".repeat(50000) + "</svg>".repeat(70)`, `"y"`],
    ["headings in a line", `"<b><h1 style='display:inline'></h1></b>".repeat(28000)`, `"x"`],
    ["headings in a line after a word", `"x" + "<h1 style='display:inline'></h1>".repeat(55000)`, `"x"`],
    ["headings far from a long gap", `(function t(d) { return d ? "<span>" + t(d - 1) + t(d - 1) + "</span>" : "<span><h1 style='display:inline'></h1></span>" })(13) + "<span>" + " ".repeat(3000000) + "</span>"`, `"x"`],
    ["comments before lists", `"<b>x</b><ul data-indent='0'><li>x</li>" + "<!---->".repeat(58000) + "</ul>" + "<ul data-indent='1'><li>x</li></ul>".repeat(14000)`, `"x\\n".repeat(14002)`],
    ["lists apart", `"<b>x</b>" + "<ul data-indent=0></ul> ".repeat(59000)`, `"x"`],
    ["line breaks far in", `"<b>".repeat(70) + "<br>".repeat(118000) + "x" + "</b>".repeat(70)`, `"x"`],
    ["tags left open", `"<b>x</b>" + "<div title='</div>'>".repeat(58000)`, `"x"`],
    ["a choice with thousands in it", `"<b>x</b><option title='</option>'>" + "<select></select>".repeat(28000) + "</option>"`, `"x"`],
    ["a wide cell, then rows", `"<b>x</b><table><tr><td colspan=49000>y</td></tr>" + "<tr></tr>".repeat(49000) + "</table>"`, `"x y"`],
    ["code in a long name", `"<b>x</b><div class='" + " ".repeat(20000000) + "'>" + "<pre>y</pre>".repeat(5000) + "</div>"`, `"x"`],
    ["code in a tag with thousands of attributes", `"<b>x</b><div " + Array.from({ length: 200000 }, (_, i) => "a" + i).join(" ") + ">" + "<pre>y</pre>".repeat(28000) + "</div>"`, `"x"`],
    ["spaces in a line's code", `"<p><b>x</b> <code>a" + " ".repeat(300000) + "b</code></p>"`, `"x a b"`],
    ["pieces of code in one line", `"<p>" + "<code>x</code> ".repeat(28000) + "</p>"`, `"x ".repeat(28000)`],
    ["pieces of code in one word, each a word", `"<p>" + "<code>x</code>".repeat(50000) + "</p>"`, `"x ".repeat(50000)`],
    ["pieces of code in one word", `"<b>x</b> " + "<code>x</code>".repeat(28000)`, `"x " + "x".repeat(28000)`],
    ["lists one after another", `"<b>w</b> " + " <ol data-indent=2><img alt=x>|</ol> ".repeat(28000)`, `"w " + "| ".repeat(28000)`],
    ["elements far in", `"<b>x</b>" + "<div>".repeat(70) + "<details open></details><p></p>".repeat(25000) + "</div>".repeat(70)`, `"x"`],
    ["looks that touch", `"<p>" + "<b>x</b>".repeat(28000) + "</p>"`, `"x".repeat(28000)`],
    ["lines that show", `"<b>x</b>" + ('<div style="white-space:pre">' + "y\\n".repeat(100) + "</div>").repeat(1150)`, `"x\\n" + "y\\n".repeat(115000)`],
    ["summaries far in", `"<b>x</b>" + "<summary>".repeat(75) + "<input type=checkbox>".repeat(30000) + "</summary>".repeat(75)`, `"x"`],
    ["long addresses", `"<b>x</b>" + ('<p><a href="https://example.com/?' + "a&".repeat(3900) + '">y</a></p>').repeat(3700)`, `"x\\n" + "y\\n".repeat(3700)`],
    ["texts before lists", `"<ul data-indent=0><li>x</li>" + "a<wbr>".repeat(39000) + "</ul>" + "<ul data-indent=1></ul>".repeat(39000)`, `"x"`],
    ["a table's cells, each with a style", `'<b>x</b><table>' + ('<tr>' + '<td style="border: 1px solid; padding: 6px">y</td>'.repeat(8) + "</tr>").repeat(5000) + "</table>"`, `"x\\n" + "y\\n".repeat(40000)`],
    ["a heading's long style", `'<table><tr><th style="--x:' + "a".repeat(5000000) + '">x</th></tr>' + "<tr><td>y</td></tr>".repeat(10000) + "</table>"`, `"x\\n" + "y\\n".repeat(10000)`],
    ["lines far in boxes", `'<div style="white-space:pre">'.repeat(75) + "<b>x</b>" + "\\n".repeat(1200000) + "</div>".repeat(75)`, `"x"`],
    ["styles", `"<b>x</b>" + "<font><style>y</style></font>".repeat(28000)`, `"x"`],
    ["a table's heads", `"<b>x</b><table>" + "<thead></thead>".repeat(57000) + "</table>"`, `"x"`],
    ["lines far in code", `"<b>x</b>" + "<code>".repeat(75) + "\\n<wbr>".repeat(115000) + "</code>".repeat(75)`, `"x"`],
    ["a line's long code after a space", `'<b>y</b><p style="white-space:pre"><code> ' + "x".repeat(300000) + "</code></p>"`, `"y\\n " + "x".repeat(300000)`],
    ["lines before a line's code", `'<p style="white-space:pre-wrap"><b>x</b><code>' + "\\n".repeat(300000) + "a</code></p>"`, `"x" + "\\n".repeat(300000) + "a"`],
    ["lines before a word", `"<b>x</b>"`, `"\\n".repeat(300000) + "x "`],
    ["lines in a line's code", `"<b>x</b><code>a" + "\\n".repeat(300000) + "</code>"`, `"x a"`],
    ["line breaks apart", `"<b>x</b>" + " <br>".repeat(110000)`, `"x"`],
    ["a long address in many looks", `"<b><i>".repeat(35) + "<a href='https://example.com/" + "a".repeat(2000000) + "'>x</a>" + "</i></b>".repeat(35) + "a"`, `"xa"`],
    ["texts side by side", `"<b>y</b> " + "<span>word word word word word word </span>".repeat(50000)`, `"y " + "word ".repeat(300000)`],
    ["a cell far in", `"<b>y</b><table><tr><td>" + "<div>".repeat(70) + "<i>x</i> ".repeat(40000) + "</td></tr></table>"`, `"y " + "x ".repeat(40000)`],
    ["blocks before the code", `"<b>x</b><pre>" + "<div></div>".repeat(50000) + "<code>x</code>y</pre>"`, `"x xy"`],
    ["lists that say how far in they are", `Array.from({ length: 28000 }, (_, i) => '<ul data-indent="' + i + '"><li>x</li></ul>').join("")`, `"x\\n".repeat(28000)`],
  ])("reads HTML made to be slow in about the time as much of any takes: %s", async (_what, html, plain) => {
    await open("/p/gd-long/edit", 1440, 900);
    expect(any, "the test before these measures it").toBeGreaterThan(0);
    expect(await took(html, plain)).toBeLessThan(10 * Math.max(any, 100));
  }, 60_000);

  it("writing a new page: the text and its preview keep a height of their own, and Cmd-S brings what's missing into view", async () => {
    await open("/capture", 1440, 900);
    const at = await layout();
    // 70% of the window, whatever the edit screen's are.
    expect([at.text.bottom - at.text.top, at.preview.bottom - at.preview.top].map(Math.round)).toEqual([expect.closeTo(630, -1), expect.closeTo(630, -1)]);
    expect(at.line.seen).toBe(0);
    const needs = "A title is needed.";
    await until("the owning teams, one picked", async () => ((await run<string>(`document.querySelector("#dw-capture-why").textContent`)) === needs ? true : undefined));
    await run(`${TEXT}.focus()`);
    await pressSave();
    await until("the line, in view", async () => (whole((await layout()).line) ? true : undefined));
    expect(await run<string>(`document.querySelector("#dw-capture-why[role=alert]")?.textContent`)).toBe(needs);
  }, 90_000);
});
