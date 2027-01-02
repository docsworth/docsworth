// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TeamFixture, teamFixture } from "../../../test/team-fixture.js";
import { Chrome, findChrome, until } from "../../extension/test/cdp.js";
import { SHORTCUTS, type ShortcutName } from "../../ui/src/shortcuts.js";
import { ALL_IN_FRONT, ANDROID_AS_DESKTOP, button, type Found, IPHONE, IPHONE_HOME, naming, ON_GITHUB, PHONE, RULES, type Rule, screens, servePhone, SIDEWAYS, type Size, SIZES, Tab, TABLET, walk } from "./phone.js";

// The web app on a phone: the built app in a real Chrome with a phone's size, touch and name, on every
// screen. It proves sizes and layout. What only a phone has (its keyboard, its own menus, the home
// screen) is checked by hand.

const WEB = fileURLToPath(new URL("..", import.meta.url));
const CHROME = findChrome();
if (!CHROME && process.env.CI) throw new Error("CI needs a Chrome for the phone test: set CHROME_PATH");
if (!CHROME) console.warn("phone.e2e.test.ts: skipped, no Chrome found (set CHROME_PATH)");

/** As an iPhone has it: what the page scrolls by itself reads as moved a few frames later, not at once. */
const LATE = `(() => {
  const by = window.scrollBy.bind(window);
  const after = (frames, f) => (frames ? requestAnimationFrame(() => after(frames - 1, f)) : f());
  window.scrollBy = (...a) => void after(3, () => by(...a));
})()`;

describe.skipIf(!CHROME)("the web app on a phone", () => {
  let chrome: Chrome;
  let served: Awaited<ReturnType<typeof servePhone>>;
  let team: TeamFixture;
  let webRoot = "";
  let tab: Tab;
  /** To a page of the local repository, at a phone's size. */
  const at = async (path: string, ...has: string[]) => {
    await tab.resize(PHONE);
    await tab.go(`${served.origin}${path}`, has);
  };
  beforeAll(async () => {
    webRoot = mkdtempSync(join(tmpdir(), "docsworth-web-phone-"));
    await build({ root: WEB, configFile: join(WEB, "vite.config.ts"), logLevel: "silent", build: { outDir: webRoot, emptyOutDir: true } });
    [served, team] = await Promise.all([servePhone(webRoot), teamFixture({ webRoot })]);
    chrome = Chrome.launch(CHROME!, { args: ALL_IN_FRONT });
    tab = await Tab.open(chrome);
    await tab.go(`${served.origin}/#t=${served.token}`, [".dw-tiles"]);
  }, 120_000);

  afterAll(async () => {
    await chrome?.close();
    await served?.close();
    await team?.close();
    if (webRoot) rmSync(webRoot, { recursive: true, force: true });
  }, 30_000);

  describe("on every screen", () => {
    const found: Found = { sideways: [], fields: [], targets: [], hidden: [] };
    const walked = new Set<string>();

    beforeAll(async () => {
      const seen = (screen: string, size: Size, now: Found) => {
        walked.add(screen);
        for (const rule of Object.keys(RULES) as Rule[]) found[rule].push(...now[rule].map((f) => `${screen} at ${size.join("x")}: ${f}`));
      };
      await walk(screens(served.from, served.to), served.origin, [tab, await Tab.open(chrome), await Tab.open(chrome)], seen);
      await tab.run("sessionStorage.removeItem('docsworth-pile:')"); // the list one screen goes through
      // Joining: the connect screen, an invite, and the repositories once it's taken.
      // The invite's has no field: only its fragment is new, so the connect screen is there until the app reloads.
      await walk([["connect", "/", [".dw-connect input"]], ["invite", `/${new URL(team.invite("bob")).hash}`, [".dw-connect:not(:has(input)) button"]]], team.origin, [tab], seen);
      await tab.resize(PHONE);
      await tab.run(button("Connect").press);
      await tab.until([".dw-repos a"]);
      await walk([["repositories", "/", [".dw-repos a"]], ...naming("alpha")], team.origin, [tab], seen);
      // On an iPhone: the invite with its steps, and the home screen's app, asking for it and then connected.
      const [safari, home] = await Promise.all([Tab.open(chrome, IPHONE, true), Tab.open(chrome, IPHONE_HOME, true)]);
      await home.go(`${served.origin}/#t=${served.token}`, [".dw-tiles"]);
      await Promise.all([
        walk([["invite, copied", `/${new URL(team.invite("bob")).hash}`, [".dw-connect h2"], { press: `navigator.clipboard.writeText = async () => { throw new Error("denied"); }; ${button("Copy the invite").press}`, shows: [".dw-connect ol", ".dw-connect input"] }]], team.origin, [safari], seen),
        walk([["home screen: settings", "/settings", [".dw-reload"]], ["home screen: menu", "/p/gd-phone/edit", [".dw-menu"], { press: `document.querySelector(".dw-menu").click()`, shows: [".dw-menu-links .dw-reload"] }]], served.origin, [home], seen, SIZES.filter((s) => s !== TABLET)),
      ]);
      await walk([["home screen: connect", "/", [".dw-connect input"]]], team.origin, [home], seen);
    }, 240_000);

    for (const [rule, does] of Object.entries(RULES) as [Rule, string][]) {
      it(does, () => {
        expect(walked.size).toBe(50);
        expect(found[rule]).toEqual([]);
      });
    }
  });

  it("shows a heading's link, a section's Edit and a code block's Copy without a mouse", async () => {
    await at("/p/gd-phone", ".dw-prose .dw-copy", ".dw-prose .dw-section-edit");
    for (const control of [".dw-hash-link", ".dw-section-edit", ".dw-copy"]) {
      expect(await tab.run(`__phone.press(".dw-prose ${control}")`), control).toBeNull();
      expect(await tab.run(`getComputedStyle(document.querySelector(".dw-prose ${control}")).opacity`), control).toBe("1");
    }
  });

  /** Every box that opens over a page: what opens it, what's then there, and the button that closes it. */
  const BOXES: [name: string, opens: string, is: string, closes: string][] = [
    ["Find", ".dw-qo-open", ".dw-qo", ".dw-qo-close"],
    ["the menu", ".dw-menu", ".dw-sidebar:not([hidden])", ".dw-menu"],
    ["More", ".dw-more-toggle", ".dw-more-panel:not([hidden])", ".dw-more-toggle"],
    ["a diagram at full size", ".dw-diagram > img[role=button]", "dialog[open]", "dialog[open] .dw-dialog-close"],
  ];
  it.each(BOXES)("closes %s by a button", async (_name, opens, is, closes) => {
    await at("/p/gd-phone", opens);
    expect(await tab.run(`document.querySelector(${JSON.stringify(is)})`)).toBeNull();
    await tab.run(`document.querySelector(${JSON.stringify(opens)}).click()`);
    await tab.until([is]);
    expect(await tab.run(`__phone.press(${JSON.stringify(closes)})`)).toBeNull();
    await tab.run(`document.querySelector(${JSON.stringify(closes)}).click()`);
    await tab.until([`body:not(:has(${is}))`]);
  });

  /** What does what each shortcut does, for someone with no keyboard: a new one needs its own here. */
  const CONTROLS: Record<ShortcutName, [path: string, control: string]> = {
    help: ["/settings", ".dw-shortcuts"],
    open: ["/p/gd-phone", ".dw-qo-open"],
    words: ["/p/gd-phone", ".dw-choose-open"],
    send: ["/p/gd-phone", "#dw-comments form button[type=submit]"],
    bold: ["/p/gd-phone/edit", ".dw-toolbar [aria-label=Bold]"],
    italic: ["/p/gd-phone/edit", ".dw-toolbar [aria-label=Italic]"],
    code: ["/p/gd-phone/edit", ".dw-toolbar [aria-label=Code]"],
    link: ["/p/gd-phone/edit", ".dw-toolbar [aria-label=Link]"],
    find: ["/p/gd-phone/edit", ".dw-toolbar .dw-tool-find"],
    findNext: ["/p/gd-phone/edit", ".dw-toolbar .dw-tool-find"], // whose bar has its own, measured with the screens
    save: ["/p/gd-phone/edit", ".dw-edit-save button[type=submit]"],
  };
  it("keeps a long table's header in view, in the page where the table fits and in a box of its own where it's wider", async () => {
    // Where each table's header is with its 30th row in the middle of the screen: what's over it, and how far under what it sticks to.
    const heads = `(async () => {
      const out = [];
      for (const table of document.querySelectorAll(".dw-prose table")) {
        const row = table.querySelectorAll("tbody tr")[29];
        row.scrollIntoView({ block: "center" });
        await __phone.frames();
        const th = table.querySelector("th");
        const { left, top, bottom } = th.getBoundingClientRect();
        const box = table.parentElement;
        const wide = box.classList.contains("dw-wide");
        const under = wide ? box.getBoundingClientRect().top : document.querySelector(".dw-header").getBoundingClientRect().bottom;
        const middle = row.getBoundingClientRect();
        out.push({
          wide,
          gap: Math.round(Math.abs(top - under)),
          seen: th.contains(document.elementFromPoint(Math.max(left, box.getBoundingClientRect().left) + 8, (top + bottom) / 2)),
          row: middle.top > bottom && middle.bottom < innerHeight,
        });
      }
      return out;
    })()`;
    await tab.resize(PHONE);
    await tab.go(`${served.origin}/p/gd-tables`, [".dw-table-filter > input", "#dw-comments textarea"]);
    const fits = { wide: false, gap: 0, seen: true, row: true };
    const boxed = { ...fits, wide: true };
    expect(await tab.run(heads)).toEqual([fits, boxed]);
    // In a window wide enough for it, the other sticks to the page too; and back.
    await tab.resize([1600, 900]);
    await tab.run("__phone.frames()");
    expect(await tab.run(heads)).toEqual([fits, fits]);
    await tab.resize(SIDEWAYS);
    await tab.run("__phone.frames()");
    expect(await tab.run(heads)).toMatchObject([fits, { seen: true, gap: 0 }]);

    // Worked through, its tasks have one box each, the reader's own, and no bullet: with a blank line between them too.
    const tasks = `[...document.querySelectorAll(".dw-prose li:has(.dw-task)")].map((li) => [getComputedStyle(li.querySelector(".dw-task")).display, getComputedStyle(li).listStyleType, li.querySelectorAll(".dw-step").length].join())`;
    expect(await tab.run(tasks)).toEqual(["inline-block,none,0", "inline-block,none,0"]);
    await tab.run(button("Work through the steps").press);
    await tab.until([".dw-step"]);
    expect(await tab.run(tasks)).toEqual(["none,none,1", "none,none,1"]);
    await tab.run(button("Stop").press);

    // On paper: every row, whatever the filter leaves out, and a page's steps without their boxes.
    const shown = (path: string) => tab.run<number>(`[...document.querySelectorAll(${JSON.stringify(path)})].filter((el) => getComputedStyle(el).display !== "none").length`);
    await tab.run(`(() => { const field = document.querySelector(".dw-table-filter > input"); field.value = "host-7"; field.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    const print = (media: string) => chrome.send("Emulation.setEmulatedMedia", { media }, tab.session);
    try {
      expect([await shown("tbody tr"), await shown(".dw-table-filter")]).toEqual([41, 2]);
      await print("print");
      expect([await shown("tbody tr"), await shown(".dw-table-filter"), await tab.run(`document.querySelector(".dw-prose th").computedStyleMap().get("position").toString()`)]).toEqual([80, 0, "static"]);
      await print("");
      await tab.go(`${served.origin}/p/rb-deploy-prod`, [".dw-steps button"]);
      if (!(await shown(".dw-step"))) await tab.run(button("Work through the steps").press);
      await tab.until([".dw-step"]);
      await print("print");
      expect([await shown(".dw-step"), await shown(".dw-steps")]).toEqual([0, 0]);
    } finally {
      await print("");
    }
  }, 60_000);

  it("has a control for every keyboard shortcut", async () => {
    expect(Object.keys(CONTROLS).sort()).toEqual(Object.keys(SHORTCUTS).sort());
    for (const path of new Set(Object.values(CONTROLS).map(([p]) => p))) {
      const here = Object.entries(CONTROLS).filter(([, [p]]) => p === path);
      await at(path, ...here.map(([, [, control]]) => control));
      for (const [name, [, control]] of here) expect(await tab.run(`__phone.press(${JSON.stringify(control)})`), name).toBeNull();
    }
  });

  it("has Comment near the foot of the screen for words selected, over the search Chrome slides up for them, and keeps them", async () => {
    await at("/p/gd-phone", ".dw-prose p", "#dw-comments textarea");
    await tab.run(`(() => { const p = document.querySelector(".dw-prose p"); p.scrollIntoView({ block: "center" }); getSelection().setBaseAndExtent(p.firstChild, 5, p.firstChild, 10); })()`);
    await tab.until([".dw-comment-float button"]);
    const { top, bottom } = await tab.run<{ top: number; bottom: number }>(`document.querySelector(".dw-comment-float button").getBoundingClientRect().toJSON()`);
    // Chrome on Android lays its search over the last 68 px, and tells the page nothing: a press there never reaches it.
    expect([top > PHONE[1] - 140, bottom < PHONE[1] - 68], `${top}–${bottom}`).toEqual([true, true]);
    // As an iPhone sometimes does it: the box has the focus, and the page stays where it was.
    await tab.run(`(() => { const { focus } = HTMLElement.prototype; HTMLElement.prototype.focus = function () { focus.call(this, { preventScroll: true }); }; })()`);
    await tab.run(`document.querySelector(".dw-comment-float button").click()`);
    await tab.until(["#dw-comments .dw-comment-quote"]);
    expect(await tab.run(`document.querySelector("#dw-comments form .dw-comment-quote").textContent`)).toBe("words");
    const box = await tab.run<[boolean, number, number]>(`(() => { const b = document.querySelector("#dw-comments form textarea"), r = b.getBoundingClientRect(); return [document.activeElement === b, r.top, r.bottom]; })()`);
    // Under the header, and over the tallest keyboard and what's on it.
    expect([box[0], box[1] > 52, box[2] < PHONE[1] - 500], String(box)).toEqual([true, true, true]);
  });

  it("keeps where you are in a list at the foot of the screen, Comment over it, and lets go of the foot while you write", async () => {
    await at("/pages?type=guide", ".dw-go-through button");
    await tab.run(button("Go through these").press);
    await tab.until([".dw-pile", ".dw-prose p", "#dw-comments textarea"]);
    await tab.run("__phone.settle()");
    const box = (selector: string) => tab.run<{ top: number; bottom: number }>(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().toJSON()`);
    expect(await tab.run("document.documentElement.scrollHeight > innerHeight + 200")).toBe(true); // it has somewhere to scroll
    const bar = await box(".dw-pile");
    expect(bar.bottom).toBe(PHONE[1]);
    await tab.run(`(() => { const p = document.querySelector(".dw-prose p"); p.scrollIntoView({ block: "center" }); getSelection().setBaseAndExtent(p.firstChild, 0, p.firstChild, 4); })()`);
    await tab.until([".dw-comment-float button"]);
    expect((await box(".dw-comment-float button")).bottom).toBeLessThanOrEqual((await box(".dw-pile")).top);
    await tab.run(`(getSelection().removeAllRanges(), document.querySelector("#dw-comments textarea").focus())`);
    expect(await tab.run(`getComputedStyle(document.querySelector(".dw-pile")).position`)).toBe("static");
    // Under the page, the rail is as long as it is: the bar makes a box of it, which scrolls by itself, only beside one.
    const rail = () => tab.run<string>(`getComputedStyle(document.querySelector(".dw-rail")).maxHeight`);
    await tab.resize([932, 430]);
    expect(await rail()).toBe("none");
    await tab.resize([1440, 900], false);
    expect(await rail()).toBe(`${900 - 60 - 76}px`);
    await tab.resize(PHONE);
    await tab.run(`document.querySelector(".dw-pile-stop").click()`);
    await tab.until(["body:not(:has(.dw-pile))"]);
  });

  interface Editor {
    shows: number;
    toolbar: [number, number];
    save: [number, number];
    table: [number, number] | null;
    caret: [number, number];
    rows: number;
  }
  const editor = () => tab.run<Editor>("__phone.editor()");
  const type = (text: string) => chrome.send("Input.insertText", { text }, tab.session);

  it("gives the editor's text the screen a keyboard leaves, and keeps Save in reach without one", async () => {
    await at("/p/gd-phone/edit", ".dw-editor-host:not([hidden])");
    let e = await editor();
    expect(e.toolbar[1] - e.toolbar[0]).toBeLessThan(56); // one row, though it's wider than the screen
    expect(await tab.run(`(() => { const t = document.querySelector(".dw-toolbar"); return t.scrollWidth > t.clientWidth; })()`)).toBe(true);
    expect(e.save[1]).toBe(PHONE[1]);
    // However much a save still needs, the bar is as tall as the editor takes it to be.
    expect(await tab.run(`(() => {
      const said = document.querySelector(".dw-edit-save > .dw-actions > .dw-hint").firstChild, was = said.data;
      said.data = "Something a save still needs. ".repeat(9);
      const tall = document.querySelector(".dw-edit-save > .dw-actions").offsetHeight;
      said.data = was;
      return tall;
    })()`)).toBe(57);
    // The text active, and no keyboard: Android's can be closed and leave it so.
    await tab.run("__phone.caretAt(2)");
    expect((await editor()).save[1]).toBe(PHONE[1]);

    await tab.run("__phone.keyboard(460)");
    e = await editor();
    expect(e.shows).toBe(PHONE[1] - 460);
    expect(e.toolbar[0]).toBe(0);
    expect(e.rows).toBeGreaterThanOrEqual(8);
    expect(e.save[0]).toBeGreaterThan(e.shows); // not over the text
    expect(e.caret[0]).toBeGreaterThanOrEqual(e.toolbar[1]);
    // Further down, the whole of what the keyboard takes is out of sight above.
    await type("\n\nMore\nand\nmore\nof\nit\nand\nmore\nof\nit\nand\nmore\nof\nit");
    await tab.run("__phone.keyboard(460, 460)");
    // Written on, line after line, it stays between the bars, a table's too.
    await type("\n\n| a | b |\n|---|---|\n| c | d");
    await tab.run("__phone.settle()");
    e = await editor();
    expect(e.toolbar[0]).toBe(0);
    expect(e.table?.[1]).toBe(e.shows);
    expect(e.save[0]).toBeGreaterThan(e.shows);
    expect([e.caret[0] >= e.toolbar[1], e.caret[1] <= e.table![0]]).toEqual([true, true]);

    await tab.run("__phone.keyboard(0)");
    e = await editor();
    expect([e.save[1], e.table?.[1]]).toEqual([PHONE[1], e.save[0]]);
  });

  it("opens the editor's lists where they show, over a keyboard, and closes them for a tap in the text", async () => {
    await at("/p/gd-long/edit", ".dw-editor-host:not([hidden])");
    await tab.run("__phone.caretAt(4)");
    await tab.run("__phone.keyboard(460)");
    // Written on until the line is just over the keyboard.
    await type("\n\nand\nmore\nand\nmore\nand\nmore\nand\nmore\nand\nmore\nand\nmore\n");
    await tab.run("__phone.settle()");
    const list = `document.querySelector(".dw-editor-host").shadowRoot.querySelector(".cm-tooltip-autocomplete")`;
    for (const button of ["Insert", "Link to a page"]) {
      await tab.run(`document.querySelector(".dw-toolbar [aria-label='${button}']").click()`);
      await tab.run("new Promise((r) => setTimeout(r, 500))");
      const { toolbar, caret, shows } = await editor();
      const [top, bottom] = await tab.run<[number, number]>(`(() => { const r = ${list}.getBoundingClientRect(), from = visualViewport.pageTop - scrollY; return [r.top - from, r.bottom - from].map(Math.round); })()`);
      const where = JSON.stringify({ button, top, bottom, toolbar, caret, shows });
      expect([caret[0] > shows / 2, top >= toolbar[1], bottom <= shows, bottom - top > 80], where).toEqual([true, true, true, true]);
      await tab.run("__phone.caretAt(-3)");
      expect(await tab.run(list), where).toBeNull();
    }
  });

  it("gives the text its room when it's typed in after the title, the keyboard up already", async () => {
    await at("/p/gd-phone/edit", ".dw-editor-host:not([hidden])");
    await tab.run(`document.querySelector(".dw-title-field input").focus()`);
    await tab.run("__phone.keyboard(460)");
    expect((await editor()).toolbar[0]).toBeGreaterThan(50);
    // A real touch, whose two events of the focus moving are apart: iPhone puts the caret where it was about 200 ms after them, and a scroll before then has it on another line.
    const [x, y] = await tab.run<[number, number]>(`(() => {
      let at = 0;
      document.addEventListener("focusin", () => (at = performance.now()), { once: true });
      const by = window.scrollBy.bind(window);
      window.scrollBy = (...a) => ((window.__waited ??= at && Math.round(performance.now() - at)), by(...a));
      const line = document.querySelector(".dw-editor-host").shadowRoot.querySelector(".cm-line").getBoundingClientRect();
      return [line.left + 60, line.top + line.height / 2];
    })()`);
    for (const [event, points] of [["touchStart", [{ x, y }]], ["touchEnd", []]]) await chrome.send("Input.dispatchTouchEvent", { type: event, touchPoints: points }, tab.session);
    await tab.run("new Promise((r) => setTimeout(r, 700))");
    expect(await tab.run<number>("window.__waited ?? 0")).toBeGreaterThan(300);
    const { toolbar, rows, caret } = await editor();
    expect([toolbar[0], rows >= 8, caret[0] >= toolbar[1]], JSON.stringify({ toolbar, rows, caret })).toEqual([0, true, true]);
  });

  it("lists the people an @ may name over the box, where a keyboard doesn't cover them", async () => {
    await at("/p/gd-phone", "#dw-comments textarea");
    // A folder's comments name nobody, so there's no list here: one put where it would be.
    expect(
      await tab.run(`(() => {
        const list = document.createElement("ul");
        list.className = "dw-mention-list";
        list.append(document.createElement("li"));
        const box = document.querySelector("#dw-comments .dw-mention-box");
        box.append(list);
        return list.getBoundingClientRect().bottom <= box.querySelector("textarea").getBoundingClientRect().top;
      })()`),
    ).toBe(true);
  });

  it.each(["at the start", "further down"])("puts the caret where a tap was, though the phone left it at the start: before it, %s", async (before) => {
    await at("/p/gd-phone/edit", ".dw-editor-host:not([hidden])");
    if (before === "further down") await tab.run(`__phone.caretAt(6).then(() => document.activeElement.blur())`);
    await tab.run("__phone.settle()");
    // No press of a person's, so the browser moves no caret for it: iPhone's first step is made here, and its second left out.
    const [x, y] = await tab.run<[number, number]>(`(() => {
      const text = document.querySelector(".dw-editor-host").shadowRoot, line = text.querySelectorAll(".cm-line")[2].getBoundingClientRect(), at = { clientX: line.left + 60, clientY: line.top + 30 };
      const send = (e) => text.querySelectorAll(".cm-line")[2].dispatchEvent(e);
      send(new TouchEvent("touchstart", { bubbles: true, composed: true }));
      send(new MouseEvent("mousedown", { ...at, bubbles: true, composed: true }));
      text.querySelector(".cm-content").focus();
      getSelection().collapse(text.querySelector(".cm-line"), 0);
      return [at.clientX, at.clientY];
    })()`);
    await tab.run("new Promise((r) => setTimeout(r, 600))");
    const caret = await tab.run<{ left: number; top: number; bottom: number }>(`document.querySelector(".dw-editor-host").shadowRoot.querySelector(".cm-cursor-primary").getBoundingClientRect().toJSON()`);
    expect({ x: Math.round(caret.left - x), above: caret.top <= y, below: y <= caret.bottom + 4 }, `${x},${y} ${JSON.stringify(caret)}`).toEqual({ x: expect.closeTo(0, -1), above: true, below: true });
  });

  it("shows the line being written on its side, with a keyboard that leaves little more", async () => {
    await at("/p/gd-phone/edit", ".dw-editor-host:not([hidden])");
    await tab.resize(SIDEWAYS);
    await tab.run("__phone.caretAt(-1)");
    await tab.run("__phone.keyboard(319)"); // and Safari's own bar
    const before = await editor();
    expect([before.caret[0] >= 0, before.caret[1] <= before.shows], "as the keyboard comes up").toEqual([true, true]);
    await type("x\n\n| a | b |\n|---|---|\n| c | d");
    await tab.run("__phone.settle()");
    const e = await editor();
    expect(e.shows).toBe(56);
    expect([e.caret[0] >= 0, e.caret[1] <= e.shows, e.table]).toEqual([true, true, null]);
    expect([e.toolbar[1] <= 0 || e.toolbar[0] >= e.shows, e.save[0] >= e.shows]).toEqual([true, true]);
    await tab.run("__phone.keyboard(0)");
    expect((await editor()).save[1]).toBe(SIDEWAYS[1]);
  });

  it("goes to what a save still needs, wherever that is on the page", async () => {
    // In a folder, a change needs nothing more: on GitHub it needs its reason, at the end of the page.
    const hub = await Tab.open(chrome, ON_GITHUB);
    await hub.go(`${served.origin}/p/gd-phone/edit#t=${served.token}`, [".dw-editor-host:not([hidden])", "input[name=reason]"]);
    expect(await hub.run<Found>("__phone.measure()")).toEqual({ sideways: [], fields: [], targets: [], hidden: [] });
    await hub.run("__phone.caretAt(2)");
    await hub.chrome.send("Input.insertText", { text: " And more." }, hub.session);
    await hub.until([".dw-edit-save [aria-disabled=true]"]);
    await hub.run(`document.querySelector(".dw-edit-save button[type=submit]").click()`);
    await hub.until([".dw-edit-save input:focus", ".dw-edit-save [role=alert]"]);
  }, 60_000);

  // The second's is far past the lines the editor draws at first.
  it.each([["gd-phone", -1, "## Added later", ""], ["gd-long", 59, "## Section 60", ""], ["gd-long, positions following late", 59, "## Section 60", LATE]])("opens a section's Edit at its line, under the bars: %s", async (name, nth, line, late) => {
    await at(`/p/${name.split(",")[0]}`, ".dw-prose .dw-section-edit");
    if (late) await tab.run(late);
    await tab.run(`[...document.querySelectorAll(".dw-prose .dw-section-edit")].at(${nth}).click()`);
    await tab.until([".dw-editor-host:not([hidden])"]);
    await tab.run("__phone.settle()");
    const heading = await tab.run<number | null>(`[...document.querySelector(".dw-editor-host").shadowRoot.querySelectorAll(".cm-line")].find((l) => l.textContent === ${JSON.stringify(line)})?.getBoundingClientRect().top ?? null`);
    const { toolbar } = await editor();
    expect({ heading, over: heading! < toolbar[1], below: heading! > toolbar[1] + 40 }).toEqual({ heading, over: false, below: false });
  });

  it.each([["at once", ""], ["late", LATE]])("shows the caret between the bars after a jump far from what was drawn, positions following %s", async (_, late) => {
    await at("/p/gd-long/edit", ".dw-editor-host:not([hidden])");
    if (late) await tab.run(late);
    const press = (key: string, keyCode: number) => tab.run(`(() => {
      const text = document.querySelector(".dw-editor-host").shadowRoot.querySelector(".cm-content"), mac = /Mac/.test(navigator.platform);
      text.dispatchEvent(new KeyboardEvent("keydown", { key: "${key}", keyCode: ${keyCode}, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true }));
      return __phone.settle();
    })()`);
    const shown = async (after: string) => {
      const { toolbar, caret, save } = await editor();
      expect([caret?.[0]! >= toolbar[1], caret?.[1]! <= save[0]], JSON.stringify({ after, toolbar, caret, save })).toEqual([true, true]);
    };
    // Written in the middle of the page, and undone from its top.
    await tab.run("scrollTo(0, document.documentElement.scrollHeight / 2); __phone.settle().then(() => __phone.caretAt(12))");
    await type("x");
    await tab.run("scrollTo(0, 0); __phone.settle()");
    await press("z", 90);
    expect(await tab.run("scrollY > 2000")).toBe(true);
    await shown("undo");
    await press("End", 35);
    await shown("End");
    await press("Home", 36);
    await shown("Home");
  });

  it.each([["upright", PHONE, 460], ["on its side", SIDEWAYS, 200]] as const)("finds and replaces %s, its bar over the keyboard and what's found between that and the toolbar", async (_, size, keyboard) => {
    try {
      await tab.resize(size);
      await at("/p/gd-long/edit", ".dw-editor-host:not([hidden])", ".dw-tool-find");
      await tab.run(`document.querySelector(".dw-tool-find").click()`);
      const root = `document.querySelector(".dw-editor-host").shadowRoot`;
      expect(await tab.run(`${root}.activeElement?.getAttribute("aria-label")`)).toBe("Find");
      await tab.run(`__phone.keyboard(${keyboard})`);
      const typed = (label: string, text: string) => tab.run(`(() => { const f = ${root}.querySelector('.cm-find [aria-label="${label}"]'); f.focus(); f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event("input", { bubbles: true })); return __phone.settle(); })()`);
      // Far past the lines the editor had drawn.
      await typed("Find", "Section 60");
      const found = await tab.run<{ top: number; bottom: number }>(`(() => { const from = visualViewport.pageTop - scrollY, r = ${root}.querySelector(".cm-searchMatch-selected").getBoundingClientRect(); return { top: r.top - from, bottom: r.bottom - from }; })()`);
      const e = await editor();
      const [top, bottom] = e.table!; // the find bar's panel
      const places = JSON.stringify({ found, bar: e.table, toolbar: e.toolbar, shows: e.shows });
      expect([bottom <= e.shows, top > 0, found.top >= Math.max(0, e.toolbar[1]) - 1, found.bottom <= top + 1], places).toEqual([true, true, true, true]);
      await typed("Replace with", "Part 60");
      await tab.run(`${root}.querySelector('.cm-find [aria-label="Replace all"]').click(), __phone.settle()`);
      expect(await tab.run(`${root}.querySelector(".cm-find [role=status]").textContent`)).toBe("1 replaced");
      expect(await tab.run(`[...document.querySelectorAll(".dw-edit-preview h2")].some((h) => h.textContent === "Part 60")`)).toBe(true);
      await tab.run("__phone.keyboard(0)");
    } finally {
      await tab.resize(PHONE);
    }
  });

  it("shows both sides of a line someone else changed too, to choose from by touch, at every size", async () => {
    const was = readFileSync(served.probe, "utf8");
    try {
      await at("/p/gd-phone/edit", ".dw-editor-host:not([hidden])");
      await tab.run("__phone.caretAt(0)");
      await type(" and more");
      writeFileSync(served.probe, was.replace("\n# A page for the phone test\n", `\n# A page for the phone test, ${"changed-by-someone-else".repeat(4)}\n`));
      await tab.run(`document.querySelector(".dw-edit-save button[type=submit]").click()`);
      await tab.until(["dialog[open] .dw-clash pre"]);
      for (const size of SIZES) {
        await tab.resize(size);
        await tab.run("__phone.frames()");
        expect(await tab.run<Found>("__phone.measure()"), size.join("x")).toEqual({ sideways: [], fields: [], targets: [], hidden: [] });
      }
      await tab.resize(PHONE);
      await tab.run(`document.querySelector("dialog input[value=mine]").click(), document.querySelector("dialog button[type=submit]").click()`);
      await tab.until([".dw-edit-save > .dw-note[role=status]", "body:not(:has(dialog))"]);
    } finally {
      writeFileSync(served.probe, was);
      await tab.resize(PHONE);
    }
  });

  it("brings the caret no further than between the bars, where positions follow a scroll late", async () => {
    await at("/p/gd-long/edit", ".dw-editor-host:not([hidden])");
    await tab.run("scrollTo(0, 2000); __phone.settle().then(() => __phone.caretAt(12))");
    await tab.run("__phone.settle()");
    await tab.run(LATE);
    // The caret's line 60 px under the save bar's top, and then something typed in it.
    const { caret, save } = await editor();
    await tab.run(`scrollTo(0, scrollY + ${caret[1] - save[0] - 60}); __phone.settle()`);
    // Twice, as a key held down: the second asks before the first has shown.
    await tab.run(`(async () => {
      const text = document.querySelector(".dw-editor-host").shadowRoot.querySelector(".cm-content");
      for (let i = 0; i < 2; i++) {
        text.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", keyCode: 37, bubbles: true, cancelable: true }));
        for (let f = 0; f < 2; f++) await new Promise(requestAnimationFrame);
      }
      await __phone.settle();
    })()`);
    const e = await editor();
    expect([e.caret[1] <= e.save[0], e.caret[1] > e.save[0] - 40], JSON.stringify(e)).toEqual([true, true]);
  });

  it("moves only the buttons to the top while the keyboard comes up, and shows the caret once it has", async () => {
    await at("/p/gd-long/edit", ".dw-editor-host:not([hidden])");
    // Scrolled till the buttons are up by the header, and the caret in the last line in view, which the keyboard will cover.
    await tab.run(`scrollTo(0, scrollY + document.querySelector(".dw-toolbar").getBoundingClientRect().top - 60); __phone.settle()`);
    const moves = await tab.run<[number, number][]>(`(async () => {
      const text = document.querySelector(".dw-editor-host").shadowRoot;
      const over = document.querySelector(".dw-edit-save > .dw-actions").getBoundingClientRect().top;
      await __phone.caretAt([...text.querySelectorAll(".cm-line")].findLastIndex((l) => l.getBoundingClientRect().bottom < over));
      const moves = [], by = window.scrollBy.bind(window), t0 = performance.now();
      window.scrollBy = (x, y) => (moves.push([performance.now() - t0, y]), by(x, y));
      const up = __phone.keyboard(336, 0);
      text.querySelector(".cm-content").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", keyCode: 37, bubbles: true, cancelable: true }));
      await up;
      return moves;
    })()`);
    expect(moves.map(([ms]) => ms > 390), JSON.stringify(moves)).toEqual([false, true]);
    const e = await editor();
    expect([e.toolbar[0], e.caret[0] >= e.toolbar[1], e.caret[1] <= e.shows], JSON.stringify(e)).toEqual([0, true, true]);
    // A taller one, of emoji say, over where the caret now is.
    await tab.run("__phone.keyboard(420, 0)");
    const taller = await editor();
    expect([taller.caret[0] >= taller.toolbar[1], taller.caret[1] <= taller.shows], JSON.stringify(taller)).toEqual([true, true]);
  });

  it("has a header of one row, and the rest in its menu", async () => {
    const parts = `[...document.querySelectorAll(".dw-header > *")].map((e) => [e.getBoundingClientRect().top >= 0 && e.getBoundingClientRect().bottom <= 52, e.className])`;
    const menu = `[...document.querySelectorAll(".dw-menu-links :is(a, button)")].map((e) => e.textContent.trim())`;
    const LINKS = ["Overview", "All pages", "Search", "Capture", "Settings", "System theme"];
    for (const [path, tree] of [["/p/gd-phone", true], ["/p/gd-phone/edit", false], ["/capture", false]] as const) {
      await at(path, ".dw-header .dw-menu");
      const row = await tab.run<[boolean, string][]>(parts);
      expect(row.map(([within]) => within), path).toEqual(row.map(() => true));
      expect(row.length).toBeLessThanOrEqual(4);
      // The repository is named, cut short before it takes Find's place.
      expect(await tab.run(`document.querySelector(".dw-header .dw-brand").textContent`), path).toBe("acme (local)");
      const [name, find] = await tab.run<[number, number]>(`(() => {
        const name = document.querySelector(".dw-header .dw-brand span");
        name.textContent = "a-long-organization/its-engineering-knowledge-base";
        return [name.getBoundingClientRect().right, document.querySelector(".dw-qo-open").getBoundingClientRect().left];
      })()`);
      expect([name <= find, find < PHONE[0] - 44], `${path}: ${name}, ${find}`).toEqual([true, true]);
      await tab.run(`document.querySelector(".dw-menu").click()`);
      await tab.until([".dw-menu-links a", ...(tree ? [".dw-sidebar .dw-tree a"] : [])]);
      expect(await tab.run(menu), path).toEqual(LINKS);
      expect(await tab.run(`Boolean(document.querySelector(".dw-tree"))`), path).toBe(tree);
      // Going somewhere closes it.
      await tab.run(`document.querySelector(".dw-menu-links a").click()`);
      await tab.until([".dw-tiles", "body:not(:has(.dw-sidebar:not([hidden])))"]);
    }
  });

  it("folds Contents under the title, puts two numbers to a row, and wraps a comparison's lines", async () => {
    await at("/p/gd-phone", ".dw-contents");
    expect(await tab.run(`(() => { const c = document.querySelector(".dw-contents"), y = (s) => document.querySelector(s).getBoundingClientRect().top; return [c.open, y(".dw-main h1") < y(".dw-contents"), y(".dw-contents") < y(".dw-prose"), document.querySelectorAll(".dw-toc").length]; })()`)).toEqual([false, true, true, 1]);
    await at("/", ".dw-tiles");
    const tiles = await tab.run<number[]>(`[...document.querySelectorAll(".dw-tiles > *")].map((e) => Math.round(e.getBoundingClientRect().top))`);
    expect(tiles.length).toBeGreaterThan(3);
    for (const top of new Set(tiles)) expect(tiles.filter((t) => t === top).length).toBeLessThanOrEqual(2);
    expect(new Set(tiles).size).toBe(Math.ceil(tiles.length / 2));
    await at(`/p/gd-phone/compare/${served.from}/${served.to}`, ".dw-diff");
    expect(await tab.run(`[...document.querySelectorAll(".dw-diff, .dw-diff *")].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== "visible").length`)).toBe(0);
  });

  it("opens an edit at the files a page describes, where its truth lives, or its path, with that field in sight over what sticks to the foot", async () => {
    const phone = await Tab.open(chrome, undefined, true);
    await phone.go(`${team.origin}/${new URL(team.invite("bob")).hash}`, [".dw-connect button"]);
    await phone.run(button("Connect").press);
    await phone.until([".dw-repos a"]);
    for (const [at, field] of [["sources", "#dw-source-files"], ["truth", "#dw-truth"], ["move", "input[name=path]"]] as const) {
      await phone.go(`${team.origin}/r/alpha/p/rb-deploy-prod/edit?${at}`, [".dw-editor-host:not([hidden])", field]);
      expect(await phone.run(`document.activeElement === document.querySelector(${JSON.stringify(field)})`), at).toBe(true);
      const { top, bottom, foot, head } = await phone.run<Record<string, number>>(`(() => {
        const { top, bottom } = document.querySelector(${JSON.stringify(field)}).getBoundingClientRect();
        return { top, bottom, foot: document.querySelector(".dw-edit-save .dw-actions").getBoundingClientRect().top, head: document.querySelector("header").getBoundingClientRect().bottom };
      })()`);
      expect(top, at).toBeGreaterThan(head!);
      expect(bottom, at).toBeLessThan(foot!);
    }
  });

  it("takes an invite from an iPhone's browser to its home screen, used once, there", async () => {
    const link = team.invite("alice");
    const before = team.tokens();
    const [safari, home] = await Promise.all([Tab.open(chrome, IPHONE, true), Tab.open(chrome, IPHONE_HOME, true)]);
    await safari.go(`${team.origin}/${new URL(link).hash}`, [".dw-connect h2"]);
    // What it copies, without touching this computer's own clipboard.
    await safari.run(`navigator.clipboard.writeText = async (t) => { window.__copied = t; }; ${button("Copy the invite").press}`);
    await safari.until([".dw-connect ol"]);
    expect(await safari.run("window.__copied")).toBe(link);
    expect(await safari.run("location.href")).toBe(`${team.origin}/`); // what Add to Home Screen sees
    await home.go(`${team.origin}/`, [".dw-connect input"]);
    expect(team.tokens()).toEqual(before);
    expect(await home.run("__asked")).toBe(0);
    await home.run(`document.querySelector(".dw-connect input").focus()`);
    await chrome.send("Input.insertText", { text: link }, home.session);
    await home.until([".dw-connect form button:enabled"]);
    await home.run(button("Connect").press);
    await home.until([".dw-repos a"]);
    const made = team.tokens().filter((t) => !before.some((b) => b.id === t.id));
    expect(made).toMatchObject([{ login: "alice", client: "web", label: "Home screen on iOS" }]);
    expect(await home.run("__asked")).toBe(1);
    // The browser has claimed nothing, and holds nothing.
    expect(await safari.run("Object.keys(localStorage)")).toEqual([]);
  });

  it("reloads from the home screen by a button of its own: where a part of it has gone, and never without asking while a change is unsent", async () => {
    const home = await Tab.open(chrome, IPHONE_HOME, true);
    await home.go(`${served.origin}/#t=${served.token}`, [".dw-tiles"]);
    await home.go(`${served.origin}/p/gd-phone`, [".dw-prose", ".dw-menu"]);
    // The server was updated since: the editor this version asks for isn't there.
    const assets = join(webRoot, "assets");
    const part = readdirSync(assets).find((f) => /^edit-.*\.js$/.test(f))!;
    renameSync(join(assets, part), join(webRoot, part));
    try {
      await home.run(`history.pushState(null, "", "/p/gd-phone/edit"), dispatchEvent(new PopStateEvent("popstate"))`);
      await home.until([".dw-error .dw-reload"]);
      expect(await home.run(`document.querySelector(".dw-error").textContent`)).toBe("The editor couldn't load. Reload the page.Reload");
      expect(await home.run(`__phone.press(".dw-error .dw-reload")`)).toBeNull();
    } finally {
      renameSync(join(webRoot, part), join(assets, part));
    }
    /** What the page asked with a dialog, each answered with `answer`. */
    const asked: string[] = [];
    let answer = false;
    chrome.on("Page.javascriptDialogOpening", ({ type, message }, session) => {
      if (session !== home.session) return;
      asked.push(`${type}: ${message}`);
      void chrome.send("Page.handleJavaScriptDialog", { accept: answer }, home.session);
    });
    // As a finger presses: the browser's own question on leaving comes only after one.
    const press = (selector: string) => chrome.eval(home.session, `document.querySelector(${JSON.stringify(selector)}).click()`, undefined, { userGesture: true });
    const reload = async (from: string) => {
      await home.run("window.__before = window.__leaveAsks = true"); // the browser's question isn't kept from it here
      await press(from).catch(() => {}); // the page it was in is gone
      await until("the new page", async () => (await home.run<boolean>("!window.__before").catch(() => false)) || undefined);
    };
    await reload(".dw-error .dw-reload");
    await home.until([".dw-editor-host:not([hidden])"]);
    expect(asked).toEqual([]);

    const words = `document.querySelector(".dw-editor-host").shadowRoot.querySelector(".cm-content").textContent.includes("Not sent yet.")`;
    await home.run(`document.querySelector(".dw-editor-host").shadowRoot.querySelector(".cm-content").focus()`);
    await chrome.send("Input.insertText", { text: "Not sent yet. " }, home.session);
    await until("the change", async () => (await home.run<boolean>(words)) || undefined);
    await press(".dw-menu");
    await home.until([".dw-menu-links .dw-reload"]);
    await press(".dw-menu-links .dw-reload");
    expect(asked).toEqual([expect.stringMatching(/^confirm: You have a change you haven't sent.* copy it first\. Reload now\?$/)]);
    expect(await home.run(words)).toBe(true); // still there, to copy
    answer = true;
    await reload(".dw-menu-links .dw-reload");
    expect(asked.length).toBe(2); // once more by the app, and not again by the browser
    await home.until([".dw-editor-host:not([hidden])", ".dw-draft button"]);

    // A tablet has no menu: it's in Settings.
    await home.resize(TABLET);
    await home.go(`${served.origin}/settings`, [".dw-reload"]);
    expect(await home.run(`document.querySelectorAll(".dw-reload").length`)).toBe(1);
  });

  it("keeps what sticks to the foot clear of an iPhone's home bar, on its home screen alone, and Comment of Android's search", async () => {
    /** How far a control is from the foot of the screen. */
    const clear = (tab: Tab, selector: string) => tab.run<number>(`Math.round(innerHeight - document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().bottom)`);
    const select = `(() => { const p = document.querySelector(".dw-prose p"); p.scrollIntoView({ block: "center" }); getSelection().setBaseAndExtent(p.firstChild, 5, p.firstChild, 10); })()`;
    const feet = async (tab: Tab, size: Size) => {
      await tab.resize(size);
      await tab.go(`${served.origin}/p/gd-phone`, [".dw-prose p", "#dw-comments textarea", ".dw-diagram > img[role=button]"]);
      await tab.run(select);
      await tab.until([".dw-comment-float button"]);
      const comment = await clear(tab, ".dw-comment-float button");
      // A picture at full size, taller than the screen.
      await tab.run(`document.querySelector(".dw-diagram > img[role=button]").click()`);
      await tab.until(["dialog[open] img"]);
      await tab.run(`document.querySelector("dialog[open] img").style.height = "3000px"; __phone.settle()`);
      const close = await clear(tab, "dialog[open] .dw-dialog-close");
      expect(await tab.run(`(() => { const d = document.querySelector("dialog[open]"); return d.scrollHeight - d.clientHeight; })()`)).toBe(0);
      await tab.go(`${served.origin}/p/gd-phone/edit`, [".dw-editor-host:not([hidden])"]);
      const save = [await clear(tab, ".dw-edit-save > .dw-actions button"), await clear(tab, ".dw-edit-save > .dw-actions")];
      // A table's bar is on Save's.
      await tab.run("__phone.caretAt(-1)");
      await chrome.send("Input.insertText", { text: "\n\n| a | b |\n|---|---|\n| c | d" }, tab.session);
      await tab.run("__phone.settle()");
      const e = await tab.run<Editor>("__phone.editor()");
      expect(e.table?.[1]).toBe(e.save[0]);
      return [comment, close, ...save];
    };
    const [home, safari, android] = await Promise.all([Tab.open(chrome, IPHONE_HOME, true), Tab.open(chrome, IPHONE, true), Tab.open(chrome, ANDROID_AS_DESKTOP, true)]);
    for (const tab of [home, safari, android]) await tab.go(`${served.origin}/#t=${served.token}`, [".dw-tiles"]);
    const [[upright, onItsSide], inSafari, onAndroid] = await Promise.all([
      feet(home, PHONE).then(async (at) => [at, await feet(home, SIDEWAYS)] as const),
      feet(safari, PHONE),
      feet(android, PHONE),
    ]);
    // Comment, the picture's Close, Save, and Save's own bar, which still reaches the edge. iPhone's is 34 px
    // upright, and 21 on its side.
    expect(upright).toEqual([34, 44, 34, 0]);
    expect(onItsSide).toEqual([21, 38, 21, 0]);
    expect(inSafari).toEqual([12, 27, 6, 0]);
    // Android's search is there only while words are selected, so nothing else keeps clear of it. This one says it's a computer.
    expect(onAndroid).toEqual([80, 27, 6, 0]);
  });

  it("can be installed, and keeps no page for later", async () => {
    // Every screen has been walked by now, so what any of them would keep is kept.
    await at("/p/gd-phone", ".dw-prose");
    await chrome.send("Page.enable", {}, tab.session);
    expect(await chrome.send("Page.getInstallabilityErrors", {}, tab.session)).toEqual({ installabilityErrors: [] });
    expect(await chrome.send("Page.getAppManifest", {}, tab.session)).toMatchObject({ url: `${served.origin}/app.json`, errors: [] });
    const kept = await tab.run<{ workers: number; caches: string[]; databases: string[]; local: string[]; tab: string[] }>(`(async () => ({
      workers: (await navigator.serviceWorker.getRegistrations()).length, caches: await caches.keys(), databases: (await indexedDB.databases()).map((d) => d.name),
      local: Object.keys(localStorage).sort(), tab: Object.keys(sessionStorage).sort(),
    }))()`);
    // The browser holds the token, the ids of pages it remembers and how the app looks; the tab, its session and unsent drafts too.
    const known = (keys: string[], key: RegExp) => keys.length > 0 && keys.filter((k) => !key.test(k));
    expect({ ...kept, local: known(kept.local, /^docsworth(-token$|\.personal:|\.sidebar$|\.theme$)/), tab: known(kept.tab, /^docsworth-(token$|session$|draft:)/) }).toEqual({ workers: 0, caches: [], databases: [], local: [], tab: [] });
  });
});
