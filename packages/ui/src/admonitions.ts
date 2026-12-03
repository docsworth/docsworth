/*! Docusaurus's admonitions, ported: the types, titles, markup and styles of Docusaurus v3.10.2
 * (@docusaurus/theme-classic and @docusaurus/mdx-loader). Copyright (c) Facebook, Inc. and its
 * affiliates. MIT License: see THIRD-PARTY-NOTICES.txt. */
import { Node } from "commonmark";
import { parseGfm } from "../../../src/core/gfm.js";

// Docusaurus's admonitions (`:::tip` … `:::`) as boxes in the page view. Page text is untrusted,
// so a box is built only by moving blocks commonmark.js already parsed into nodes whose only
// markup is the fixed tags below; nothing is parsed again, so a page's links, images and
// `[restricted page]` placeholders are the same nodes, in the same order, with or without boxes.
// Whatever can't be proved against the page's source stays text.
//
// Docusaurus reads `:::` lines as micromark's container directives, in MDX. Here they're read off
// the CommonMark tree, at the top level of the page only:
//   - A fence is proved when it's a line of a top-level paragraph that starts one of its
//     segments (split at line breaks, top-level only). A paragraph's fence-like lines and its
//     segments that start with colons are paired in order, and must be as many: a fence inside a
//     code span or emphasis that crosses lines starts no segment, so the paragraph proves none.
//     An opener's segment must be the nodes its line makes alone (so its title runs into no
//     other line). Two closers micromark reads before CommonMark's blocks are proved too: a
//     list's last line, lazily added to its last paragraph (`- a` / `:::`), and a table's last
//     row (`| a |` / `:::`).
//   - Every line that may be a fence to Docusaurus must be proved, or be inside a fenced code
//     block with no box open; otherwise the page shows no boxes (a fence in a quote, a list or
//     raw HTML, an unknown name, attributes, an `mdx-code-block` Docusaurus unwraps, nesting
//     past 16).
//   - A closer closes the outermost open box whose fence is no longer than its own, and the
//     boxes inside it. One that closes nothing stays text; a box with no closer runs to the end.
//   - Where a paragraph is split at a fence, the lines after it start a new paragraph, as in
//     micromark: they must read as one when parsed alone (`2. item` after an opener is a list
//     to Docusaurus, text to CommonMark), or the box stays text, and so does every box around it.
//   - A title holding a link made of its brackets, a `[restricted page]` placeholder (whose
//     brackets a label would drop) or a brace (an MDX expression) leaves its box as text.

type Style = "note" | "tip" | "info" | "warning" | "danger";

/** Docusaurus's keywords, and the box each renders as (`Admonition/Types` in theme-classic). */
const TYPES: ReadonlyMap<string, Style> = new Map([
  ["note", "note"],
  ["tip", "tip"],
  ["info", "info"],
  ["warning", "warning"],
  ["danger", "danger"],
  ["caution", "warning"],
  ["secondary", "note"],
  ["important", "info"],
  ["success", "tip"],
]);
const MAX_DEPTH = 16;

/** A line Docusaurus may read as a fence: colons, after any quote or list markers. */
const FENCE_LIKE = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])))*[ \t]*:{3,}/;
const CLOSER = /^[ \t]*(:{3,})[ \t]*$/;
/** A closer micromark adds lazily to a list's last paragraph, unindented. */
const LIFTABLE = /^(:{3,})[ \t]*$/;
/** Docusaurus unwraps these before parsing, so what's inside them becomes markdown. */
const MDX_CODE_BLOCK = /^[ \t>]*(?:`{3,}|~{3,})[ \t]*mdx-code-block/m;
/** Docusaurus's legacy title, `:::tip Title`, which it rewrites to `:::tip[Title]` first. */
const LEGACY = new RegExp(`^(?<indent>( +|\\t+))?(?<fence>:{3,}(?:${[...TYPES.keys()].join("|")})) +(?<title>.*)$`);
const NAME = /^[ \t]*(:{3,})([A-Za-z](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)/;
/** The placeholder redaction leaves for a hidden page (`RESTRICTED`, src/core/acl.ts). */
const PLACEHOLDER = /\[\s*restricted\s+page\s*\]/i;

/** An opener line, read as micromark reads it after Docusaurus's rewrite; null if it isn't one. */
function readOpener(line: string): { colons: number; name: string; label: string | null } | null {
  const legacy = LEGACY.exec(line)?.groups;
  const text = legacy ? `${legacy.indent ?? ""}${legacy.fence}[${legacy.title}]` : line;
  const m = NAME.exec(text);
  if (!m) return null;
  let rest = text.slice(m[0].length);
  let label: string | null = null;
  if (rest.startsWith("[")) {
    // micromark's label: balanced brackets, at most 32 deep, `\[`, `\]` and `\\` escaped.
    let depth = 0;
    let escapes = 0;
    let end = -1;
    for (let i = 1; i < rest.length && end < 0; i++) {
      const c = rest[i];
      if (c === "\\" && (rest[i + 1] === "[" || rest[i + 1] === "]" || rest[i + 1] === "\\")) {
        if (++escapes > 999) return null;
        i++;
      } else if (c === "[") {
        if (++depth > 32) return null;
      } else if (c === "]") {
        if (depth === 0) end = i;
        else depth--;
      }
    }
    if (end < 0) return null;
    label = rest.slice(1, end);
    rest = rest.slice(end + 1);
  }
  if (!/^[ \t]*$/.test(rest)) return null;
  return { colons: m[1]!.length, name: m[2]!, label };
}

/** A node rendering as fixed tags around its children, as core's tables are. */
function custom(type: "custom_block" | "custom_inline", onEnter: string, onExit: string): Node {
  const n = new Node(type);
  n.onEnter = onEnter;
  n.onExit = onExit;
  return n;
}

/** A paragraph's inline nodes, split at its line breaks (`breaks[k]` ends segment k). */
function segmentsOf(paragraph: Node): Node[][] & { breaks: Node[] } {
  const out = Object.assign([[]] as Node[][], { breaks: [] as Node[] });
  for (let c = paragraph.firstChild; c; c = c.next) {
    if (c.type === "softbreak" || c.type === "linebreak") {
      out.breaks.push(c);
      out.push([]);
    } else out[out.length - 1]!.push(c);
  }
  return out;
}

const linesOf = (n: Node): [number, number] | null => {
  const p = n.sourcepos;
  return p ? [p[0][0], p[1][0]] : null;
};

/** A fence the page proves: where it is in the tree, and what it reads as. */
interface Fence {
  line: number;
  colons: number;
  /** The top-level block that holds it, and its segment there. */
  block: number;
  segment: number;
  /** For a closer lifted from a list, the paragraph it's the last line of; from a table, its row. */
  lifted?: Node;
  opener?: { name: string; label: string | null };
  /** The box it opens, or the outermost box it closes. */
  box?: Box;
  /** A closer's boxes: the outermost it closes, and every box inside that one. */
  closes?: Box[];
}
interface Box {
  open: Fence;
  close: Fence | null;
  parent: Box | null;
  title: Node[] | null;
  failed: boolean;
}

/** Whether `text` reads as one paragraph of all its `lines`, as micromark reads a box's lines. */
function readsAsParagraph(text: string, lines: number): boolean {
  const p = parseGfm(text).firstChild;
  const pos = p && linesOf(p);
  return p !== null && p.next === null && p.type === "paragraph" && pos !== null && pos[0] === 1 && pos[1] === lines;
}

/**
 * A box's title from its opener's segment: the label's nodes, the legacy title's, or none (the
 * default). Null when the nodes don't read as the source line does, as when the brackets went
 * into a link.
 */
function titleOf(segment: Node[], fence: string, opener: { name: string; label: string | null }, line: string): Node[] | null {
  const nodes = [...segment];
  while (nodes.length > 1 && nodes.at(-1)!.type === "text" && /^[ \t]*$/.test(nodes.at(-1)!.literal ?? "")) nodes.pop();
  const first = nodes[0];
  if (first?.type !== "text" || !first.literal?.startsWith(fence)) return null;
  const rest = first.literal.slice(fence.length);
  const legacy = LEGACY.test(line);
  if (opener.label === null || (legacy && opener.label.trim() === "")) return nodes.length === 1 && /^[ \t]*$/.test(rest) ? [] : null;
  if (PLACEHOLDER.test(line) || /[{}]/.test(opener.label)) return null;
  if (legacy) {
    const spaces = /^ +/.exec(rest);
    if (!spaces) return null;
    const head = new Node("text");
    head.literal = rest.slice(spaces[0].length);
    return [...(head.literal ? [head] : []), ...nodes.slice(1)];
  }
  const close = nodes.at(-1)!;
  if (rest !== "" || nodes.length < 3 || nodes[1]!.type !== "text" || nodes[1]!.literal !== "[" || close.type !== "text" || close.literal !== "]") return null;
  return nodes.slice(2, -1);
}

/**
 * Regroup `doc` (core's `parseGfm` tree of `markdown`) so Docusaurus's admonitions are boxes. It
 * moves nodes only; a page it can't prove is left as it was.
 */
export function regroupAdmonitions(doc: Node, markdown: string): void {
  const source = markdown.split(/\r\n|\n|\r/);
  if (!source.some((l) => FENCE_LIKE.test(l)) || MDX_CODE_BLOCK.test(markdown)) return;

  // The top-level blocks, each with its lines. Positions out of order (or missing) can't
  // prove anything.
  const blocks: Node[] = [];
  for (let c = doc.firstChild; c; c = c.next) blocks.push(c);
  const spans: [number, number][] = [];
  for (const b of blocks) {
    const span = linesOf(b);
    if (!span || span[0] > span[1] || (spans.length > 0 && span[0] <= spans.at(-1)![1])) return;
    spans.push(span);
  }

  // Which block and segment each proved line is; which lines are fenced code; which lines
  // end a list.
  const proved = new Map<number, { block: number; segment: number }>();
  const segments = new Map<number, ReturnType<typeof segmentsOf>>();
  const code = new Set<number>();
  const listEnds = new Map<number, number>();
  const tableEnds = new Map<number, number>();
  blocks.forEach((b, i) => {
    const [start, end] = spans[i]!;
    if (b.type === "paragraph") {
      const segs = segmentsOf(b);
      segments.set(i, segs);
      const starts = segs.flatMap((seg, k) => (seg[0]?.type === "text" && /^:{3,}/.test(seg[0].literal ?? "") ? [k] : []));
      const lines: number[] = [];
      for (let l = start; l <= end; l++) if (FENCE_LIKE.test(source[l - 1] ?? "")) lines.push(l);
      if (starts.length === lines.length) lines.forEach((l, k) => proved.set(l, { block: i, segment: starts[k]! }));
    } else if (b.type === "code_block" && b.info !== null) for (let l = start + 1; l <= end; l++) code.add(l);
    else if (b.type === "list") listEnds.set(end, i);
    else if (b.type === "custom_block" && b.onEnter === TABLE) tableEnds.set(end, i);
  });

  const fences: Fence[] = [];
  const codeFences: number[] = [];
  for (let i = 0; i < source.length; i++) {
    const text = source[i]!;
    if (!FENCE_LIKE.test(text)) continue;
    // U+2028 and U+2029 end a line to Docusaurus's rewrite (a regex's `.` and `$`) and not
    // to micromark, so such a fence can't be proved; and `LEGACY`'s `.*` stopping there,
    // short of its `$`, would try every split of the spaces before it (quadratic).
    if (/[\u2028\u2029]/.test(text)) return;
    const line = i + 1;
    const at = proved.get(line);
    if (at) {
      const close = CLOSER.exec(text);
      if (close) {
        const seg = segments.get(at.block)![at.segment]!;
        if (seg.length !== 1 || seg[0]!.type !== "text" || seg[0]!.literal!.trimEnd() !== close[1]) return;
        fences.push({ line, colons: close[1]!.length, ...at });
        continue;
      }
      const opener = readOpener(text);
      if (!opener || !TYPES.has(opener.name)) return;
      fences.push({ line, colons: opener.colons, ...at, opener: { name: opener.name, label: opener.label } });
      continue;
    }
    if (code.has(line)) {
      codeFences.push(line);
      continue;
    }
    const list = listEnds.get(line);
    const lift = list === undefined ? null : LIFTABLE.exec(text);
    const paragraph = list === undefined ? null : lastParagraph(blocks[list]!);
    if (lift && paragraph) {
      const span = linesOf(paragraph);
      const segs = segmentsOf(paragraph);
      const last = segs.at(-1)!;
      // Unindented, so added lazily, after a line break: one text node of colons is that line.
      // Not the paragraph's only segment: core reads a lazy line after a table again, as a
      // paragraph of its own (`- | a |` / `  |---|` / `:::`), with no line break to take.
      if (span && span[1] === line && segs.length > 1 && last.length === 1 && last[0]!.type === "text" && last[0]!.literal === lift[1]) {
        fences.push({ line, colons: lift[1]!.length, block: list!, segment: segs.length - 1, lifted: paragraph });
        continue;
      }
    }
    const table = tableEnds.get(line);
    const closer = table === undefined ? null : CLOSER.exec(text);
    const row = table === undefined ? null : blocks[table]!.lastChild?.lastChild;
    if (closer && row && row.parent!.onEnter === "<tbody>" && closerRow(row, closer[1]!)) {
      fences.push({ line, colons: closer[1]!.length, block: table!, segment: 0, lifted: row });
      continue;
    }
    return;
  }

  // Match the fences: a closer closes the outermost open box no longer than it.
  const boxes: Box[] = [];
  const open: Box[] = [];
  for (const f of fences) {
    if (f.opener) {
      if (open.length === MAX_DEPTH) return;
      const box: Box = { open: f, close: null, parent: open.at(-1) ?? null, title: null, failed: false };
      f.box = box;
      boxes.push(box);
      open.push(box);
      continue;
    }
    const i = open.findIndex((b) => b.open.colons <= f.colons);
    if (i < 0) continue; // closes nothing: text
    f.box = open[i];
    f.closes = open.slice(i);
    for (const b of f.closes) b.close = f;
    open.length = i;
  }
  if (boxes.length === 0) return;

  // A fence in code inside a box closes it to micromark (or reads as text in it, rewritten).
  const outer = boxes.filter((b) => b.parent === null);
  let o = 0;
  for (const line of codeFences) {
    while (o < outer.length && outer[o]!.close !== null && outer[o]!.close!.line < line) o++;
    if (o < outer.length && outer[o]!.open.line < line) return;
  }

  // Titles, and the lines after each split, which must read as a paragraph of their own.
  const splits = fences.filter((f) => f.box && !f.lifted);
  for (const box of boxes) {
    const { open: f } = box;
    const seg = segments.get(f.block)![f.segment]!;
    // The opener's segment must be the nodes its line makes alone: no title running into the
    // next line, and no link its brackets make with a definition elsewhere.
    const alone = parseGfm(source[f.line - 1]!.trimStart()).firstChild;
    const whole = alone?.type === "paragraph" && sameInlines(lineOf(seg), lineOf([...childrenOf(alone)]));
    box.title = whole ? titleOf(seg, `${":".repeat(f.colons)}${f.opener!.name}`, f.opener!, source[f.line - 1]!) : null;
    if (!box.title) box.failed = true;
  }
  splits.forEach((f, i) => {
    const next = splits[i + 1];
    const end = next && next.block === f.block ? next.line - 1 : spans[f.block]![1];
    if (end > f.line && !readsAsParagraph(source.slice(f.line, end).join("\n"), end - f.line)) {
      f.box!.failed = true;
      // A closer's box isn't all it ends: the boxes inside it close there too.
      for (const b of f.closes ?? []) b.failed = true;
    }
  });
  for (const box of boxes) if (box.failed) for (let p = box.parent; p && !p.failed; p = p.parent) p.failed = true;
  // And the boxes that close at its closer: without it they'd run to the end, and with it the
  // failed box would show its opener as text but not its closer.
  for (const f of fences) if (f.closes?.[0]!.failed) for (const b of f.closes) b.failed = true;

  // Each top-level block, in order, as the pieces it splits into and the fences between them.
  type Token = { node: Node } | { open: Box } | { close: Fence };
  const tokens: Token[] = [];
  // An opener whose box stands, or a closer whose boxes all stand.
  const live = (f: Fence) => (f.opener ? !f.box!.failed : f.closes !== undefined && !f.closes[0]!.failed);
  // A backslash that broke the line before a fence is text again: there micromark's paragraph
  // ends, and a backslash at a paragraph's end is a backslash.
  const backslashBefore = (f: Fence, br: Node | null | undefined) => {
    if (br?.type !== "linebreak" || !/\\$/.test(source[f.line - 2] ?? "")) return null;
    const t = new Node("text");
    t.literal = "\\";
    return t;
  };
  const byBlock = new Map<number, Fence[]>();
  for (const f of fences) {
    if (!live(f)) continue;
    const here = byBlock.get(f.block);
    if (here) here.push(f);
    else byBlock.set(f.block, [f]);
  }
  blocks.forEach((b, i) => {
    const here = byBlock.get(i);
    if (!here) return tokens.push({ node: b });
    if (here[0]!.lifted) {
      // A list's last line: the closer and the line break before it leave the paragraph. A
      // table's last row: the row leaves the table, and its body if that's all it held.
      const lifted = here[0]!.lifted;
      if (lifted.type === "paragraph") {
        const last = lifted.lastChild!;
        const br = last.prev!;
        const backslash = backslashBefore(here[0]!, br);
        br.unlink();
        last.unlink();
        if (backslash) lifted.appendChild(backslash);
      } else {
        const body = lifted.parent!;
        lifted.unlink();
        if (!body.firstChild) body.unlink();
      }
      return tokens.push({ node: b }, { close: here[0]! });
    }
    const segs = segments.get(i)!;
    let from = 0;
    const piece = (to: number, fence?: Fence) => {
      if (to <= from) return;
      const p = new Node("paragraph");
      for (let k = from; k < to; k++) {
        if (k > from) p.appendChild(segs.breaks[k - 1]!);
        for (const n of segs[k]!) p.appendChild(n);
      }
      const backslash = fence && backslashBefore(fence, segs.breaks[to - 1]);
      if (backslash) p.appendChild(backslash);
      tokens.push({ node: p });
    };
    for (const f of here) {
      piece(f.segment, f);
      tokens.push(f.opener ? { open: f.box! } : { close: f });
      from = f.segment + 1;
    }
    piece(segs.length);
    b.unlink();
  });

  // Build the boxes. Iterative: nesting is bounded, but page text never sets the stack depth.
  const stack: { box: Box; node: Node; content: Node }[] = [];
  const into = () => stack.at(-1)?.content ?? doc;
  for (const t of tokens) {
    if ("node" in t) into().appendChild(t.node);
    else if ("open" in t) {
      const b = t.open;
      const style = TYPES.get(b.open.opener!.name)!;
      const node = custom("custom_block", OPEN[style], "</div>");
      const heading = custom("custom_inline", HEADING, "</div>");
      if (b.title!.length === 0) {
        const name = new Node("text");
        name.literal = b.open.opener!.name;
        heading.appendChild(name);
      } else for (const n of b.title!) heading.appendChild(n);
      node.appendChild(heading);
      const content = custom("custom_block", CONTENT, "</div>");
      node.appendChild(content);
      into().appendChild(node);
      stack.push({ box: b, node, content });
    } else {
      // A closer ends its box and every box inside it: the top of the stack.
      while (stack.at(-1)?.box.close === t.close) {
        const top = stack.pop()!;
        if (!top.content.firstChild) top.content.unlink();
      }
    }
  }
  for (const top of stack) if (!top.content.firstChild) top.content.unlink();
}

/** A list's last paragraph, through its last items only (`- a` / `  - b`), or null. */
function lastParagraph(list: Node): Node | null {
  let n: Node | null = list;
  while (n && n.type === "list") {
    const item: Node | null = n.lastChild;
    n = item?.type === "item" ? item.lastChild : null;
  }
  return n?.type === "paragraph" ? n : null;
}

/** A table row that's a closer, as GFM reads one: the colons in its first cell, the rest empty. */
function closerRow(row: Node, colons: string): boolean {
  const [first, ...rest] = childrenOf(row);
  const text = first ? [...childrenOf(first)] : [];
  return text.length === 1 && text[0]!.type === "text" && text[0]!.literal === colons && rest.every((cell) => !cell.firstChild);
}

/**
 * A line's inline nodes as they compare: without the whitespace at its end, which a line break
 * leaves as empty text, a tab before one as text, and a paragraph's end trims.
 */
function lineOf(nodes: readonly Node[]): { nodes: Node[]; last: string | null } {
  const out = [...nodes];
  while (out.length > 0 && out.at(-1)!.type === "text" && !out.at(-1)!.literal!.trim()) out.pop();
  const last = out.at(-1);
  return { nodes: out, last: last?.type === "text" ? last.literal!.trimEnd() : null };
}

function* childrenOf(n: Node): Generator<Node> {
  for (let c = n.firstChild; c; c = c.next) yield c;
}

/** Whether two lines' inline nodes are the same nodes: types, text, targets and children. */
function sameInlines(a: ReturnType<typeof lineOf>, b: ReturnType<typeof lineOf>): boolean {
  if (a.last !== b.last) return false;
  const [x, y] = [a.nodes.at(-1), b.nodes.at(-1)];
  // The last text compares trimmed, above; the rest as it is. Iterative: page text sets how
  // deep inline nodes nest.
  const pending: [readonly Node[], readonly Node[]][] = [[a.nodes.slice(0, x?.type === "text" ? -1 : undefined), b.nodes.slice(0, y?.type === "text" ? -1 : undefined)]];
  while (pending.length > 0) {
    const [xs, ys] = pending.pop()!;
    if (xs.length !== ys.length) return false;
    for (let i = 0; i < xs.length; i++) {
      const [x, y] = [xs[i]!, ys[i]!];
      if (x.type !== y.type || x.literal !== y.literal || x.destination !== y.destination || x.title !== y.title) return false;
      pending.push([[...childrenOf(x)], [...childrenOf(y)]]);
    }
  }
  return true;
}

// The markup: constants only, keyed by style. The icon is drawn by the stylesheet (theme.css).
const OPEN: Record<Style, string> = {
  note: '<div class="dw-admonition dw-admonition-note">',
  tip: '<div class="dw-admonition dw-admonition-tip">',
  info: '<div class="dw-admonition dw-admonition-info">',
  warning: '<div class="dw-admonition dw-admonition-warning">',
  danger: '<div class="dw-admonition dw-admonition-danger">',
};
/** Core's table (src/core/gfm.ts). */
const TABLE = '<div class="dw-table-scroll"><table>';
const HEADING = '<div class="dw-admonition-heading"><span class="dw-admonition-icon" aria-hidden="true"></span>';
const CONTENT = '<div class="dw-admonition-content">';
