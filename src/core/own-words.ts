// The words a page's own text keeps from some of its readers (a hidden link's label, its path), and
// which of them another text shows. The service refuses a change that would write them where those
// readers would see them (`refuseShown`). Pure: it compares texts, and knows nothing of pages.

import { plainText } from "./search.js";

/** Scripts written without spaces: each character counts as a word, or a label in one never would. */
const UNSPACED = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}";
const WORD = new RegExp(`[${UNSPACED}]\\p{M}*|(?:(?![${UNSPACED}])[\\p{L}\\p{N}]\\p{M}*)+`, "gu");
/** Left out wherever they stand: "a vault drill" says what "the vault drill" does. */
const ARTICLES = new Set(["a", "an", "the"]);
const wordsOf = (text: string): string[] => (text.normalize("NFKC").toLowerCase().replace(/\p{Cf}/gu, "").match(WORD) ?? []).filter((w) => !ARTICLES.has(w));

/** The most words looked for running: a shorter label counts whole, a longer one by any three of its words. */
const RUN = 3;
/**
 * Words that say nothing standing alone, as a label ("here") or beside an address, which hides its whole
 * line. In a run with others they count.
 */
export const SAYS_NOTHING: ReadonlySet<string> = new Set(
  "here this that these those it its they we you i link page doc docs more details see read use ask check note also and or but not no if so as at by for from in into of on onto to with then when where which who is are was be been do does has have can must should may will first next now only all any each after before".split(" "),
);
/** Tags and attributes' names are HTML's words, not the page's. */
const TAGS = /<\/?[a-z][a-z0-9-]*|\b[a-z-]+\s*=\s*(?=["'])/gi;
/** Where a label, a path, an address or a title ends, or an address starts. Not the apostrophe in "it's". */
const ENDS = /[[\]()<>"`|]|(?<!\p{L})'|'(?!\p{L})|(?=\bhttps?:\/\/)/iu;

/** `text` with what percent-encoding stands for: an address can spell words with it. */
const decoded = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
/** `text` as written, decoded, and as it's drawn: markup can split words a reader sees running, and an entity spell one. */
const readings = (text: string): string[][] => [wordsOf(text), ...(text.includes("%") ? [wordsOf(decoded(text))] : []), wordsOf(plainText(text))];

/** Which of `wanted` `text` shows, in either reading. */
export function shownIn(wanted: ReadonlySet<string>, text: string): Set<string> {
  const found = new Set<string>();
  if (wanted.size)
    for (const words of readings(text))
      for (let i = 0; i < words.length; i++)
        for (let n = 1; n <= RUN && i + n <= words.length; n++) {
          const run = words.slice(i, i + n).join(" ");
          if (wanted.has(run)) found.add(run);
        }
  return found;
}

/**
 * What `mine` shows and `theirs`, the same text redacted for someone who sees less, doesn't, as runs
 * of words. Only a line the two differ on can hold any.
 */
export function hiddenWords(mine: string, theirs: string): Set<string> {
  const hidden = new Set<string>();
  const held = new Set<string>(); // each word of a run in `hidden`
  const hold = (words: readonly string[]) => {
    hidden.add(words.join(" "));
    for (const word of words) held.add(word);
  };
  const same = new Set(theirs.split("\n"));
  for (const line of mine.split("\n")) {
    if (same.has(line)) continue;
    for (const piece of line.replace(TAGS, "<").split(ENDS))
      for (const words of readings(piece)) {
        if (words.length <= RUN) hold(words);
        else for (let i = 0; i + RUN <= words.length; i++) hold(words.slice(i, i + RUN));
      }
    // A word that markup splits is whole only in its line as drawn (an image as a link: `plainText` adds a label to one).
    for (const word of wordsOf(plainText(line.replace(/(?<!<)!\[/g, "[")))) if (!held.has(word)) hold([word]);
  }
  hidden.delete("");
  for (const word of SAYS_NOTHING) hidden.delete(word);
  for (const run of shownIn(hidden, theirs)) hidden.delete(run);
  return hidden;
}
