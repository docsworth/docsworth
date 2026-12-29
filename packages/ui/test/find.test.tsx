import { redo, undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "../src/components/editor.js";
import { MAC } from "../src/shortcuts.js";

// The editor's find and replace (../src/find.ts): its bar, its keys, and what each does to the text.

/** Loading CodeMirror, for the first test that does, on a busy machine. */
const SLOW = { timeout: 10_000 };
let container: HTMLElement;
afterEach(() => {
  render(null, container);
  container.remove();
});
const node = (value: string, props: { readOnly?: boolean; held?: string } = {}) => <MarkdownEditor value={value} onChange={() => {}} label="Page text" {...props} />;
async function open(value: string, props: { readOnly?: boolean; held?: string } = {}): Promise<EditorView> {
  container = document.createElement("div");
  document.body.appendChild(container);
  render(node(value, props), container);
  return vi.waitFor(() => EditorView.findFromDOM(container.querySelector(".dw-editor-host")!.shadowRoot!.querySelector<HTMLElement>(".cm-editor")!)!, SLOW);
}
const bar = (v: EditorView) => v.dom.querySelector<HTMLElement>("[role=search]");
const field = (v: EditorView, name: "Find" | "Replace with") => bar(v)!.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
const button = (v: EditorView, name: string) => bar(v)!.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
const says = (v: EditorView) => bar(v)!.querySelector("[role=status]")!.textContent;
const selected = (v: EditorView) => [v.state.selection.main.from, v.state.selection.main.to];
const text = (v: EditorView) => v.state.doc.toString();
const type = (v: EditorView, name: "Find" | "Replace with", value: string) => {
  const input = field(v, name);
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const press = (target: EventTarget, key: string, over: KeyboardEventInit & { keyCode?: number } = {}) => {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, composed: true, ...over });
  if (over.keyCode) Object.defineProperty(e, "keyCode", { value: over.keyCode });
  target.dispatchEvent(e);
  return e.defaultPrevented;
};
const find = (v: EditorView) => press(v.contentDOM, "f", { metaKey: MAC, ctrlKey: !MAC, keyCode: 70 });
/**
 * What gives the text the focus back, recorded and not done: happy-dom then reports its selection at once, inside
 * CodeMirror's update, which a browser never does. (In a real one: packages/web's layout.e2e.test.ts.)
 */
const refocused = (v: EditorView) => vi.spyOn(v, "focus").mockImplementation(() => {});
/** Opened by the toolbar's button, looking for `words`. */
async function looking(v: EditorView, words: string, replace?: string) {
  await vi.waitFor(() => expect(container.querySelector(".dw-tool-find")).not.toBeNull(), SLOW);
  container.querySelector<HTMLButtonElement>(".dw-tool-find")!.click();
  type(v, "Find", words);
  if (replace !== undefined) type(v, "Replace with", replace);
}

const DOC = "One pod.\n\nTwo pods, and a Pod.\n\nNo more.\n";

describe("find", () => {
  it("opens in the editor by its key and its button, takes the focus, and closes with what was found selected", async () => {
    const v = await open(DOC);
    expect(bar(v)).toBeNull();
    expect(find(v)).toBe(true); // the browser's own doesn't open too
    const root = v.root as ShadowRoot;
    expect([bar(v) !== null, root.activeElement === field(v, "Find")]).toEqual([true, true]);
    type(v, "Find", "pod");
    expect(selected(v)).toEqual([4, 7]);
    const focus = refocused(v);
    expect(press(field(v, "Find"), "Escape", { keyCode: 27 })).toBe(true);
    expect([bar(v), focus.mock.calls.length, selected(v)]).toEqual([null, 1, [4, 7]]);
    await looking(v, "pod");
    expect(bar(v)).not.toBeNull();
    press(v.contentDOM, "Escape", { keyCode: 27 }); // from the text too
    expect(bar(v)).toBeNull();
  });

  it("goes to the first place from where the cursor is as words are typed, then on, back and round, and counts them", async () => {
    const v = await open(DOC);
    v.dispatch({ selection: { anchor: 12 } });
    await looking(v, "p");
    expect([selected(v), says(v)]).toEqual([[14, 15], "2 of 3"]);
    type(v, "Find", "po"); // more of the word looks from the same place, not from past it
    expect(selected(v)).toEqual([14, 16]);
    type(v, "Find", "pod");
    const at = () => [...selected(v), says(v)];
    expect(at()).toEqual([14, 17, "2 of 3"]);
    press(field(v, "Find"), "Enter");
    expect(at()).toEqual([26, 29, "3 of 3"]);
    press(field(v, "Find"), "Enter");
    expect(at()).toEqual([4, 7, "1 of 3"]);
    press(field(v, "Find"), "Enter", { shiftKey: true });
    expect(at()).toEqual([26, 29, "3 of 3"]);
    button(v, "Previous").click();
    expect(at()).toEqual([14, 17, "2 of 3"]);
    button(v, "Next").click();
    expect(at()).toEqual([26, 29, "3 of 3"]);
    // Case counts once it's asked to.
    button(v, "Match case").click();
    expect([button(v, "Match case").getAttribute("aria-pressed"), says(v)]).toEqual(["true", "2 of 2"]);
    type(v, "Find", "nowhere");
    expect([says(v), button(v, "Next").getAttribute("aria-disabled"), button(v, "Replace all").getAttribute("aria-disabled")]).toEqual(["None", "true", "true"]);
    type(v, "Find", "");
    expect(says(v)).toBe("");
  });

  it("looks for what's selected, and keeps what it's to be replaced with", async () => {
    const v = await open(DOC);
    v.dispatch({ selection: { anchor: 14, head: 17 } });
    find(v);
    expect([field(v, "Find").value, says(v)]).toEqual(["pod", "2 of 3"]);
    type(v, "Replace with", "node");
    refocused(v);
    press(field(v, "Find"), "Escape", { keyCode: 27 });
    v.dispatch({ selection: { anchor: 0, head: 3 } });
    find(v);
    expect([field(v, "Find").value, field(v, "Replace with").value]).toEqual(["One", "node"]);
  });

  it("looks for words as they're written: never a pattern, nor a line break typed as \\n", async () => {
    const v = await open("a.c abc a\\nb a\nb [x](y) $&");
    await looking(v, "a.c");
    expect(says(v)).toBe("1 of 1");
    type(v, "Find", "a\\nb");
    expect([selected(v), says(v)]).toEqual([[8, 12], "1 of 1"]);
    type(v, "Find", "[x](");
    type(v, "Replace with", "$1\\n$&");
    button(v, "Replace all").click();
    expect(text(v)).toBe("a.c abc a\\nb a\nb $1\\n$&y) $&");
  });

  it("finds what's far past what the editor draws, and doesn't count for ever", async () => {
    const v = await open(`${Array.from({ length: 1500 }, (_, i) => `Line ${i}.`).join("\n")}\nThe needle.\n`);
    await looking(v, "needle");
    expect(says(v)).toBe("1 of 1");
    expect(v.state.sliceDoc(...(selected(v) as [number, number]))).toBe("needle");
    type(v, "Find", "Line");
    expect(says(v)).toBe("1 of 999+");
  });
});

describe("replace", () => {
  it("replaces the one it's at, by the button or Enter, and goes to the next", async () => {
    const v = await open(DOC);
    await looking(v, "pod", "node");
    expect(says(v)).toBe("1 of 3");
    button(v, "Replace this one").click();
    expect([text(v), selected(v), says(v)]).toEqual([DOC.replace("pod", "node"), [15, 18], "1 of 2"]);
    press(field(v, "Replace with"), "Enter");
    expect(text(v)).toBe(DOC.replace(/pod/g, "node"));
  });

  it("replaces every one as one step to undo, whatever's typed straight after", async () => {
    const v = await open(DOC);
    v.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type", selection: { anchor: 1 } });
    await looking(v, "pod", "node");
    button(v, "Replace all").click();
    const all = `x${DOC}`.replace(/pod/gi, "node");
    expect([text(v), says(v)]).toEqual([all, "3 replaced"]);
    // Beside the last one, at once: CodeMirror would otherwise make one step of the two.
    const end = all.lastIndexOf("node") + 4;
    v.dispatch({ changes: { from: end, insert: "s" }, userEvent: "input.type" });
    undo(v);
    expect(text(v)).toBe(all);
    undo(v);
    expect(text(v)).toBe(`x${DOC}`);
    redo(v);
    expect(text(v)).toBe(all);
  });

  it("leaves a line the page can't be saved with changed, and says so", async () => {
    const doc = "The k8s way.\nSee [restricted page] for k8s, or k8s.\nMore k8s.\n";
    const v = await open(doc, { held: "[restricted page]" });
    await looking(v, "k8s", "Kubernetes");
    button(v, "Replace all").click();
    expect([text(v), says(v)]).toEqual(["The Kubernetes way.\nSee [restricted page] for k8s, or k8s.\nMore Kubernetes.\n", "2 replaced, 2 left: their lines link to a page you can't see"]);
    button(v, "Next").click();
    button(v, "Replace this one").click();
    expect([text(v).includes("for k8s, or k8s"), says(v)]).toEqual([true, "1 left: its line links to a page you can't see"]);
    render(null, container);
    container.remove();
    // Where nothing says so (a new page), they're replaced.
    const w = await open(doc);
    await looking(w, "k8s", "Kubernetes");
    button(w, "Replace all").click();
    expect(says(w)).toBe("4 replaced");
  });

  it("leaves such a line however far down it is, and however many lines what's looked for is on", async () => {
    const v = await open(`${"k8s\n".repeat(1200)}See [restricted page] for k8s.\n`, { held: "[restricted page]" });
    await looking(v, "k8s", "x");
    button(v, "Previous").click(); // round to the last, past what's counted
    expect(v.state.doc.lineAt(v.state.selection.main.from).number).toBe(1201);
    button(v, "Replace this one").click();
    expect([text(v).endsWith("See [restricted page] for k8s.\n"), says(v)]).toEqual([true, "1 left: its line links to a page you can't see"]);
    render(null, container);
    container.remove();
    // Several lines selected aren't what's looked for: the bar has one.
    const w = await open("one\ntwo [restricted page]\n", { held: "[restricted page]" });
    w.dispatch({ selection: { anchor: 0, head: 7 } });
    find(w);
    expect([field(w, "Find").value, says(w)]).toEqual(["", ""]);
  });

  it("replaces only the characters looked for, not one they're a part of", async () => {
    const v = await open("Use \u00bd tablet, or 1.");
    await looking(v, "1", "2");
    button(v, "Replace all").click();
    expect(text(v)).toBe("Use \u00bd tablet, or 2.");
  });

  it("changes nothing while the text is held still", async () => {
    const v = await open(DOC);
    await looking(v, "pod", "node");
    render(node(DOC, { readOnly: true }), container);
    await vi.waitFor(() => expect(v.state.readOnly).toBe(true));
    expect(button(v, "Replace all").getAttribute("aria-disabled")).toBe("true");
    button(v, "Replace all").click();
    button(v, "Replace this one").click();
    press(field(v, "Replace with"), "Enter");
    expect(text(v)).toBe(DOC);
  });

  it("gives the text with each one replaced, wherever they are (500 random texts)", { timeout: 60_000 }, async () => {
    let seed = 7;
    const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const pick = (xs: readonly string[]) => xs[Math.floor(next() * xs.length)]!;
    const v = await open("");
    await looking(v, "a");
    for (let i = 0; i < 500; i++) {
      const doc = Array.from({ length: Math.floor(next() * 12) }, () => pick(["a", "b", "ab", "A", "\n", " ", "- ", "é", "\u{1F469}\u200d\u{1F692}", "[a](b)"])).join("");
      const [words, to] = [pick(["a", "ab", "b", " ", "- a", "aa", "é"]), pick(["", "a", "aa", "x\ty", "$&"])];
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: doc } });
      type(v, "Find", words);
      type(v, "Replace with", to);
      button(v, "Replace all").click();
      const want = doc.replace(new RegExp(words, "gi"), () => to);
      expect(text(v), JSON.stringify({ i, doc, words, to })).toBe(want);
      if (want === doc) continue;
      undo(v);
      expect(text(v), JSON.stringify({ i, doc, words, to })).toBe(doc);
    }
  });
});
