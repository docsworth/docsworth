// The values an edit replaced on one page (a limit, a version, a host name), and the other pages that still
// say the old one of the same thing. Pure: it compares texts, and knows nothing of who may read them. Made to be
// right before it's complete: LEAST, and what a value is, were set by what this said of thousands of past edits in
// public docs. Before changing one, run it over a history again and read what it lists.

import { diffArrays, diffLines } from "diff";
import { RESTRICTED } from "./acl.js";
import { tokenize } from "./search.js";

/** A name is an address, a path, a host, or a word with a number in it. A number says nothing without the words beside it. */
type Kind = "name" | "version" | "number";
/** A word or a value of a line, in lower case; a number without its separators. */
interface Token {
  text: string;
  kind?: Kind;
}
/** Where a line says a value: the word on each side of it, and those around it. */
interface Mention {
  line: string;
  beside: string[];
  around: string[];
}
/** A value that an edit replaced, and where the page said it. */
export interface Replaced extends Mention {
  from: string;
  to: string;
  kind: Kind;
}
/** A page that still says one: the value as it's written there, and its line. */
export interface StillSaid<Page> {
  page: Page;
  value: string;
  line: string;
}

/** What it takes to be the same thing, in words that only one page has: one's worth is 1, and one on every page 0. */
const LEAST = 1.5;
/** Words this far from a value, on each side, tell what it is of. */
const AROUND = 12;
/** The most work done, so that a change waits for none of it (exported for the tests). */
export const LIMITS = {
  /** Values of one change that are looked for: one that replaces more has rewritten the page. */
  values: 20,
  /** Lines changed that are compared one by one, and words of a line. */
  lines: 1000,
  words: 200,
  /** To find what each line became: characters taken out, times lines put in. */
  matching: 20_000_000,
  /** The longest run of characters read as a value or a word. */
  run: 300,
  /**
   * Read for one reader: a page on a word's list as 1, a character as 1, and one of a line that says a value as READ.
   * About 0.3 s, and a change takes three looks at most.
   */
  text: 30_000_000,
};
const READ = 20;

const DATE = /^(?:\d{4}-\d\d(?:-\d\d.*)?|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}(?:st|nd|rd|th))$/;
const NUMBER = /^([$\u20ac\u00a3]?\d[\d,_]*(?:[.:]\d+)?%?)(?:-?([a-z]{1,12}))?$/;
const VERSION = /^(?:v\d+(?:\.\d+)*(?:-[\w.]+)?|\d+\.\d+\.\d+[\w.-]*)$/;
const NAMES = [
  /^https?:\/\/./,
  /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/,
  /^[~.]{0,2}(?:\/[\w.@$*{}-]+){2,}$/, // /etc/app.conf, ~/.app/config
  /^[\w.-]+(?:\/[\w.@-]+){2,}$/,
  /^[\w.-]+\/[\w-]+\.\w+$/,
  /^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}(?::\d+)?$/,
  /^(?=.*\d)[a-z]\w*(?:[-.]\w+)+$/, // eu-west-1
];
/** An address, or a run without the marks that end one. Each character is read once. */
const RUNS = /https?:\/\/[^\s<>()"'`|]+|(?:[^\s<>()[\]{}"'`\u2018\u2019\u201c\u201d|=,;*\u2013\u2014]|,(?=\d{3}))+/giu;
/** What stands before a line's words: a quote's mark, a list's, a heading's, a step's number. */
const MARKS = /^\s*(?:>\s*)*(?:[-*+]\s+)?(?:#{1,6}\s+)?(?:\d+[.)]\s)?/;
/** Where a link to another page leads, which lint checks. */
const PAGE_LINK = /(\]\(|\]:\s*|(?:href|src|to)=["'])(?!https?:)[^\s)"']*/g;
/** `it's`, `the job's`: no word of its own, and no second. */
const POSSESSIVE = /['\u2019]s\b/g;
/** The number after one of these is a place, not a value. */
const PLACES = new Set("step steps phase section chapter part figure table item level line page pr issue".split(" "));
const UNITS: Record<string, string> = { s: "second", sec: "second", secs: "second", min: "minute", mins: "minute", h: "hour", hr: "hour", hrs: "hour", d: "day" };
/** The end of a sentence: the word past it isn't beside the value. */
const END: Token = { text: "." };
/** A setting's name (`max_snapshots`), a word of its own beside those it's made of. */
const SETTING = /^[a-z]\w*_\w+$/;
/** A table's row: its first cell says what the rest is of. */
const ROW = /^\s*\|([^|]*)\|/;

/** A run as the values and words it holds. */
function tokensOf(run: string): Token[] {
  if (run.length > LIMITS.run) return [];
  const text = run.replace(/^[^\p{L}\p{N}/~.$\u20ac\u00a3_@]+|^~(?=\d)/u, "").replace(/[.:!?+/]+$/, "");
  if (!text) return [];
  if (DATE.test(text)) return [{ text }];
  const number = NUMBER.exec(text);
  if (number) return [{ text: number[1]!.replace(/[,_]/g, ""), kind: "number" }, ...(number[2] ? [{ text: number[2] }] : [])];
  if (VERSION.test(text)) return [{ text, kind: "version" }];
  if (NAMES.some((n) => n.test(text))) return [{ text, kind: "name" }];
  const parts = text.split(/[@:]+/).filter(Boolean); // cli@0.9.1, retries:3
  return parts.length > 1 || parts[0] !== text ? parts.flatMap(tokensOf) : (text.match(/[\p{L}\p{N}_]+/gu) ?? []).map((word) => ({ text: word }));
}

function read(line: string): Token[] {
  const runs = line.replace(MARKS, "").replaceAll(RESTRICTED, " ; ").replace(PAGE_LINK, "$1").toLowerCase().replace(POSSESSIVE, "").match(RUNS) ?? [];
  const tokens = runs.flatMap((run) => [...tokensOf(run), ...(/[.!?]$/.test(run) ? [END] : [])]);
  return tokens.map((t, i) => {
    const before = tokens[i - 1];
    if (before?.kind === "number" && UNITS[t.text]) return { text: UNITS[t.text]! };
    return t.kind === "number" && before && PLACES.has(before.text) ? { text: t.text } : t;
  });
}

/** The words `tokens` tell what a value is of by. A number tells nothing of another, so none is one. */
const wordsIn = (tokens: readonly Token[]) => tokens.flatMap(({ text }) => [...(SETTING.test(text) ? [text] : []), ...tokenize(text)]).filter((w) => /\p{L}/u.test(w));

/** Token `i` of `line` as a mention. */
function mention(line: string, tokens: readonly Token[], i: number): Mention {
  const words = (from: number, to: number) => wordsIn(tokens.slice(Math.max(0, from), to));
  return {
    line: line.trim(),
    beside: [...words(i - 1, i).slice(-1), ...words(i + 1, i + 2).slice(0, 1)],
    around: [...new Set([...words(i - AROUND, i), ...words(i + 1, i + 1 + AROUND)])],
  };
}

/** `value` with a mark where a long number may have one between its thousands: `10000`, `10,000`. */
const grouped = (value: string, mark: string) => (/^\D?\d{4,}/.test(value) ? value.replace(/\B(?=(?:\d{3})+(?!\d))/g, mark) : value);
/** Finds `value` as it may be written. */
const finder = (value: string) => new RegExp(`(?<!\\w)${grouped(value, "\0").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\0/g, "[,_]?")}(?![\\d_])`, "i");

/** The lines of `text` that say `value`, but one that says `to` as well: it tells of the change. */
function saying(text: string, value: string, find: RegExp, to?: string): Mention[] {
  return text.split("\n").flatMap((line) => {
    if (!find.test(line)) return [];
    const tokens = read(line);
    // A line with a day in it is a record of that day, and stays true.
    if (to !== undefined && tokens.some((t) => t.text === to || DATE.test(t.text))) return [];
    return tokens.flatMap((t, i) => (t.kind && t.text === value ? [mention(line, tokens, i)] : []));
  });
}

/** The values that `after` has in place of `before`'s, but one it still says of the same thing. */
export function replacedValues(before: string, after: string): Replaced[] {
  const parts = diffLines(before, after, { maxEditLength: LIMITS.lines }) ?? [];
  const found = new Map<string, Replaced>();
  for (let i = 0; i + 1 < parts.length; i++) {
    const [gone, come] = parts[i]!.removed ? [parts[i]!, parts[i + 1]!] : [parts[i + 1]!, parts[i]!];
    if (!gone.removed || !come.added) continue;
    i++;
    const news = come.value.split("\n");
    if (gone.value.length * news.length > LIMITS.matching) continue;
    const lines = news.map((text) => ({ text, tokens: read(text) })).map((l) => ({ ...l, texts: new Set(l.tokens.map((t) => t.text)) }));
    for (const line of gone.value.split("\n")) {
      const old = read(line);
      const next = old.some((t) => t.kind) && closest(old, lines);
      // A row of a table about something else now has no value replaced.
      if (next && ROW.exec(line)?.[1]!.trim() === ROW.exec(next.text)?.[1]!.trim()) for (const r of replacedIn(line, old, next.tokens)) found.set(`${r.from}\n${r.around.join()}`, r);
    }
  }
  return [...found.values()]
    .slice(0, LIMITS.values)
    .filter((r) => !saying(after, r.from, finder(r.from)).some((m) => r.kind === "name" || m.beside.some((w) => r.beside.includes(w))));
}

/** What the line of `old` became: the one of `lines` most like it, if it's much like it. */
function closest<T extends { texts: ReadonlySet<string> }>(old: readonly Token[], lines: readonly T[]): T | undefined {
  const words = new Set(old.map((t) => t.text));
  let [best, most]: [T | undefined, number] = [undefined, 0.4];
  for (const line of lines) {
    const alike = (2 * [...words].filter((w) => line.texts.has(w)).length) / (words.size + line.texts.size);
    if (alike > most) [best, most] = [line, alike];
  }
  return best;
}

/** Each value of `old` with another of its kind in its place in `next`. */
function replacedIn(line: string, old: readonly Token[], next: readonly Token[]): Replaced[] {
  const found: Replaced[] = [];
  const parts = diffArrays(old.map((t) => t.text), next.map((t) => t.text), { maxEditLength: LIMITS.words }) ?? [];
  let [i, j] = [0, 0];
  for (let p = 0; p < parts.length; p++) {
    const [part, then] = [parts[p]!, parts[p + 1]];
    let [gone, come] = [part.added ? 0 : part.count, part.removed ? 0 : part.count];
    if (part.removed && then?.added) [come, p] = [then.count, p + 1];
    else if (part.added && then?.removed) [gone, p] = [then.count, p + 1];
    if (part.added || part.removed) {
      const was = [...old.keys()].slice(i, i + gone).filter((k) => old[k]!.kind);
      const now = next.slice(j, j + come).filter((t) => t.kind);
      was.forEach((k, n) => {
        const { text, kind } = old[k]!;
        const to = was.length === now.length ? now[n]! : now.find((t) => t.kind === kind);
        if (to?.kind === kind && to!.text !== text) found.push({ from: text, to: to!.text, kind: kind!, ...mention(line, old, k) });
      });
    }
    i += gone;
    j += come;
  }
  return found;
}

/**
 * Which of some pages have each word, made from their texts alone. So a look that's given only the pages its reader can see
 * does no work on another, and the time it takes can't tell of one. Made once, for every look at those pages.
 */
export class PageWords<Page> {
  private readonly words = new Map<string, Page[]>();
  /** By the digits a word starts with, where only letters follow: `30` for `30` and `30s`. */
  private readonly numbers = new Map<string, Page[]>();

  constructor(readonly texts: ReadonlyMap<Page, string>) {
    const list = (lists: Map<string, Page[]>, word: string, page: Page) => {
      const pages = lists.get(word);
      if (!pages) lists.set(word, [page]);
      else if (pages.at(-1) !== page) pages.push(page);
    };
    for (const [page, text] of texts)
      for (const word of new Set(tokenize(text))) {
        list(this.words, word, page);
        const digits = /^(\d+)\p{L}*$/u.exec(word)?.[1];
        if (digits) list(this.numbers, digits, page);
      }
  }

  /** For each word of `text`, the pages that have it. `number`: the last may have letters run on to it. */
  lists(text: string, number: boolean): (readonly Page[])[] {
    const words = tokenize(text);
    return words.map((w, i) => (number && i === words.length - 1 ? this.numbers : this.words).get(w) ?? []);
  }
}

/**
 * The pages that still say one of `replaced`, of the same thing, surest first, each once by its surest line.
 * How sure is the rarity, among the pages, of the value and of each word that both lines have around it. A number or a
 * version counts only with the same word next to it, and another around: "30 days" is on many pages.
 *
 * `among`: the pages its reader can see, each by a text that every reader of it may be shown. Which are read, how rare a
 * word is and whether the limit is reached all come of those texts, and so does what's told. A page is read only where it
 * has the value and enough of the words. Past the limit, nothing is said. `changed`: the page that the values were replaced on.
 */
export function stillSaid<Page>(replaced: readonly Replaced[], among: readonly PageWords<Page>[], changed?: Page): StillSaid<Page>[] {
  const others = among.reduce((n, { texts }) => n + texts.size - (changed !== undefined && texts.has(changed) ? 1 : 0), 0);
  const total = others + 1; // the page changed has every value and word looked for
  let left = LIMITS.text;
  const known = new Map<string, { on: ReadonlySet<Page>; worth: number }>();
  const look = (text: string, number = false) => {
    let l = known.get(text);
    if (!l) {
      const on = new Set<Page>();
      for (const written of number ? new Set([text, grouped(text, ",")]) : [text])
        for (const words of among) {
          const [first = [], ...rest] = words.lists(written, number).sort((a, b) => a.length - b.length);
          left -= first.length + rest.reduce((n, pages) => n + pages.length, 0);
          const all = rest.map((pages) => new Set(pages));
          for (const page of first) if (page !== changed && all.every((pages) => pages.has(page))) on.add(page);
        }
      const n = on.size + 1;
      known.set(text, (l = { on, worth: Math.max(0, Math.log(1 + (total - n + 0.5) / (n + 0.5)) / Math.log(1 + total)) }));
    }
    return l;
  };
  const best = new Map<Page, StillSaid<Page> & { sure: number }>();
  for (const { from, to, kind, beside, around } of replaced) {
    const value = look(from, kind === "number");
    const sureOf = (words: readonly string[]) => words.reduce((sum, w) => sum + look(w).worth, value.worth);
    const find = finder(from);
    if (left < 0) return [];
    for (const page of value.on) {
      if (sureOf(around.filter((w) => look(w).on.has(page))) < LEAST) continue;
      const text = among.find(({ texts }) => texts.has(page))!.texts.get(page)!;
      const lines = text.split("\n").filter((line) => find.test(line));
      left -= text.length + READ * lines.reduce((sum, line) => sum + line.length, 0);
      if (left < 0) return [];
      for (const m of lines.flatMap((line) => saying(line, from, find, to))) {
        const both = m.around.filter((w) => around.includes(w));
        const sure = sureOf(both);
        if (sure < LEAST || sure <= (best.get(page)?.sure ?? 0)) continue;
        if (kind === "name" || (both.length > 1 && m.beside.some((w) => beside.includes(w)))) best.set(page, { page, value: find.exec(m.line)![0], line: m.line, sure });
      }
    }
  }
  return [...best.values()].sort((a, b) => b.sure - a.sure).map(({ sure: _, ...said }) => said);
}
