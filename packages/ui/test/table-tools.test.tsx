import { completionStatus } from "@codemirror/autocomplete";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "../src/components/editor.js";
import { REFUSED } from "../src/table-tools.js";

// The bar for the table the cursor is in, and its keys. What each change does to the text is
// tables.test.ts's.

let container: HTMLElement;
afterEach(() => {
  render(null, container);
  container.remove();
});
const editor = (value: string, readOnly = false) => <MarkdownEditor value={value} onChange={() => {}} label="Page text" readOnly={readOnly} />;
/** An editor with the cursor at `‸`. */
async function open(marked: string): Promise<EditorView> {
  container = document.createElement("div");
  document.body.appendChild(container);
  render(editor(marked.replace("‸", "")), container);
  let v: EditorView | null = null;
  await vi.waitFor(() => {
    const el = container.querySelector(".dw-editor-host")?.shadowRoot?.querySelector(".cm-editor");
    v = el ? EditorView.findFromDOM(el as HTMLElement) : null;
    expect(v).not.toBeNull();
  });
  v!.dispatch({ selection: { anchor: marked.indexOf("‸") } });
  return v!;
}
const bar = (v: EditorView) => v.dom.querySelector<HTMLElement>('[role="toolbar"][aria-label="Table"]');
const button = (v: EditorView, name: string) => bar(v)!.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
const off = (v: EditorView) => [...bar(v)!.querySelectorAll('[aria-disabled="true"]')].map((b) => b.getAttribute("aria-label"));
/** The text, with the selection in brackets, or the cursor marked. */
const state = (v: EditorView) => {
  const { from, to } = v.state.selection.main;
  const doc = v.state.doc.toString();
  return from === to ? `${doc.slice(0, from)}‸${doc.slice(from)}` : `${doc.slice(0, from)}[${doc.slice(from, to)}]${doc.slice(to)}`;
};
/** A key as the browser sends it, to the text; whether the editor took it. */
const key = (v: EditorView, name: string, keyCode: number, shiftKey = false) => {
  const e = new KeyboardEvent("keydown", { key: name, keyCode, shiftKey, bubbles: true, cancelable: true } as KeyboardEventInit);
  if (e.keyCode !== keyCode) Object.defineProperty(e, "keyCode", { value: keyCode });
  v.contentDOM.dispatchEvent(e);
  return e.defaultPrevented;
};
const tab = (v: EditorView, shift = false) => key(v, "Tab", 9, shift);

describe("the table bar", () => {
  it("shows while the cursor is in a table, and only then", async () => {
    const v = await open("Te‸xt | here\n\n| a | b |\n| - | - |\n| 1 | 2 |\nthree\n\nEnd\n");
    expect(bar(v)).toBeNull();
    const at = (text: string) => v.dispatch({ selection: { anchor: v.state.doc.toString().indexOf(text) } });
    at("1 |");
    expect(bar(v)).not.toBeNull();
    // A row with no pipe of its own is still in its table.
    at("three");
    expect(bar(v)).not.toBeNull();
    at("End");
    expect(bar(v)).toBeNull();
    // Nor has this one's header, over the only pipes.
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: "Text\n\none\n| - |\n" }, selection: { anchor: 6 } });
    expect(bar(v)).not.toBeNull();
    at("Text");
    expect(bar(v)).toBeNull();
  });

  it("scrolls the cursor's line out from under itself, but not when nobody's typing there", async () => {
    const v = await open("Text‸\n\n| a |\n| - |\n");
    const dispatch = vi.spyOn(v, "dispatch");
    const enter = async () => {
      v.dispatch({ selection: { anchor: 0 } });
      dispatch.mockClear();
      v.dispatch({ selection: { anchor: 9 } });
      await Promise.resolve();
      return dispatch.mock.calls.length - 1;
    };
    expect(await enter()).toBe(0); // as when a page that starts with a table opens
    vi.spyOn(v, "hasFocus", "get").mockReturnValue(true);
    expect(await enter()).toBe(1);
  });

  it("is gone while the text is held still", async () => {
    const doc = "| a |\n| - |\n| 1‸ |";
    const v = await open(doc);
    expect(bar(v)).not.toBeNull();
    render(editor(doc.replace("‸", ""), true), container);
    await vi.waitFor(() => expect(bar(v)).toBeNull());
    render(editor(doc.replace("‸", "")), container);
    await vi.waitFor(() => expect(bar(v)).not.toBeNull());
  });

  it("changes the table as one undo step, and keeps the text's focus", async () => {
    const v = await open("| a | b |\n| --- | --- |\n| 1‸ | 2 |\n");
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button(v, "Add a row below").dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    // A typed letter right before it is a step of its own.
    v.dispatch({ changes: { from: v.state.selection.main.head, insert: "x" }, selection: { anchor: v.state.selection.main.head + 1 }, userEvent: "input.type" });
    button(v, "Add a row below").click();
    expect(state(v)).toBe("| a | b |\n| --- | --- |\n| 1x | 2 |\n| ‸ |  |\n");
    // So is one typed right after, in the row that's new.
    v.dispatch({ changes: { from: v.state.selection.main.head, insert: "y" }, userEvent: "input.type" });
    undo(v);
    expect(state(v)).toBe("| a | b |\n| --- | --- |\n| 1x | 2 |\n| ‸ |  |\n");
    button(v, "Move the column right").click();
    expect(state(v)).toBe("| b | a |\n| --- | --- |\n| 2 | 1x |\n|  | ‸ |\n");
    undo(v);
    expect(v.state.doc.toString()).toBe("| a | b |\n| --- | --- |\n| 1x | 2 |\n|  |  |\n");
    undo(v);
    expect(v.state.doc.toString()).toBe("| a | b |\n| --- | --- |\n| 1x | 2 |\n");
    undo(v);
    expect(v.state.doc.toString()).toBe("| a | b |\n| --- | --- |\n| 1 | 2 |\n");
  });

  it("turns off what can't be done here, without taking the focus from it", async () => {
    const v = await open("| a‸ |\n| :-: |\n| 1 |\n| 2 |\n");
    expect(off(v)).toEqual(["Add a row above", "Move the row up", "Move the row down", "Delete the row", "Move the column left", "Move the column right", "Delete the column"]);
    expect(button(v, "Align the column center").getAttribute("aria-pressed")).toBe("true");
    button(v, "Delete the column").click();
    expect(v.state.doc.toString()).toBe("| a |\n| :-: |\n| 1 |\n| 2 |\n");
    expect(bar(v)!.textContent).not.toContain(REFUSED);
    v.dispatch({ selection: { anchor: v.state.doc.toString().indexOf("2") } });
    expect(off(v)).toEqual(["Move the row down", "Move the column left", "Move the column right", "Delete the column"]);
    const up = button(v, "Move the row up");
    up.focus();
    up.click();
    expect(v.state.doc.toString()).toBe("| a |\n| :-: |\n| 2 |\n| 1 |\n");
    expect(off(v)).toContain("Move the row up");
    expect(up.isConnected && !up.disabled).toBe(true);
  });

  it("says so where a change would alter the rest of the page, and makes none", async () => {
    const v = await open("Above\n| a‸ | -- |\n| - | - |\n| 1 | 2 |\n");
    const before = v.state.doc.toString();
    button(v, "Delete the column").click();
    expect(v.state.doc.toString()).toBe(before);
    expect(bar(v)!.textContent).toContain(REFUSED);
    // Until the next move.
    v.dispatch({ selection: { anchor: before.indexOf("1") } });
    expect(bar(v)!.textContent).not.toContain(REFUSED);
  });

  it("is one stop for Tab, with the arrows between its buttons and Escape back to the text", async () => {
    const v = await open("| a‸ |\n| - |\n| 1 |\n");
    const all = [...bar(v)!.querySelectorAll("button")];
    const stops = () => all.filter((b) => b.tabIndex === 0).map((b) => b.getAttribute("aria-label"));
    expect(stops()).toEqual(["Add a row above"]);
    const press = (name: string) => (v.root as ShadowRoot).activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    all[0]!.focus();
    press("ArrowRight");
    expect(stops()).toEqual(["Add a row below"]);
    expect((v.root as ShadowRoot).activeElement).toBe(all[1]);
    press("Home");
    press("ArrowLeft");
    expect((v.root as ShadowRoot).activeElement).toBe(all.at(-1));
    const focus = vi.spyOn(v, "focus").mockImplementation(() => {});
    press("Escape");
    expect(focus).toHaveBeenCalled();
  });
});

describe("Tab in a table", () => {
  it("goes from cell to cell and back, selecting each, and adds a row past the last", async () => {
    const v = await open("| a‸ | b |\n| - | - |\n| 1 |  |\n");
    expect(tab(v)).toBe(true);
    expect(state(v)).toBe("| a | [b] |\n| - | - |\n| 1 |  |\n");
    tab(v);
    expect(state(v)).toBe("| a | b |\n| - | - |\n| [1] |  |\n");
    tab(v);
    expect(state(v)).toBe("| a | b |\n| - | - |\n| 1 | ‸ |\n");
    tab(v);
    expect(state(v)).toBe("| a | b |\n| - | - |\n| 1 |  |\n| ‸ |  |\n");
    expect(tab(v, true)).toBe(true);
    expect(state(v)).toBe("| a | b |\n| - | - |\n| 1 | ‸ |\n|  |  |\n");
    // Before the first, it stays: it never takes a line's indent.
    v.dispatch({ selection: { anchor: 2 } });
    expect(tab(v, true)).toBe(true);
    expect(state(v)).toBe("| ‸a | b |\n| - | - |\n| 1 |  |\n|  |  |\n");
  });

  it("indents as it did elsewhere, and with several lines selected", async () => {
    const v = await open("te‸xt\n\n| a |\n| - |\n| 1 |\n");
    tab(v);
    expect(v.state.doc.line(1).text).toBe("  text");
    v.dispatch({ selection: { anchor: v.state.doc.line(3).from, head: v.state.doc.line(5).to } });
    tab(v);
    expect(v.state.doc.line(4).text).toBe("  | - |");
  });

  it("leaves the editor after Escape, from a cell it has just selected too", async () => {
    const v = await open("| a‸ | b |\n| - | - |\n| 1 | 2 |\n");
    tab(v);
    expect(state(v)).toContain("[b]");
    key(v, "Escape", 27);
    const before = state(v);
    expect(tab(v)).toBe(false);
    expect(state(v)).toBe(before);
    expect(tab(v, true)).toBe(false);
    // Right after a letter too, while the editor is still asking what completes it.
    key(v, "x", 88);
    v.dispatch({ changes: { from: 3, insert: "x" }, selection: { anchor: 4 }, userEvent: "input.type" });
    expect(completionStatus(v.state)).toBe("pending");
    key(v, "Escape", 27);
    expect(tab(v)).toBe(false);
    // Any other key, and Tab is the table's again.
    key(v, "ArrowLeft", 37);
    expect(tab(v)).toBe(true);
  });

  it("is still the text's after an Escape that only closed the suggestions", async () => {
    const v = await open("| a | b |\n| - | - |\n| 1 | 2 |\n\n‸");
    v.dispatch({ changes: { from: v.state.doc.length, insert: "/" }, selection: { anchor: v.state.doc.length + 1 }, userEvent: "input.type" });
    await vi.waitFor(() => expect(completionStatus(v.state)).toBe("active"));
    key(v, "Escape", 27);
    expect(completionStatus(v.state)).toBeNull();
    expect(tab(v)).toBe(true);
  });
});
