// What the web editor sends to propose_edit: the person's change as exact `edits` (old → new),
// worked out from a line diff of the text they opened and the text they ended with.
//
// The server applies the edits in order to the page as it is on the default branch, each `old`
// matching exactly once in the whole file, frontmatter included (src/core/writes.ts). So:
//   - only the changed lines are sent, with as little context as makes each `old` unique: a
//     change made upstream elsewhere on the page survives, and one to the same lines is refused
//     instead of reverted;
//   - every `old` and `new` starts with the line break before its first line, so it matches
//     whole lines only (a body line never matches the end of `description: …`); and widening
//     goes toward the nearer line that anchors it, so an edit takes as little as it can;
//   - uniqueness is checked in the body with the frontmatter's closing `---` before it, the one
//     line of the frontmatter this side knows; and every `old` holds a line that can't be a line
//     of the frontmatter, before any `---` line it holds: so even when its body copy changed
//     upstream, it can't match inside the frontmatter, or across its closing fence into the body;
//   - an editor gives `\n` line endings: lines are compared by content, an unchanged line keeps
//     its own ending, and a new one takes the page's usual ending;
//   - `[restricted page]`, which `read` shows where a link to a page the reader can't see is,
//     is never sent: writing it back would replace that link.

// The array diff alone: the package's index would also bring its line, word and JSON diffs,
// which a bundler can't drop.
import { diffArrays } from "diff/lib/diff/array.js";
import { RESTRICTED_PLACEHOLDER } from "./page-copy.js";
import type { FieldChanges } from "./types.js";

export { RESTRICTED_PLACEHOLDER };

export const PLACEHOLDER_CHANGED = `Part of what you changed links to a page you can't see (it shows as ${RESTRICTED_PLACEHOLDER}). Leave those lines as they are and change the text around them.`;
export const PLACEHOLDER_CONTEXT = `This change can't be sent without including a line that links to a page you can't see (it shows as ${RESTRICTED_PLACEHOLDER}). Change text further from that line if you can; if not, ask the page's owners to make the change.`;
export const UNANCHORED =
  "This page's text has no line that sets it apart from its frontmatter (only headings, list items, blank lines and `key: value` lines), so a change to it can't be placed exactly. Ask its owners, or propose the change through an agent.";
export const TOO_SHORT = "This page has too little text to match it exactly (only `---` lines), so it can't be edited here. Ask its owners.";

export interface TextEdit {
  old: string;
  new: string;
}

export type EditsResult =
  /** `unanchored`: the whole text, which holds no line the frontmatter can't have. */
  | { kind: "edits"; edits: TextEdit[]; unanchored?: true }
  /** The page has no text: nothing to anchor an `old` on, so the text is appended. */
  | { kind: "append"; text: string }
  | { kind: "unchanged" }
  | { kind: "refused"; reason: string };

interface Line {
  text: string;
  /** "\n", "\r\n" or "\r"; "" only for the last line, which has none. */
  eol: string;
}

type Op = { t: "eq"; a: number; b: number } | { t: "del"; a: number } | { t: "ins"; b: number };

/** Every file has its frontmatter's closing fence right before the body, with either line ending. */
const FENCES = ["\n---\n", "\n---\r\n"];

function splitLines(s: string): Line[] {
  const out: Line[] = [];
  const re = /\r\n|\r|\n/g;
  let at = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    out.push({ text: s.slice(at, m.index), eol: m[0] });
    at = m.index + m[0].length;
  }
  out.push({ text: s.slice(at), eol: "" });
  return out;
}

/**
 * Whether a body line could also be a whole line of the frontmatter's YAML: blank, indented, a
 * list item, a comment, a fence, a quoted key, or `key:`. A line at the start of a YAML line
 * must be one of these, so an `old` holding any other line can't match in the frontmatter.
 */
const frontmatterLike = (text: string) => text.trim() === "" || /^[\s\-#?'"]/.test(text) || text.startsWith("...") || /:(\s|$)/.test(text);

/** A line as compared: its text, and whether it ends the text without a line break. */
const key = (l: Line) => (l.eol === "" ? `${l.text}\u0000` : l.text);

/** The ending most of the page's lines have: `\n` when it ties or no line has one, else the first seen of a tie. */
function usualEol(lines: Line[]): string {
  const n = new Map<string, number>();
  for (const l of lines) if (l.eol) n.set(l.eol, (n.get(l.eol) ?? 0) + 1);
  let best = "\n";
  for (const [eol, count] of n) if (count > (n.get(best) ?? 0)) best = eol;
  return best;
}

/**
 * A line diff of `a` and `b` (jsdiff's Myers diff) after their common head and tail. Past
 * `maxEdits` changed lines, the middle is one deletion and one insertion: one hunk, still exact.
 */
export function diff(a: string[], b: string[], maxEdits = 1000): Op[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ma = a.slice(head, a.length - tail);
  const mb = b.slice(head, b.length - tail);
  type Run = { count: number; added?: boolean; removed?: boolean };
  const runs: Run[] = diffArrays(ma, mb, { maxEditLength: maxEdits }) ?? [
    { count: ma.length, removed: true },
    { count: mb.length, added: true },
  ];
  const ops: Op[] = [];
  for (let i = 0; i < head; i++) ops.push({ t: "eq", a: i, b: i });
  let x = head;
  let y = head;
  for (const r of runs)
    for (let i = 0; i < r.count; i++) ops.push(r.added ? { t: "ins", b: y++ } : r.removed ? { t: "del", a: x++ } : { t: "eq", a: x++, b: y++ });
  for (let i = tail; i > 0; i--) ops.push({ t: "eq", a: a.length - i, b: b.length - i });
  return ops;
}

/**
 * `chunks` after `prev`. A lone CR followed by a LF would read as one line break and lose a line
 * (a kept "a\r" then a new empty line), so that CR becomes CRLF.
 */
function joinLines(prev: string, chunks: string[]): string {
  let out = prev;
  for (const c of chunks) {
    if (c.startsWith("\n") && out.endsWith("\r")) out += "\n";
    out += c;
  }
  return out;
}

/** Applies `edits` as the server does: in order, each `old` exactly once in the text as it then is; null if one doesn't. */
export function applyInOrder(text: string, edits: readonly TextEdit[]): string | null {
  let acc = text;
  for (const e of edits) {
    if (!e.old) return null;
    const first = acc.indexOf(e.old);
    if (first === -1 || acc.indexOf(e.old, first + 1) !== -1) return null;
    acc = acc.slice(0, first) + e.new + acc.slice(first + e.old.length);
  }
  return acc;
}

const once = (hay: string, needle: string) => {
  const first = hay.indexOf(needle);
  return first !== -1 && hay.indexOf(needle, first + 1) === -1;
};

/**
 * The edits that turn `loaded` (a page's body as `ui_page` returned it) into `edited` (what an
 * editor holds). `extraContext` widens each edit by that many more lines on each side, for a
 * retry after the server found an `old` twice: the page changed upstream so that the text occurs
 * twice there.
 */
export function editsFor(loaded: string, edited: string, opts: { extraContext?: number } = {}): EditsResult {
  if (loaded.trim() === "") {
    if (edited.trim() === "") return { kind: "unchanged" };
    return edited.includes(RESTRICTED_PLACEHOLDER) ? { kind: "refused", reason: PLACEHOLDER_CHANGED } : { kind: "append", text: edited };
  }
  const a = splitLines(loaded);
  const bLines = splitLines(edited);
  const eol = usualEol(a);
  const ops = diff(a.map(key), bLines.map(key));
  if (ops.every((o) => o.t === "eq")) return { kind: "unchanged" };
  // A changed line that holds the placeholder can't be sent at all.
  if (ops.some((o) => (o.t === "del" && a[o.a]!.text.includes(RESTRICTED_PLACEHOLDER)) || (o.t === "ins" && bLines[o.b]!.text.includes(RESTRICTED_PLACEHOLDER))))
    return { kind: "refused", reason: PLACEHOLDER_CHANGED };

  // The bytes each op stands for: an equal line keeps the loaded line's own, an inserted one
  // takes the page's usual ending (or none, as the last line).
  const aBytes = (i: number) => a[i]!.text + a[i]!.eol;
  const newBytes = (o: Op) => (o.t === "eq" ? aBytes(o.a) : o.t === "ins" ? bLines[o.b]!.text + (bLines[o.b]!.eol ? eol : "") : "");
  const oldBytes = (o: Op) => (o.t === "ins" ? "" : aBytes(o.a));
  // How many loaded lines come before each op, for the line break that anchors a window.
  const aBefore: number[] = [];
  let seen = 0;
  for (const o of ops) {
    aBefore.push(seen);
    if (o.t !== "ins") seen++;
  }
  const anchor = (s: number) => (aBefore[s] === 0 ? "\n" : a[aBefore[s]! - 1]!.eol.slice(-1));
  // The file as far as this side knows it, with each fence: an `old` must occur once in both,
  // and the edits must turn both into the target.
  const files = FENCES.map((f) => f + loaded);
  const targetBody = joinLines("", ops.map(newBytes));
  const unique = (old: string) => files.every((f) => once(f, old));

  type Win = { s: number; e: number };
  const edit = (w: Win): TextEdit => {
    const span = ops.slice(w.s, w.e);
    return { old: anchor(w.s) + span.map(oldBytes).join(""), new: joinLines(anchor(w.s), span.map(newBytes)) };
  };
  // A window may take in a neighbouring line unless it's an unchanged one holding the
  // placeholder. A changed neighbour belongs to the next window, which it then merges with
  // (changed lines holding the placeholder were refused above).
  const clean = (i: number) => {
    const o = ops[i]!;
    return o.t !== "eq" || !a[o.a]!.text.includes(RESTRICTED_PLACEHOLDER);
  };
  // The loaded lines a window's `old` holds must include one the frontmatter can't have, before
  // any that could be its closing fence: a match starting in the frontmatter then can't stay in
  // it, or cross the fence.
  // A last line with no line break doesn't anchor: an `old` ending in it matches the start of
  // any longer line, a frontmatter `key: value` among them.
  const anchored = (w: Win) => {
    for (const o of ops.slice(w.s, w.e)) {
      if (o.t === "ins") continue;
      const line = a[o.a]!;
      if (/^---[ \t]*$/.test(line.text)) return false;
      if (!frontmatterLike(line.text) && line.eol !== "") return true;
    }
    return false;
  };
  // Whether a refusal comes from a line holding the placeholder, rather than from running out
  // of lines: the two get different reasons.
  let blockedByPlaceholder = false;
  const fenceLike = (i: number) => ops[i]!.t !== "ins" && /^---[ \t]*$/.test(a[(ops[i] as { a: number }).a]!.text);
  const anchors = (i: number) => {
    const o = ops[i]!;
    return o.t !== "ins" && !frontmatterLike(a[o.a]!.text) && a[o.a]!.eol !== "";
  };
  /**
   * Whether the nearest line that would anchor `w` lies below it rather than above: the window
   * then grows less. A line below anchors only if no `---` would come before it.
   */
  const anchorBelowIsNearer = (w: Win, limit: Win): boolean => {
    let up = Infinity;
    for (let i = w.s - 1; i >= limit.s && clean(i); i--)
      if (anchors(i)) {
        up = w.s - i;
        break;
      }
    let down = Infinity;
    if (!ops.slice(w.s, w.e).some((_, k) => fenceLike(w.s + k)))
      for (let i = w.e; i < limit.e && clean(i) && !fenceLike(i); i++)
        if (anchors(i)) {
          down = i - w.e + 1;
          break;
        }
    return down < up;
  };
  /**
   * Widens `w` over neighbouring lines until it's anchored and its `old` is unique: toward the
   * nearer anchoring line while it isn't anchored; then upward first, unless the line above would
   * come before its anchor as a `---`. Null if it can't.
   */
  const settle = (w: Win, limit: Win): Win | null => {
    for (;;) {
      const isAnchored = anchored(w);
      if (isAnchored && unique(edit(w).old)) return w;
      const canBefore = w.s > limit.s && clean(w.s - 1);
      const canAfter = w.e < limit.e && clean(w.e);
      const goAfter =
        canAfter && (!canBefore || (isAnchored ? !anchored({ s: w.s - 1, e: w.e }) : anchorBelowIsNearer(w, limit)));
      if (goAfter) w = { s: w.s, e: w.e + 1 };
      else if (canBefore) w = { s: w.s - 1, e: w.e };
      else {
        if (w.s > limit.s || w.e < limit.e) blockedByPlaceholder = true;
        return null;
      }
    }
  };
  /** `extraContext` more lines on each side, never one that would put a `---` before the anchor. */
  const extra = (w: Win, limit: Win): Win => {
    for (let i = 0; i < (opts.extraContext ?? 0); i++) {
      if (w.s > limit.s && clean(w.s - 1) && anchored({ s: w.s - 1, e: w.e })) w = { s: w.s - 1, e: w.e };
      if (w.e < limit.e && clean(w.e)) w = { s: w.s, e: w.e + 1 };
    }
    return w;
  };
  const all: Win = { s: 0, e: ops.length };

  /** Each run of changed ops as a window, widened, with windows that touch merged (they'd share an anchor). */
  const windows = (): Win[] | null => {
    let wins: Win[] = [];
    for (let i = 0; i < ops.length; i++) {
      if (ops[i]!.t === "eq") continue;
      const s = i;
      while (i < ops.length && ops[i]!.t !== "eq") i++;
      wins.push({ s, e: i });
    }
    // Settled and widened by `extraContext` once; then windows that touch merge, and a merged
    // window settles again, until none touch.
    for (let pass = 0, changed = true; changed; pass++) {
      changed = false;
      const next: Win[] = [];
      for (const w0 of wins) {
        const settled = settle(w0, all);
        if (!settled) return null;
        const w = pass === 0 ? extra(settled, all) : settled;
        const last = next[next.length - 1];
        if (last && last.e >= w.s) {
          next[next.length - 1] = { s: Math.min(last.s, w.s), e: Math.max(last.e, w.e) };
          changed = true;
        } else next.push(w);
      }
      wins = next;
    }
    return wins;
  };

  // The windows; if applying them in order doesn't give the target (one's new text makes a
  // later old match twice), one window over every change; failing that, the whole text.
  const first = ops.findIndex((o) => o.t !== "eq");
  const last = ops.length - 1 - [...ops].reverse().findIndex((o) => o.t !== "eq");
  const tries: (() => Win[] | null)[] = [
    windows,
    () => {
      const w = settle({ s: first, e: last + 1 }, all);
      return w ? [extra(w, all)] : null;
    },
    () => [all],
  ];
  for (const [i, attempt] of tries.entries()) {
    const wins = attempt();
    if (!wins) continue;
    const edits = wins.map(edit);
    if (edits.some((e) => e.old.includes(RESTRICTED_PLACEHOLDER) || e.new.includes(RESTRICTED_PLACEHOLDER))) {
      blockedByPlaceholder = true;
      continue;
    }
    if (files.every((f, k) => applyInOrder(f, edits) === FENCES[k] + targetBody))
      return i === tries.length - 1 && !anchored(all) ? { kind: "edits", edits, unanchored: true } : { kind: "edits", edits };
  }
  return { kind: "refused", reason: blockedByPlaceholder ? PLACEHOLDER_CONTEXT : TOO_SHORT };
}

/** What a proposal sends besides its id and reason: the edits, or text for an empty page. */
export type Change = { edits: TextEdit[] } | { append: string };
/** One propose_edit call: a change to the text, fields set in the frontmatter, or both. */
export type Proposal = (Change | { edits?: undefined; append?: undefined }) & { frontmatter?: FieldChanges };

/** A change the app won't send, with why (said to the person as is). */
export class EditRefused extends Error {}

export const NOTHING_CHANGED = "Nothing has changed yet.";

/**
 * How much more context each retry adds, after the server found an `old` twice: the page on
 * the default branch has that text more than once, which this copy didn't (it changed since).
 */
const RETRY_CONTEXT = [1, 2, 4];

/** Whether `err` is the server finding an `old` more than once on the page as it is now. */
export const matchedTwice = (err: unknown) => (err as { code?: unknown })?.code === "invalid" && /matches more than once/.test(String((err as { message?: unknown })?.message));

/**
 * Whether `err` is a change refused because the page isn't as this person has it: an `old` isn't there, or is
 * more than once; nothing would change; the page's owner, audience or place is another, so a file attached
 * here isn't linked from where it would go; it changed as it was written. The server's own words for each (writes.ts, service.ts and landing.ts, in src/core).
 */
export function movedOn(err: unknown): boolean {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  const said = String(message);
  if (code === "invalid") return matchedTwice(err) || /`old` text not found in the current page|^attachment `[^`]+` isn't linked from the page/.test(said) || said === "the change is empty";
  return code === "unavailable" && /the server's checkout|changed on disk while this was written|^PR #\d+ changed while this was written/.test(said);
}

/** A text with an editor's line endings. */
export const lf = (s: string) => s.replace(/\r\n?/g, "\n");

/**
 * Whether `edited` changes the page's text as the edits see it: an editor's "\n" for a CRLF
 * page's "\r\n" isn't a change, and on a page with no text yet, only text is.
 */
export function bodyChanged(loaded: string, edited: string): boolean {
  return loaded.trim() === "" ? edited.trim() !== "" : lf(loaded) !== lf(edited);
}

/**
 * Sends what the person changed in one propose_edit call (`send`): the text's change as
 * proposeChange works it out, with `frontmatter` (the fields that changed) on every attempt;
 * or the fields alone when the text is as loaded.
 */
export async function proposePage<T>(loaded: string, edited: string, frontmatter: FieldChanges, send: (proposal: Proposal) => Promise<T>): Promise<T> {
  const fields = Object.keys(frontmatter).length > 0;
  if (!bodyChanged(loaded, edited)) {
    if (!fields) throw new EditRefused(NOTHING_CHANGED);
    return send({ frontmatter });
  }
  return proposeChange(loaded, edited, (change) => send(fields ? { ...change, frontmatter } : change));
}

/**
 * Sends the change from `loaded` to `edited` with `send` (a propose_edit call). While the server
 * answers that an `old` matches more than once, sends it again with more context: a refusal
 * creates no branch, so nothing is left behind. Throws EditRefused for a change the app won't
 * send, and the server's own error otherwise.
 */
export async function proposeChange<T>(loaded: string, edited: string, send: (change: Change) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const r = editsFor(loaded, edited, { extraContext: attempt === 0 ? 0 : RETRY_CONTEXT[attempt - 1] });
    if (r.kind === "unchanged") throw new EditRefused(NOTHING_CHANGED);
    if (r.kind === "refused") throw new EditRefused(r.reason);
    const change: Change = r.kind === "append" ? { append: r.text } : { edits: r.edits };
    try {
      return await send(change);
    } catch (err) {
      // Whole, with nothing to anchor it: more context can't help, and the page needn't have changed.
      if (matchedTwice(err) && r.kind === "edits" && r.unanchored) throw new EditRefused(UNANCHORED);
      if (!matchedTwice(err) || attempt >= RETRY_CONTEXT.length) throw err;
      // More context that changes nothing (the whole text already) would only be refused again.
      const next = editsFor(loaded, edited, { extraContext: RETRY_CONTEXT[attempt] });
      if (next.kind === "edits" && JSON.stringify({ edits: next.edits }) === JSON.stringify(change)) throw err;
    }
  }
}
