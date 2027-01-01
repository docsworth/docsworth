// In-memory BM25 (BM25F-lite: per-field boosts folded into term frequency).
// The plan says "BM25 first, embeddings later"; this keeps search dependency-free and
// fast enough for 5,000 pages (scripts/bench-search.ts holds it to p95 < 500 ms).
//
// Two ways in. `search()` is the agents' (the MCP `search` tool): its ranking is what the Legion
// bench measures, and test/agent-search-unchanged.test.ts holds it to its recorded answers.
// `match()` is people's (`ui_search`, the web app): the same BM25, plus the last word completed
// as it's typed, one typo forgiven, and "quoted phrases". Nothing of `match()` reaches agents.
// Both look for a name in capitals (`DiskFull`) as its words where no page has it whole.

import type { Node, NodeWalker } from "commonmark";
import { isTableCell, parseGfm, textIn } from "./gfm.js";
import { isBreakTag } from "./gfm-blocks.js";
import { titleLine } from "./title-line.js";

export interface SearchDoc {
  title: string;
  headings?: string[];
  description?: string;
  body: string;
  /** Extra exact-ish tokens such as ids or service names. */
  keywords?: string[];
}

export interface Hit {
  index: number;
  score: number;
}

const STOPWORDS = new Set(
  "a an and are as at be by can do does for from has have how i if in into is it its of on or our should that the their then there this to was we what when where which who why will with you your".split(" "),
);
const BOOST = { title: 3, keywords: 3, headings: 2, description: 2, body: 1 } as const;
const K1 = 1.2;
const B = 0.75;
const WORD = /[\p{L}\p{N}]+/gu;

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((t) => !STOPWORDS.has(t))
    .map(stem);
}

/** Deliberately light stemming: plural and common verb suffixes only. */
function stem(t: string): string {
  if (t.length > 5 && t.endsWith("ing")) return t.slice(0, -3);
  if (t.length > 4 && t.endsWith("ies")) return `${t.slice(0, -3)}y`;
  if (t.length > 4 && t.endsWith("ed")) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
  return t;
}

/** Where a name in capitals has a word's end: `Disk|Full`, `HTTP|Error|Rate`, `Kafka2|Consumer|Lag`. */
const NAME_JOINT = /(?<=[\p{Ll}\p{N}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/gu;
const apart = (name: string) => name.replace(NAME_JOINT, " ");

/**
 * `query` with each name in capitals written as its words, as if they had been typed, but for one that's a term some
 * page has (`whole`). So an alert called `KubePodCrashLooping` finds the page on pods that crash.
 */
export function namesAsWords(query: string, whole: (term: string) => boolean): string {
  const names = new Set([...new Set(query.match(WORD))].filter((w) => apart(w) !== w && !tokenize(w).some(whole)));
  return names.size ? query.replace(WORD, (w) => (names.has(w) ? apart(w) : w)) : query;
}

// People's search: how much a word's other forms count, and how many it may take.
const PREFIX_WEIGHT = 0.8;
const TYPO_WEIGHT = 0.6;
const MAX_COMPLETIONS = 50;
const MAX_CORRECTIONS = 10;
/** Words corrected per query: each correction scans part of the vocabulary. */
const MAX_CORRECTED_WORDS = 4;
const MIN_PREFIX = 2;
const MIN_TYPO = 5;
/** What a people's query is read to: what's typed past it can't cost more. */
export const MAX_QUERY = 500;
/** Between fields, headings and ids/tags in a page's positions: no phrase spans one. */
const SEPARATOR = 0xffffffff;

/** A word of a people's query: as typed (lowercased), its term (null for a stopword), and what may expand it. */
export interface QueryWord {
  raw: string;
  term: string | null;
  /** The last word, still being typed: its completions count too. */
  complete: boolean;
  /** One typo may be forgiven (not inside quotes). */
  fixable: boolean;
  /** Only in a phrase of two or more: marked where the phrase stands, not wherever it occurs. */
  inPhrase?: boolean;
}

export interface ParsedQuery {
  words: QueryWord[];
  /** Each quoted phrase's terms, two or more. */
  phrases: string[][];
  /** The word being completed, as typed; null when the query doesn't end inside a word. */
  last: string | null;
  /** Each name in capitals outside quotes, lowercased, and its words: `diskfull`, `Disk Full`. */
  names: Map<string, string>;
}

/**
 * A people's query, read for `match()`. Straight or curly quotes make a phrase; an unclosed quote
 * is plain words, since someone is still typing. The last word is completed when the query ends
 * inside it (a letter or digit), outside quotes, from two characters typed; a stopword too (`in`
 * on its way to `incident`). Read to MAX_QUERY characters.
 */
export function parseQuery(query: string): ParsedQuery {
  const q = query.slice(0, MAX_QUERY).replace(/[\u201c\u201d]/g, '"');
  const parts = q.split('"');
  // An even count of parts is an odd count of quotes: the last part's quote isn't closed.
  const open = parts.length % 2 === 0 ? parts.length - 1 : -1;
  const words: QueryWord[] = [];
  const phrases: string[][] = [];
  const names = new Map<string, string>();
  let lastPlain = -1;
  parts.forEach((part, i) => {
    if (i % 2 === 1 && i !== open) {
      const terms = tokenize(part);
      if (terms.length >= 2) phrases.push(terms);
      for (const t of terms) words.push({ raw: t, term: t, complete: false, fixable: false, inPhrase: terms.length >= 2 });
      return;
    }
    for (const raw of part.toLowerCase().match(WORD) ?? []) words.push({ raw, term: STOPWORDS.has(raw) ? null : stem(raw), complete: false, fixable: true });
    for (const name of part.match(WORD) ?? []) if (apart(name) !== name) names.set(name.toLowerCase(), apart(name));
    if (i === parts.length - 1) lastPlain = words.length - 1;
  });
  let last: string | null = null;
  const tail = lastPlain >= 0 ? words[lastPlain]! : null;
  if (tail && lastPlain === words.length - 1 && /[\p{L}\p{N}]$/u.test(q) && tail.raw.length >= MIN_PREFIX) {
    tail.complete = true;
    last = tail.raw;
  }
  // Once each, as `search()` counts a term once; the word being completed keeps its completion.
  const seen = new Map<string, QueryWord>();
  const kept: QueryWord[] = [];
  for (const w of words) {
    const prior = w.term === null ? undefined : seen.get(w.term);
    if (prior) {
      if (w.complete) Object.assign(prior, { complete: true, raw: w.raw });
      if (!w.inPhrase) prior.inPhrase = false; // asked for alone too: marked wherever it occurs
      continue;
    }
    if (w.term === null && !w.complete) continue;
    if (w.term !== null) seen.set(w.term, w);
    kept.push(w);
  }
  return { words: kept, phrases, last, names };
}

/** What a people's query matched: its hits, best first, and the terms and phrases to mark in what's shown. */
export interface PeopleMatch {
  hits: Hit[];
  /** Every index term a word outside phrases matched: as typed, completed or corrected. */
  terms: Set<string>;
  phrases: string[][];
  /** The last word, where a page holds it as typed, and what it's completed to beside: both in `terms`. */
  completed?: { typed: string; to: ReadonlySet<string> };
}

/** Whether `a` and `b` differ by exactly one insert, delete, substitution or swap of neighbours. */
function oneEditApart(a: string, b: string): boolean {
  const la = a.length;
  const lb = b.length;
  if (a === b || Math.abs(la - lb) > 1) return false;
  let i = 0;
  while (i < la && i < lb && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  // a from `ai` on is b from `bi` on.
  const rest = (ai: number, bi: number) => {
    if (la - ai !== lb - bi) return false;
    for (; ai < la; ai++, bi++) if (a.charCodeAt(ai) !== b.charCodeAt(bi)) return false;
    return true;
  };
  if (la > lb) return rest(i + 1, i);
  if (la < lb) return rest(i, i + 1);
  return rest(i + 1, i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(i + 2, i + 2));
}

/** How often a page uses each term, a use in its title or headings counting as several. */
function counted(doc: SearchDoc): Map<string, number> {
  const tf = new Map<string, number>();
  const add = (text: string | undefined, boost: number) => {
    for (const t of tokenize(text ?? "")) tf.set(t, (tf.get(t) ?? 0) + boost);
  };
  add(doc.title, BOOST.title);
  add(doc.keywords?.join(" "), BOOST.keywords);
  add(doc.headings?.join(" "), BOOST.headings);
  add(doc.description, BOOST.description);
  add(doc.body, BOOST.body);
  return tf;
}

const byLengthThenName = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

export class SearchIndex {
  private postings = new Map<string, { doc: number; tf: number }[]>();
  private lengths: number[] = [];
  /** Each page's title, as terms: `similar()` asks how much of it another page says. */
  private titles: string[][] = [];
  private avgLength = 0;
  /** People's phrases: the pages, kept (positions only), and each one's terms as ids, built on first need. */
  private docs: SearchDoc[] | null = null;
  private sequences: (Uint32Array | undefined)[] = [];
  private termIds = new Map<string, number>();
  /** People's completions and corrections: the vocabulary sorted, and by length (built on first use). */
  private vocab: { sorted: string[]; byLength: Map<number, string[]> } | null = null;

  /**
   * `positions`: keep the pages, so people's phrases can read each one's words in order
   * (`docsworth serve`'s shared index). Ranking is the same either way.
   */
  constructor(docs: SearchDoc[], opts: { positions?: boolean } = {}) {
    if (opts.positions) this.docs = docs;
    docs.forEach((doc, i) => {
      this.titles.push([...new Set(tokenize(doc.title))]);
      let len = 0;
      for (const [term, f] of counted(doc)) {
        len += f;
        let list = this.postings.get(term);
        if (!list) this.postings.set(term, (list = []));
        list.push({ doc: i, tf: f });
      }
      this.lengths.push(len);
    });
    this.avgLength = this.lengths.reduce((a, b) => a + b, 0) / Math.max(1, this.lengths.length);
  }

  /**
   * Page `i`'s terms in order, as ids, SEPARATOR between fields and between its ids and tags and
   * its headings, so no phrase spans one. Read as a reader sees the page: the headings and the
   * body as plain text (`plainText`), so a link's address doesn't split the words around it.
   * Built the first time a phrase needs page `i`, then kept (about 4 bytes a word).
   */
  private sequenceOf(i: number): Uint32Array {
    let seq = this.sequences[i];
    if (!seq) {
      const doc = this.docs![i]!;
      const ids: number[] = [];
      const add = (texts: readonly (string | undefined)[], shown: (text: string) => string = (t) => t) => {
        for (const text of texts) {
          for (const t of tokenize(shown(text ?? ""))) {
            let id = this.termIds.get(t);
            if (id === undefined) this.termIds.set(t, (id = this.termIds.size));
            ids.push(id);
          }
          ids.push(SEPARATOR);
        }
      };
      add([doc.title]);
      add(doc.keywords ?? []);
      add(doc.headings ?? [], plainText);
      add([doc.description]);
      add([doc.body], plainText);
      this.sequences[i] = seq = Uint32Array.from(ids);
    }
    return seq;
  }

  /**
   * An index of the pages `accept` takes and no others, whose hits are this one's places. How a word counts goes by how many pages
   * hold it, so an order of this one's tells of pages that aren't in it: for someone who has no clone to have read those in.
   */
  only(accept: (index: number) => boolean): Pick<SearchIndex, "match"> {
    if (!this.docs) throw new Error("SearchIndex: one of some pages needs an index built with positions");
    const at = this.docs.flatMap((_, i) => (accept(i) ? [i] : []));
    const own = new SearchIndex(at.map((i) => this.docs![i]!), { positions: true });
    return {
      match: (q, accept) => {
        const found = own.match(q, (i) => accept(at[i]!));
        return { ...found, hits: found.hits.map((h) => ({ ...h, index: at[h.index]! })) };
      },
    };
  }

  get size(): number {
    return this.lengths.length;
  }

  /** Whether it keeps each page's words in order, as people's phrases need. */
  get hasPositions(): boolean {
    return this.docs !== null;
  }

  /** Whether a page that `accept` takes has `term`. */
  has(term: string, accept: (index: number) => boolean): boolean {
    return this.postings.get(term)?.some((p) => accept(p.doc)) ?? false;
  }

  /** Top hits for a query; `accept` filters candidates before ranking (ACL, filters). */
  search(query: string, limit: number, accept: (index: number) => boolean = () => true): Hit[] {
    const n = this.lengths.length;
    const scores = new Map<number, number>();
    for (const term of new Set(tokenize(query))) {
      const list = this.postings.get(term);
      if (!list) continue;
      const idf = Math.log(1 + (n - list.length + 0.5) / (list.length + 0.5));
      for (const { doc, tf } of list) {
        const norm = tf + K1 * (1 - B + (B * this.lengths[doc]!) / this.avgLength);
        scores.set(doc, (scores.get(doc) ?? 0) + idf * ((tf * (K1 + 1)) / norm));
      }
    }
    return [...scores.entries()]
      .filter(([doc]) => accept(doc))
      .map(([index, score]) => ({ index, score: Math.round(score * 1000) / 1000 }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, limit);
  }

  /**
   * The accepted pages whose words are most like `doc`'s, a page not written yet, best first. The score is
   * the cosine of the two pages' words, each weighed by its use on the page and its rarity among the pages,
   * times ½ to 2½: the more of each one's title the other says, the higher. Everything is counted over the
   * accepted pages alone, so one the caller can't see changes no score.
   */
  similar(doc: SearchDoc, accept: (index: number) => boolean): Hit[] {
    const ok = this.lengths.map((_, i) => accept(i));
    const n = ok.filter(Boolean).length;
    const mine = counted(doc);
    const title = new Set(tokenize(doc.title));
    const rarity = (df: number) => Math.log(1 + (n - df + 0.5) / (df + 0.5));
    const weight = (tf: number, idf: number) => (1 + Math.log(tf)) * idf;
    const idfs = new Map<string, number>();
    const pages = ok.map(() => ({ dot: 0, norm: 0, titled: 0 }));
    for (const [term, list] of this.postings) {
      const seen = list.filter((p) => ok[p.doc]);
      if (!seen.length) continue;
      const idf = rarity(seen.length);
      idfs.set(term, idf);
      const own = mine.has(term) ? weight(mine.get(term)!, idf) : 0;
      for (const { doc: i, tf } of seen) {
        const w = weight(tf, idf);
        const page = pages[i]!;
        page.norm += w * w;
        page.dot += own * w;
        if (title.has(term)) page.titled += idf;
      }
    }
    const idf = (t: string) => idfs.get(t) ?? rarity(0);
    const total = (terms: Iterable<string>) => [...terms].reduce((sum, t) => sum + idf(t), 0);
    const norm = Math.sqrt([...mine].reduce((sum, [t, tf]) => sum + weight(tf, idf(t)) ** 2, 0));
    const titleTotal = total(title) || 1;
    return pages
      .flatMap(({ dot, norm: theirs, titled }, index) => {
        if (!dot) return [];
        const said = total(this.titles[index]!.filter((t) => mine.has(t))) / (total(this.titles[index]!) || 1);
        return [{ index, score: Math.round((1000 * dot * (0.5 + said + titled / titleTotal)) / (norm * Math.sqrt(theirs))) / 1000 }];
      })
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }

  /**
   * People's search: every accepted page that matches, best first, scored as `search()` scores,
   * but each word by its best form on the page: as typed (× 1), completed (× 0.8, the last word
   * only) or corrected (× 0.6, a word of five or more that matches no accepted page as typed).
   * Completions and corrections are drawn only from terms an accepted page holds, so a page the
   * caller can't see never picks one, or crowds one out. A name in capitals that matches in none of
   * these ways is looked for as its words. A phrase's words must stand together in one field of the
   * page; phrases need an index built with `positions`.
   */
  match(q: ParsedQuery, accept: (index: number) => boolean): PeopleMatch {
    if (q.phrases.length && !this.docs) throw new Error("SearchIndex: phrases need an index built with positions");
    const n = this.lengths.length;
    const seen = (term: string) => this.has(term, accept);
    // A phrase can stand only on a page holding all its words: no other page is scored or read.
    const holding = q.phrases.length ? this.holdingAll(q.phrases.flat()) : null;
    const scores = new Map<number, number>();
    const terms = new Set<string>();
    let completed: PeopleMatch["completed"];
    let corrected = 0;
    const words = [...q.words];
    for (const word of words) {
      const forms = new Map<string, number>();
      // As typed, only if a page the caller may see holds it: a word only a hidden page holds is
      // marked (in what's shown) no more than one nobody wrote. Ranking is the same either way.
      if (word.term !== null && seen(word.term)) forms.set(word.term, 1);
      const completions = word.complete ? this.completions(word.raw, word.term, seen) : [];
      for (const t of completions) if (!forms.has(t)) forms.set(t, PREFIX_WEIGHT);
      if (word.term !== null && forms.has(word.term) && forms.size > 1) completed = { typed: word.term, to: new Set([...forms.keys()].filter((t) => t !== word.term && !terms.has(t))) };
      if (word.fixable && word.term !== null && completions.length === 0 && word.raw.length >= MIN_TYPO && corrected < MAX_CORRECTED_WORDS && !seen(word.term)) {
        const fixes = this.corrections(word.term, seen);
        if (fixes.length) corrected++;
        for (const t of fixes) forms.set(t, TYPO_WEIGHT);
      }
      // Its words join the query's, each once, the last still being typed if the name is.
      const name = forms.size ? undefined : q.names.get(word.raw);
      if (name) words.push(...parseQuery(`${name}${word.complete ? "" : " "}`).words.filter((w) => !words.some((other) => other.term === w.term)));
      // The word's best form on each page (with one form, straight into the scores).
      const best = forms.size > 1 ? new Map<number, number>() : scores;
      for (const [term, weight] of forms) {
        if (!word.inPhrase) terms.add(term);
        const list = this.postings.get(term)!;
        const idf = Math.log(1 + (n - list.length + 0.5) / (list.length + 0.5));
        for (const { doc, tf } of list) {
          if (holding && !holding.has(doc)) continue;
          const norm = tf + K1 * (1 - B + (B * this.lengths[doc]!) / this.avgLength);
          const s = weight * (idf * ((tf * (K1 + 1)) / norm));
          if (best === scores) scores.set(doc, (scores.get(doc) ?? 0) + s);
          else if (s > (best.get(doc) ?? 0)) best.set(doc, s);
        }
      }
      if (best !== scores) for (const [doc, s] of best) scores.set(doc, (scores.get(doc) ?? 0) + s);
    }
    const phrases = q.phrases.map((p) => {
      const df = p.map((t) => this.postings.get(t)?.length ?? 0);
      return { terms: p, anchor: df.indexOf(Math.min(...df)) };
    });
    // A page's positions are read (and its words given ids) before its phrases' ids are looked up.
    const together = (doc: number) => {
      if (!holding) return true;
      const seq = this.sequenceOf(doc);
      return phrases.every((p) => {
        const ids = p.terms.map((t) => this.termIds.get(t));
        return !ids.includes(undefined) && hasRun(seq, ids as number[], p.anchor);
      });
    };
    const hits = [...scores.entries()]
      .filter(([doc]) => accept(doc) && together(doc))
      .map(([index, score]) => ({ index, score: Math.round(score * 1000) / 1000 }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
    return { hits, terms, phrases: q.phrases, ...(completed ? { completed } : {}) };
  }

  /** The pages that hold every one of `terms` (none if any is in no page). */
  private holdingAll(terms: string[]): Set<number> {
    const lists = [...new Set(terms)].map((t) => this.postings.get(t) ?? []).sort((a, b) => a.length - b.length);
    let docs = new Set(lists[0]!.map((p) => p.doc));
    for (const list of lists.slice(1)) {
      if (docs.size === 0) break;
      docs = new Set(list.filter((p) => docs.has(p.doc)).map((p) => p.doc));
    }
    return docs;
  }

  private vocabulary() {
    if (!this.vocab) {
      const sorted = [...this.postings.keys()].sort();
      const byLength = new Map<number, string[]>();
      for (const t of sorted) {
        let bucket = byLength.get(t.length);
        if (!bucket) byLength.set(t.length, (bucket = []));
        bucket.push(t);
      }
      this.vocab = { sorted, byLength };
    }
    return this.vocab;
  }

  /**
   * Terms the word being typed (`raw`) may be on its way to, other than its own `term`: those it
   * starts; a stem it extends by part of an ending the stemmer takes off (`deployi` → `deploy`, of
   * `deploying`; `faile` → `fail`); and `…i`, `…ie` → `…y` (`polici` → `policy`). Only terms an
   * accepted page holds, then the shortest MAX_COMPLETIONS.
   */
  private completions(raw: string, term: string | null, seen: (t: string) => boolean): string[] {
    const { sorted } = this.vocabulary();
    const found = new Set<string>();
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid]! < raw) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < sorted.length && sorted[i]!.startsWith(raw); i++) found.add(sorted[i]!);
    for (const ending of ["ing", "ed", "s"])
      for (let k = 1; k <= Math.min(ending.length, raw.length - 1); k++) {
        const base = raw.slice(0, -k);
        if (raw.endsWith(ending.slice(0, k)) && this.postings.has(base)) found.add(base);
      }
    for (const part of ["i", "ie"])
      if (raw.length > part.length && raw.endsWith(part)) {
        const base = `${raw.slice(0, -part.length)}y`;
        if (this.postings.has(base)) found.add(base);
      }
    found.delete(term ?? "");
    return [...found].filter(seen).sort(byLengthThenName).slice(0, MAX_COMPLETIONS);
  }

  /** Terms one edit from `term` that an accepted page holds, the first MAX_CORRECTIONS by name. */
  private corrections(term: string, seen: (t: string) => boolean): string[] {
    const { byLength } = this.vocabulary();
    const found: string[] = [];
    for (let len = term.length - 1; len <= term.length + 1; len++) for (const t of byLength.get(len) ?? []) if (oneEditApart(term, t) && seen(t)) found.push(t);
    return found.sort().slice(0, MAX_CORRECTIONS);
  }
}

/**
 * Whether `ids` occur one after another in `seq`, found from where `ids[anchor]` (the phrase's
 * rarest word) occurs, with the typed array's own `indexOf`.
 */
function hasRun(seq: Uint32Array, ids: number[], anchor: number): boolean {
  const first = ids[anchor]!;
  outer: for (let at = seq.indexOf(first, anchor); at !== -1; at = seq.indexOf(first, at + 1)) {
    const start = at - anchor;
    if (start + ids.length > seq.length) return false;
    for (let k = 0; k < ids.length; k++) if (seq[start + k] !== ids[k]) continue outer;
    return true;
  }
  return false;
}

/**
 * Where `text` shows what a people's query matched, as `[start, end)` in UTF-16 units: each whole
 * word (as written, letters and digits) one of whose terms matched, and each word of a phrase
 * where its words stand together. In order, none overlapping. The app draws them as `<mark>`s
 * around text nodes; nothing here is HTML.
 */
export function marksIn(text: string, m: { terms: ReadonlySet<string>; phrases: readonly string[][] }): [number, number][] {
  const words = [...text.matchAll(WORD)].map((w) => ({ start: w.index, end: w.index + w[0].length, terms: tokenize(w[0]) }));
  const marked = new Set<number>();
  words.forEach((w, i) => {
    if (w.terms.some((t) => m.terms.has(t))) marked.add(i);
  });
  if (m.phrases.length) {
    const run = words.flatMap((w, i) => w.terms.map((term) => ({ term, word: i })));
    for (const p of m.phrases)
      for (let s = 0; s + p.length <= run.length; s++) if (p.every((t, k) => run[s + k]!.term === t)) for (let k = 0; k < p.length; k++) marked.add(run[s + k]!.word);
  }
  return [...marked].sort((a, b) => a - b).map((i) => [words[i]!.start, words[i]!.end]);
}

/**
 * What to mark in `shown`, one result's texts: a word's completions only where it isn't there as typed.
 * "roll back" marks "backend" in a page found by it, and not beside a "back".
 */
export function marksFor(m: PeopleMatch, shown: readonly string[]): Pick<PeopleMatch, "terms" | "phrases"> {
  const { completed, terms, phrases } = m;
  if (!completed || !shown.some((text) => marksIn(text, { terms: new Set([completed.typed]), phrases: [] }).length)) return m;
  return { terms: new Set([...terms].filter((t) => !completed.to.has(t))), phrases };
}

// Blocks whose text a reader sees apart from what's next to them.
const BLOCKS = new Set(["paragraph", "heading", "item", "block_quote", "code_block", "custom_block", "thematic_break"]);

/** What an entering node adds to the text a reader sees (plainText's rules), with `cells` between a table's. May move `walker` past it. */
export function shownText(n: Node, walker: NodeWalker, cells = " | "): string {
  if (n.type === "text" || n.type === "code") return n.literal ?? "";
  if (n.type === "code_block") return ` ${n.literal ?? ""} `;
  if (isTableCell(n)) return n.prev ? cells : " ";
  // As the web app labels an image (packages/ui/src/markdown.ts): `image: ` and its words,
  // or its address when it has none, once; what's inside it (an image too) isn't shown.
  if (n.type === "image") {
    walker.resumeAt(n, false);
    return `image: ${textIn(n) || n.destination || ""}`;
  }
  if (n.type === "softbreak" || n.type === "linebreak" || BLOCKS.has(n.type) || isBreakTag(n)) return " ";
  return "";
}

/**
 * A page's markdown as a reader sees it, to cut snippets from: its words, code as written,
 * an image as its label, a table's cells (`a | b`), a `<br>` as a space; no markup, link targets
 * or other raw HTML.
 * It reads the tree the web app renders from (`parseGfm`), so a snippet cut from it holds
 * exactly the words the page shows, and never ends inside markup (search's
 * `snippets: "text"`). `cells` is put between a table's: what a comment is on is looked for with a space.
 */
export function plainText(markdown: string, cells?: string): string {
  let out = "";
  const walker = parseGfm(markdown).walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering) out += shownText(e.node, walker, cells);
  return out.replace(/\s+/g, " ").trim();
}

/**
 * A heading's text as the page view reads it to give it an id (packages/ui/src/headings.ts,
 * `assignHeadingIds`): its text and code, a soft break as `\n`; a hard break and raw HTML add
 * nothing.
 */
export function headingText(heading: Node): string {
  let text = "";
  const w = heading.walker();
  for (let e = w.next(); e; e = w.next()) {
    if (!e.entering) continue;
    const { node } = e;
    if (node.type === "text" || node.type === "code") text += node.literal ?? "";
    else if (node.type === "softbreak") text += "\n";
  }
  return text;
}

export interface Section {
  /** Its heading, by place in `headings`; -1 for what comes before the first. */
  heading: number;
  /** The heading's level; 0 before the first. */
  level: number;
  /** What a reader sees of it, its heading's words first (plainText's rules). */
  text: string;
}

/**
 * A page's markdown split at its headings, wherever they sit (lists, quotes): every heading's text
 * in order, and each section's words. What comes before the first heading is a section only when
 * it holds words. The same tree and rules as `plainText`.
 */
export function sectionsOf(markdown: string): { headings: string[]; levels: number[]; sections: Section[] } {
  const headings: string[] = [];
  const levels: number[] = [];
  const sections: Section[] = [{ heading: -1, level: 0, text: "" }];
  let out = "";
  const walker = parseGfm(markdown).walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (!e.entering) continue;
    const n = e.node;
    if (n.type === "heading") {
      sections.at(-1)!.text = out;
      out = "";
      headings.push(headingText(n));
      levels.push(n.level);
      sections.push({ heading: headings.length - 1, level: n.level, text: "" });
    }
    out += shownText(n, walker);
  }
  sections.at(-1)!.text = out;
  return { headings, levels, sections: sections.map((s) => ({ ...s, text: s.text.replace(/\s+/g, " ").trim() })).filter((s) => s.heading >= 0 || s.text) };
}

/**
 * A page's sections as the web app's page view reads the page (packages/ui's PageView): the title
 * line, a first line `# <title>`, split off by `titleLine` and parsed apart, its headings counted
 * first (as Docusaurus counts them toward the ids after them), then the rest. `headings` holds
 * every heading's text, the title line's first, and `levels` their levels; each section's
 * `heading` indexes them.
 */
export function pageSections(content: string, title: string): { headings: string[]; levels: number[]; sections: Section[] } {
  const line = titleLine(content, title);
  const before = line === null ? { headings: [], levels: [] } : sectionsOf(line);
  const rest = sectionsOf(line === null ? content : content.slice(line.length));
  return {
    headings: [...before.headings, ...rest.headings],
    levels: [...before.levels, ...rest.levels],
    sections: rest.sections.map((s) => (s.heading < 0 ? s : { ...s, heading: s.heading + before.headings.length })),
  };
}

/** A ~maxLen window of `body` around the densest run of query terms. */
export function snippet(body: string, query: string, maxLen = 240): string {
  return snippetAround(body, new Set(tokenize(query)), maxLen);
}

/** `snippet`, around the given terms: a people's query's completions and corrections too. */
export function snippetAround(body: string, terms: ReadonlySet<string>, maxLen = 240): string {
  const text = body.replace(/\s+/g, " ").trim();
  if (text.length <= maxLen) return text;
  const words = text.split(" ");
  let best = 0;
  let bestScore = -1;
  const window = 30;
  for (let i = 0; i < words.length; i += 5) {
    const score = words.slice(i, i + window).filter((w) => terms.has(tokenize(w)[0] ?? "")).length;
    if (score > bestScore) [best, bestScore] = [i, score];
  }
  // Start a few words before the first match in the winning window, so the matches
  // themselves land inside the visible length.
  const firstMatch = words.findIndex((w, i) => i >= best && terms.has(tokenize(w)[0] ?? ""));
  const start = firstMatch === -1 ? best : Math.max(0, firstMatch - 4);
  const out = words.slice(start).join(" ").slice(0, maxLen);
  return `${start > 0 ? "…" : ""}${out}${out.length >= maxLen ? "…" : ""}`;
}
