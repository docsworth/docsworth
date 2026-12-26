// The words of a page a comment is on: found in a text, and cut from one. The server looks in the
// page as its reader is shown it, and the web app in the page as it drew it, by the same rules. It
// imports nothing, so both can use it.
//
// Spacing never counts: a browser and a Markdown parser put it in different places. Everything else
// must be the same. Nothing near enough is taken: a wrong guess would put what someone said on
// another step of a runbook.

/** The most characters of a page a comment can be on, a run of spaces as one. */
export const WORDS_MAX = 300;
/** How many are kept of what stands either side, to tell one place from another. */
export const AROUND = 32;

/** Words of a page, and what stands either side of them. */
export interface Words {
  exact: string;
  before: string;
  after: string;
}

/** A text to look in: as written, and without its spaces, each other character with where it was. */
export interface Searched {
  text: string;
  bare: string;
  at: Uint32Array;
}

const SPACE = /\s/;
const isSpace = (text: string, i: number) => {
  const c = text.charCodeAt(i);
  return c <= 0x20 ? SPACE.test(text[i]!) : c > 0x7f && SPACE.test(text[i]!);
};
const withoutSpaces = (s: string) => s.replace(/\s+/g, "");
const oneSpaced = (s: string) => s.replace(/\s+/g, " ");

export function searched(text: string): Searched {
  const at = new Uint32Array(text.length);
  let n = 0;
  for (let i = 0; i < text.length; i++) if (!isSpace(text, i)) at[n++] = i;
  return { text, bare: withoutSpaces(text), at: at.subarray(0, n) };
}

/** A letter or digit of a script that puts spaces between words: where it doesn't, a word has no edge to keep. */
const IN_WORD = /(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}])[\p{L}\p{M}\p{N}_]/u;
const DIGIT = /\d/;

/** Whether the characters either side of `i` are of one word, or of one number (`0.5`, `1,000`). */
function joined(text: string, i: number): boolean {
  const [a = "", b = ""] = [text[i - 1], text[i]];
  if (IN_WORD.test(a) && IN_WORD.test(b)) return true;
  return (/[.,]/.test(a) && DIGIT.test(b) && DIGIT.test(text[i - 2] ?? "")) || (DIGIT.test(a) && /[.,]/.test(b) && DIGIT.test(text[i + 1] ?? ""));
}

export interface Place {
  start: number;
  end: number;
}

/** What looking may cost, for all the comments of one answer, in characters read: anyone with push can write a file of them, and a page. */
export interface Effort {
  left: number;
}
/** About 0.2 s of CPU at the worst: 100 comments on a page of 300 KB, or 1,000 on one of 30 KB. */
export const EFFORT = 30_000_000;
/** What one place costs to look at, beside what's compared either side of it, as so many characters read. */
const A_PLACE = 40;

/**
 * Where `what` is in `text`, each place it starts, reading each character about once (Knuth, Morris and
 * Pratt's way). `indexOf` can read `what` again at every place that's nearly it: a hundred comments on
 * 300 letters of a page that's 1 MB of one letter took it 14 s.
 */
function* startsOf(text: string, what: string): Generator<number> {
  const want = Uint16Array.from({ length: what.length }, (_, i) => what.charCodeAt(i));
  // How much of `what` still matches, by how much did, where the next character isn't the one wanted.
  const still = new Uint32Array(want.length);
  for (let i = 1, n = 0; i < want.length; i++) {
    while (n && want[i] !== want[n]) n = still[n - 1]!;
    if (want[i] === want[n]) n++;
    still[i] = n;
  }
  for (let i = 0, n = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    while (n && c !== want[n]) n = still[n - 1]!;
    if (c === want[n]) n++;
    if (n < want.length) continue;
    yield i + 1 - n;
    n = still[n - 1]!;
  }
}

/** Each place `words` are in `page`, with where it is in its text without spaces, till `effort` runs out. One that began or ended at a word's edge is only at one: "5%" isn't in "15%". */
function* eachPlace(page: Searched, words: Words, effort: Effort): Generator<{ place: Place; from: number; to: number }> {
  const exact = withoutSpaces(words.exact);
  if (!exact) return;
  const was = words.before + words.exact + words.after;
  const edges = [words.before.length, words.before.length + words.exact.length].map((i) => !joined(was, i)) as [boolean, boolean];
  const { bare, text, at } = page;
  effort.left -= bare.length + was.length;
  if (effort.left < 0) return;
  for (const from of startsOf(bare, exact)) {
    effort.left -= words.before.length + words.after.length + A_PLACE;
    if (effort.left < 0) return;
    const to = from + exact.length;
    const place = { start: at[from]!, end: at[to - 1]! + 1 };
    if (!(edges[0] && joined(text, place.start)) && !(edges[1] && joined(text, place.end))) yield { place, from, to };
  }
}

/**
 * Every place `exact` is in `page`, as whole words: for someone to say which. No budget, as it's their own
 * words, looked for in their own browser.
 */
export const placesOf = (page: Searched, exact: string): Place[] => [...eachPlace(page, { exact, before: "", after: "" }, { left: Infinity })].map((p) => p.place);

/**
 * Where `words` are in `page`: null where they aren't, or where `effort` ran out first; "several" where
 * they're there more than once and what's around them doesn't say which was meant. Of several places, the
 * one with all that's kept of both sides, if it's the only one: where a table's row has gone, the row
 * above it has what stood after it.
 */
export function findWords(page: Searched, words: Words, effort: Effort = { left: EFFORT }): Place | "several" | null {
  const [before, after] = [withoutSpaces(words.before), withoutSpaces(words.after)];
  const { bare } = page;
  let only: Place | null = null;
  let places = 0;
  const same: Place[] = [];
  for (const { place, from, to } of eachPlace(page, words, effort)) {
    only = places++ ? null : place;
    // Less than AROUND was kept only at the page's own edge.
    const left = from >= before.length && bare.startsWith(before, from - before.length) && (words.before.length >= AROUND || from === before.length);
    if (left && bare.startsWith(after, to) && (words.after.length >= AROUND || to + after.length === bare.length)) same.push(place);
  }
  if (effort.left < 0 || !places) return null;
  return only ?? (same.length === 1 ? same[0]! : "several");
}

/** Whether any of `mark`, a part of it too, is in `text` at `place`. */
export function touches(text: string, mark: string, place: Place): boolean {
  const i = text.indexOf(mark, Math.max(0, place.start - mark.length + 1));
  return i !== -1 && i < place.end;
}

/** The words of `text` from `start` to `end`, and what's either side, each with one space for a run of them. */
export function wordsAt(text: string, start: number, end: number): Words {
  // Room for the spaces that become one: more than this in a row leaves less than AROUND.
  const room = AROUND * 8;
  return {
    exact: oneSpaced(text.slice(start, end)).trim(),
    before: oneSpaced(text.slice(Math.max(0, start - room), start)).slice(-AROUND),
    after: oneSpaced(text.slice(end, end + room)).slice(0, AROUND),
  };
}
