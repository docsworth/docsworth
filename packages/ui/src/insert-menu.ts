import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { startCompletion } from "@codemirror/autocomplete";
import { isolateHistory } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { asBlock, onlyAdds, pageTree, reading, withWord, WORD } from "./blocks.js";
import { type Formatted, type Range, TABLE } from "./format.js";

// The insert menu: `/` on an empty line, or the toolbar's Insert, offers the blocks a page can hold.
// It's CodeMirror's own completion list, as `[[` is (codemirror.ts). Only the edit chunk imports this.

export interface Insertion {
  name: string;
  /** Shown beside the name. */
  detail: string;
  /** What finds it, in lower case: each a word, matched from its start. */
  words: readonly string[];
  /** What it writes; a block after `before` has nothing else to know. */
  text: string;
  /** What to select in it: the first `select`, or the cursor at its end. */
  select?: string;
  /** Those of `words` that are a kind of it, so what's asked for is what's written: `[!WARNING]` for `/warn`. */
  kinds?: readonly string[];
  /** What a page's `reading` has for each of it that's drawn, with `WORD` typed in it. */
  drawn: string;
}

const ALERT = "> [!NOTE]\n> Text";
const SECTION = "<details>\n<summary>Summary</summary>\n\nText\n\n</details>";

export const INSERTIONS: readonly Insertion[] = [
  { name: "Heading", detail: "##", words: ["heading", "title", "h2"], text: "## ", drawn: '["heading"' },
  { name: "Table", detail: "rows and columns", words: ["table", "grid"], text: TABLE, select: "Column", drawn: "<table>" },
  { name: "Checklist", detail: "- [ ]", words: ["checklist", "tasks", "todo"], text: "- [ ] ", drawn: "dw-task" },
  { name: "Alert", detail: "a note, tip or warning", words: ["alert", "note", "callout", "tip", "important", "warning", "caution"], text: ALERT, select: "Text", kinds: ["tip", "important", "warning", "caution"], drawn: "dw-admonition-note" },
  { name: "Collapsible section", detail: "opens on a click", words: ["collapsible", "section", "details", "expand", "fold"], text: SECTION, select: "Summary", drawn: "dw-fold" },
  { name: "Code block", detail: "```", words: ["code", "block", "fence"], text: "```\n\n```", select: "\n", drawn: JSON.stringify(["code_block", `${WORD}\n`]).slice(0, -1) },
  { name: "Diagram", detail: "mermaid", words: ["diagram", "mermaid", "flowchart", "chart"], text: "```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```", select: "Start", drawn: '"mermaid"' },
];

/** `item` as what's typed finds it, or null: the kind of it that's asked for, where it has them. */
function found(item: Insertion, typed: string): Insertion | null {
  const word = item.words.find((w) => w.startsWith(typed));
  if (word === undefined) return null;
  return item.kinds?.includes(word) ? { ...item, detail: word, text: item.text.replace("NOTE", word.toUpperCase()) } : item;
}

/** `item` in place of `doc[from, to)`, as a block of its own. */
export function insertBlock(doc: string, from: number, to: number, item: Insertion): Formatted {
  const selected = item.select === undefined ? -1 : item.text.indexOf(item.select);
  // A line's end selected is the empty line after it, to type in.
  const typedIn = item.select === "\n" ? item.text.slice(0, selected + 1).split("\n").length - 1 : -1;
  const { change, text, starts } = asBlock(doc, from, to, item.text.split("\n"), typedIn);
  // Where an offset in the item's text is in the page's, each line having its own start there.
  const at = (offset: number) => {
    const before = item.text.slice(0, offset).split("\n");
    return starts[before.length - 1]! + before.at(-1)!.length;
  };
  let selection: Range;
  if (selected < 0) selection = { from: at(item.text.length), to: at(item.text.length) };
  else if (typedIn >= 0) selection = { from: starts[typedIn]!, to: starts[typedIn]! };
  else selection = { from: at(selected), to: at(selected + item.select!.length) };
  return { change, text, selection };
}

/**
 * What the page view would draw in place of `doc[from, to)`, leaving the rest of the page as it is:
 * each is put there, with a word typed in it, and the page read. In code none is, an alert in a
 * list isn't, and neither is a checklist whose item would take in the code under it.
 */
export function insertionsAt(doc: string, from: number, to: number): Insertion[] {
  const without = doc.slice(0, from) + doc.slice(to);
  const was = reading(pageTree(without));
  let worded: string | undefined;
  return INSERTIONS.filter((item) => {
    const { text, selection } = insertBlock(doc, from, to, item);
    const now = reading(pageTree(text.slice(0, selection.from) + WORD + text.slice(selection.to)));
    // The page as it was, with one more of these: so what was put in it is one.
    const adds = (before: string) => onlyAdds(before, now) && now.split(item.drawn).length > before.split(item.drawn).length;
    if (adds(was)) return true;
    worded ??= withWord(without, from) ?? "";
    return worded !== "" && adds(worded);
  });
}

/** Code and raw HTML, where a `/` is part of it. */
const RAW = new Set(["InlineCode", "FencedCode", "CodeBlock", "CodeText", "HTMLBlock", "HTMLTag", "CommentBlock", "Comment", "ProcessingInstructionBlock", "ProcessingInstruction"]);
function inRaw(state: EditorState, pos: number): boolean {
  const tree = ensureSyntaxTree(state, Math.min(pos + 1, state.doc.length), 100) ?? syntaxTree(state);
  for (let n: { name: string; parent: unknown } | null = tree.resolveInner(pos, 1); n; n = n.parent as typeof n) if (RAW.has(n.name)) return true;
  return false;
}

/** What holds blocks, in the editor's grammar. */
const HOLDS = new Set(["Document", "Blockquote", "ListItem", "BulletList", "OrderedList"]);
/** The end of the paragraph, heading, table or code `pos` is in; `pos` itself on an empty line. */
function blockEnd(state: EditorState, pos: number): number {
  const tree = ensureSyntaxTree(state, state.doc.lineAt(pos).to, 100) ?? syntaxTree(state);
  for (const side of [-1, 1] as const) {
    let block = tree.resolveInner(pos, side);
    if (HOLDS.has(block.name)) continue;
    while (block.parent && !HOLDS.has(block.parent.name)) block = block.parent;
    return Math.max(pos, block.to);
  }
  return pos;
}

export interface InsertMenu {
  source(ctx: CompletionContext): CompletionResult | null;
  /** Opens it for the cursor's line, writing nothing until something's chosen. */
  open(view: EditorView): void;
}

export function insertMenu(): InsertMenu {
  // Where the toolbar's Insert asked for it, until it's opened there.
  let asked: number | null = null;
  /** The items that what's typed from `from` finds, none once it's more than letters. */
  const result = (offered: readonly Insertion[], slash: number, from: number, ctx: CompletionContext): CompletionResult | null => {
    const typed = ctx.state.sliceDoc(from, ctx.pos).toLowerCase();
    if (!/^[a-z0-9]*$/.test(typed)) return null;
    const options = offered
      .flatMap((i) => found(i, typed) ?? [])
      .map((item): Completion => ({
        label: item.name,
        detail: item.detail,
        apply: (view, _completion, start, end) => {
          const { change, selection } = insertBlock(view.state.doc.toString(), start - slash, end, item);
          // A step of its own, so undo gives back what was typed.
          view.dispatch({ changes: change, selection: { anchor: selection.from, head: selection.to }, scrollIntoView: true, userEvent: "input.complete", annotations: isolateHistory.of("full") });
        },
      }));
    return { from, options, filter: false, update: (_current, from, _to, ctx) => result(offered, slash, from, ctx) };
  };
  return {
    source(ctx) {
      const line = ctx.state.doc.lineAt(ctx.pos);
      const typed = /^[ \t]*\/([a-z0-9]*)$/i.exec(line.text);
      const button = ctx.explicit && asked === ctx.pos;
      asked = null;
      // The trial would refuse it too, as a block would take what's after the cursor: this spares reading the page.
      if (ctx.pos !== line.to) return null;
      const doc = ctx.state.doc.toString();
      if (typed) {
        const from = line.to - typed[1]!.length;
        const menu = inRaw(ctx.state, from - 1) ? null : result(insertionsAt(doc, from - 1, ctx.pos), 1, from, ctx);
        // A line that asks for nothing there is, `/usr`, is text the button's goes below.
        if (menu?.options.length) return menu;
      }
      return button ? result(insertionsAt(doc, ctx.pos, ctx.pos), 0, ctx.pos, ctx) : null;
    },
    open(view) {
      if (view.state.readOnly) return;
      view.focus();
      const { doc, selection } = view.state;
      asked = doc.lineAt(blockEnd(view.state, selection.main.head)).to;
      view.dispatch({ selection: { anchor: asked }, scrollIntoView: true });
      startCompletion(view);
    },
  };
}
