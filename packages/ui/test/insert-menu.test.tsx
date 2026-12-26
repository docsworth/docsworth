import { acceptCompletion, closeCompletion, completionStatus, currentCompletions, moveCompletionSelection, selectedCompletion, startCompletion } from "@codemirror/autocomplete";
import { redo, undo, undoDepth } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MountedEditor } from "../src/codemirror.js";
import { MarkdownEditor } from "../src/components/editor.js";
import { INSERTIONS, insertBlock, insertionsAt } from "../src/insert-menu.js";
import { renderMarkdown } from "../src/markdown.js";

const html = (md: string) => renderMarkdown(md, { pagePath: "kb/a.md", pageIds: new Map() });
const item = (name: string) => INSERTIONS.find((i) => i.name === name)!;
const names = (list: readonly { name: string }[]) => list.map((i) => i.name);
const ALL = ["Heading", "Table", "Checklist", "Alert", "Collapsible section", "Code block", "Diagram"];

/** `name` put in place of what's between the two `‸` in `marked`; the selection after, in braces. */
function put(name: string, marked: string): string {
  const from = marked.indexOf("‸");
  const { text, selection } = insertBlock(marked.replaceAll("‸", ""), from, marked.lastIndexOf("‸") - 1, item(name));
  return `${text.slice(0, selection.from)}{${text.slice(selection.from, selection.to)}}${text.slice(selection.to)}`;
}

describe("what the insert menu writes", () => {
  it("is each block, with what's to fill in selected", () => {
    expect(put("Heading", "‸/h‸")).toBe("## {}");
    expect(put("Table", "‸/‸")).toBe("| {Column} | Column |\n| --- | --- |\n|  |  |");
    expect(put("Checklist", "‸/‸")).toBe("- [ ] {}");
    expect(put("Alert", "‸/‸")).toBe("> [!NOTE]\n> {Text}");
    expect(put("Collapsible section", "‸/‸")).toBe("<details>\n<summary>{Summary}</summary>\n\nText\n\n</details>");
    expect(put("Code block", "‸/‸")).toBe("```\n{}\n```");
    expect(put("Diagram", "‸/‸")).toBe("```mermaid\nflowchart LR\n  A[{Start}] --> B[End]\n```");
  });

  it("is a block of its own: a blank line only where one is needed, and the rest as it was", () => {
    expect(put("Heading", "above\n\n‸/‸\n\nbelow\n")).toBe("above\n\n## {}\n\nbelow\n");
    expect(put("Alert", "above\n‸/‸\nbelow\n")).toBe("above\n\n> [!NOTE]\n> {Text}\n\nbelow\n");
    // Whitespace goes to the line's end, and no further: the code under it keeps its indent.
    expect(put("Heading", "‸/‸  \n\n    code\n")).toBe("## {}\n\n    code\n");
    // In a list item, each line at its indent.
    expect(put("Code block", "- item\n\n  ‸/‸\n")).toBe("- item\n\n  ```\n  {}\n  ```\n");
    expect(put("Table", "- item\n  ‸/‸\n- next\n")).toBe("- item\n  \n  | {Column} | Column |\n  | --- | --- |\n  |  |  |\n\n- next\n");
  });

  it("stays apart from a quote beside it, whose empty line isn't a blank one", () => {
    expect(put("Alert", "> quoted\n>\n‸/‸\n")).toBe("> quoted\n>\n\n> [!NOTE]\n> {Text}\n");
    expect(put("Alert", "‸/‸\n>\n> quoted\n")).toBe("> [!NOTE]\n> {Text}\n\n>\n> quoted\n");
    expect(put("Collapsible section", "‸/‸\n>\n> quoted\n")).toMatch(/<\/details>\n\n>\n> quoted\n$/);
    // In the quote, it is one.
    expect(put("Heading", "> quoted\n>\n> ‸/‸\n>\n> more\n")).toBe("> quoted\n>\n> ## {}\n>\n> more\n");
  });

  it("goes below a line that has text, where the toolbar's Insert puts it", () => {
    expect(put("Heading", "text‸‸\n")).toBe("text\n\n## {}\n");
    expect(put("Alert", "> quoted‸‸\nlazy\n")).toBe("> quoted\n>\n> > [!NOTE]\n> > {Text}\n>\nlazy\n");
    expect(put("Checklist", "1. one‸‸\n2. two\n")).toBe("1. one\n\n   - [ ] {}\n\n2. two\n");
  });

  it("is what the page view draws", () => {
    // What a person would type in, where there's nothing yet to draw.
    const drawn = (name: string, more = "") => {
      const { text } = insertBlock("Above\n/\nBelow\n", 6, 7, item(name));
      return html(text.replace("\n\nBelow", `${more}\n\nBelow`));
    };
    for (const name of ALL) {
      const out = drawn(name, "x");
      expect(out, name).toMatch(/^<p>Above<\/p>/);
      if (name !== "Code block" && name !== "Diagram" && name !== "Collapsible section") expect(out, name).toMatch(/<p>Below<\/p>\s*$/);
    }
    expect(drawn("Heading", "Next")).toContain(">Next</h2>");
    expect(drawn("Table")).toContain("<th>Column</th><th>Column</th>");
    expect(drawn("Checklist", "Do it")).toMatch(/<input class="dw-task" type="checkbox" disabled aria-label="Incomplete task">Do it/);
    expect(drawn("Alert")).toMatch(/<div class="dw-admonition dw-admonition-note">[^]*Note<\/div>[^]*<p>Text<\/p>/);
    expect(drawn("Collapsible section")).toMatch(/<details class="dw-fold">\s*<summary>\s*Summary\s*<\/summary>[^]*<p>Text<\/p>[^]*<\/details>[^]*<p>Below<\/p>/);
    expect(drawn("Code block")).toContain("<pre><code>\n</code></pre>\n<p>Below</p>");
    expect(drawn("Diagram")).toContain('<pre><code class="language-mermaid">flowchart LR\n  A[Start] --&gt; B[End]\n</code></pre>\n<p>Below</p>');
  });

  /** Each, drawn, once `typed` is typed in it. */
  const within: Record<string, RegExp> = {
    Heading: /<h2[^>]*>typed<\/h2>/,
    Table: /<th>typed<\/th>/,
    Checklist: /<input class="dw-task"[^>]*>(<p>)?typed/,
    Alert: /<div class="dw-admonition-content">\s*<p>typed<\/p>/,
    "Collapsible section": /<summary>\s*typed\s*<\/summary>/,
    "Code block": /<pre><code>typed\n<\/code><\/pre>/,
    Diagram: /<code class="language-mermaid">flowchart LR\n {2}A\[typed\]/,
  };

  it("still is once something's typed in it, wherever it is", () => {
    for (const before of ["", "Text\n\n", "- item\n\n  ", "- item\n  ", "- a\n  - b\n\n    ", "10. item\n\n    ", "> text\n>\n> ", "> - item\n>\n>   ", "- > text\n  >\n  > "])
      for (const name of insertionsAt(`${before}/\n\nMore *text*\n`, before.length, before.length + 1).map((i) => i.name)) {
        const { text, selection } = insertBlock(`${before}/\n\nMore *text*\n`, before.length, before.length + 1, item(name));
        const out = html(`${text.slice(0, selection.from)}typed${text.slice(selection.to)}`);
        expect(out, `${name} after ${JSON.stringify(before)}`).toMatch(within[name]!);
        expect(out, `${name} after ${JSON.stringify(before)}`).toMatch(/<p>More <em>text<\/em><\/p>\s*$/);
      }
  });

  it("is drawn wherever it's offered, on pages of anything, with every word of the page still there", async () => {
    const blocks = ["one", "two\nlines", "> quoted", "> quoted\n>", ">\n> after", "> - in\n>   more", "- item", "- a\n  - b", "1. one\n2. two", "    code", "```\nfence\n```", "<div>\nraw\n</div>", "<details>\n<summary>S</summary>\n\nin\n\n</details>", "</details>", ":::note\n\nbox\n\n:::", ":::tip", "> [!NOTE]\n> alert", "> [!TIP]", "| a | b |\n| - | - |\n| 1 | 2 |", "# head", "under\n---", "* * *", "<!-- c", "-->", "- [ ] do", "`span\nmore`", "  "];
    let seed = 1;
    const rnd = (n: number) => (seed = (seed * 48271) % 0x7fffffff) % n;
    const some = () => Array.from({ length: rnd(4) }, () => blocks[rnd(blocks.length)]! + (rnd(3) ? "\n\n" : "\n")).join("");
    /** What a page shows, word by word, but for `typed`. */
    const words = (md: string) => html(md).replace(/<[^>]*>/g, " ").split(/\s+/).filter((w) => w && w !== "typed");
    let offered = 0;
    for (let i = 0; i < 1500; i++) {
      const before = some() + ["", "", "  ", "    ", "> ", "- "][rnd(6)]!;
      const after = (rnd(2) ? "\n" : "\n\n") + some();
      for (const insertion of insertionsAt(`${before}/${after}`, before.length, before.length + 1)) {
        offered++;
        const { text, selection } = insertBlock(`${before}/${after}`, before.length, before.length + 1, insertion);
        const page = `${text.slice(0, selection.from)}typed${text.slice(selection.to)}`;
        const where = `${insertion.name} in ${JSON.stringify(`${before}/${after}`)}`;
        expect(html(page), where).toMatch(within[insertion.name]!);
        // In order; as they were with the line empty, or with a word on it (a `- ` under a table is a row till then).
        const now = words(page);
        const kept = (was: string[]) => now.reduce((n, w) => (w === was[n] ? n + 1 : n), 0) === was.length;
        expect(kept(words(before + after)) || kept(words(`${before}typed${after}`)), where).toBe(true);
      }
      if (i % 100 === 99) await new Promise((r) => setImmediate(r));
    }
    expect(offered).toBeGreaterThan(5000);
  }, 60_000);

  it("is only what would be drawn there", () => {
    const at = (marked: string) => names(insertionsAt(marked.replaceAll("‸", ""), marked.indexOf("‸"), marked.lastIndexOf("‸") - 1));
    expect(at("‸/‸")).toEqual(ALL);
    expect(at("text\n\n‸/‸\n\nmore")).toEqual(ALL);
    // GitHub makes no alert in a list, or in a section.
    const none = ALL.filter((n) => n !== "Alert");
    expect(at("- item\n\n  ‸/‸\n")).toEqual(none);
    // Not even with one elsewhere on the page.
    expect(at("- ‸‸\n\n:::note\n\nBox\n\n:::\n")).toEqual(none);
    expect(at("- ‸‸\n\n  :::note\n\n  Box\n\n  :::\n")).toEqual(none);
    expect(at("<details>\n<summary>S</summary>\n\n‸/‸\n\n</details>\n")).toEqual(none);
    // Nor one that would change the rest: the item would take in the code.
    expect(at("‸/‸\n\n    code\n")).toEqual(ALL.filter((n) => n !== "Checklist"));
    // An alert with nothing in it yet isn't shown as one, but is with these in it.
    expect(at("> [!NOTE]\n> ‸/‸\n")).toEqual(none);
    // A section in a list whose tags pair otherwise isn't one.
    expect(at("</details>\n\n‸/‸\n")).toContain("Table");
    expect(at("- x\n\n  </details>\n\n  ‸/‸\n")).toEqual(ALL.filter((n) => n !== "Alert"));
    for (const inside of ["```\n‸/‸\n```\n", "```\n‸/‸", "x\n\n    ‸/‸\n", "<!--\n‸/‸\n-->\n", "<pre>\n‸/‸\n</pre>\n"]) expect(at(inside), inside).toEqual([]);
  });
});

// ---- In the editor ----

let container: HTMLElement | undefined;
afterEach(() => {
  if (!container) return;
  render(null, container);
  container.remove();
  container = undefined;
});
async function open(value: string, at = value.length): Promise<{ root: HTMLElement; v: EditorView }> {
  const root = (container = document.createElement("div"));
  document.body.appendChild(root);
  render(<MarkdownEditor value={value} onChange={() => {}} label="Page text" />, root);
  let v: EditorView | null = null;
  await vi.waitFor(() => {
    const el = root.querySelector(".dw-editor-host")?.shadowRoot?.querySelector(".cm-editor");
    v = el ? EditorView.findFromDOM(el as HTMLElement) : null;
    expect(v).not.toBeNull();
  });
  vi.spyOn(v!, "focus").mockImplementation(() => {}); // happy-dom reports the selection mid-update
  v!.dispatch({ selection: { anchor: at } });
  return { root, v: v! };
}
const type = (v: EditorView, text: string) => {
  for (const ch of text) {
    const { head } = v.state.selection.main;
    v.dispatch({ changes: { from: head, insert: ch }, selection: { anchor: head + 1 }, userEvent: "input.type" });
  }
};
const shown = (v: EditorView) => currentCompletions(v.state).map((c) => c.label);
const press = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('[aria-label="Insert"]')!.click();
/** Long enough for CodeMirror to have asked, had it been going to, and to take an Enter. */
const settle = () => new Promise((r) => setTimeout(r, 150));

describe("the insert menu in the editor", () => {
  it("opens on / alone on a line, narrows as you type, and writes the choice as one undo step", async () => {
    const { v } = await open("Above\n\n");
    type(v, "/");
    await vi.waitFor(() => expect(shown(v)).toEqual(ALL));
    // At once, with no wait for a second look; by any of its names.
    type(v, "t");
    expect(shown(v)).toEqual(["Heading", "Table", "Checklist", "Alert"]);
    type(v, "ab");
    expect(shown(v)).toEqual(["Table"]);
    await settle();
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("Above\n\n| Column | Column |\n| --- | --- |\n|  |  |");
    expect(v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to)).toBe("Column");
    // What's typed next is a step of its own.
    v.dispatch({ changes: { from: v.state.selection.main.to, insert: "s" }, userEvent: "input.type" });
    undo(v);
    expect(v.state.doc.toString()).toBe("Above\n\n| Column | Column |\n| --- | --- |\n|  |  |");
    undo(v);
    expect(v.state.doc.toString()).toBe("Above\n\n/tab");
    redo(v);
    expect(v.state.doc.toString()).toContain("| Column | Column |");
  });

  it("is worked by the arrows and Escape, and finds an item by its other names", async () => {
    const { v } = await open("");
    type(v, "/");
    await vi.waitFor(() => expect(shown(v)).toEqual(ALL));
    await settle();
    moveCompletionSelection(true)(v);
    moveCompletionSelection(true)(v);
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("- [ ] ");
    v.dispatch({ changes: { from: 0, to: v.state.doc.length }, selection: { anchor: 0 } });
    for (const [typed, name] of [["/mermaid", "Diagram"], ["/details", "Collapsible section"], ["/warn", "Alert"], ["/TODO", "Checklist"]] as const) {
      v.dispatch({ changes: { from: 0, to: v.state.doc.length }, selection: { anchor: 0 } });
      type(v, typed);
      await vi.waitFor(() => expect(shown(v), typed).toEqual([name]));
    }
    closeCompletion(v);
    await settle();
    expect(completionStatus(v.state)).toBeNull();
    expect(v.state.doc.toString()).toBe("/TODO");
  });

  it.each([["/", "NOTE"], ["/al", "NOTE"], ["/c", "NOTE"], ["/tip", "TIP"], ["/imp", "IMPORTANT"], ["/warn", "WARNING"], ["/caution", "CAUTION"]])("writes the kind of alert %s asks for", async (typed, kind) => {
    const { v } = await open("");
    type(v, typed);
    await vi.waitFor(() => expect(shown(v)).toContain("Alert"));
    await settle();
    while (selectedCompletion(v.state)!.label !== "Alert") moveCompletionSelection(true)(v);
    acceptCompletion(v);
    expect(v.state.doc.toString()).toBe(`> [!${kind}]\n> Text`);
    expect(html(v.state.doc.toString())).toContain(`dw-admonition-${{ IMPORTANT: "info", CAUTION: "danger" }[kind] ?? kind.toLowerCase()}`);
  });

  it.each([
    ["in text", "and", "/"],
    ["after text and a space", "either ", "/"],
    ["before text", "‸ or", "/"],
    ["before a word", "‸word", "/"],
    ["in a path", "", "/etc/hosts"],
    ["in a word it has none for", "", "/usr"],
    ["in a fence", "```\n‸\n```", "/"],
    ["in indented code", "x\n\n    ", "/"],
    ["in a comment", "<!--\n‸\n-->", "/"],
    ["in a code span over lines", "`a\n‸\nb`", "/"],
    ["in raw HTML", "<div>\n‸\n</div>", "/"],
    ["in a quote", "> ", "/"],
    ["in a list item", "- ", "/"],
  ])("a / %s is just a slash", async (_where, value, typed) => {
    const at = value.indexOf("‸");
    const { v } = await open(value.replace("‸", ""), at < 0 ? undefined : at);
    type(v, typed);
    await settle();
    expect(shown(v)).toEqual([]);
    expect(v.state.doc.toString()).toBe(at < 0 ? value + typed : value.replace("‸", typed));
  });

  it("closes when the cursor leaves the end of what's typed", async () => {
    const { v } = await open("Above\n\n");
    type(v, "/tab");
    await vi.waitFor(() => expect(shown(v)).toEqual(["Table"]));
    v.dispatch({ selection: { anchor: v.state.doc.length - 1 }, userEvent: "select" });
    expect(shown(v)).toEqual([]);
    // Asked for there, it isn't offered: what's after the cursor would be left behind.
    startCompletion(v);
    await settle();
    expect(shown(v)).toEqual([]);
  });

  it("opens from the toolbar below the block the cursor is in, writing nothing until something's chosen", async () => {
    const { root, v } = await open("First line,\nand its second.\n\nNext\n", 3);
    press(root);
    await vi.waitFor(() => expect(shown(v)).toEqual(ALL));
    expect(v.state.doc.toString()).toBe("First line,\nand its second.\n\nNext\n");
    closeCompletion(v);
    await settle();
    expect(v.state.doc.toString()).toBe("First line,\nand its second.\n\nNext\n");
    expect(undoDepth(v.state)).toBe(0);
    press(root);
    await vi.waitFor(() => expect(shown(v)).toEqual(ALL));
    await settle();
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("First line,\nand its second.\n\n## \n\nNext\n");
    undo(v);
    expect(v.state.doc.toString()).toBe("First line,\nand its second.\n\nNext\n");
  });

  it("opens from the toolbar below a line that starts with / but asks for nothing, or in place of one that does", async () => {
    const { root, v } = await open("Look in\n/usr", 3);
    press(root);
    await vi.waitFor(() => expect(shown(v)).toEqual(ALL));
    await settle();
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("Look in\n/usr\n\n## ");
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: "Above\n\n/hea" }, selection: { anchor: 11 } });
    press(root);
    await vi.waitFor(() => expect(shown(v)).toEqual(["Heading"]));
    await settle();
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("Above\n\n## ");
  });

  it("isn't offered while the text is held still", async () => {
    const root = (container = document.createElement("div"));
    document.body.appendChild(root);
    let editor: MountedEditor | null = null;
    render(<MarkdownEditor value={"Text\n"} onChange={() => {}} label="Page text" readOnly onMounted={(m) => (editor = m)} />, root);
    await vi.waitFor(() => expect(editor?.view.state.readOnly).toBe(true));
    vi.spyOn(editor!.view, "focus").mockImplementation(() => {});
    editor!.startInsert();
    await settle();
    expect(shown(editor!.view)).toEqual([]);
  });

  it("takes out what was typed to narrow it from the toolbar", async () => {
    const { root, v } = await open("Text\n", 2);
    press(root);
    await vi.waitFor(() => expect(shown(v)).toEqual(ALL));
    type(v, "ta");
    expect(v.state.doc.toString()).toBe("Textta\n");
    expect(shown(v)).toEqual(["Table", "Checklist"]);
    await settle();
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("Text\n\n| Column | Column |\n| --- | --- |\n|  |  |\n");
  });

  it.each([
    ["a heading and its underline", "Ti‸tle\n---\nx\n", "Title\n---\n\n## \n\nx\n"],
    ["a table", "| a‸ |\n| --- |\n| 1 |\n\nx\n", "| a |\n| --- |\n| 1 |\n\n## \n\nx\n"],
    ["a fence", "```\nco‸de\n```\nx\n", "```\ncode\n```\n\n## \n\nx\n"],
    ["an empty line", "a\n\n‸\n\nb\n", "a\n\n## \n\nb\n"],
    ["a list item", "- o‸ne\n- two\n", "- one\n\n  ## \n\n- two\n"],
  ])("goes below the whole of %s", async (_what, marked, after) => {
    const { root, v } = await open(marked.replace("‸", ""), marked.indexOf("‸"));
    press(root);
    await vi.waitFor(() => expect(shown(v)).toContain("Heading"));
    await settle();
    expect(acceptCompletion(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(after);
  });
});
