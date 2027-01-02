// What a word is, for the length the web app gives a page and for how much a change adds to it, and how a length is said. It imports nothing.

const ONE_EACH = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}";
/** A Han or kana character, or a run of other letters and digits (with the ' or - inside a word). */
const WORD = new RegExp(`[${ONE_EACH}]|(?:(?![${ONE_EACH}])[\\p{L}\\p{N}\\p{M}])+(?:['\\u2019-](?:(?![${ONE_EACH}])[\\p{L}\\p{N}\\p{M}])+)*`, "gu");

/** The words of `text`, in order, where a Han or kana character counts as one. */
export const wordsOf = (text: string): string[] => text.match(WORD) ?? [];

/** How many words `text` has. */
export const wordsIn = (text: string): number => wordsOf(text).length;

/** Words a minute, for the reading time. */
const PACE = 230;

/** `640 words, 3 min read`. */
export const saidWords = (words: number): string => `${words.toLocaleString("en-US")} ${words === 1 ? "word" : "words"}, ${Math.max(1, Math.round(words / PACE))} min read`;

/** A page of more words than this is long: over 6 minutes to read, and past nine in ten pages of one real wiki, seven in ten of another. */
export const LONG_PAGE = 1500;
