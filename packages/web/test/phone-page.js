// What phone.e2e.test.ts asks of the page it's on, run in that page: read as text, never imported.
// Nothing asks before an edited page is left: the question would hold the test up.
addEventListener("beforeunload", (e) => window.__leaveAsks || e.stopImmediatePropagation());
window.__phone = (() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Every element, those in the editor's shadow root too. */
  const all = (root = document.body, out = []) => {
    for (const e of root.querySelectorAll("*")) {
      out.push(e);
      if (e.shadowRoot) all(e.shadowRoot, out);
    }
    return out;
  };
  const up = (e) => e.parentElement ?? e.getRootNode().host ?? null;
  const shown = (e) => {
    const r = e.getBoundingClientRect();
    // In a closed <details>, too: it has its size there.
    if (!r.width || !r.height || !e.checkVisibility({ visibilityProperty: true })) return false;
    // Kept for a screen reader only: clipped away.
    for (let p = e; p; p = up(p)) if (getComputedStyle(p).clipPath === "inset(50%)") return false;
    return true;
  };
  const name = (e) => {
    const cls = typeof e.className === "string" && e.className ? `.${e.className.trim().split(/\s+/).join(".")}` : "";
    return `${e.localName}${cls} "${(e.getAttribute("aria-label") || e.textContent || e.placeholder || e.name || "").trim().replace(/\s+/g, " ").slice(0, 30)}"`;
  };
  /** In a box that scrolls or cuts off what's wider than it. */
  const boxed = (e) => {
    for (let p = up(e); p && p !== document.documentElement; p = up(p)) if (getComputedStyle(p).overflowX !== "visible") return true;
    return false;
  };
  const at = (x, y) => {
    let e = document.elementFromPoint(x, y);
    while (e?.shadowRoot) {
      const inner = e.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === e) break;
      e = inner;
    }
    return e;
  };
  const inside = (e, p) => {
    for (; p; p = up(p)) if (p === e) return true;
    return false;
  };
  const FIELD = "input:not([type=checkbox],[type=radio],[type=file],[type=hidden]), select, textarea, [contenteditable=true]";
  // Links that are controls: a menu's, a button's, a tree's row, a heading's own.
  const MENU_LINK = ":is(.dw-header, .dw-sidebar, .dw-more-panel, .dw-nav) a[href], a.dw-button, a.dw-hash-link, a.dw-section-edit";
  const CONTROL = `button, summary, [role=button], [role=option], input:not([type=hidden]), select, textarea, ${MENU_LINK}`;
  const IN_TEXT = ":is(p, .dw-prose, .dw-note, .dw-sub) a";

  /** Presses all round the area `e` should have; null, or what's wrong. */
  const press = (e, least) => {
    // A box is ticked by its words too.
    const target = (e.matches("[type=checkbox],[type=radio]") && e.closest("label")) || e;
    target.scrollIntoView({ block: "center", inline: "center" });
    const r = target.getClientRects()[0] ?? target.getBoundingClientRect();
    const wide = Math.max(r.width, least.width);
    // A link in a list needs its row's height; a control is pressed all over.
    const high = least.width ? Math.max(Math.min(r.height, innerHeight - 2), least.height) : least.height;
    const left = Math.min(Math.max(0, r.left + r.width / 2 - wide / 2), Math.max(0, innerWidth - wide));
    const top = r.top + r.height / 2 - high / 2;
    const right = left + wide, bottom = top + high, midX = left + wide / 2, midY = top + high / 2;
    // The middle of each side, and near each corner, which may be round.
    for (const [x, y] of [[midX, top + 1], [midX, bottom - 1], [left + 2, midY], [right - 2, midY], [left + 5, top + 5], [right - 5, top + 5], [left + 5, bottom - 5], [right - 5, bottom - 5], [midX, midY]]) {
      const hit = at(x, y);
      if (inside(target, hit) || (hit?.closest?.("label")?.control === e)) continue;
      return `${Math.round(r.width)}x${Math.round(r.height)} ${name(e)}: a press at ${Math.round(x - r.left)},${Math.round(y - r.top)} lands on ${hit ? name(hit) : "nothing"}`;
    }
    return null;
  };

  return {
    /** Once the page has stopped changing and says nothing of loading. */
    async settle(ms = 15000) {
      const end = Date.now() + ms;
      let last = "", same = 0;
      while (Date.now() < end) {
        await sleep(80);
        const now = `${document.querySelectorAll("*").length}:${document.documentElement.scrollHeight}`;
        const busy = [...document.querySelectorAll(".dw-main p, .dw-rail p, .dw-sidebar p, .dw-qo p")].some((p) => /^(Loading|Checking)/.test(p.textContent.trim()));
        same = now === last && !busy ? same + 1 : 0;
        last = now;
        if (same >= 4) return true;
      }
      return false;
    },
    /** Two frames, or 300 ms: after a resize, a window that has nothing else to draw may draw none. */
    frames: () => Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))), sleep(300)]).then(() => true),
    /** What on this screen breaks each rule, a line each. */
    measure() {
      const found = { sideways: [], fields: [], targets: [], hidden: [] };
      const doc = document.documentElement;
      const els = all().filter(shown);
      if (doc.scrollWidth > doc.clientWidth) found.sideways.push(`the page is ${doc.scrollWidth} px wide in ${doc.clientWidth}`);
      for (const e of els) if (e.getBoundingClientRect().right > doc.clientWidth + 1 && !boxed(e)) found.sideways.push(name(e));
      found.sideways.splice(4);
      for (const e of els) if (e.matches(FIELD) && parseFloat(getComputedStyle(e).fontSize) < 16) found.fields.push(`${getComputedStyle(e).fontSize} ${name(e)}`);
      // What's under an open box isn't pressed, nor under the menu where it lies over the page.
      const over = [...document.querySelectorAll("dialog[open], [aria-modal=true], .dw-more-panel, .dw-sidebar")].find((e) => shown(e) && (!e.matches(".dw-sidebar") || getComputedStyle(e).position === "fixed"));
      const scrolled = [scrollX, scrollY];
      for (const e of els) {
        if (over && !inside(over, e)) continue;
        if (e.disabled || e.closest("[aria-hidden=true]") || e.type === "file") continue;
        const control = e.matches(CONTROL);
        if (!control && (!e.matches("a[href]") || e.matches(IN_TEXT))) continue;
        for (let p = e; p; p = up(p)) if (getComputedStyle(p).opacity === "0") { found.hidden.push(name(e)); break; }
        // An iPhone puts a least height of its own on a select in place of ours, so ours can't be what makes it tall enough.
        if (e.matches("select")) e.style.minHeight = "0";
        const wrong = press(e, control ? { width: 44, height: 44 } : { width: 0, height: 24 });
        if (e.matches("select")) e.style.minHeight = "";
        if (wrong) found.targets.push(wrong);
      }
      scrollTo(...scrolled);
      return found;
    },
    /** Every element's name and place, for comparing one build with another. */
    boxes() {
      return all().filter(shown).map((e) => {
        const r = e.getBoundingClientRect();
        return `${name(e)} ${[r.left + scrollX, r.top + scrollY, r.width, r.height].map((n) => Math.round(n * 10) / 10).join(" ")}`;
      });
    },
    /** Null, or what's wrong with pressing the shown one of `selector`. */
    press(selector, least = { width: 44, height: 44 }) {
      const e = [...document.querySelectorAll(selector)].find(shown);
      return e ? press(e, least) : `no ${selector} is shown`;
    },
    /**
     * As a phone's keyboard `px` high would: the window is as tall as it was, less of it shows, and `above` of
     * it is out of sight over what does: none at the top of a page, all `px` further down. No keyboard, for 0.
     * Chrome has none to bring up here.
     */
    keyboard(px, above = Math.min(px, scrollY)) {
      const now = { height: () => innerHeight - px, offsetTop: () => above, pageTop: () => scrollY + above };
      for (const [name, get] of Object.entries(now)) {
        if (px) Object.defineProperty(visualViewport, name, { configurable: true, get });
        else delete visualViewport[name];
      }
      visualViewport.dispatchEvent(new Event("resize"));
      return sleep(600);
    },
    /** The editor: what shows of the window, and where in it the bars and the caret are; `rows` of text between them. */
    editor() {
      const text = document.querySelector(".dw-editor-host").shadowRoot;
      const [from, to] = [visualViewport.pageTop - scrollY, visualViewport.pageTop - scrollY + visualViewport.height];
      const box = (e) => (e && shown(e) ? [e.getBoundingClientRect().top - from, e.getBoundingClientRect().bottom - from].map(Math.round) : null);
      const content = text.querySelector(".cm-content");
      const toolbar = box(document.querySelector(".dw-toolbar"));
      const top = Math.max(0, toolbar[1], content.getBoundingClientRect().top - from);
      return {
        shows: Math.round(to - from),
        toolbar,
        save: box(document.querySelector(".dw-edit-save > .dw-actions")),
        table: box(text.querySelector(".cm-panels-bottom")),
        caret: box(text.querySelector(".cm-cursor-primary")),
        rows: Math.floor((to - from - top) / parseFloat(getComputedStyle(content).lineHeight)),
      };
    },
    /** The caret put at the end of the editor's line `n` of those drawn, as a tap would. */
    caretAt(n) {
      const content = document.querySelector(".dw-editor-host").shadowRoot.querySelector(".cm-content");
      content.focus();
      const line = [...content.querySelectorAll(".cm-line")].at(n);
      const range = document.createRange();
      range.selectNodeContents(line);
      range.collapse(false);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return sleep(100);
    },
  };
})();
