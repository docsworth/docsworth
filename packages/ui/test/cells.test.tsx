import { join } from "node:path";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canSee, redactLinks } from "../../../src/core/acl.js";
import { FUZZ_IDENTITIES, fuzzRepo } from "../../../test/acl-fuzz-fixture.js";
import { cellsIn, MAX_CELLS, pastedTable, tableOf } from "../src/cells.js";
import { MarkdownEditor } from "../src/components/editor.js";
import { editsFor, PLACEHOLDER_CHANGED } from "../src/edits.js";
import { renderMarkdown } from "../src/markdown.js";
import { editTable } from "../src/tables.js";

// Cells pasted from a spreadsheet. What a table reads as is taken from the page view's HTML.

const html = (md: string) => renderMarkdown(md, { pagePath: "kb/a.md", pageIds: new Map() });
/** The first table of what the page view shows: each cell's text, a line break where a `<br />` was. */
function shownCells(md: string): { cells: string[][]; rest: string } {
  const root = document.createElement("div");
  root.innerHTML = html(md);
  const table = root.querySelector(".dw-table-scroll");
  const textOf = (n: Node): string => (n.nodeType === 3 ? n.nodeValue! : n.nodeName === "BR" ? "\n" : [...n.childNodes].map(textOf).join(""));
  const cells = [...(table?.querySelectorAll("tr") ?? [])].map((tr) => [...tr.children].map((c) => textOf(c).replace(/ *\n */g, "\n")));
  table?.remove();
  return { cells, rest: root.innerHTML.replace(/\s+/g, " ").trim() };
}
/** `cells` pasted at `‸` as `text`; the text after. */
const paste = (marked: string, text: string): string | null => {
  const [before, after] = marked.split("‸") as [string, string];
  const pasted = text.replace(/\r\n?/g, "\n");
  const cells = cellsIn(text);
  return cells && (pastedTable(before + pasted + after, before.length, before.length + pasted.length, cells)?.text ?? null);
};

describe("what counts as cells", () => {
  it("is even lines of tabs, whatever ends them", () => {
    const cells = [["Name", "Age"], ["Ada", "36"]];
    expect(cellsIn("Name\tAge\nAda\t36")).toEqual(cells);
    expect(cellsIn("Name\tAge\r\nAda\t36\r\n")).toEqual(cells);
    expect(cellsIn("\tQ1\nNorth\t4\nSouth\t")).toEqual([["", "Q1"], ["North", "4"], ["South", ""]]);
    expect(cellsIn(" a \tb\nc\td\n")).toEqual([["a", "b"], ["c", "d"]]);
  });

  it("takes quotes as a spreadsheet writes them, and any other as the cell's own", () => {
    expect(cellsIn('a\t"two\nlines"\nb\tc')).toEqual([["a", "two\nlines"], ["b", "c"]]);
    expect(cellsIn('a\t"say ""hi""\r\nthere"\r\nb\tc\r\n')).toEqual([["a", 'say "hi"\nthere'], ["b", "c"]]);
    expect(cellsIn('a\t"with\ttab"\nb\tc')).toEqual([["a", "with tab"], ["b", "c"]]);
    expect(cellsIn('"quoted"\t""\n5"\t"')).toEqual([['"quoted"', '""'], ['5"', '"']]);
    // Read as quoted, these would be uneven: the quotes are text.
    expect(cellsIn('"a\tb"\nc\td')).toEqual([['"a', 'b"'], ["c", "d"]]);
  });

  it.each([
    ["one line", "a\tb\tc"],
    ["one column", "a\nb\nc"],
    ["one column whose cells hold tabs", '"a\tb"\n"c\td"'],
    ["one row whose cell holds lines of tabs", 'a\t"b\nc\td"'],
    ["uneven lines", "a\tb\nc"],
    ["a blank line among them", "a\tb\n\nc\td"],
    ["prose with a tab in it", "First a line of text.\nThen one\twith a tab.\nAnd another."],
    ["Go", "func main() {\n\tfmt.Println(1)\n}"],
    ["lines all indented", "\tfoo()\n\tbar()\n"],
    ["a Makefile's variables", "CC\t= gcc\nCFLAGS\t:= -O2\n"],
    ["C's directives", "#define FOO\t1\n#define BAR\t2\n"],
    ["statements with comments", "foo()\t// first\nbar()\t// second\n"],
    ["settings with comments", "x = 1\t# one\ny = 2\t# two\n"],
    ["declarations", "int\ta;\nchar\tb;\n"],
    ["a numbered list from a word processor", "1.\tFirst\n2.\tSecond\n"],
    ["its lettered one", "a)\tFirst\nb)\tSecond\n"],
    ["its bullets", "•\tFirst\n•\tSecond\n"],
    ["a Markdown table with tabs in it", "| a\t| b |\n| -\t| - |\n"],
    ["more than a table should hold", `a\tb\n${"c\td\n".repeat(MAX_CELLS / 2)}`],
  ])("isn't %s", (_what, text) => expect(cellsIn(text)).toBeNull());

  it("takes as many as it says", () => {
    expect(cellsIn("c\td\n".repeat(MAX_CELLS / 2))).toHaveLength(MAX_CELLS / 2);
  });
});

describe("cells as a table", () => {
  it("escapes only what would be read as something else", () => {
    const row = (cell: string) => tableOf([[cell, "x"]])[0]!.slice(2, -6);
    for (const same of ["snake_case_name", "5 * 3 * 2", "~5 GB", "C:\\Users\\me", "a < b", "R&D", "50%", "#1", "it's `", "x[0", "https://x.dev/_a_?b=1&c=2", "a - b"]) expect(row(same), same).toBe(same);
    expect(row("a|b")).toBe("a\\|b");
    expect(row("https://x.dev/a|b_c_")).toBe("https://x.dev/a\\|b_c_");
    expect(row("*b* _c_ ~~d~~ `e`")).toBe("\\*b\\* \\_c\\_ \\~\\~d\\~\\~ \\`e\\`");
    expect(row("[x](y)")).toBe("\\[x](y)");
    expect(row("<b> &amp;")).toBe("\\<b> \\&amp;");
    expect(row("\\* \\|")).toBe("\\\\* \\\\\\|");
    expect(row("one\ntwo")).toBe("one<br /> two");
    expect(row("ends in \\\nnext")).toBe("ends in \\\\<br /> next");
    // Where that isn't enough, every mark is.
    expect(row("www.x.dev<b>")).toBe("www\\.x\\.dev\\<b\\>"); // the address would take the first backslash
  });

  it("goes in place of the text, on a line of its own", () => {
    const T = "| a | b |\n| --- | --- |\n| 1 | 2 |";
    const pasted = "a\tb\n1\t2\n";
    expect(paste("‸", pasted)).toBe(T);
    expect(paste("Above\n\n‸\n\nBelow\n", pasted)).toBe(`Above\n\n${T}\n\nBelow\n`);
    expect(paste("Above\n‸\nBelow\n", pasted)).toBe(`Above\n\n${T}\n\nBelow\n`);
    expect(paste("Results:‸\n", pasted)).toBe(`Results:\n\n${T}\n`);
    expect(paste("- item‸\n- next\n", pasted)).toBe(`- item\n\n  ${T.replaceAll("\n", "\n  ")}\n\n- next\n`);
    expect(paste("- ‸\n", pasted)).toBe(`- ${T.replaceAll("\n", "\n  ")}\n`);
    // (The first paragraph is one the check for this could take for its own word.)
    expect(paste("word\n\n> [!TIP]\n> ‸\n", pasted)).toBe(`word\n\n> [!TIP]\n> \n> ${T.replaceAll("\n", "\n> ")}\n`);
    // What has nothing in it yet: GitHub makes no alert of that, and Docusaurus an empty box.
    expect(paste("> [!NOTE]\n> ‸\n", pasted)).toBe(`> [!NOTE]\n> \n> ${T.replaceAll("\n", "\n> ")}\n`);
    expect(paste(":::note\n\n‸\n\n:::\n", pasted)).toBe(`:::note\n\n${T}\n\n:::\n`);
    expect(paste("> quoted\n>\n> ‸\n", pasted)).toBe(`> quoted\n>\n> ${T.replaceAll("\n", "\n> ")}\n`);
  });

  it.each([
    ["in a fence", "```\n‸\n```\n"],
    ["in a fence with no end", "```\n‸"],
    ["in indented code", "x\n\n    code‸\n"],
    ["in a code span over lines", "`a\nb‸\nc`\n"],
    ["in a comment", "<!--\n‸\n-->\n"],
    ["in raw HTML", "<pre>\n‸\n</pre>\n"],
    ["in raw HTML with text around it", "<div>\none‸\ntwo\n</div>\n"],
    ["in a table's cell", "| a | b |\n| - | - |\n| ‸ | 2 |\n"],
    ["at the end of a table's last row", "| a | b |\n| - | - |\n| 1 | 2 |‸\n"],
    ["before other text", "‸ and more\n"],
    ["before a heading's closing marks, which show as nothing", "# Title‸ ##\n"],
    ["between a paragraph's lines", "one‸\ntwo\n"],
    ["over a heading's underline", "Title‸\n---\n"],
    ["between a list's items", "1. one\n‸\n2. two\n"],
  ])("stays text %s", (_where, marked) => expect(paste(marked, "a\tb\n1\t2\n")).toBeNull());

  it("stays text with a cell no page can show as it is", () => {
    expect(paste("‸", "a\tb\n1\t\0\n")).toBeNull();
  });
});

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = ["a", "Bc", "7", " ", "é", "🙂", "|", "\\", "`", "\n", "*", "**", "_", "~", "~~", "[", "]", "](", ")", "![", "<", "<b>", "</td>", "<br />", "<!--", "&amp;", "&#124;", "&", ":", "https://x.dev/_a_", "http://y.dev/*", "www.z.dev", "mailto:a@b.c", "#", "-", "---", "===", ">", "1. ", "$x$", "{y}", "!", ".", "\u00a0", '"'];
const PLACES: [before: string, after: string][] = [
  ["", ""],
  ["# T\n\nText.\n\n", "\n"],
  ["Above\n", "\nBelow\n"],
  ["Text:", "\n\n[a]: https://x.dev\n"],
  ["- one\n- two", "\n"],
  ["- one\n\n  ", "\n"],
  ["10. ", "\n"],
  ["> said", "\n"],
  ["> - ", "\n"],
  [":::note\n\n", "\n\n:::\n"],
  ["<details>\n<summary>S</summary>\n\n", "\n\n</details>\n"],
];

describe("over random cells", () => {
  it("the table reads as the cells that went in, and every other byte stays", { timeout: 60_000 }, async () => {
    for (let seed = 1; seed <= 1500; seed++) {
      // happy-dom holds every tree that's been queried until the task ends.
      if (seed % 100 === 0) await new Promise((done) => setImmediate(done));
      const r = rng(seed);
      const pick = <X,>(xs: readonly X[]) => xs[Math.floor(r() * xs.length)]!;
      const columns = 2 + Math.floor(r() * 3);
      const cell = () => {
        const text = Array.from({ length: Math.floor(r() * 6) }, () => pick(PIECES)).join("");
        // One that starts with a quote and one that ends with it can read as one cell: its own test has those.
        return text.trimStart().startsWith('"') ? `q${text}` : text;
      };
      const cells = Array.from({ length: 2 + Math.floor(r() * 3) }, () => Array.from({ length: columns }, cell));
      // Never a list, indented code or code: its first line has none of their signs.
      cells[0] = cells[0]!.map((c, i) => (i ? c.replace(/^\s*(?=[^\s\w])/, "q").replace(/[;{}]\s*$/, "$&.") : `Name ${c}.`));
      const copied = cells.map((row) => row.map((c) => (c.includes("\n") ? `"${c.replaceAll('"', '""')}"` : c)).join("\t")).join("\r\n") + pick(["", "\r\n"]);
      const [before, after] = pick(PLACES);
      const where = `seed ${seed}: ${JSON.stringify({ copied, before, after })}`;
      const text = paste(`${before}‸${after}`, copied);
      expect(text, where).not.toBeNull();
      const want = cells.map((row) => row.map((c) => c.split("\n").map((line) => line.trim()).join("\n").trim()));
      const got = shownCells(text!);
      expect(got.cells, `${where} → ${JSON.stringify(text)}`).toEqual(want);
      expect(text!.startsWith(before) && text!.endsWith(after), where).toBe(true);
      // The rest of the page shows as it did, but for how far apart a list's items stand, and an
      // admonition's content, which is there once it has some.
      const tight = (h: string) => h.replace(/<\/?p>|<div class="dw-admonition-content">\s*<\/div>/g, "").replace(/\s+/g, "");
      expect(tight(got.rest), where).toBe(tight(shownCells(before + after).rest));
    }
  });
});

describe("what a pasted or changed cell names", () => {
  it("stays hidden from a reader who can't see that page, however it's escaped", () => {
    // The example it copies is found from the repository's root.
    const cwd = process.cwd();
    process.chdir(join(import.meta.dirname, "../../.."));
    const { repo, cleanup } = fuzzRepo();
    process.chdir(cwd);
    try {
      const who = FUZZ_IDENTITIES[1]!; // on no team
      const hidden = [...repo.pages.values()].filter((p) => !canSee(p, who)).map((p) => p.path);
      expect(hidden).toContain("knowledge/security/break_glass.md");
      const from = "knowledge/runbooks/deploy-production.md";
      for (const path of hidden)
        // The second is one the neat escaping can't hold, so each of its marks is escaped.
        for (const cell of [`see ${path}`, `_see_ ${path}`, `*a* \`b\` ${path}`, path.replace(" ", "\n")]) {
          const md = `# T\n\n${tableOf([["Page", "x"], [cell, "y"]]).join("\n")}\n`;
          expect(shownCells(md).cells[1]![0], cell).toBe(cell);
          const out = redactLinks(md, from, repo, who);
          expect(out, md).toContain("[restricted page]");
          // The path alone goes, or its row does; a line break is read as the space it stands for.
          const shown = document.createElement("div");
          shown.innerHTML = html(out);
          expect(shown.textContent!.replace(/\s+/g, " "), md).not.toContain(path.split("/").at(-1));
        }
    } finally {
      cleanup();
    }
  });

  it("isn't sent when it's the placeholder of a page the person can't see", () => {
    const table = "# T\n\nSome text to find the place by.\n\n| a | b |\n| --- | --- |\n| [restricted page] | 1 |\n| other | 2 |\n";
    for (const op of ["row-down", "row-delete", "column-after"] as const) {
      const text = editTable(table, table.indexOf("[restricted"), op)!.text;
      expect(editsFor(table, text), op).toEqual({ kind: "refused", reason: PLACEHOLDER_CHANGED });
    }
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
async function open(marked: string, onFiles?: (files: File[]) => void): Promise<EditorView> {
  const root = (container = document.createElement("div"));
  document.body.appendChild(root);
  render(<MarkdownEditor value={marked.replace("‸", "")} onChange={() => {}} label="Page text" onFiles={onFiles} />, root);
  let v: EditorView | null = null;
  await vi.waitFor(() => {
    const el = root.querySelector(".dw-editor-host")?.shadowRoot?.querySelector(".cm-editor");
    v = el ? EditorView.findFromDOM(el as HTMLElement) : null;
    expect(v).not.toBeNull();
  });
  v!.dispatch({ selection: { anchor: marked.indexOf("‸") } });
  return v!;
}
/** A paste event with `text`, its HTML, and maybe a picture; what was asked of the clipboard is in `asked`. */
function pasteInto(v: EditorView, text: string, files: File[] = []) {
  const asked: string[] = [];
  const e = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "clipboardData", {
    value: { files, types: ["text/plain", "text/html"], getData: (type: string) => (asked.push(type), type === "text/plain" ? text : "<table><tr><td>not this</td></tr></table>") },
  });
  v.contentDOM.dispatchEvent(e);
  return asked;
}
const PICTURE = new File([new Uint8Array(4)], "image.png", { type: "image/png" });

describe("a paste in the editor", () => {
  it("becomes a table, and undo gives the plain text back, then nothing", async () => {
    const v = await open("Above\n\n‸\n");
    const asked = pasteInto(v, "a\tb\r\n1\t2\r\n");
    expect(v.state.doc.toString()).toBe("Above\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n");
    expect(v.state.selection.main.head).toBe(v.state.doc.length - 1);
    expect(asked).toEqual(["text/plain"]);
    // What's typed next is a step of its own.
    v.dispatch({ changes: { from: v.state.selection.main.head, insert: "x" }, userEvent: "input.type" });
    undo(v);
    expect(v.state.doc.toString()).toMatch(/\| 1 \| 2 \|\n$/);
    undo(v);
    expect(v.state.doc.toString()).toBe("Above\n\na\tb\n1\t2\n\n");
    undo(v);
    expect(v.state.doc.toString()).toBe("Above\n\n\n");
  });

  it("takes the place of what's selected", async () => {
    const v = await open("Above\n\n‸old text\n");
    v.dispatch({ selection: { anchor: 7, head: 15 } });
    pasteInto(v, "a\tb\n1\t2");
    expect(v.state.doc.toString()).toBe("Above\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n");
  });

  it("wins over the picture a spreadsheet copies with it, in code too; a picture alone is attached", async () => {
    const onFiles = vi.fn();
    const v = await open("‸\n\n```\n\n```\n", onFiles);
    pasteInto(v, "a\tb\n1\t2", [PICTURE]);
    expect(v.state.doc.line(1).text).toBe("| a | b |");
    v.dispatch({ selection: { anchor: v.state.doc.toString().indexOf("```") + 4 } });
    pasteInto(v, "a\tb\n1\t2", [PICTURE]);
    expect(v.state.doc.toString()).toBe("| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```\na\tb\n1\t2\n```\n");
    // One row isn't a table, but its picture isn't wanted either.
    v.dispatch({ selection: { anchor: v.state.doc.length } });
    pasteInto(v, "one\trow", [PICTURE]);
    expect(v.state.doc.toString()).toMatch(/one\trow$/);
    expect(onFiles).not.toHaveBeenCalled();
    pasteInto(v, "", [PICTURE]);
    pasteInto(v, "image.png", [PICTURE]);
    expect(onFiles).toHaveBeenCalledTimes(2);
  });

  it("changes nothing while the text is held still", async () => {
    const v = await open("Text\n‸");
    render(<MarkdownEditor value={"Text\n"} onChange={() => {}} label="Page text" readOnly />, container!);
    await vi.waitFor(() => expect(v.state.readOnly).toBe(true));
    pasteInto(v, "a\tb\n1\t2", [PICTURE]);
    expect(v.state.doc.toString()).toBe("Text\n");
  });

  it("leaves other text to the editor, tabs and all", async () => {
    const v = await open("‸");
    pasteInto(v, "if x:\n\treturn\n");
    expect(v.state.doc.toString()).toBe("if x:\n\treturn\n");
  });
});
