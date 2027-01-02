import { diffArrays, diffLines } from "diff";
import { plainText } from "./search.js";
import { wordsIn, wordsOf } from "./words.js";

// How much a change adds to a page, and takes from it: what its pull request and the web app's change view
// say, since a page of green lines says only that something was added.

/** The most lines changed, and then words over all of them, that are compared: each grows with its square. */
const MAX_LINES = 1000;
const MAX_WORDS = 2000;

export interface LengthChange {
  /** The page's words as a reader sees them, before and after. */
  before: number;
  after: number;
  /** Words added and removed; null where too much changed to compare. */
  moved: { added: number; removed: number } | null;
  /** No line that was there is gone: said only then, since a line's words can all be found among the new ones. */
  kept: boolean;
}

/** The words of a body in markdown, as a reader sees them. */
const words = (text: string) => wordsOf(plainText(text, " "));
export const shownWords = (text: string): number => words(text).length;

/** How `after` differs in length from `before`, two bodies in markdown; null where neither gained nor lost a word. */
export function lengthChange(before: string, after: string): LengthChange | null {
  const [had, has] = [words(before), words(after)];
  const [was, is] = [had.length, has.length];
  // A comment's inner lines, taken alone below, read as text.
  if (was === is && had.every((word, i) => word === has[i])) return null;
  // A last line with no line end reads as changed once a line follows it.
  const parts = diffLines(`${before.trimEnd()}\n`, `${after.trimEnd()}\n`, { maxEditLength: MAX_LINES });
  if (!parts) return { before: was, after: is, moved: null, kept: false };
  let [removed, left, kept] = [0, MAX_WORDS, true];
  for (const [i, part] of parts.entries()) {
    if (!part.removed || !wordsIn(part.value)) continue;
    kept = false;
    // The lines put in its place come next, and only what they don't hold of it is gone.
    const inPlace = parts[i + 1]?.added ? parts[i + 1]!.value : "";
    const diff = diffArrays(words(part.value), words(inPlace), { maxEditLength: left });
    if (!diff) return { before: was, after: is, moved: null, kept };
    for (const d of diff) {
      if (d.removed) removed += d.count;
      if (d.removed || d.added) left -= d.count;
    }
  }
  // From the totals, so that the numbers add up: a few lines alone can read otherwise than in their page.
  removed = Math.max(removed, was - is);
  const added = is - was + removed;
  return added || removed ? { before: was, after: is, moved: { added, removed }, kept } : null;
}

const n = (count: number) => count.toLocaleString("en-US");

/** In words: `420 to 980 words. Nothing was removed.`, or `420 to 692 words: 312 added, 40 removed.` */
export function saidLength({ before, after, moved, kept }: LengthChange): string {
  const span = before === after ? `${n(before)} words, as before` : `${n(before)} to ${n(after)} words`;
  if (!moved) return `${span}.`;
  if (kept && !moved.removed) return `${span}. Nothing was removed.`;
  return `${span}: ${[moved.added && `${n(moved.added)} added`, moved.removed && `${n(moved.removed)} removed`].filter(Boolean).join(", ")}.`;
}

/** Whether a change made a page much longer and took next to nothing out: by half or more, and at least 200 words, of a page with enough on it (100) to repeat. */
export const onlyGrew = ({ before, after, moved }: LengthChange): boolean => before >= 100 && after - before >= Math.max(200, before / 2) && moved !== null && moved.removed <= before * 0.05;
