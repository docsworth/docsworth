// The editor toolbar's formatting, as plain text changes: each op takes the text and a selection
// and gives one change and the selection after it. Nothing here knows CodeMirror (codemirror.ts
// runs these as commands), so each op is tested on strings alone. Only the edit chunk imports it.

export type FormatOp = "bold" | "italic" | "code" | "heading" | "list" | "checklist" | "link" | "table" | "admonition";

/** A selection: `from` ≤ `to`, offsets into the text. */
export interface Range {
  from: number;
  to: number;
}

export interface Change {
  from: number;
  to: number;
  insert: string;
}

/** One change, in the text's own offsets; the selection after it, in the new text's. */
export interface Formatted {
  change: Change;
  selection: Range;
  /** The text after the change. */
  text: string;
}

// At 0 there's nothing before: lastIndexOf with a negative start still looks at index 0.
export const lineStart = (doc: string, pos: number) => (pos <= 0 ? 0 : doc.lastIndexOf("\n", pos - 1) + 1);
export const lineEnd = (doc: string, pos: number) => {
  const nl = doc.indexOf("\n", pos);
  return nl < 0 ? doc.length : nl;
};
const isBlank = (s: string) => s.trim() === "";
const runOf = (doc: string, at: number, step: 1 | -1, ch: string) => {
  let n = 0;
  for (let i = step === 1 ? at : at - 1; i >= 0 && i < doc.length && doc[i] === ch; i += step) n++;
  return n;
};
/** The longest run of `ch` in `s`. */
const longestRun = (s: string, ch: string) => Math.max(0, ...(s.match(new RegExp(`\\${ch}+`, "g")) ?? []).map((r) => r.length));

function result(doc: string, change: Change, selection: Range): Formatted {
  return { change, selection, text: doc.slice(0, change.from) + change.insert + doc.slice(change.to) };
}

/** The selection without the whitespace at its ends; all whitespace leaves the cursor at its end. */
function trimmed(doc: string, sel: Range): Range {
  let { from, to } = sel;
  while (from < to && /\s/.test(doc[from]!)) from++;
  while (to > from && /\s/.test(doc[to - 1]!)) to--;
  return from === to ? { from: sel.to, to: sel.to } : { from, to };
}

/**
 * Bold (2 stars) or italic (1), toggled. The stars around the selection, or at its own ends, say
 * what's on: 1 is italic, 2 bold, 3 or more both. Stars, not underscores: they work inside a word.
 */
function emphasis(doc: string, sel: Range, weight: 1 | 2): Formatted {
  const { from, to } = trimmed(doc, sel);
  const on = (k: number) => (weight === 2 ? k === 2 || k >= 3 : k === 1 || k >= 3);
  const text = doc.slice(from, to);
  // The selection holds its own markers: `**word**` selected.
  const inner = Math.min(runOf(text, 0, 1, "*"), runOf(text, text.length, -1, "*"));
  if (text.length > 2 * inner && on(inner)) {
    const insert = text.slice(weight, text.length - weight);
    return result(doc, { from, to, insert }, { from, to: from + insert.length });
  }
  const outer = Math.min(runOf(doc, from, -1, "*"), runOf(doc, to, 1, "*"));
  if (on(outer)) return result(doc, { from: from - weight, to: to + weight, insert: text }, { from: from - weight, to: to - weight });
  const stars = "*".repeat(weight);
  return result(doc, { from, to, insert: stars + text + stars }, { from: from + weight, to: to + weight });
}

/** The whole lines a selection touches; one that ends at a line's start leaves that line out. */
function wholeLines(doc: string, sel: Range): Range {
  const end = sel.to > sel.from && doc[sel.to - 1] === "\n" ? sel.to - 1 : sel.to;
  return { from: lineStart(doc, sel.from), to: lineEnd(doc, end) };
}

/** Inline code, or a fence around whole lines when the selection spans more than one. */
function code(doc: string, sel: Range): Formatted {
  if (doc.slice(sel.from, sel.to).includes("\n")) {
    const { from, to } = wholeLines(doc, sel);
    const text = doc.slice(from, to);
    const fence = "`".repeat(Math.max(3, longestRun(text, "`") + 1));
    const start = from + fence.length + 1;
    return result(doc, { from, to, insert: `${fence}\n${text}\n${fence}` }, { from: start, to: start + text.length });
  }
  const { from, to } = trimmed(doc, sel);
  const text = doc.slice(from, to);
  // A span already: backticks of the same length at both ends, inside or around (past one space each).
  const inner = runOf(text, 0, 1, "`");
  if (inner > 0 && inner === runOf(text, text.length, -1, "`") && text.length > 2 * inner) {
    let insert = text.slice(inner, text.length - inner);
    if (insert.length > 2 && insert.startsWith(" ") && insert.endsWith(" ")) insert = insert.slice(1, -1);
    return result(doc, { from, to, insert }, { from, to: from + insert.length });
  }
  const pad = doc[from - 1] === " " && doc[to] === " " && runOf(doc, from - 1, -1, "`") > 0 ? 1 : 0;
  const before = runOf(doc, from - pad, -1, "`");
  if (before > 0 && before === runOf(doc, to + pad, 1, "`")) {
    const start = from - pad - before;
    return result(doc, { from: start, to: to + pad + before, insert: text }, { from: start, to: start + text.length });
  }
  const ticks = "`".repeat(longestRun(text, "`") + 1);
  const space = text.startsWith("`") || text.endsWith("`") ? " " : "";
  const start = from + ticks.length + space.length;
  return result(doc, { from, to, insert: `${ticks}${space}${text}${space}${ticks}` }, { from: start, to: start + text.length });
}

/** What to do to one line: at offset `at`, cut `cut` characters and insert `insert`. */
interface LineEdit {
  at: number;
  cut: number;
  insert: string;
}

/**
 * Changes each line the selection touches (`edit` returns null to leave one alone) as one change.
 * A selection keeps its lines whole; a cursor moves past what was inserted before it.
 */
function eachLine(doc: string, sel: Range, edit: (line: string, only: boolean) => LineEdit | null): Formatted {
  const { from, to } = wholeLines(doc, sel);
  const lines = doc.slice(from, to).split("\n");
  const edits: { start: number; e: LineEdit | null }[] = [];
  let start = from;
  for (const line of lines) {
    edits.push({ start, e: edit(line, lines.length === 1) });
    start += line.length + 1;
  }
  const map = (pos: number, before: boolean) => {
    let shift = 0;
    for (const { start, e } of edits) {
      if (!e) continue;
      const at = start + e.at;
      if (pos < at || (pos === at && before && e.cut === 0)) break;
      if (pos < at + e.cut) return at + shift + e.insert.length;
      shift += e.insert.length - e.cut;
    }
    return pos + shift;
  };
  let insert = "";
  edits.forEach(({ e }, i) => {
    const line = lines[i]!;
    insert += (e ? line.slice(0, e.at) + e.insert + line.slice(e.at + e.cut) : line) + (i < lines.length - 1 ? "\n" : "");
  });
  const empty = sel.from === sel.to;
  return result(doc, { from, to, insert }, { from: map(sel.from, !empty), to: map(sel.to, false) });
}

const HEADING = /^( {0,3})(#{1,6})(?:[ \t]+|$)/;
const BULLET = /^(\s*)[-*+][ \t]+/;
const TASK = /^(\s*)[-*+][ \t]+\[[ xX]\](?:[ \t]+|$)/;
const indentOf = (line: string) => /^\s*/.exec(line)![0].length;

/** `##` → `###` → plain; a line that isn't a heading becomes `##`. The page's `#` title stays, and so do blank lines among others. */
function heading(doc: string, sel: Range): Formatted {
  return eachLine(doc, sel, (line, only) => {
    if (!only && isBlank(line)) return null;
    const m = HEADING.exec(line);
    if (!m) return { at: indentOf(line) > 3 ? 0 : indentOf(line), cut: 0, insert: "## " };
    const level = m[2]!.length;
    if (level === 1) return null;
    const at = m[1]!.length;
    return { at, cut: m[0].length - at, insert: level === 2 ? "### " : "" };
  });
}

/** Bullets on each line, or off when every line has one. Blank lines are skipped, unless alone. */
function list(doc: string, sel: Range): Formatted {
  const lines = doc.slice(wholeLines(doc, sel).from, wholeLines(doc, sel).to).split("\n").filter((l, _, all) => all.length === 1 || !isBlank(l));
  const allBullets = lines.every((l) => BULLET.test(l) && !TASK.test(l));
  return eachLine(doc, sel, (line, only) => {
    if (!only && isBlank(line)) return null;
    if (allBullets) {
      const m = BULLET.exec(line)!;
      return { at: m[1]!.length, cut: m[0].length - m[1]!.length, insert: "" };
    }
    return BULLET.test(line) ? null : { at: indentOf(line), cut: 0, insert: "- " };
  });
}

/** Tasks on each line (a bullet becomes one in place), or off when every line is one. */
function checklist(doc: string, sel: Range): Formatted {
  const range = wholeLines(doc, sel);
  const lines = doc.slice(range.from, range.to).split("\n").filter((l, _, all) => all.length === 1 || !isBlank(l));
  const allTasks = lines.every((l) => TASK.test(l));
  return eachLine(doc, sel, (line, only) => {
    if (!only && isBlank(line)) return null;
    if (allTasks) {
      const m = TASK.exec(line)!;
      return { at: m[1]!.length, cut: m[0].length - m[1]!.length, insert: "" };
    }
    if (TASK.test(line)) return null;
    const bullet = BULLET.exec(line);
    return bullet ? { at: bullet[0].length, cut: 0, insert: "[ ] " } : { at: indentOf(line), cut: 0, insert: "- [ ] " };
  });
}

/** `[text](url)`, selecting what's left to type: the URL, or the text when the selection was a URL. */
function link(doc: string, sel: Range): Formatted {
  const { from, to } = trimmed(doc, sel);
  const text = doc.slice(from, to);
  if (text === "" || /^(?:https?:\/\/|mailto:)\S+$/i.test(text)) {
    const insert = `[text](${text || "url"})`;
    return result(doc, { from, to, insert }, { from: from + 1, to: from + 5 });
  }
  const insert = `[${text}](url)`;
  const url = from + text.length + 3;
  return result(doc, { from, to, insert }, { from: url, to: url + 3 });
}

/**
 * A block of its own after the selection's last line (or in place of it, when that line is
 * blank), with a blank line between it and what's around it. `select` is what to select in it.
 */
function block(doc: string, sel: Range, text: string, select: Range): Formatted {
  const ls = lineStart(doc, sel.to);
  const le = lineEnd(doc, sel.to);
  const nextBlank = le >= doc.length || isBlank(doc.slice(le + 1, lineEnd(doc, le + 1)));
  const after = nextBlank ? "" : "\n";
  if (isBlank(doc.slice(ls, le))) {
    const before = ls > 0 && !isBlank(doc.slice(lineStart(doc, ls - 1), ls - 1)) ? "\n" : "";
    const at = ls + before.length;
    return result(doc, { from: ls, to: le, insert: before + text + after }, { from: at + select.from, to: at + select.to });
  }
  const at = le + 2;
  return result(doc, { from: le, to: le, insert: `\n\n${text}${after}` }, { from: at + select.from, to: at + select.to });
}

export const TABLE = "| Column | Column |\n| --- | --- |\n|  |  |";

/** Docusaurus's `:::note` box around the selected lines, or an empty one to fill in. */
function admonition(doc: string, sel: Range): Formatted {
  if (sel.from === sel.to) return block(doc, sel, ":::note\n\nText\n\n:::", { from: 9, to: 13 });
  const { from, to } = wholeLines(doc, sel);
  const text = doc.slice(from, to);
  const before = from > 0 && !isBlank(doc.slice(lineStart(doc, from - 1), from - 1)) ? "\n" : "";
  const after = to < doc.length && !isBlank(doc.slice(to + 1, lineEnd(doc, to + 1))) ? "\n" : "";
  const start = from + before.length + ":::note\n\n".length;
  return result(doc, { from, to, insert: `${before}:::note\n\n${text}\n\n:::${after}` }, { from: start, to: start + text.length });
}

/** Applies `op` to `doc` at `sel`. */
export function applyFormat(op: FormatOp, doc: string, sel: Range): Formatted {
  switch (op) {
    case "bold":
      return emphasis(doc, sel, 2);
    case "italic":
      return emphasis(doc, sel, 1);
    case "code":
      return code(doc, sel);
    case "heading":
      return heading(doc, sel);
    case "list":
      return list(doc, sel);
    case "checklist":
      return checklist(doc, sel);
    case "link":
      return link(doc, sel);
    case "table":
      return block(doc, sel, TABLE, { from: 2, to: 8 });
    case "admonition":
      return admonition(doc, sel);
  }
}
