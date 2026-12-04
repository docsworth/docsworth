import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "../src/components/editor.js";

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
  });
});
