// Quick open's matching: what's typed against each visible page's title and id, in the browser.
// The letters must come in order (case aside); a run of them scores more than scattered ones,
// and so does one starting a word. A run of what's typed, as it's typed, scores most.

export interface FuzzyMatch {
  score: number;
  /** Where each typed letter matched, in the text's UTF-16 units. */
  positions: number[];
}

const isAlnum = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
/** Starts a word: the text's start, after a non-letter, or a capital after a small letter. */
const wordStart = (text: string, i: number) => i === 0 || !isAlnum(text[i - 1]) || (/\p{Ll}/u.test(text[i - 1]!) && /\p{Lu}/u.test(text[i]!));
const lower = (c: string) => (c.toLowerCase().length === 1 ? c.toLowerCase() : c);

/** Whether `letters` occur in order in `t` from `from` on. */
function follows(letters: string, t: string, from: number): boolean {
  for (const c of letters) {
    const at = t.indexOf(c, from);
    if (at === -1) return false;
    from = at + 1;
  }
  return true;
}

/** How `query` matches `text`, or null if its letters aren't all there in order. */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const q = [...query.trim()].map(lower).join("");
  if (!q) return { score: 0, positions: [] };
  // Lowercased a unit at a time, so its places are the text's own.
  const t = [...text].map((c) => (c.length === 1 ? lower(c) : c)).join("");
  const run = t.indexOf(q);
  if (run !== -1) {
    const positions = Array.from({ length: q.length }, (_, k) => run + k);
    return { score: 100 + q.length * 10 + (run === 0 ? 50 : wordStart(text, run) ? 25 : 0) - run * 0.1, positions };
  }
  const letters = q.replace(/\s+/g, "");
  const positions: number[] = [];
  let score = 0;
  let at = 0;
  // `k`: where this letter starts in what's typed, in UTF-16 units (an astral letter is two).
  for (let k = 0; k < letters.length; ) {
    const c = String.fromCodePoint(letters.codePointAt(k)!);
    // The next place for this letter, or a word's start further on.
    let i = t.indexOf(c, at);
    if (i === -1) return null;
    const next = positions.length ? positions[positions.length - 1]! + 1 : -1;
    if (i !== next && !wordStart(text, i)) {
      // A word's start later on, but only if the letters after this one can still follow it.
      const rest = letters.slice(k + c.length);
      for (let j = t.indexOf(c, i + 1); j !== -1; j = t.indexOf(c, j + 1))
        if (wordStart(text, j)) {
          if (follows(rest, t, j + c.length)) i = j;
          break;
        }
    }
    score += 1 + (i === next ? 5 : 0) + (wordStart(text, i) ? 8 : 0) - (i - at) * 0.05;
    // Each UTF-16 unit of the letter, so a mark over an astral one doesn't split it.
    for (let u = 0; u < c.length; u++) positions.push(i + u);
    at = i + c.length;
    k += c.length;
  }
  return { score, positions };
}

export interface Ranked<T> {
  page: T;
  /** Which field matched: the title's places are in `positions`; an id match marks the id. */
  field: "title" | "id";
  positions: number[];
  score: number;
}

/**
 * The pages `query` matches, best first: by title, or by id (scored a little lower), whichever
 * is better; ties by shorter title, then by title. With nothing typed, every page by title.
 */
export function rankPages<T extends { id: string; title: string }>(query: string, pages: readonly T[], limit = Infinity): Ranked<T>[] {
  const byTitle = (a: Ranked<T>, b: Ranked<T>) => b.score - a.score || a.page.title.length - b.page.title.length || a.page.title.localeCompare(b.page.title);
  if (!query.trim()) return pages.map((page) => ({ page, field: "title" as const, positions: [], score: 0 })).sort((a, b) => a.page.title.localeCompare(b.page.title)).slice(0, limit);
  const out: Ranked<T>[] = [];
  for (const page of pages) {
    const title = fuzzyMatch(query, page.title);
    const id = fuzzyMatch(query, page.id);
    const idScore = id ? id.score * 0.9 : -Infinity;
    if (title && title.score >= idScore) out.push({ page, field: "title", positions: title.positions, score: title.score });
    else if (id) out.push({ page, field: "id", positions: id.positions, score: idScore });
  }
  return out.sort(byTitle).slice(0, limit);
}

export interface TitleMatch<T> {
  page: T;
  marks: [number, number][];
}

/**
 * The pages whose title holds `query` as typed or, only when none does, its letters in order: best
 * first. For a list that shows every match (the tree's filter), where a stray letter match is noise.
 */
export function matchTitles<T extends { title: string }>(query: string, pages: readonly T[]): TitleMatch<T>[] {
  const hits = pages.flatMap((page) => {
    const m = fuzzyMatch(query, page.title);
    return m ? [{ page, marks: rangesOf(m.positions), score: m.score }] : [];
  });
  const typed = query.trim().toLowerCase();
  const whole = hits.filter((h) => h.page.title.toLowerCase().includes(typed));
  return (whole.length ? whole : hits).sort((a, b) => b.score - a.score || a.page.title.localeCompare(b.page.title));
}

/** Positions as ranges `[start, end)`, runs joined: what `Highlighted` marks. */
export function rangesOf(positions: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const p of positions) {
    const last = out[out.length - 1];
    if (last && last[1] === p) last[1] = p + 1;
    else out.push([p, p + 1]);
  }
  return out;
}
