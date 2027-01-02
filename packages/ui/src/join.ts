// Three texts of one page made into one: as it was loaded (`base`), as one person has it (`mine`), and as
// it is now (`now`), changed by someone else meanwhile. What only one of them changed is taken; where both
// changed the same place, the two are kept apart for the person to choose. Nothing here asks for anything
// or draws anything: the edit screen gives it what `ui_page` gave this reader, twice.

import type { Details } from "./components/details.js";
import { diff, RESTRICTED_PLACEHOLDER } from "./edits.js";
import { isFieldKey } from "./fields.js";

/** A stretch of the page in lines: as it will be, or where the two differ, as each has it. `line` is where that is in `now`, from 1. */
export type Part = { lines: string[] } | { mine: string[]; now: string[]; line: number };
export type Clash = Extract<Part, { mine: string[] }>;
export const isClash = (p: Part): p is Clash => "mine" in p;
/** What to have where the two differ: the page's, the person's own, or the page's and then their own. */
export type Take = "now" | "mine" | "both";

export const linesOf = (text: string): string[] => text.split(/\r\n|\r|\n/);

/** Lines `from` to `to` of `base`, made into lines `start` to `end` of the other text. */
interface Hunk {
  from: number;
  to: number;
  start: number;
  end: number;
}

function hunks(base: string[], other: string[]): Hunk[] {
  const out: Hunk[] = [];
  let [a, b] = [0, 0];
  let open: Hunk | null = null;
  for (const op of diff(base, other)) {
    if (op.t === "eq") {
      open = null;
      [a, b] = [op.a + 1, op.b + 1];
      continue;
    }
    if (!open) out.push((open = { from: a, to: a, start: b, end: b }));
    if (op.t === "del") open.to = op.a + 1;
    else open.end = op.b + 1;
  }
  return out;
}

/** Whether a change leaves more lines than there were. */
const grows = (h: Hunk) => h.end - h.start > h.to - h.from;

/**
 * `mine` and `now`, both made from `base`, as one text in parts. Two changes are to the same place where they
 * share a line, or meet at one point and both add lines there, which could go in either order. Ones to lines
 * next to each other aren't: the server takes those from two people too, and with a step of a list changed by
 * each, no choice between two pairs of steps would be right.
 */
export function joinText(base: string, mine: string, now: string): Part[] {
  const [b, m, n] = [linesOf(base), linesOf(mine), linesOf(now)];
  const [hm, hn] = [hunks(b, m), hunks(b, n)];
  const parts: Part[] = [];
  const keep = (lines: string[]) => {
    if (!lines.length) return;
    const last = parts.at(-1);
    if (last && !isClash(last)) for (const l of lines) last.lines.push(l);
    else parts.push({ lines });
  };
  // Where we are in `base`, the next change of each, and how far ahead of `base` each is by now.
  let [at, i, j, aheadMine, aheadNow] = [0, 0, 0, 0, 0];
  while (i < hm.length || j < hn.length) {
    const from = Math.min(hm[i]?.from ?? Infinity, hn[j]?.from ?? Infinity);
    keep(b.slice(at, from));
    const [i0, j0, mineAt, nowAt] = [i, j, from + aheadMine, from + aheadNow];
    let to = from;
    let adds = false; // whether what ends at `to` adds lines
    for (let first = true; ; first = false) {
      const [x, y] = [hm[i], hn[j]];
      // At one place, what only adds goes before what changes the line there.
      const mines = !y || (x !== undefined && (x.from < y.from || (x.from === y.from && x.to <= y.to)));
      const h = mines ? x : y;
      if (!h || !(first || h.from < to || (h.from === to && adds && grows(h)))) break;
      if (first || h.to > to) [to, adds] = [h.to, grows(h)];
      else if (h.to === to) adds ||= grows(h);
      if (mines) {
        aheadMine += h.end - h.start - (h.to - h.from);
        i++;
      } else {
        aheadNow += h.end - h.start - (h.to - h.from);
        j++;
      }
    }
    at = to;
    const [mineHere, nowHere] = [m.slice(mineAt, to + aheadMine), n.slice(nowAt, to + aheadNow)];
    if (i === i0) keep(nowHere);
    else if (j === j0) keep(mineHere);
    else {
      // What the two have alike at each end is settled.
      let head = 0;
      while (head < mineHere.length && head < nowHere.length && mineHere[head] === nowHere[head]) head++;
      let tail = 0;
      while (tail < mineHere.length - head && tail < nowHere.length - head && mineHere[mineHere.length - 1 - tail] === nowHere[nowHere.length - 1 - tail]) tail++;
      keep(nowHere.slice(0, head));
      const clash: Clash = { mine: mineHere.slice(head, mineHere.length - tail), now: nowHere.slice(head, nowHere.length - tail), line: nowAt + head + 1 };
      if (clash.mine.length || clash.now.length) parts.push(clash);
      keep(nowHere.slice(nowHere.length - tail));
    }
  }
  keep(b.slice(at));
  return parts;
}

/**
 * What can be chosen for a clash. A line showing `[restricted page]` stands for one with a link this person can't
 * see, so none can be put in or taken out: a choice that did could never be saved (edits.ts).
 */
export function takesFor({ mine, now }: Clash): Take[] {
  const [holdsMine, holdsNow] = [mine, now].map((lines) => lines.some((l) => l.includes(RESTRICTED_PLACEHOLDER)));
  return ["now", ...(holdsMine || holdsNow ? [] : (["mine"] as const)), ...(holdsMine || !mine.length || !now.length ? [] : (["both"] as const))];
}

/** `parts` as the text, each clash as `takes` has it, in order. */
export function joined(parts: readonly Part[], takes: readonly Take[] = []): string {
  let k = 0;
  return parts
    .flatMap((p) => {
      if (!isClash(p)) return p.lines;
      const take = takes[k++];
      return take === "mine" ? p.mine : take === "both" ? [...p.now, ...p.mine] : p.now;
    })
    .join("\n");
}

/** The page's own fields as the edit screen's form holds them, and its path under the knowledge root ("" where that isn't known). */
export interface Form extends Details {
  path: string;
}
export type Field = keyof Form;
const FIELDS = ["title", "type", "status", "review_every", "description", "source_of_truth", "path"] as const satisfies readonly Field[];
/** Every field that any of `forms` has: the page's own, and its collection's. */
export const fieldsIn = (...forms: Partial<Form>[]): Field[] => [...FIELDS, ...new Set(forms.flatMap((f) => Object.keys(f).filter(isFieldKey)))];
/** Whether `k` can be a field's key. */
export const isField = (k: unknown): k is Field => typeof k === "string" && ((FIELDS as readonly string[]).includes(k) || isFieldKey(k));

/**
 * The same for the fields, each as a whole: `form` has what one of them changed, and this person's own where
 * both did (`clashes`). One of `locked` can't be changed here now, so the page's stands and their own is in `lost`.
 */
export function joinFields(base: Form, mine: Form, now: Form, locked: readonly Field[] = []): { form: Form; clashes: Field[]; lost: Field[] } {
  const form: Form = { ...now };
  const clashes: Field[] = [];
  const lost: Field[] = [];
  // One that isn't in a form is of a collection the page isn't in there: nothing was said of it.
  const same = (k: Field, a: Form, b: Form) => (a[k] ?? "").trim() === (b[k] ?? "").trim();
  for (const k of fieldsIn(base, mine, now)) {
    if (same(k, mine, base) || same(k, mine, now)) continue;
    if (locked.includes(k) || !(k in now)) {
      lost.push(k);
      continue;
    }
    (form as unknown as Record<Field, string>)[k] = mine[k]!;
    if (!same(k, now, base)) clashes.push(k);
  }
  return { form, clashes, lost };
}
