// @vitest-environment node
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_IDENTITY } from "../../../src/core/identity.js";
import { DOCSWORTH_EXTENSION_ID } from "../../../src/core/serve/auth.js";
import type { Ask, DialogResult } from "../../../src/core/serve/dialog.js";
import { type Serving, startServer } from "../../../src/core/serve/server.js";
import { copyAcme, fixedIdentity, NOW } from "../../../test/helpers.js";
import { type TeamFixture, teamFixture } from "../../../test/team-fixture.js";
import { PENDING_TTL_MS } from "../src/contract.js";
import { Chrome, findChrome, until } from "./cdp.js";

// R15 and the handoff, in a real Chrome: the built extension, a fresh profile, and the real
// `docsworth serve` (in-process, with its dialog answered by this test, which clicks Allow once
// the options page says to, as a person would). The extension connects by its Connect button. A Gmail-shaped fixture is served at
// https://mail.google.com by request interception, so this proves the extension's mechanics
// against Gmail's origin, not that live Gmail still has the fixture's markup (README.md's
// Gmail checklist is for that). A nonce made here reaches the panel only by the real path:
// the page, the content script, the worker, storage.session, the panel.

const EXT = process.env.DOCSWORTH_EXTENSION_ROOT!;
const WEB = fileURLToPath(new URL("../../web", import.meta.url));
const CHROME = findChrome();
if (!CHROME && process.env.CI) throw new Error("CI needs a Chrome for the extension's end-to-end test, and the web app's restart test: set CHROME_PATH");
if (!CHROME) console.warn("chrome.e2e.test.ts: skipped, no Chrome found (set CHROME_PATH)");

const NONCE = `nonce-${randomUUID().slice(0, 8)}`;
const SUBJECT = `Re: Payments worker stuck after the deploy ${NONCE}`;
const THREAD = "https://mail.google.com/mail/u/0/#inbox/FMfcgzQZ";
const FIXTURE = readFileSync(join(EXT, "test/fixtures/gmail-thread.html"), "utf8").replace("SUBJECT_NONCE", NONCE);
// A docs page at another origin, for saving a page and a selection (R2–R7 of capture-to-kb).
const ARTICLE_URL = "https://docs.example.com/guides/tls?utm_source=newsletter&lang=en";
const ARTICLE = readFileSync(join(EXT, "test/fixtures/article.html"), "utf8").replaceAll("NONCE", NONCE);

/** Builds the extension once for this file: whichever of its Chromes starts first builds it. */
let built: Promise<void> | null = null;
const buildOnce = () =>
  (built ??= (async () => {
    const r = spawnSync("npm", ["run", "build"], { cwd: EXT, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`the extension didn't build:\n${r.stdout}${r.stderr}`);
  })());

/** Whether the page at `url` has loaded: a new tab is `complete` at first too, as an empty page with none of the extension's APIs. */
const loadedAt = (url: string) => `location.href === ${JSON.stringify(url)} && document.readyState === "complete"`;

describe.skipIf(!CHROME)("the extension in a real Chrome", () => {
  let chrome: Chrome;
  let serve: Serving;
  const dialogs: ((r: DialogResult) => void)[] = [];
  const ask: Ask = () => {
    let answer!: (r: DialogResult) => void;
    const done = new Promise<DialogResult>((r) => (answer = r));
    dialogs.push(answer);
    return { done, kill: () => undefined };
  };
  let acme: ReturnType<typeof copyAcme>;
  let extId = "";
  let origin = "";
  let token = "";
  let worker = "";
  let page = "";
  let isolated = 0;

  beforeAll(async () => {
    await buildOnce();

    chrome = Chrome.launch(CHROME!);
    // A cold Chrome on a CI runner took more than the default 20 s to answer this once.
    extId = (await chrome.send("Extensions.loadUnpacked", { path: join(EXT, "dist") }, undefined, 60_000)).id;
    expect(extId).toBe(DOCSWORTH_EXTENSION_ID); // the manifest's key pins it

    acme = copyAcme();
    token = randomBytes(32).toString("base64url");
    serve = await startServer({
      root: acme.root,
      identity: fixedIdentity(LOCAL_IDENTITY),
      who: LOCAL_IDENTITY,
      audit: null,
      includeQueries: false,
      now: () => NOW,
      port: 0,
      token,
      extensions: new Set(), // the pinned id needs no --allow-extension
      webRoot: null,
      log: () => {},
      pairing: { ask, label: "acme" },
    });
    origin = `http://127.0.0.1:${serve.port}`;

    worker = await attachWorker();
    // The server's address, as Advanced would save it (it isn't a secret); then Connect.
    await chrome.eval(worker, `chrome.storage.local.set({ server: ${JSON.stringify(origin)} })`);
    const options = await openPage("options.html");
    await until("the Connect button", async () => ((await chrome.eval<boolean>(options, "[...document.querySelectorAll('button')].some((b) => b.textContent === 'Connect')")) ? true : undefined));
    await chrome.eval(options, "[...document.querySelectorAll('button')].find((b) => b.textContent === 'Connect').click()");
    const waiting = await until("the wait for Allow", async () => (await chrome.eval<string | null>(options, "document.querySelector('[data-pair-waiting]')?.textContent ?? null")) ?? undefined);
    expect(waiting).toContain(`Click Allow in the Docsworth dialog for port ${serve.port}.`);
    expect(dialogs).toHaveLength(1);
    dialogs[0]!({ exitCode: 0, stdout: "Allow\nfalse\n", stderr: "" }); // the person clicks Allow
    await until("connected", async () => ((await chrome.eval<string>(options, "document.body.innerText")).includes("Connected.") ? true : undefined), 15_000);
    await chrome.send("Target.closeTarget", { targetId: optionsTarget });

    // The Gmail-shaped page, served at Gmail's origin.
    const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank" });
    page = await chrome.attach(targetId);
    chrome.on("Fetch.requestPaused", (p, sessionId) => {
      if (sessionId !== page) return;
      const isDoc = p.resourceType === "Document";
      void chrome.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: isDoc ? 200 : 404, responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }], body: Buffer.from(isDoc ? FIXTURE : "").toString("base64") }, page);
    });
    chrome.on("Runtime.executionContextCreated", (p, sessionId) => {
      if (sessionId === page && p.context.auxData?.type === "isolated" && p.context.origin === `chrome-extension://${extId}`) isolated = p.context.id;
    });
    await chrome.send("Fetch.enable", { patterns: [{ urlPattern: "https://mail.google.com/*" }] }, page);
    await chrome.send("Runtime.enable", {}, page);
    await chrome.send("Page.navigate", { url: THREAD }, page);
    await until("the Gmail button", async () => ((await chrome.eval(page, "!!document.querySelector('[data-docsworth]')")) ? true : undefined));
  }, 60_000);

  afterAll(async () => {
    await chrome?.close();
    await serve?.close();
    acme?.cleanup();
  });

  async function attachWorker() {
    const sw = await until("the extension's worker", async () => (await chrome.targets()).find((t) => t.type === "service_worker" && t.url === `chrome-extension://${extId}/background.js`));
    const w = await chrome.attach(sw.targetId);
    // A worker that has only just started can answer before its extension APIs are bound
    // ("chrome is not defined", seen once in CI): wait for them.
    await until("the worker's chrome.storage", async () => ((await chrome.eval<boolean>(w, "typeof chrome !== 'undefined' && !!chrome.storage")) ? true : undefined));
    return w;
  }
  let optionsTarget = "";
  /** One of the extension's pages, in a tab. */
  async function openPage(file: string) {
    const { targetId } = await chrome.send("Target.createTarget", { url: `chrome-extension://${extId}/${file}` });
    if (file === "options.html") optionsTarget = targetId;
    const session = await chrome.attach(targetId);
    await until(`${file} loaded`, async () => ((await chrome.eval<boolean>(session, loadedAt(`chrome-extension://${extId}/${file}`)).catch(() => false)) ? true : undefined));
    return session;
  }

  const panelTargets = async () => (await chrome.targets()).filter((t) => t.url === `chrome-extension://${extId}/sidepanel.html`);
  const sessionKeys = async () => Object.keys(await chrome.eval<Record<string, unknown>>(worker, "chrome.storage.session.get(null)"));

  it("ships the license notices of what its clean build bundles", () => {
    // The dist Chrome loaded, built clean above. Rolldown's module lists for its three builds
    // (2026-11-28): Preact and commonmark (with entities and mdurl) in the pages, Readability and
    // Turndown in capture.js, nothing in gmail.js; github-slugger for the page view's heading ids
    // (2026-12-01); and Docusaurus's admonitions, copied into the page view, with their icons,
    // GitHub's Octicons. Readability ships only the Apache header, so
    // the license itself follows it.
    const dist = join(EXT, "dist");
    const notices = readFileSync(join(dist, "THIRD-PARTY-NOTICES.txt"), "utf8");
    const headings = [...notices.matchAll(/^={80}\n(.+)\n={80}$/gm)].map((m) => m[1]!.replace(/^(\S+) \S+ (\(.+\))$/, "$1 $2"));
    expect(headings).toEqual([
      "@mozilla/readability (Apache-2.0)",
      "@primer/octicons (MIT)",
      "commonmark (BSD-2-Clause)",
      "docusaurus (MIT)",
      "entities (BSD-2-Clause)",
      "github-slugger (ISC)",
      "mdurl (MIT)",
      "preact (MIT)",
      "turndown (MIT)",
      "The Apache License 2.0, which @mozilla/readability names",
    ]);
    for (const line of ["Copyright (c) 2010 Arc90 Inc", "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION", "Copyright (c) 2015-present Jason Miller", "Copyright (c) 2017 Dom Christie", "Copyright (c) Facebook, Inc. and its affiliates.", "Copyright (c) 2020 GitHub Inc."]) expect(notices).toContain(line);
    expect(readdirSync(dist)).not.toContain(".vite"); // the builds' license data, once used
    // Vite reads only each package's license file. A NOTICE file (Apache-2.0's §4(d)) would have
    // to ship too. The tests run from the repository's root (setup.ts).
    for (const name of ["@mozilla/readability", "commonmark", "entities", "github-slugger", "mdurl", "preact", "turndown"]) expect(readdirSync(join("node_modules", name)).filter((f) => /^notice/i.test(f)), name).toEqual([]);
  });

  it("keeps the token out of the content script's reach, in its own world", async () => {
    // First, that this is the content script's world: it has the extension's id and sees the button.
    expect(isolated).toBeGreaterThan(0);
    expect(await chrome.eval(page, "[chrome.runtime.id, !!document.querySelector('[data-docsworth]')]", isolated)).toEqual([extId, true]);
    expect(await chrome.eval(page, "chrome.storage.session.get(null).then(() => 'read', (e) => e.message)", isolated)).toBe("Access to storage is not allowed from this context.");
    // It can read storage.local, so the token must never be there: only the address is.
    expect(await chrome.eval(page, "chrome.storage.local.get(null)", isolated)).toEqual({ server: origin });
    // And the token isn't in storage.session either: it's in the extension's own IndexedDB.
    expect(JSON.stringify(await chrome.eval(worker, "chrome.storage.session.get(null)"))).not.toContain(token);
    // And the page's own scripts have no extension API at all.
    expect(await chrome.eval(page, "typeof chrome === 'undefined' || typeof chrome.storage")).not.toBe("object");
  });

  it("opens nothing on a click a page script dispatched, even while a user gesture is live", async () => {
    // userGesture: the page has a live activation, as when a script clicks during a person's click.
    // Without the trusted-click check, that would open the panel; Chrome alone wouldn't stop it.
    await chrome.eval(page, "document.querySelector('[data-docsworth]').shadowRoot.querySelector('button').click()", undefined, { userGesture: true });
    await new Promise((r) => setTimeout(r, 1000));
    expect(await panelTargets()).toEqual([]);
    expect((await sessionKeys()).filter((k) => k.startsWith("pending:"))).toEqual([]);
  });

  it("opens the side panel on a trusted click, with the thread in a draft and related pages from the server", async () => {
    const box = await chrome.eval<{ x: number; y: number }>(page, "(() => { const r = document.querySelector('[data-docsworth]').shadowRoot.querySelector('button').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
    for (const type of ["mousePressed", "mouseReleased"]) await chrome.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 }, page);
    const [target] = await until("the side panel", async () => ((await panelTargets()).length ? await panelTargets() : undefined));
    const panel = await chrome.attach(target!.targetId);
    const titles = await until("the draft's title", async () => {
      const values = await chrome.eval<string[]>(panel, "[...document.querySelectorAll('input')].map((i) => i.value)");
      return values.includes(SUBJECT) ? values : undefined;
    });
    expect(titles).toContain(SUBJECT);
    // The panel called the server from the extension's origin: the capabilities and a search answered.
    await until("the server's answers", async () => {
      const text = await chrome.eval<string>(panel, "document.body.innerText");
      return text.includes("local mode") && /Already written down\?[\s\S]*(No citable page matched|\w)/.test(text) && !text.includes("Loading") ? text : undefined;
    }, 15_000);
    expect(await chrome.eval(page, "document.querySelector('[data-docsworth]').shadowRoot.querySelector('button').textContent")).toBe("Opened in Docsworth");
  });

  it("keeps the capture while it's on screen, with an alarm for its time limit, and the panel's session under its window", async () => {
    const keys = await sessionKeys();
    const pending = keys.filter((k) => k.startsWith("pending:"));
    expect(pending).toHaveLength(1);
    expect(keys.filter((k) => k.startsWith("session:"))).toHaveLength(1);
    expect(keys).toContain("paired");
    expect(keys).not.toContain("token");
    const alarms = await chrome.eval<{ name: string; scheduledTime: number }[]>(worker, "chrome.alarms.getAll()");
    expect(alarms.map((a) => a.name)).toEqual(pending);
    const at = await chrome.eval<number>(worker, `chrome.storage.session.get(${JSON.stringify(pending[0])}).then((r) => Object.values(r)[0].at)`);
    expect(alarms[0]!.scheduledTime).toBe(at + PENDING_TTL_MS + 1000);
  });

  it("shows the logo by its settings' name and on both its pages' tabs, from files Chrome can draw", async () => {
    const drawing = (f: string) => readFileSync(join(EXT, "../ui/src", f), "utf8");
    const built = (path: string) => readFileSync(join(EXT, "dist", path), "utf8");
    const options = await openPage("options.html");
    await until("the settings", async () => ((await chrome.eval<boolean>(options, "!!document.querySelector('.dw-logo')")) ? true : undefined));
    const shown = await chrome.eval<[string, number][]>(options, `Promise.all([document.querySelector("link[rel=icon]").href, /url\\("(.+)"\\)/.exec(getComputedStyle(document.querySelector(".dw-logo"), "::before").backgroundImage)[1]].map(async (src) => {
      const image = Object.assign(new Image(), { src });
      await image.decode();
      return [new URL(src).pathname, image.naturalWidth];
    }))`);
    // Beside the name, and no taller than its line: a few pixels more push Connect out of a short window.
    const laid = await chrome.eval<number[]>(options, `(() => {
      const h1 = document.querySelector(".dw-logo"), name = document.createRange(), line = h1.cloneNode(true);
      name.selectNodeContents(h1);
      const { left, height } = h1.getBoundingClientRect();
      const before = name.getBoundingClientRect().left - left;
      line.className = "";
      h1.replaceWith(line);
      return [before, height - line.getBoundingClientRect().height];
    })()`);
    expect(laid).toEqual([48, 0]);
    await chrome.send("Target.closeTarget", { targetId: optionsTarget });
    expect(shown.map(([path, width]) => [built(path), width > 0])).toEqual([[drawing("logo-small.svg"), true], [drawing("logo.svg"), true]]);
    expect(built("sidepanel.html")).toContain(`<link rel="icon" type="image/svg+xml" href="${shown[0]![0]}"`);
  });

  it("gives the capture again to a reloaded panel, and lets it go once the panel moves on", async () => {
    const [target] = await panelTargets();
    const panel = await chrome.attach(target!.targetId);
    // A reload, as "Start a new session" or another token does: the draft comes back.
    await chrome.eval(panel, "document.body.innerHTML = ''; setTimeout(() => location.reload(), 0); true");
    await until("the draft after the reload", async () => {
      const values = await chrome.eval<string[]>(panel, "[...document.querySelectorAll('input')].map((i) => i.value)").catch((): string[] => []);
      return values.includes(SUBJECT) ? values : undefined;
    }, 15_000);
    // Moving on to another view is being done with it.
    await chrome.eval(panel, "document.querySelector('.dw-brand').click(); true");
    await until("the capture to be let go", async () => ((await sessionKeys()).some((k) => k.startsWith("pending:")) ? undefined : true));
  });

  it("drops a waiting capture from the panel when its record is removed, and keeps the one on screen", async () => {
    const [target] = await panelTargets();
    const panel = await chrome.attach(target!.targetId);
    const windowId = await chrome.eval<number>(panel, "chrome.windows.getCurrent().then((w) => w.id)");
    const write = (id: string, title: string) =>
      chrome.eval(worker, `chrome.storage.session.set({ ${JSON.stringify(`pending:${id}`)}: ${JSON.stringify({ window: windowId, source: "selection", title, text: `${title}.`, url: "https://wiki.example.com/x", at: Date.now() })} })`);
    const text = () => chrome.eval<string>(panel, "document.body.innerText");
    await write("on-screen", "On screen");
    await until("the first capture on screen", async () => ((await text()).includes("From a page") ? true : undefined));
    await write("waiting", "Waiting");
    await until("the waiting notice", async () => ((await text()).includes("Another capture is waiting.") ? true : undefined));
    // Its record goes (the alarm's prune does this): so does the notice, and the draft stays.
    await chrome.eval(worker, `chrome.storage.session.remove(["pending:waiting", "pending:on-screen"])`);
    await until("the notice to go", async () => ((await text()).includes("waiting.") ? undefined : true));
    expect(await chrome.eval<string[]>(panel, "[...document.querySelectorAll('input')].map((i) => i.value)")).toContain("On screen");
  });

  describe("saving a page and a selection", () => {
    let article = "";
    let articleTab = "";
    const text = (session: string) => chrome.eval<string>(session, "document.body.innerText");
    const body = (session: string) => chrome.eval<string>(session, "[...document.querySelectorAll('textarea')].map((t) => t.value)[0] ?? ''");
    /** The page target's tab: Extensions.triggerAction takes a tab target, not a page. */
    const tabOf = async (url: string) => (await chrome.send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos.find((t: { url: string }) => t.url.startsWith(url))?.targetId as string | undefined;
    const openPage = async (url: string, html: string) => {
      const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank" });
      const session = await chrome.attach(targetId);
      chrome.on("Fetch.requestPaused", (p, sessionId) => {
        if (sessionId !== session) return;
        const isDoc = p.resourceType === "Document";
        void chrome.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: isDoc ? 200 : 404, responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }], body: Buffer.from(isDoc ? html : "").toString("base64") }, session);
      });
      await chrome.send("Fetch.enable", { patterns: [{ urlPattern: "https://docs.example.com/*" }] }, session);
      await chrome.send("Page.navigate", { url }, session);
      await until("the page to load", async () => ((await chrome.eval(session, "document.readyState")) === "complete" ? true : undefined));
      await chrome.send("Target.activateTarget", { targetId });
      return { session, targetId };
    };
    const panel = async () => chrome.attach((await until("the side panel", async () => (await panelTargets())[0]))!.targetId);
    const click = (session: string, label: string) => chrome.eval(session, `[...document.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(label)}).click(); true`);

    const opened: string[] = [];
    beforeAll(async () => {
      for (const t of await panelTargets()) await chrome.send("Target.closeTarget", { targetId: t.targetId });
      const a = await openPage(ARTICLE_URL, ARTICLE);
      article = a.session;
      opened.push(a.targetId);
      articleTab = (await until("the article's tab", () => tabOf("https://docs.example.com/guides/tls")))!;
    }, 30_000);

    // As found: no panel open, and none of these tabs. A panel the toolbar opened doesn't close
    // over the protocol (Target.closeTarget leaves it), so the worker closes it, as its X would.
    afterAll(async () => {
      await chrome.eval(worker, "chrome.windows.getAll().then((ws) => Promise.all(ws.map((w) => chrome.sidePanel.close({ windowId: w.id }).catch(() => undefined))))");
      for (const targetId of opened) await chrome.send("Target.closeTarget", { targetId }).catch(() => undefined);
      await until("the panel to close", async () => ((await panelTargets()).length ? undefined : true));
    });

    it("opens the panel from the worker on a toolbar click, which lets it read that tab", async () => {
      // Chrome's own click on the toolbar button, as a person's: it runs the worker's onAction.
      await chrome.send("Extensions.triggerAction", { id: extId, targetId: articleTab });
      const p = await panel();
      await until("the Save buttons", async () => ((await text(p)).includes("Save this page") ? true : undefined), 15_000);
      // Scrolled down, as a person reading it would be: what's off the page doesn't move with
      // the scroll, but a fixed box that's above the viewport stays there.
      expect(await chrome.eval(article, "scrollTo(0, 500), scrollY")).toBe(500);
      await click(p, "Save this page");
      const md = await until("the page's markdown in the draft", async () => {
        const b = await body(p);
        return b.includes(`VISIBLE-${NONCE}`) ? b : undefined;
      }, 15_000);
      // R6: its structure.
      expect(md).toContain('```sh\ncertbot renew --deploy-hook "systemctl reload envoy"\n```');
      expect(md).toContain("| Service | Port |\n| --- | --- |\n| edge-proxy | 443 |\n| admin | 9901 |");
      // A heading's anchor to itself is only text; a header block inside main stays; a web
      // component's code block, in its shadow root, is captured (MDN's pages are all three).
      expect(md).toContain("\n## Run the rotation\n");
      expect(md).toContain(`INTRO-${NONCE}: rotate before the window closes.`);
      expect(md).toContain(`\`\`\`http\nStrict-Transport-Security: SHADOW-${NONCE}\n\`\`\``);
      // R6, R14: the link and the source lose their tracking parameters.
      expect(md).toContain("[bastion guide](https://docs.example.com/guides/bastion?ref=docs)");
      expect(await chrome.eval(p, "[...document.querySelectorAll('input')].find((i) => i.type === 'url').value")).toBe("https://docs.example.com/guides/tls?lang=en");
      // R5: what's shown is kept, inline blocks under a font-size: 0 parent included...
      expect(md).toContain(`Gaps-closedVISIBLE-INLINE-${NONCE}`);
      // ...a closed <details>'s summary, an open one's content, a fixed box a transform holds...
      expect(md).toContain(`SUMMARY-${NONCE}`);
      expect(md).toContain(`OPEN-DETAILS-${NONCE}`);
      expect(md).toContain(`HELD-${NONCE}`);
      expect(md).toContain(`SLIDE-${NONCE}`);
      expect(md).toContain(`PICTURE-${NONCE}`);
      // ...and nothing the page hid from a person, nor its navigation (R7).
      for (const way of ["DISPLAY", "VISIBILITY", "OPACITY", "ATTR", "ARIA", "SRONLY", "CLIPRECT", "CLIPPATH", "OFFSCREEN", "ABOVE", "FONTSIZE", "CONTENTVIS", "CONTENTSVIS", "COLLAPSED", "FIXED", "FIXEDBELOW", "FIXEDLEFT", "FIXEDRIGHT", "TRANSLATE", "SCALE", "TEXTINDENT", "MARGIN", "INSCROLL", "ALT", "DETAILS", "DETAILSP", "SCRIPT", "TEMPLATE"])
        expect(md, way).not.toContain(`HIDDEN-${way}-${NONCE}`);
      for (const part of ["NAV-HEADER", "NAV-LINK", "FOOTER-ASIDE", "FOOTER"]) expect(md, part).not.toContain(`${part}-${NONCE}`);
      expect(await text(p)).toContain("From a page");
      // The panel searched for pages it may already be in, and offers to add it to each.
      await until("the matches", async () => ((await text(p)).includes("Add the capture here") || (await text(p)).includes("No citable page matched") ? true : undefined), 15_000);
    });

    it("saves the selection, cut at its edges, with its link", async () => {
      await chrome.eval(article, `(() => { const p = document.getElementById("first"); const r = document.createRange(); r.setStart(p.firstChild, p.firstChild.data.indexOf("Run it")); r.setEnd(p.lastChild, p.lastChild.data.indexOf(" first")); getSelection().removeAllRanges(); getSelection().addRange(r); return getSelection().toString().length; })()`);
      const p = await panel();
      await click(p, "Save the selection");
      const md = await until("the selection's markdown", async () => {
        const b = await body(p);
        return b.startsWith("Run it from a bastion host") ? b : undefined;
      }, 15_000);
      expect(md).toBe(`Run it from a bastion host with the platform team's credentials: VISIBLE-${NONCE}. See the [bastion guide](https://docs.example.com/guides/bastion?ref=docs)`);
    });

    it("reads no tab the person didn't click in, and says how to allow it", async () => {
      // Another tab of the same site: no toolbar or menu click there, so no activeTab.
      opened.push((await openPage("https://docs.example.com/other", "<!doctype html><title>Other</title><main><p>OTHER-TAB-TEXT</p></main>")).targetId);
      const p = await panel();
      await click(p, "Save this page");
      await until("the refusal", async () => ((await text(p)).includes("Docsworth can't read this tab yet") ? true : undefined), 15_000);
      expect(await body(p)).not.toContain("OTHER-TAB-TEXT");
    });

    it("keeps what a right-to-left page scrolls leftwards to", async () => {
      // A right-to-left page overflows to the left, before x = 0, and the person can scroll there.
      const rtl = await openPage("https://docs.example.com/rtl", `<!doctype html><html dir="rtl"><title>RTL</title><main><p>RTL-SHOWN</p><div style="width: 3000px; text-align: left">RTL-LEFT-${NONCE}</div></main></html>`);
      opened.push(rtl.targetId);
      expect(await chrome.eval(rtl.session, "document.querySelector('div').getBoundingClientRect().left")).toBeLessThan(-1000);
      await chrome.send("Extensions.triggerAction", { id: extId, targetId: (await until("the RTL tab", () => tabOf("https://docs.example.com/rtl")))! });
      const p = await panel();
      await click(p, "Save this page");
      const md = await until("the RTL page's markdown", async () => {
        const b = await body(p);
        return b.includes("RTL-SHOWN") ? b : undefined;
      }, 15_000);
      expect(md).toContain(`RTL-LEFT-${NONCE}`);
    });

    it("checks where things are drawn on a page whose root has no width", async () => {
      // The page's own root, at width 0 with its body still drawn, must not turn the checks of
      // where things are drawn off: they're what drops text placed off the page.
      const zero = await openPage("https://docs.example.com/zero", `<!doctype html><html style="width: 0"><title>Zero</title><body style="width: 760px"><main><p>ZERO-SHOWN</p><p>Shown, and <span style="position: absolute; left: -9999px">HIDDEN-ZEROROOT-${NONCE}</span> not.</p><h3 style="width: 200px; overflow: hidden; text-indent: -9999px">HIDDEN-ZEROINDENT-${NONCE}</h3></main></body></html>`);
      opened.push(zero.targetId);
      expect(await chrome.eval(zero.session, "[document.documentElement.getBoundingClientRect().width, document.body.getBoundingClientRect().width]")).toEqual([0, 760]);
      await chrome.send("Extensions.triggerAction", { id: extId, targetId: (await until("the zero-width tab", () => tabOf("https://docs.example.com/zero")))! });
      const p = await panel();
      await click(p, "Save this page");
      const md = await until("the zero-width page's markdown", async () => {
        const b = await body(p);
        return b.includes("ZERO-SHOWN") ? b : undefined;
      }, 15_000);
      expect(md).not.toContain(`HIDDEN-ZEROROOT-${NONCE}`);
      expect(md).not.toContain(`HIDDEN-ZEROINDENT-${NONCE}`);
    });
  });

  it("removes a capture past its time when its alarm fires, and leaves the rest", async () => {
    // Only the alarm may remove it here: an open panel's pull prunes stale captures too, and
    // would on the write's change event, so the panel is closed first.
    for (const t of await panelTargets()) await chrome.send("Target.closeTarget", { targetId: t.targetId });
    await until("the panel to close", async () => ((await panelTargets()).length ? undefined : true));
    // A capture made eleven minutes ago, in another window, and its alarm due shortly: Chrome
    // fires an unpacked extension's alarm without the 30-second minimum.
    const stale = { window: 999_999, source: "gmail", title: "stale", text: "x", url: "https://mail.google.com/mail/u/0/", at: Date.now() - PENDING_TTL_MS - 60_000 };
    await chrome.eval(worker, `chrome.storage.session.set({ "pending:stale": ${JSON.stringify(stale)} }).then(() => chrome.alarms.create("pending:stale", { when: Date.now() + 1500 }))`);
    expect(await sessionKeys()).toContain("pending:stale");
    await until("the alarm's prune", async () => ((await sessionKeys()).includes("pending:stale") ? undefined : true), 15_000);
    expect(await sessionKeys()).toContain("paired");
  });

  // What a Chrome restart does to the extension's storage: storage.session is emptied, and its
  // IndexedDB stays. (chrome.runtime.reload() would show the same, but a CDP-loaded extension
  // in headless Chrome doesn't bring its worker back.)
  const restartLike = async () => {
    for (const t of await panelTargets()) await chrome.send("Target.closeTarget", { targetId: t.targetId });
    await chrome.eval(worker, "chrome.storage.session.clear()");
    expect(await sessionKeys()).toEqual([]);
  };

  it("stays connected when storage.session is emptied, as by a Chrome restart: the token is in its IndexedDB", async () => {
    await restartLike();
    const panel = await openPage("sidepanel.html");
    await until("the panel, connected", async () => ((await chrome.eval<string>(panel, "document.body.innerText").catch(() => "")).includes("local mode") ? true : undefined), 15_000);
  });

  it("forgets the token on Disconnect: after the same, it isn't connected", async () => {
    const options = await openPage("options.html");
    await until("Disconnect", async () => ((await chrome.eval<boolean>(options, "[...document.querySelectorAll('button')].some((b) => b.textContent === 'Disconnect')")) ? true : undefined), 15_000);
    await chrome.eval(options, "[...document.querySelectorAll('button')].find((b) => b.textContent === 'Disconnect').click()");
    await until("disconnected", async () => ((await chrome.eval<boolean>(options, "[...document.querySelectorAll('button')].some((b) => b.textContent === 'Disconnect')")) ? undefined : true));
    await restartLike();
    const panel = await openPage("sidepanel.html");
    await until("the panel, not connected", async () => ((await chrome.eval<string>(panel, "document.body.innerText").catch(() => "")).includes("Not connected to Docsworth yet.") ? true : undefined), 15_000);
  });
});

// The extension on a team's server (R30), in a real Chrome, with the shipped manifest: a team
// server in-process behind an HTTPS front whose test certificate Chrome trusts by its key
// (--ignore-certificate-errors-spki-list). Connect takes a pasted invite in the options page; the
// claim and the panel's MCP calls go through the manifest's CSP and the server's CORS as they
// would for anyone. One thing stands in for the person: Chrome's permission prompt can't be
// answered headless, and no protocol command or switch grants an optional host permission (Chrome
// 158: developerPrivate.addHostPermission grants none, nor do the auto-confirm switches), so the
// test replaces chrome.permissions.request in the options page with one that allows, and records
// what it was asked and whether the click's gesture was live. The real grant is the real run's.
describe.skipIf(!CHROME)("the extension on a team's server (R30)", () => {
  let chrome: Chrome;
  let team: TeamFixture;
  let extId = "";
  let worker = "";

  beforeAll(async () => {
    await buildOnce();
    team = await teamFixture();
    const spki = createHash("sha256").update(new X509Certificate(team.cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
    chrome = Chrome.launch(CHROME!, { args: [`--ignore-certificate-errors-spki-list=${spki}`] });
    extId = (await chrome.send("Extensions.loadUnpacked", { path: join(EXT, "dist") }, undefined, 60_000)).id;
    expect(extId).toBe(DOCSWORTH_EXTENSION_ID);
    const sw = await until("the extension's worker", async () => (await chrome.targets()).find((t) => t.type === "service_worker" && t.url === `chrome-extension://${extId}/background.js`));
    worker = await chrome.attach(sw.targetId);
    await until("the worker's chrome.storage", async () => ((await chrome.eval<boolean>(worker, "typeof chrome !== 'undefined' && !!chrome.storage")) ? true : undefined));
  }, 90_000);

  afterAll(async () => {
    await chrome?.close();
    await team?.close();
  });

  async function openPage(file: string) {
    const { targetId } = await chrome.send("Target.createTarget", { url: `chrome-extension://${extId}/${file}` });
    const session = await chrome.attach(targetId);
    await until(`${file} loaded`, async () => ((await chrome.eval<boolean>(session, loadedAt(`chrome-extension://${extId}/${file}`)).catch(() => false)) ? true : undefined));
    return session;
  }
  const text = (session: string) => chrome.eval<string>(session, "document.body.innerText").catch(() => "");
  const click = async (session: string, label: string) => {
    // A trusted click, as a person's: the permission request must come while its gesture lasts.
    const box = await chrome.eval<{ x: number; y: number }>(session, `(() => { const r = [...document.querySelectorAll('button')].find((b) => b.textContent === ${JSON.stringify(label)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await chrome.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 }, session);
  };

  it("joins with a pasted invite: Chrome is asked for the origin in the click, the claim and the panel's MCP calls succeed, and Disconnect revokes", async () => {
    const options = await openPage("options.html");
    const asked: { origins: string[]; gesture: boolean }[] = [];
    chrome.on("Runtime.consoleAPICalled", (p, sessionId) => {
      const m = sessionId === options && /^docsworth-test-asked (.+)$/.exec(String(p.args?.[0]?.value ?? ""));
      if (m) asked.push(JSON.parse(m[1]!));
    });
    await chrome.send("Runtime.enable", {}, options);
    await chrome.eval(
      options,
      `chrome.permissions.request = (p) => (console.log("docsworth-test-asked " + JSON.stringify({ origins: p.origins, gesture: navigator.userActivation.isActive })), Promise.resolve(true)), true`,
    );
    // With the Connect box, which comes above it once the page has looked for a kept token: a click measured before that missed.
    await until("the invite button, in its place", async () => ((await chrome.eval<boolean>(options, "['Connect', 'Use an invite link'].every((l) => [...document.querySelectorAll('button')].some((b) => b.textContent === l))")) ? true : undefined));
    await click(options, "Use an invite link");
    await until("the invite field", async () => ((await chrome.eval<boolean>(options, "!!document.querySelector('input[placeholder^=\"https://docs.example.com\"]')")) ? true : undefined));
    const before = team.tokens();
    await chrome.eval(
      options,
      `(() => { const f = document.querySelector('input[placeholder^="https://docs.example.com"]'); f.value = ${JSON.stringify(team.invite("alice"))}; f.dispatchEvent(new Event("input", { bubbles: true })); })()`,
    );
    await until("Connect with this invite", async () => ((await chrome.eval<boolean>(options, "[...document.querySelectorAll('button')].some((b) => b.textContent === 'Connect with this invite' && !b.disabled)")) ? true : undefined));
    await click(options, "Connect with this invite");
    // The page reloads for its new server, and says who it's connected as there (GET /me).
    const host = new URL(team.origin).host;
    await until("connected", async () => ((await text(options)).includes(`Connected to ${host} as @alice.`) ? true : undefined), 15_000);
    expect(asked).toEqual([{ origins: ["https://127.0.0.1/*"], gesture: true }]);
    const made = team.tokens().filter((t) => !before.some((b) => b.id === t.id));
    expect(made).toEqual([{ id: made[0]!.id, login: "alice", client: "extension", label: "Chrome extension" }]);
    // The address in storage.local; the token in IndexedDB, as a local server's is.
    expect(await chrome.eval(worker, "chrome.storage.local.get(null)")).toEqual({ server: team.origin });
    expect(JSON.stringify(await chrome.eval(worker, "chrome.storage.session.get(null)"))).not.toContain("dwp_");

    // The panel reads alpha, the one repo alice can access, as her, over /r/alpha/mcp.
    const panel = await openPage("sidepanel.html");
    await until("the panel, as alice", async () => ((await text(panel)).includes("@alice") ? true : undefined), 15_000);
    const keys = Object.keys(await chrome.eval<Record<string, unknown>>(worker, "chrome.storage.session.get(null)"));
    expect(keys.filter((k) => k.startsWith("session:"))).toEqual([expect.stringMatching(/^session:\d+:alpha$/)]);

    // Disconnect revokes the token on the server, then goes back to Docsworth on this computer.
    await until("Disconnect", async () => ((await text(options)).includes("Disconnect") ? true : undefined));
    await chrome.eval(options, "[...document.querySelectorAll('button')].find((b) => b.textContent === 'Disconnect').click()");
    await until("revoked", async () => (team.tokens().some((t) => t.id === made[0]!.id) ? undefined : true), 15_000);
    await until("back to this computer's", async () => ((await chrome.eval<Record<string, unknown>>(worker, "chrome.storage.local.get(null)")).server === "http://127.0.0.1:4747" ? true : undefined));
  }, 90_000);
});

// The web app connects once per browser (connect-once, R1, R2, R4, R6), in a real Chrome: the
// app built from this checkout's source (never a dist left from before), served by the real
// `docsworth serve` on one port for the whole test, and a Chrome that is closed and launched again
// on the same profile. In this file for its Chrome harness, and so its Chrome runs after the
// extension's, never beside it: two Chromes and a build at once timed the other's cleanup out.
describe.skipIf(!CHROME)("the web app across a Chrome restart", () => {
  let chrome: Chrome | null = null;
  let serve: Serving;
  let acme: ReturnType<typeof copyAcme>;
  let webRoot = "";
  let origin = "";
  let token = "";

  beforeAll(async () => {
    webRoot = mkdtempSync(join(tmpdir(), "docsworth-web-restart-"));
    await build({ root: WEB, configFile: join(WEB, "vite.config.ts"), logLevel: "silent", build: { outDir: webRoot, emptyOutDir: true } });
    acme = copyAcme();
    token = randomBytes(32).toString("base64url");
    serve = await startServer({
      root: acme.root,
      identity: fixedIdentity(LOCAL_IDENTITY),
      who: LOCAL_IDENTITY,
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
  }, 120_000);

  afterAll(async () => {
    await chrome?.close();
    await serve?.close();
    acme?.cleanup();
    if (webRoot) rmSync(webRoot, { recursive: true, force: true });
  });

  /** A new tab at `url`, and what it says once it says `want` (or the connect screen). */
  async function tab(url: string, want: string): Promise<{ session: string; text: () => Promise<string> }> {
    const { targetId } = await chrome!.send("Target.createTarget", { url });
    const session = await chrome!.attach(targetId);
    const text = () => chrome!.eval<string>(session, "document.body ? document.body.innerText : ''");
    await until(`"${want}" at ${url}`, async () => ((await text().catch(() => "")).includes(want) ? true : undefined), 15_000);
    return { session, text };
  }

  const CONNECTED = "local mode"; // the header's badge, shown only with a working token
  const CONNECT = "Connect this browser to Docsworth.";

  it("connects once: a new tab, and Chrome launched again, open connected; Disconnect ends it for the browser", async () => {
    chrome = Chrome.launch(CHROME!);
    // The printed link connects a tab, and takes the token out of the address bar.
    const first = await tab(`${origin}/#t=${token}`, CONNECTED);
    expect(await chrome.eval<string>(first.session, "location.href")).toBe(`${origin}/`);
    // A second tab on the bare address: connected, with no connect screen.
    const second = await tab(`${origin}/`, CONNECTED);
    expect(await second.text()).not.toContain(CONNECT);

    // Chrome closes and is launched again on the same profile: still connected.
    const profile = chrome.profile;
    await chrome.close({ keepProfile: true });
    chrome = Chrome.launch(CHROME!, { profile });
    const after = await tab(`${origin}/`, CONNECTED);
    expect(await after.text()).not.toContain(CONNECT);

    // Disconnect in Settings: this tab shows the connect screen, and so does a new one.
    const other = await tab(`${origin}/`, CONNECTED);
    const settings = await tab(`${origin}/settings`, "Disconnect this browser");
    await chrome.eval(settings.session, "[...document.querySelectorAll('button')].find((b) => b.textContent === 'Disconnect this browser').click()");
    await until("the connect screen after Disconnect", async () => ((await settings.text()).includes(CONNECT) ? true : undefined));
    // The other open tab follows, through the storage event.
    await until("the other tab following", async () => ((await other.text()).includes(CONNECT) ? true : undefined));
    await tab(`${origin}/`, CONNECT);
    expect(await chrome.eval<string | null>(settings.session, "localStorage.getItem('docsworth-token')")).toBeNull();
  }, 90_000);
});

// The extension's Connect takes the browser's connection (extension-from-browser, R1–R5), in a
// real Chrome: the built extension, the web app built from this checkout's source, and the real
// `docsworth serve` serving it, with its dialog answered by this test and counted. Its own
// Chrome, after the others in this file, one at a time.
describe.skipIf(!CHROME)("the extension's Connect, from the browser's connection", () => {
  let chrome: Chrome;
  let serve: Serving;
  let acme: ReturnType<typeof copyAcme>;
  let webRoot = "";
  let origin = "";
  let token = "";
  let worker = "";
  const dialogs: ((r: DialogResult) => void)[] = [];
  const ask: Ask = () => {
    let answer!: (r: DialogResult) => void;
    const done = new Promise<DialogResult>((r) => (answer = r));
    dialogs.push(answer);
    return { done, kill: () => undefined };
  };

  beforeAll(async () => {
    await buildOnce();
    webRoot = mkdtempSync(join(tmpdir(), "docsworth-web-handoff-"));
    await build({ root: WEB, configFile: join(WEB, "vite.config.ts"), logLevel: "silent", build: { outDir: webRoot, emptyOutDir: true } });
    acme = copyAcme();
    token = randomBytes(32).toString("base64url");
    serve = await startServer({
      root: acme.root,
      identity: fixedIdentity(LOCAL_IDENTITY),
      who: LOCAL_IDENTITY,
      audit: null,
      includeQueries: false,
      now: () => NOW,
      port: 0,
      token,
      extensions: new Set(),
      webRoot,
      log: () => {},
      pairing: { ask, label: "acme" },
    });
    origin = `http://127.0.0.1:${serve.port}`;
    chrome = Chrome.launch(CHROME!);
    expect((await chrome.send("Extensions.loadUnpacked", { path: join(EXT, "dist") }, undefined, 60_000)).id).toBe(DOCSWORTH_EXTENSION_ID);
    const sw = await until("the extension's worker", async () => (await chrome.targets()).find((t) => t.type === "service_worker" && t.url === `chrome-extension://${DOCSWORTH_EXTENSION_ID}/background.js`));
    worker = await chrome.attach(sw.targetId);
    await until("the worker's chrome.storage", async () => ((await chrome.eval<boolean>(worker, "typeof chrome !== 'undefined' && !!chrome.storage")) ? true : undefined));
    await chrome.eval(worker, `chrome.storage.local.set({ server: ${JSON.stringify(origin)} })`);
  }, 180_000);

  // Chrome's close takes up to 5 s and then a kill: on a loaded machine (a load of 188, 2026-12-19)
  // that ran 11 s, past the default hook timeout.
  afterAll(async () => {
    await chrome?.close();
    await serve?.close();
    acme?.cleanup();
    if (webRoot) rmSync(webRoot, { recursive: true, force: true });
  }, 30_000);

  /** A new tab at `url`, once its text includes `want`. */
  async function open(url: string, want: string) {
    const { targetId } = await chrome.send("Target.createTarget", { url });
    const session = await chrome.attach(targetId);
    const text = () => chrome.eval<string>(session, "document.body ? document.body.innerText : ''").catch(() => "");
    await until(`"${want}" at ${url}`, async () => ((await text()).includes(want) ? true : undefined), 15_000);
    return { targetId, session, text, close: () => chrome.send("Target.closeTarget", { targetId }) };
  }
  const page = (file: string, want: string) => open(`chrome-extension://${DOCSWORTH_EXTENSION_ID}/${file}`, want);
  const click = (session: string, label: string) => chrome.eval(session, `[...document.querySelectorAll('button')].find((b) => b.textContent === ${JSON.stringify(label)}).click()`);
  /** The tabs open at the server's address: the hand-off's tab is closed once it's done. */
  const atServer = async () => (await chrome.targets()).filter((t) => t.type === "page" && t.url.startsWith(`${origin}/`)).map((t) => t.url);
  /** Which a Connect ended in first: connected (the page says `connected`), or the wait for Allow. */
  const outcome = (text: () => Promise<string>, connected: string) =>
    until("Connect's outcome", async () => {
      const t = await text();
      return t.includes(connected) ? "connected" : t.includes("Click Allow in the Docsworth dialog") ? "dialog" : undefined;
    }, 20_000);
  const NOT_CONNECTED = "Not connected to Docsworth yet.";
  const CONNECTED = "local mode"; // the panel's badge, shown only once the server answered
  /**
   * The toolbar once it says `want`: the worker sets the title only after Chrome took the icon
   * that goes with it (worker.ts's iconUpdater), so the title stands for both.
   */
  const toolbar = (session: string, want: string) =>
    until(`the toolbar saying "${want}"`, async () => ((await chrome.eval<string>(session, "chrome.action.getTitle({})")) === want ? want : undefined), 10_000);

  it("keeps a clear and a conditional save apart on Chrome's own IndexedDB: a Disconnect always wins", async () => {
    // token-store.ts as the extension's pages run it, bundled for this page.
    const out = await build({ logLevel: "silent", configFile: false, build: { write: false, minify: false, lib: { entry: join(EXT, "src/token-store.ts"), formats: ["iife"], name: "dwTokenStore" } } });
    const code = (Array.isArray(out) ? out[0]! : (out as { output: { code: string }[] })).output[0]!.code;
    const options = await page("options.html", "Connect Docsworth");
    const runs = await chrome.eval<{ saved: boolean; after: string | null }[]>(
      options.session,
      `(async () => {
        ${code};
        const s = dwTokenStore.indexedDbTokenStore();
        const T = "t".repeat(43);
        const runs = [];
        for (let i = 0; i < 20; i++) {
          const { generation } = await s.snapshot();
          // Started together, in both orders: the clear first, then the save first.
          const [saved] = i % 2 ? await Promise.all([s.setIf(generation, T), s.clear()]) : [(await Promise.all([s.clear(), s.setIf(generation, T)]))[1]];
          runs.push({ saved, after: await s.get() });
        }
        await s.clear();
        return runs;
      })()`,
    );
    // Whichever committed first, nothing is left after the clear: the save either came first
    // and was cleared, or found the generation moved on and saved nothing. Both orders happened.
    expect(runs.every((r) => r.after === null)).toBe(true);
    expect(new Set(runs.map((r) => r.saved))).toEqual(new Set([true, false]));
    await options.close();
  }, 60_000);

  it("connects with one click when the browser is connected: no dialog, and the tab it opened is gone", async () => {
    const app = await open(`${origin}/#t=${token}`, "Docsworth"); // the web app, connected by its printed link
    await until("the web app connected", async () => ((await app.text()).includes(CONNECTED) ? true : undefined), 15_000);
    expect(await atServer()).toEqual([`${origin}/`]);
    const options = await page("options.html", "Connect");
    await until("the Connect button", async () => ((await chrome.eval<boolean>(options.session, "[...document.querySelectorAll('button')].some((b) => b.textContent === 'Connect')")) ? true : undefined));
    expect(await chrome.eval<string>(options.session, "chrome.action.getTitle({})")).toBe("Docsworth (not connected)");
    await click(options.session, "Connect");
    expect(await outcome(options.text, "Connected.")).toBe("connected");
    expect(dialogs).toHaveLength(0);
    await until("the hand-off's tab closed", async () => ((await atServer()).length === 1 ? true : undefined));
    await toolbar(options.session, "Docsworth (connected)"); // the icon in colour
    const panel = await page("sidepanel.html", CONNECTED); // and it works: the panel answers
    await panel.close();
    await options.close();
  }, 60_000);

  it("connects the panel the same way, after a Disconnect", async () => {
    const options = await page("options.html", "Connected.");
    await chrome.eval(options.session, "document.querySelector('details.dw-advanced').open = true");
    await click(options.session, "Disconnect");
    await until("disconnected", async () => ((await options.text()).includes("Connected.") ? undefined : true));
    await toolbar(options.session, "Docsworth (not connected)"); // grey again
    await options.close();
    const panel = await page("sidepanel.html", NOT_CONNECTED);
    await click(panel.session, "Connect");
    // The token kept, the marker set, the panel starts over, connected.
    expect(await outcome(panel.text, CONNECTED)).toBe("connected");
    expect(dialogs).toHaveLength(0);
    await toolbar(panel.session, "Docsworth (connected)");
    await until("the hand-off's tab closed", async () => ((await atServer()).length === 1 ? true : undefined));
    await panel.close();
  }, 60_000);

  it("shows a kept token on the toolbar again whenever the worker starts", async () => {
    // After a restart Chrome shows the manifest's grey icon until the worker starts (onStartup).
    // A Chrome launched again doesn't keep an extension loaded over the protocol, so this stops
    // the worker instead, over a stale look, and wakes it with a message it refuses.
    const options = await page("options.html", "Connected.");
    await chrome.eval(options.session, "chrome.action.setTitle({ title: 'stale' })");
    await chrome.send("ServiceWorker.enable", {}, options.session);
    await chrome.send("ServiceWorker.stopAllWorkers", {}, options.session);
    const ours = `chrome-extension://${DOCSWORTH_EXTENSION_ID}/background.js`;
    await until("the worker stopped", async () => ((await chrome.targets()).some((t) => t.type === "service_worker" && t.url === ours) ? undefined : true));
    expect(await chrome.eval<string>(options.session, "chrome.action.getTitle({})")).toBe("stale");
    await chrome.eval(options.session, "chrome.runtime.sendMessage({ kind: 'wake' }).catch(() => null)");
    await toolbar(options.session, "Docsworth (connected)");
    await options.close();
  }, 60_000);

  it("connects nothing after a Disconnect when a tab opens at #extension unasked", async () => {
    const options = await page("options.html", "Connected.");
    await chrome.eval(options.session, "document.querySelector('details.dw-advanced').open = true");
    await click(options.session, "Disconnect");
    await until("disconnected", async () => ((await options.text()).includes("Connected.") ? undefined : true));
    const unasked = await open(`${origin}/#extension`, "This tab is connecting the Docsworth extension.");
    await new Promise((r) => setTimeout(r, 1000)); // what it sent has had time to arrive
    await unasked.close();
    const panel = await page("sidepanel.html", NOT_CONNECTED);
    await new Promise((r) => setTimeout(r, 500));
    expect(await panel.text()).toContain(NOT_CONNECTED);
    await panel.close();
    await options.close();
  }, 60_000);

  it("closes the tab it opened when its page is closed mid-wait", async () => {
    // A stand-in at another port whose app never answers, so the wait holds: it answers the
    // check that something is running, and serves a page with no script.
    const { createServer } = await import("node:http");
    const held = createServer((req, res) => {
      if (req.url === "/pair/prove") return void res.writeHead(400, { "content-type": "application/json" }).end("{}");
      res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><p>held</p>");
    });
    await new Promise<void>((r) => held.listen(0, "127.0.0.1", () => r()));
    const heldOrigin = `http://127.0.0.1:${(held.address() as { port: number }).port}`;
    const heldTabs = async () => (await chrome.targets()).filter((t) => t.type === "page" && t.url.startsWith(`${heldOrigin}/`));
    try {
      await chrome.eval(worker, `chrome.storage.local.set({ server: ${JSON.stringify(heldOrigin)} })`);
      const options = await page("options.html", "Connect");
      await until("the Connect button", async () => ((await chrome.eval<boolean>(options.session, "[...document.querySelectorAll('button')].some((b) => b.textContent === 'Connect')")) ? true : undefined));
      await click(options.session, "Connect");
      await until("the hand-off's tab", async () => ((await heldTabs()).length === 1 ? true : undefined));
      await options.close();
      await until("the hand-off's tab closed with its page", async () => ((await heldTabs()).length === 0 ? true : undefined), 5000);
    } finally {
      await chrome.eval(worker, `chrome.storage.local.set({ server: ${JSON.stringify(origin)} })`);
      held.closeAllConnections(); // Chrome keeps its connections alive: close() alone would wait on them
      await new Promise((r) => held.close(() => r(undefined)));
    }
  }, 60_000);

  it("falls through to serve's dialog when the browser keeps no token", async () => {
    // The web app's tab forgets the browser's token, as its Settings' Disconnect does.
    const app = (await chrome.targets()).find((t) => t.type === "page" && t.url.startsWith(`${origin}/`))!;
    const appSession = await chrome.attach(app.targetId);
    await chrome.eval(appSession, "localStorage.removeItem('docsworth-token')");
    const options = await page("options.html", "Connect");
    await until("the Connect button", async () => ((await chrome.eval<boolean>(options.session, "[...document.querySelectorAll('button')].some((b) => b.textContent === 'Connect')")) ? true : undefined));
    await click(options.session, "Connect");
    await until("the wait for Allow", async () => ((await options.text()).includes("Click Allow in the Docsworth dialog") ? true : undefined), 20_000);
    expect(dialogs).toHaveLength(1);
    expect(await atServer()).toEqual([`${origin}/`]); // the hand-off's tab, closed before the dialog
    dialogs[0]!({ exitCode: 0, stdout: "Allow\nfalse\n", stderr: "" });
    await until("connected", async () => ((await options.text()).includes("Connected.") ? true : undefined), 15_000);
    await options.close();
  }, 60_000);
});
