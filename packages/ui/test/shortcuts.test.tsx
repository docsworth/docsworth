import { runScopeHandlers, EditorView } from "@codemirror/view";
import { render } from "preact";
import { useRef } from "preact/hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useShortcut } from "../src/components/comment-words.js";
import { EditPage } from "../src/components/edit.js";
import { MarkdownEditor } from "../src/components/editor.js";
import { QuickOpen } from "../src/components/quick-open.js";
import { ShortcutList, ShortcutSheet } from "../src/components/shortcuts.js";
import { MAC, pressed, SHORTCUT_GROUPS, SHORTCUTS, type ShortcutName, shortcutAria, shortcutLabel } from "../src/shortcuts.js";

// The app's keyboard shortcuts: one list, which the handlers, the `?` sheet and each control's title share.

let box: HTMLElement;
beforeEach(() => {
  box = document.createElement("div");
  document.body.append(box);
});
afterEach(() => {
  render(null, box);
  document.body.replaceChildren();
});

/** The keys of `name`, as the list has them, or those with `over`. happy-dom says every modifier is on once Alt is. */
function keys(name: ShortcutName, over: KeyboardEventInit = {}, mac = MAC, altGraph = false): KeyboardEvent {
  const s: { key: string; mod?: true | "either"; alt?: true } = SHORTCUTS[name];
  const e = new KeyboardEvent("keydown", { key: s.key, metaKey: Boolean(s.mod) && mac, ctrlKey: Boolean(s.mod) && !mac, altKey: Boolean(s.alt), bubbles: true, cancelable: true, composed: true, ...over });
  Object.defineProperty(e, "getModifierState", { value: (m: string) => m === "AltGraph" && altGraph });
  return e;
}
const took = (e: KeyboardEvent, target: EventTarget = document.body) => (target.dispatchEvent(e), e.defaultPrevented);

async function editor() {
  render(<MarkdownEditor value="one two" onChange={() => {}} label="Page text" />, box);
  return vi.waitFor(() => EditorView.findFromDOM(box.querySelector(".dw-editor-host")!.shadowRoot!.querySelector<HTMLElement>(".cm-editor")!)!);
}
/** What the editor holds once `name` is pressed with its first word selected. */
async function formatted(name: ShortcutName) {
  const view = await editor();
  view.dispatch({ selection: { anchor: 0, head: 3 } });
  expect(runScopeHandlers(view, keys(name), "editor")).toBe(true);
  return view.state.doc.toString();
}

describe("each shortcut listed", () => {
  /** What pressing it does, where it's said to: every one of the list has its own here, by its type. */
  const DOES: Record<ShortcutName, () => Promise<void>> = {
    help: async () => {
      render(<ShortcutSheet />, box);
      await vi.waitFor(() => expect(took(keys("help"))).toBe(true));
      await vi.waitFor(() => expect(box.querySelector("dialog")?.open).toBe(true));
    },
    open: async () => {
      render(<QuickOpen loadPages={async () => []} navigate={() => {}} />, box);
      await vi.waitFor(() => expect(took(keys("open"))).toBe(true));
      await vi.waitFor(() => expect(box.querySelector("[role=dialog] input")).not.toBeNull());
    },
    words: async () => {
      const type = vi.fn();
      const page = { root: box };
      function Page() {
        useShortcut(page, () => {}, type);
        return null;
      }
      render(<Page />, box);
      await vi.waitFor(() => expect(took(keys("words"))).toBe(true));
      expect(type).toHaveBeenCalledOnce();
    },
    // In the comment box itself: packages/web's page-view.test.tsx.
    send: async () => {
      expect([pressed("send", keys("send", { metaKey: true, ctrlKey: false })), pressed("send", keys("send", { metaKey: false, ctrlKey: true }))]).toEqual([true, true]);
    },
    bold: async () => expect(await formatted("bold")).toBe("**one** two"),
    italic: async () => expect(await formatted("italic")).toBe("*one* two"),
    code: async () => expect(await formatted("code")).toBe("`one` two"),
    link: async () => expect(await formatted("link")).toBe("[one](url) two"),
    // What the bar does then: find.test.tsx.
    find: async () => {
      const view = await editor();
      view.dispatch({ selection: { anchor: 4, head: 7 } });
      expect(runScopeHandlers(view, keys("find"), "editor")).toBe(true);
      expect(view.dom.querySelector<HTMLInputElement>(".cm-find input")!.value).toBe("two");
    },
    findNext: async () => {
      const view = await editor();
      view.dispatch({ changes: { from: 7, insert: " two" }, selection: { anchor: 4, head: 7 } });
      runScopeHandlers(view, keys("find"), "editor");
      expect(runScopeHandlers(view, keys("findNext"), "editor")).toBe(true);
      expect([view.state.selection.main.from, view.state.selection.main.to]).toEqual([8, 11]);
    },
    // What it does with a change that's ready, and with one that isn't: edit.test.tsx.
    save: async () => {
      const page: Parameters<typeof EditPage>[0]["page"] = { id: "a", title: "A", path: "knowledge/a.md", type: "guide", status: "draft", owner_team: "docs", last_verified: "2026-10-15", due: null, sla_state: "unverified", citable: false, review_every: "90d", acl: "internal", supersedes: [], applies_to: [], flags: [], content: "One.\n", links: {} };
      const never = () => new Promise<never>(() => {});
      render(<EditPage page={page} caps={null} navigate={() => {}} onSubmit={never} onDone={() => {}} onCancel={() => {}} load={never} />, box);
      await vi.waitFor(() => expect(took(keys("save"))).toBe(true));
      await vi.waitFor(() => expect(box.querySelector("form [role=alert]")).not.toBeNull());
    },
  };
  it.each(Object.keys(SHORTCUTS) as ShortcutName[])("%s does what it says", (name) => DOES[name]());

  it("is in the sheet once, with its keys", () => {
    expect(SHORTCUT_GROUPS.flatMap((g) => g.names).sort()).toEqual(Object.keys(SHORTCUTS).sort());
    render(<ShortcutList />, box);
    const rows = [...box.querySelectorAll("tr:has(td)")].map((r) => [...r.children].map((c) => c.textContent));
    expect(rows).toEqual(SHORTCUT_GROUPS.flatMap((g) => g.names).map((n) => [SHORTCUTS[n].does, shortcutLabel(n)]));
    expect([...box.querySelectorAll("th")].map((h) => h.textContent)).toEqual(["Anywhere", "On a page", "In the editor", "Editing or writing a page"]);
  });

  it("is written as each system writes it", () => {
    expect([shortcutLabel("words", true), shortcutLabel("words", false), shortcutLabel("help", true), shortcutLabel("open", false)]).toEqual(["\u2318\u2325M", "Ctrl+Alt+M", "?", "Ctrl+K"]);
    expect([shortcutAria("words", true), shortcutAria("words", false), shortcutAria("help", false)]).toEqual(["Meta+Alt+M", "Control+Alt+M", "?"]);
  });
});

describe("a key that isn't one", () => {
  it.each<[string, ShortcutName, KeyboardEventInit]>([
    ["another key", "help", { key: "/" }],
    ["held with Ctrl", "help", { ctrlKey: true }],
    ["held with Cmd", "help", { metaKey: true }],
    ["held with Alt", "help", { altKey: true }],
    ["a held key's repeat", "open", { repeat: true }],
    ["one an input method takes", "open", { isComposing: true }],
    ["with Shift too", "open", { shiftKey: true }],
    ["with Alt too", "open", { altKey: true }],
    ["with Cmd and Ctrl both", "open", { metaKey: true, ctrlKey: true }],
    ["another letter's, on a Latin layout", "open", { key: "t", code: "KeyK" }],
    ["without Alt", "words", { altKey: false }],
  ])("%s", (_name, name, over) => {
    expect(pressed(name, keys(name))).toBe(true); // the same keys without it
    expect(pressed(name, keys(name, over))).toBe(false);
  });

  it("the other system's", () => {
    expect([pressed("open", keys("open", {}, true), true), pressed("open", keys("open", {}, false), true)]).toEqual([true, false]);
    expect([pressed("open", keys("open", {}, false), false), pressed("open", keys("open", {}, true), false)]).toEqual([true, false]);
  });

  it("AltGr's, which types on Windows, but the key a letter is on where Option or a layout types another", () => {
    expect(pressed("words", keys("words", {}, false, true), false)).toBe(false);
    expect(pressed("words", keys("words", { key: "\u00b5", code: "KeyM" }, true), true)).toBe(true);
    expect(pressed("open", keys("open", { key: "\u043b", code: "KeyK" }))).toBe(true);
  });

  it("with Shift, which is how many layouts type a `?`", () => {
    expect(pressed("help", keys("help", { shiftKey: true }))).toBe(true);
  });
});

describe("the `?` sheet", () => {
  const sheet = () => box.querySelector("dialog");
  const settled = () => new Promise((r) => setTimeout(r, 30));

  it("stays shut while someone types: a field, a select, the editor", async () => {
    const at = document.createElement("div");
    at.innerHTML = '<input><textarea></textarea><select><option>a</option></select><div contenteditable="true"><p id="in">x</p></div><div id="host"></div><p contenteditable="false" id="not">x</p>';
    document.body.append(at);
    const shadow = at.querySelector("#host")!.attachShadow({ mode: "open" });
    shadow.innerHTML = '<div contenteditable="true"></div>';
    render(<ShortcutSheet />, box);
    await settled();
    for (const field of [...at.querySelectorAll("input, textarea, select, #in"), shadow.firstElementChild!]) expect(took(keys("help"), field), field.outerHTML).toBe(false);
    await settled();
    expect(sheet()).toBeNull();
    expect(took(keys("help"), at.querySelector("#not")!)).toBe(true);
    await vi.waitFor(() => expect(sheet()?.open).toBe(true));
  });

  it("closes, opens again, and lets no shortcut through to what's behind it", async () => {
    function App() {
      const page = useRef({ root: box }).current;
      useShortcut(page, () => {}, words);
      return (
        <>
          <ShortcutSheet />
          <QuickOpen loadPages={async () => []} navigate={() => {}} />
        </>
      );
    }
    const words = vi.fn();
    render(<App />, box);
    await settled();
    expect(took(keys("help"))).toBe(true);
    await vi.waitFor(() => expect(sheet()?.open).toBe(true));
    for (const name of ["open", "words", "help"] as const) expect(took(keys(name))).toBe(false);
    await settled();
    expect([box.querySelector("[role=dialog]"), words.mock.calls.length]).toEqual([null, 0]);
    sheet()!.close();
    await vi.waitFor(() => expect(sheet()).toBeNull());
    expect(took(keys("open"))).toBe(true);
    expect(took(keys("help"))).toBe(true);
  });
});
