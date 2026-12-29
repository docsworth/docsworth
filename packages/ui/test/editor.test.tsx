import { readFileSync } from "node:fs";
import { join } from "node:path";
import { acceptCompletion, completionStatus, currentCompletions } from "@codemirror/autocomplete";
import { undo } from "@codemirror/commands";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { render } from "preact";
import { useState } from "preact/hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "../src/components/editor.js";
import { ON_ITS_SIDE, SMALL_TOUCH, TOUCH } from "../src/touch.js";

// The Markdown editor: CodeMirror 6, loaded on demand, inside a shadow root (where its styles are
// adopted stylesheets, which serve's CSP allows; on the document it would insert a <style>
// element, which the CSP blocks). Until it loads, or if it can't, a plain textarea.

let container: HTMLElement;
afterEach(() => {
  render(null, container);
  container.remove();
});

function mount(node: preact.ComponentChild) {
  container = document.createElement("div");
  document.body.appendChild(container);
  render(node, container);
  return container;
}

/** The CodeMirror view once it has mounted in the editor's shadow root. */
async function view(root: HTMLElement): Promise<EditorView> {
  let found: EditorView | null = null;
  await vi.waitFor(() => {
    const editor = root.querySelector(".dw-editor-host")?.shadowRoot?.querySelector(".cm-editor");
    found = editor ? EditorView.findFromDOM(editor as HTMLElement) : null;
    expect(found).not.toBeNull();
  });
  return found!;
}

const HOSTILE = '<img src=x onerror="alert(1)">\n<script>alert(1)</script>\n[x](javascript:alert(1))\n<iframe src="https://example.com"></iframe>\n![i](https://example.com/p.png)\n';

describe("MarkdownEditor", () => {
  it("mounts CodeMirror in a shadow root with the text, and reports each change", async () => {
    const onChange = vi.fn();
    const root = mount(<MarkdownEditor value={"# Title\n\nhello\n"} onChange={onChange} label="Page text" />);
    const v = await view(root);
    const shadow = root.querySelector(".dw-editor-host")!.shadowRoot!;
    expect(v.root).toBe(shadow);
    expect(v.state.doc.toString()).toBe("# Title\n\nhello\n");
    expect(v.contentDOM.getAttribute("aria-label")).toBe("Page text");
    // The textarea it stood in for is gone.
    expect(root.querySelector("textarea")).toBeNull();
    v.dispatch({ changes: { from: 9, to: 14, insert: "hi there" } });
    expect(onChange).toHaveBeenLastCalledWith("# Title\n\nhi there\n");
  });

  it("asks of a phone's screen what theme.css asks, so the layout and the editor agree", () => {
    const css = readFileSync(join(import.meta.dirname, "../src/theme.css"), "utf8");
    for (const query of [TOUCH, SMALL_TOUCH, ON_ITS_SIDE]) expect(css.split(`@media ${query} {`).length, query).toBeGreaterThan(1);
  });

  it("turns off what a phone's keyboard changes as you type: `--` stays two hyphens", async () => {
    const at = mount(<MarkdownEditor value="text" onChange={() => {}} label="Page text" />);
    const v = await view(at);
    expect(["spellcheck", "autocorrect", "autocapitalize"].map((a) => v.contentDOM.getAttribute(a))).toEqual(["false", "off", "off"]);
  });

  it("can be made read-only, and editable again", async () => {
    const at = mount(<MarkdownEditor value="text" onChange={() => {}} label="Page text" readOnly />);
    const v = await view(at);
    await vi.waitFor(() => expect(v.state.readOnly).toBe(true));
    expect(v.contentDOM.getAttribute("contenteditable")).toBe("false");
    render(<MarkdownEditor value="text" onChange={() => {}} label="Page text" readOnly={false} />, container);
    await vi.waitFor(() => expect(v.state.readOnly).toBe(false));
    expect(v.contentDOM.getAttribute("contenteditable")).toBe("true");
  });

  it("shows page text as text: nothing in it becomes an element", async () => {
    const root = mount(<MarkdownEditor value={HOSTILE} onChange={() => {}} label="Page text" />);
    const v = await view(root);
    const shadow = root.querySelector(".dw-editor-host")!.shadowRoot!;
    expect(v.state.doc.toString()).toBe(HOSTILE);
    expect(shadow.querySelector(".cm-content")?.textContent).toContain("<script>alert(1)</script>");
    for (const where of [shadow, root]) expect(where.querySelectorAll("img, script, iframe, a, object, embed")).toHaveLength(0);
  });

  it("is a textarea while CodeMirror loads, which works and saves nothing in the browser's form history", async () => {
    const onChange = vi.fn();
    const root = mount(<MarkdownEditor value="draft" onChange={onChange} label="Page text" load={() => new Promise(() => {})} />);
    const area = root.querySelector("textarea")!;
    expect(area.value).toBe("draft");
    expect(area.getAttribute("autocomplete")).toBe("off");
    expect(area.getAttribute("spellcheck")).toBe("false");
    expect(area.getAttribute("aria-label")).toBe("Page text");
    area.value = "draft, longer";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onChange).toHaveBeenLastCalledWith("draft, longer");
  });

  it("keeps what was typed in the textarea when CodeMirror arrives", async () => {
    let arrive!: () => void;
    const loaded = new Promise<void>((r) => (arrive = r));
    const real = () => import("../src/codemirror.js");
    const root = mount(<MarkdownEditor value="first" onChange={() => {}} label="Page text" load={() => loaded.then(real)} />);
    const area = root.querySelector("textarea")!;
    area.value = "first, then more";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    arrive();
    expect((await view(root)).state.doc.toString()).toBe("first, then more");
  });

  it("stays a textarea, and says so, when CodeMirror can't load", async () => {
    const onChange = vi.fn();
    const root = mount(<MarkdownEditor value="text" onChange={onChange} label="Page text" load={() => Promise.reject(new Error("chunk gone"))} />);
    await vi.waitFor(() => expect(root.textContent).toContain("The editor didn't load, so this is a plain text box. Editing still works."));
    const area = root.querySelector("textarea")!;
    area.value = "text, edited";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onChange).toHaveBeenLastCalledWith("text, edited");
    // Its toolbar, with the insert menu, went with it, and a slash or a tab is only text.
    expect(root.querySelector('[role="toolbar"]')).toBeNull();
    area.value = "/table\nName\tAge\nAda\t36\n";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onChange).toHaveBeenLastCalledWith("/table\nName\tAge\nAda\t36\n");
  });

  it("has a formatting toolbar once CodeMirror is ready, whose buttons format the selection", async () => {
    const onChange = vi.fn();
    const root = mount(<MarkdownEditor value={"a word here\n"} onChange={onChange} label="Page text" />);
    const v = await view(root);
    // happy-dom reports a focused editor's selection synchronously, inside CodeMirror's update,
    // which a browser never does; so focus is only recorded here.
    const focus = vi.spyOn(v, "focus").mockImplementation(() => {});
    const bar = root.querySelector('[role="toolbar"]')!;
    const names = [...bar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    expect(names).toEqual(["Bold", "Italic", "Heading", "Bulleted list", "Checklist", "Code", "Link", "Table", "Note box (admonition)", "Insert", "Find and replace"]);
    v.dispatch({ selection: { anchor: 2, head: 6 } });
    bar.querySelector<HTMLButtonElement>('[aria-label="Bold"]')!.click();
    expect(v.state.doc.toString()).toBe("a **word** here\n");
    expect(onChange).toHaveBeenLastCalledWith("a **word** here\n");
    // The selection is still the word, so the next format applies to it.
    bar.querySelector<HTMLButtonElement>('[aria-label="Code"]')!.click();
    expect(v.state.doc.toString()).toBe("a **`word`** here\n");
    // The editor gets focus back, and a button press doesn't take it first.
    expect(focus).toHaveBeenCalledTimes(2);
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    bar.querySelector("button")!.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });

  it("formats from the keyboard: Mod-B, Mod-I (over CodeMirror's own Mod-I) and Mod-E", async () => {
    const root = mount(<MarkdownEditor value={"one two three\n"} onChange={() => {}} label="Page text" />);
    const v = await view(root);
    // As CodeMirror reads Mod: Cmd on a Mac, Ctrl elsewhere.
    const mac = /Mac/.test(navigator.platform);
    const press = (key: string) => runScopeHandlers(v, new KeyboardEvent("keydown", { key, metaKey: mac, ctrlKey: !mac }), "editor");
    v.dispatch({ selection: { anchor: 4, head: 7 } });
    expect(press("i")).toBe(true);
    expect(v.state.doc.toString()).toBe("one *two* three\n");
    v.dispatch({ selection: { anchor: 0, head: 3 } });
    expect(press("b")).toBe(true);
    expect(v.state.doc.toString()).toBe("**one** *two* three\n");
    v.dispatch({ selection: { anchor: 14, head: 19 } });
    expect(press("e")).toBe(true);
    expect(v.state.doc.toString()).toBe("**one** *two* `three`\n");
    // Mod-K links the selection, and the key goes no further: the app's quick open takes it elsewhere.
    v.dispatch({ selection: { anchor: 0, head: 7 } });
    const k = new KeyboardEvent("keydown", { key: "k", metaKey: mac, ctrlKey: !mac, bubbles: true });
    const stop = vi.spyOn(k, "stopPropagation");
    expect(runScopeHandlers(v, k, "editor")).toBe(true);
    expect(v.state.doc.toString()).toBe("[**one**](url) *two* `three`\n");
    expect(stop).toHaveBeenCalled();
  });

  it("holds the toolbar still with the text", async () => {
    const root = mount(<MarkdownEditor value="text" onChange={() => {}} label="Page text" readOnly />);
    const v = await view(root);
    const bold = root.querySelector<HTMLButtonElement>('[aria-label="Bold"]')!;
    expect(bold.disabled).toBe(true);
    v.dispatch({ selection: { anchor: 0, head: 4 } });
    expect(press(v)).toBe(false);
    expect(v.state.doc.toString()).toBe("text");
    function press(view: EditorView) {
      const mac = /Mac/.test(navigator.platform);
      return runScopeHandlers(view, new KeyboardEvent("keydown", { key: "b", metaKey: mac, ctrlKey: !mac }), "editor");
    }
  });

  it("reads `value` once: a parent that feeds each change back, however late, never undoes a keystroke", async () => {
    // Two keystrokes inside one frame: the parent re-renders after the first with its value, while
    // the editor already holds the second. A stale value must not be taken for a new text.
    let parentText = "x";
    let rerender!: () => void;
    function Parent() {
      const [, force] = useState(0);
      rerender = () => force((n) => n + 1);
      return <MarkdownEditor value={parentText} onChange={(t) => (parentText = t)} label="Page text" />;
    }
    const root = mount(<Parent />);
    const v = await view(root);
    v.dispatch({ changes: { from: 1, insert: "a" } });
    const stale = parentText;
    v.dispatch({ changes: { from: 2, insert: "b" } });
    parentText = stale; // the parent's render for "a" lands after "b"
    rerender();
    await new Promise((r) => setTimeout(r, 50));
    expect(v.state.doc.toString()).toBe("xab");
  });

  it("replaces the text only when told to, as one change that undoes", async () => {
    const onChange = vi.fn();
    const root = mount(<MarkdownEditor value="start" onChange={onChange} label="Page text" />);
    const v = await view(root);
    v.dispatch({ changes: { from: 5, insert: ", typed" } });
    // A new `value` alone changes nothing: it's the starting text.
    render(<MarkdownEditor value="other" onChange={onChange} label="Page text" />, container);
    await new Promise((r) => setTimeout(r, 50));
    expect(v.state.doc.toString()).toBe("start, typed");
    // A replacement (a template, a restored draft) does, once per `seq`.
    render(<MarkdownEditor value="other" onChange={onChange} label="Page text" replace={{ text: "## When to use\n", seq: 1 }} />, container);
    await vi.waitFor(() => expect(v.state.doc.toString()).toBe("## When to use\n"));
    expect(onChange).toHaveBeenLastCalledWith("## When to use\n");
    v.dispatch({ changes: { from: 0, insert: "x" } });
    render(<MarkdownEditor value="other" onChange={onChange} label="Page text" replace={{ text: "## When to use\n", seq: 1 }} />, container);
    await new Promise((r) => setTimeout(r, 50));
    expect(v.state.doc.toString()).toBe("x## When to use\n");
    undo(v);
    undo(v);
    expect(v.state.doc.toString()).toBe("start, typed");
  });

  const PAGES = [
    { id: "rb-deploy-prod", title: "Deploy to production", path: "knowledge/runbooks/deploy-production.md" },
    { id: "svc-payments", title: "Payments API", path: "knowledge/services/payments/index.md" },
    { id: "rb-hostile", title: '<img src=x onerror="alert(1)"> [x](y) *b*', path: "knowledge/runbooks/hostile.md" },
  ];
  const linking = (load = vi.fn(async () => PAGES)) => ({ load, from: () => "knowledge/runbooks/rollback-deploy.md" });

  it("suggests pages after [[, by title, and writes a relative link to the chosen one's file", async () => {
    const links = linking();
    const root = mount(<MarkdownEditor value={"See \n"} onChange={() => {}} label="Page text" pageLinks={links} />);
    const v = await view(root);
    vi.spyOn(v, "focus").mockImplementation(() => {}); // as in the toolbar test
    v.dispatch({ selection: { anchor: 4 } });
    root.querySelector<HTMLButtonElement>('[aria-label="Link to a page"]')!.click();
    expect(v.state.doc.toString()).toBe("See [[\n");
    // Every page, in CodeMirror's order (by label, while nothing narrows it).
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label).sort()).toEqual(PAGES.map((p) => p.title).sort()));
    // Typing narrows it.
    v.dispatch({ changes: { from: 6, insert: "pay" }, selection: { anchor: 9 }, userEvent: "input.type" });
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label)).toEqual(["Payments API"]));
    // CodeMirror takes no Enter for 75 ms after the list opens (its interactionDelay).
    await new Promise((r) => setTimeout(r, 100));
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("See [Payments API](../services/payments/index.md)\n");
    expect(links.load).toHaveBeenCalledTimes(1);
  });

  it("shows a title as text, and escapes it in the link it writes", async () => {
    const root = mount(<MarkdownEditor value={"[[img"} onChange={() => {}} label="Page text" pageLinks={linking()} />);
    const v = await view(root);
    vi.spyOn(v, "focus").mockImplementation(() => {}); // as in the toolbar test
    v.dispatch({ selection: { anchor: 5 } });
    const { startCompletion } = await import("@codemirror/autocomplete");
    startCompletion(v);
    await vi.waitFor(() => expect(completionStatus(v.state)).toBe("active"));
    const shadow = root.querySelector(".dw-editor-host")!.shadowRoot!;
    await vi.waitFor(() => expect(shadow.querySelector(".cm-tooltip-autocomplete")?.textContent).toContain('<img src=x onerror="alert(1)">'));
    expect(shadow.querySelectorAll(".cm-tooltip-autocomplete img, .cm-tooltip-autocomplete a")).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe('[\\<img src=x onerror="alert(1)"\\> \\[x\\](y) \\*b\\*](./hostile.md)');
  });

  it("opens the suggestions when [[ is typed", async () => {
    const links = linking();
    const root = mount(<MarkdownEditor value={"See \n"} onChange={() => {}} label="Page text" pageLinks={links} />);
    const v = await view(root);
    for (const at of [4, 5]) v.dispatch({ changes: { from: at, insert: "[" }, selection: { anchor: at + 1 }, userEvent: "input.type" });
    await vi.waitFor(() => expect(currentCompletions(v.state).length).toBe(PAGES.length));
    expect(links.load).toHaveBeenCalledTimes(1);
  });

  it("takes a selected word as what to narrow the suggestions by", async () => {
    const root = mount(<MarkdownEditor value={"See payments here\n"} onChange={() => {}} label="Page text" pageLinks={linking()} />);
    const v = await view(root);
    vi.spyOn(v, "focus").mockImplementation(() => {});
    v.dispatch({ selection: { anchor: 4, head: 12 } });
    root.querySelector<HTMLButtonElement>('[aria-label="Link to a page"]')!.click();
    expect(v.state.doc.toString()).toBe("See [[payments here\n");
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label)).toEqual(["Payments API"]));
  });

  it("leaves a selection it can't narrow by (over lines, or with a ]) as it was, and starts after it", async () => {
    const root = mount(<MarkdownEditor value={"a\nb ]c\n"} onChange={() => {}} label="Page text" pageLinks={linking()} />);
    const v = await view(root);
    vi.spyOn(v, "focus").mockImplementation(() => {});
    v.dispatch({ selection: { anchor: 0, head: 3 } });
    root.querySelector<HTMLButtonElement>('[aria-label="Link to a page"]')!.click();
    expect(v.state.doc.toString()).toBe("a\nb[[ ]c\n");
    expect(v.state.selection.main.head).toBe(5);
  });

  it("suggests nothing for [[ in code", async () => {
    const load = vi.fn(async () => PAGES);
    const root = mount(<MarkdownEditor value={"`a [[b`\n\n```\n[[c\n```\n"} onChange={() => {}} label="Page text" pageLinks={linking(load)} />);
    const v = await view(root);
    const { startCompletion } = await import("@codemirror/autocomplete");
    for (const at of [6, 15]) {
      v.dispatch({ selection: { anchor: at } });
      startCompletion(v);
      await new Promise((r) => setTimeout(r, 50));
      expect(completionStatus(v.state), `at ${at}`).toBeNull();
    }
    expect(load).not.toHaveBeenCalled();
  });
});
