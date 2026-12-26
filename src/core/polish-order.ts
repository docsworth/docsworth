// The order a page states, for the polish guard (polish.ts). A polish may split a paragraph, make a
// list of a run of steps and move a section, so where text sits says nothing by itself. What a page
// does state is checked here: its numbered steps' order, "A, then B", the action a condition governs,
// and the heading a numbered step is under.
//
// Both versions are read as clauses, and a clause is known in the other version by its words. A
// change is refused only where both sides of it are found: a clause that could be two others is
// neither, and what isn't found says nothing, since a check that refused good polishes would be
// worse than none. So it doesn't see bullets or plain sentences in another order, nor a step moved
// and reworded past matching. The PR's body says so.

import type { Node } from "commonmark";
import { isTableCell, parseGfm } from "./gfm.js";

/** A numbered step, and the step it's inside. `list` tells one numbered list from another. */
interface Step {
  list: number;
  parent: Step | null;
}

/** A sentence, or the part of one on either side of a "then" or of a condition's comma. */
interface Clause {
  text: string;
  /** In the order they're said. */
  words: Set<string>;
  sentence: number;
  step: Step | null;
  /** Every heading it's under, a subsection's first. */
  headings: string[];
  /** The C of "if C, X". */
  condition: boolean;
  /** The clause it says it comes after ("A, then B"). */
  after: number | null;
}

/** Words too common to tell clauses apart. A condition's own is here: "when" may become "if". */
const COMMON = new Set(
  (
    "a all also an and any are as at be been but by can could did do does each for from had has have here how i in into is it its just may might more of on or our out over own per so some such that the their them there these they this those to too up us use used uses using via was we were what where which while who will with would you your " +
    "after before finally first if instead next once then unless until when"
  ).split(" "),
);
/** What still puts a clause first where it's written last ("Run B. Do A first."), and last where it's written first ("To do B:" too). */
const PUTS_FIRST = /\b(?:first|before|beforehand|prior|earlier|previously|already|after|once|until|having)\b/gi;
const PUTS_LAST = /\b(?:last|lastly|finally|later|afterwards|after|before|once|until)\b|:$/gi;
/**
 * "If C, X", "if C: X", "if C then X": in the last, "then" states the condition, not an order. Only
 * where it's written first: "X if C" may be a question ("see if C"), so it's read as one clause.
 */
const CONDITION = /^ ?(?:if|when|once|unless)\b([^,:]*?)(?:,? then\b,?|[,:]) ?(\S.*)$/i;
const THEN = /(?:^ ?|[,;:]? (?:and )?)then\b,? ?/i;

/** A code span's mark (see `CODE`) or a word. No run of characters is read twice over: a word can be 64 KB long. */
const WORD = /\u0001(\d+)\u0002|[\p{L}\p{N}](?:[.'-]*[\p{L}\p{N}_%])*/gu;

// These keep the work linear in the page too.
/** A word in more clauses than this counts toward none of them. */
const MAX_HOLDERS = 8;
/** How many of the steps it's nested in a clause counts for, innermost first. */
const MAX_NESTING = 8;

/** A word without its ending, so `drains`, `drained` and `draining` are one; a number as written. */
const stem = (w: string) => (/\p{N}/u.test(w) ? w : w.replace(/(?:ing|ed|es|s|e)$/, "").replace(/(.)\1$/, "$1") || w);

/** A page's body as clauses, in order, and its headings. */
function read(body: string): { clauses: Clause[]; headings: Set<string> } {
  const clauses: Clause[] = [];
  const headings = new Set<string>();
  const lists = new Map<Node, number>();
  let step: Step | null = null;
  let open: { level: number; name: string }[] = [];
  let under: string[] = [];
  let sentence = 0;
  /** The clause just read, for a "then" to follow: none where it had no words to match. */
  let last: number | null = null;

  const add = (text: string, code: string[], condition: boolean, after: number | null): number | null => {
    const words = new Set<string>();
    for (const [word, i] of text.toLowerCase().replace(/\u2019/g, "'").matchAll(WORD)) {
      if (i) words.add(`\`${code[Number(i)]}`);
      else if (!COMMON.has(word)) words.add(stem(word));
    }
    if (!words.size) return null;
    return clauses.push({ text: withCode(text, code).trim(), words, sentence, step, headings: under, condition, after }) - 1;
  };

  const readText = (text: string, code: string[]) => {
    const start = clauses.length;
    for (const s of text.split(/(?<=[.!?;]) /)) {
      sentence++;
      const cond = CONDITION.exec(s);
      if (cond) add(cond[1]!, code, true, null);
      for (const part of cond ? [cond[2]!] : [s])
        part.split(THEN).forEach((clause, i, all) => {
          // "A. Then B.": after more than one clause, B may follow any of them.
          if (i === 1 && !all[0]!.trim() && clauses.length - start !== 1) last = null;
          if (i === 0 && !clause.trim()) return;
          last = add(clause, code, false, i > 0 ? last : null);
        });
    }
  };

  // Walked, not recursed: untrusted text can nest thousands of lists.
  const walker = parseGfm(body).walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const n = e.node;
    if (n.type === "item" && n.listType === "ordered") {
      if (!e.entering) step = step!.parent;
      else {
        if (!lists.has(n.parent!)) lists.set(n.parent!, lists.size);
        step = { list: lists.get(n.parent!)!, parent: step };
      }
    } else if (e.entering && n.type === "heading") {
      const { text, code } = inlineText(n);
      const name = withCode(text, code).trim();
      headings.add(name);
      open = [{ level: n.level!, name }, ...open.filter((h) => h.level < n.level!)];
      under = open.map((h) => h.name);
    } else if (e.entering && (n.type === "paragraph" || isTableCell(n))) {
      const { text, code } = inlineText(n);
      readText(text, code);
    }
  }
  return { clauses, headings };
}

/** Where a code span stood in `inlineText`'s text: code is one word, whatever is in it. */
const CODE = /\u0001(\d+)\u0002/g;
const withCode = (text: string, code: string[]) => text.replace(CODE, (_, i: string) => `\`${code[Number(i)]}\``);

/** A block's text as shown, on one line, its code spans set aside. */
function inlineText(block: Node): { text: string; code: string[] } {
  let text = "";
  const code: string[] = [];
  const walker = block.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (!e.entering) continue;
    // An entity can put the marks above in the text (`&#1;`).
    if (e.node.type === "text") text += (e.node.literal ?? "").replace(/[\u0001\u0002]/g, " ");
    else if (e.node.type === "code") text += `\u0001${code.push(e.node.literal ?? "") - 1}\u0002`;
    else if (e.node.type === "softbreak" || e.node.type === "linebreak") text += " ";
  }
  return { text: text.replace(/\s+/g, " "), code };
}

/**
 * Finds which of `known` holds a clause's words: half of them, or, for a clause said `nearly` the
 * same, three quarters of both's. A word counts for less the more hold it. It's null unless the best
 * is half as good again as the next, and, for half, no other has most of its own words there.
 */
function matcher(known: Set<string>[], nearly = false) {
  const holders = new Map<string, number[]>();
  known.forEach((words, i) => {
    for (const w of words) {
      const l = holders.get(w);
      if (l) l.push(i);
      else holders.set(w, [i]);
    }
  });
  return (words: Set<string>): number | null => {
    const shared = new Map<number, { count: number; score: number }>();
    for (const w of words) {
      const l = holders.get(w);
      if (!l || l.length > MAX_HOLDERS) continue;
      for (const i of l) {
        const s = shared.get(i) ?? { count: 0, score: 0 };
        shared.set(i, { count: s.count + 1, score: s.score + 1 / l.length });
      }
    }
    let best: number | null = null;
    let score = 0;
    let next = 0;
    for (const [i, s] of shared) {
      if (nearly ? s.count < 0.75 * Math.max(words.size, known[i]!.size) : s.count < 0.5 * words.size) continue;
      if (s.score > score) [best, score, next] = [i, s.score, score];
      else if (s.score > next) next = s.score;
    }
    // "Turn the alerts back on" holds most of "turn off the alerts", and of "turn them back on".
    if (!nearly) for (const [i, s] of shared) if (i !== best && s.count > 0.5 * known[i]!.size) return null;
    return score >= 1.5 * next ? best : null;
  };
}

/** The numbered steps a clause is in, innermost first. */
function stepsOf(c: Clause): Step[] {
  const out: Step[] = [];
  for (let s = c.step; s && out.length < MAX_NESTING; s = s.parent) out.push(s);
  return out;
}

const quote = (s: string) => `"${s.length > 60 ? `${s.slice(0, 57)}…` : s}"`;
/** Whether `clause` has gained one of `words` over `from`, the clause it's said for ("the first replica" had it). */
function gained(words: RegExp, clause: string, from: string): boolean {
  const had = new Set(from.toLowerCase().match(words));
  return (clause.toLowerCase().match(words) ?? []).some((w) => !had.has(w));
}

/** Every change of a stated order between two versions of a page's body, in words. */
export function orderChanges(before: string, after: string): string[] {
  const { clauses: was, headings } = read(before);
  const { clauses: now, headings: headingsNow } = read(after);
  const out: string[] = [];

  // Which part of the page before each clause comes from, loosely: a numbered step whole, since a
  // polish may split or join its sentences, or a clause outside any.
  const parts = new Map<Step | Clause, { words: Set<string>; from: Clause }>();
  /** Each step's words, with those of the steps inside it. */
  const stepWords = new Map<Step, Set<string>>();
  for (const c of was) {
    const part = parts.get(c.step ?? c);
    if (!part) parts.set(c.step ?? c, { words: new Set(c.words), from: c });
    else for (const w of c.words) part.words.add(w);
    for (const s of stepsOf(c)) {
      if (!stepWords.has(s)) stepWords.set(s, new Set());
      for (const w of c.words) stepWords.get(s)!.add(w);
    }
  }
  const sources = [...parts.values()];
  const findPart = matcher(sources.map((p) => p.words));
  /** Where each step went, in numbered steps: its first and last clause, and its words found there. */
  const went = new Map<Step, { first: number; last: number; words: Set<string> }>();
  now.forEach((c, i) => {
    const from = c.step && findPart(c.words);
    // By its first word too, mostly a verb: "back up the orders database" isn't "migrate the orders database".
    const [verb] = c.words;
    if (from === null || !sources[from]!.words.has(verb!)) return;
    for (const s of stepsOf(sources[from]!.from)) {
      const w = went.get(s) ?? { first: i, last: i, words: new Set() };
      for (const word of c.words) if (stepWords.get(s)!.has(word)) w.words.add(word);
      went.set(s, { ...w, last: i });
    }
  });
  /** Whether a step was found: most of its words. A word or two, or a command, could be said of another. */
  const found = (s: Step) => (went.get(s)?.words.size ?? 0) > 0.5 * stepWords.get(s)!.size;

  // Numbered steps that traded places: all of one now before all of one that came first. Only the
  // step whose start is now furthest down has to be compared, so each list is read once.
  const furthest = new Map<number, { first: number; text: string }>();
  const seen = new Set<Step>();
  for (const c of was)
    for (const s of stepsOf(c)) {
      if (seen.has(s)) continue;
      seen.add(s);
      if (!found(s)) continue;
      const w = went.get(s)!;
      const f = furthest.get(s.list);
      if (f && w.last < f.first && now[w.last]!.step !== now[f.first]!.step) out.push(`moved the step ${quote(c.text)} before ${quote(f.text)} (numbered steps keep their order)`);
      if (!f || w.first > f.first) furthest.set(s.list, { first: w.first, text: c.text });
    }

  // The rest is of clauses said nearly the same, and once.
  const findClause = matcher(was.map((c) => c.words), true);
  const source = now.map((c) => findClause(c.words));
  const places = was.map(() => [] as number[]);
  source.forEach((from, i) => from !== null && places[from]!.push(i));
  const placeOf = (i: number) => (places[i]!.length === 1 ? places[i]![0]! : null);
  /** What the condition at `i` governs: the clauses after it in its sentence. */
  const governedBy = (clauses: Clause[], i: number) => {
    const out: number[] = [];
    for (let j = i + 1; clauses[j]?.sentence === clauses[i]!.sentence; j++) out.push(j);
    return out;
  };
  was.forEach((c, i) => {
    const place = placeOf(i);
    if (place === null) return;

    // "A, then B", now B and then A.
    const first = c.after === null ? null : placeOf(c.after);
    if (first !== null && place < first && !gained(PUTS_LAST, now[place]!.text, c.text) && !gained(PUTS_FIRST, now[first]!.text, was[c.after!]!.text))
      out.push(`moved ${quote(c.text)} before ${quote(was[c.after!]!.text)} (the page says one, then the other)`);

    // "If C, X", now "if C, Y" and nothing of X under C (X may have been split in two).
    // One word says too little: "if it fails" could be any "if … fails".
    if (c.condition && c.words.size > 1 && now[place]!.condition) {
      const governed = governedBy(was, i);
      const words = new Set(governed.flatMap((g) => [...was[g]!.words]));
      const governs = governedBy(now, place);
      const kept = (n: number) => [...now[n]!.words].some((w) => words.has(w) && !(source[n] !== null && !governed.includes(source[n]!) && was[source[n]!]!.words.has(w)));
      const from = governed.find((g) => placeOf(g) !== null);
      const to = governs.find((n) => source[n] !== null);
      if (from !== undefined && to !== undefined && !governs.some(kept)) out.push(`made ${quote(c.text)} the condition for ${quote(now[to]!.text)}, not ${quote(was[from]!.text)}`);
    }
  });

  // A numbered step now under another heading, each of its clauses found and none left where it was.
  // Only headings both versions have, as for code (polish.ts): adding or rewording one is a polish.
  const ofStep = new Map<Step, number[]>();
  was.forEach((c, i) => {
    if (!c.step) return;
    if (!ofStep.has(c.step)) ofStep.set(c.step, []);
    ofStep.get(c.step)!.push(i);
  });
  for (const own of ofStep.values()) {
    const at = own.map(placeOf).map((p) => p !== null && now[p]!.headings);
    const { text, headings: over } = was[own[0]!]!;
    const left = over.find((h) => headingsNow.has(h) && at.every((under) => under && !under.includes(h)));
    const to = left !== undefined && (at[0] as string[]).find((h) => headings.has(h) && !over.includes(h));
    if (to) out.push(`moved the step ${quote(text)} from ${quote(left!)} to ${quote(to)}`);
  }
  return out;
}
