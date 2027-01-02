import { visiblePages, type Identity, RESTRICTED } from "./acl.js";
import { pageStatus } from "./gate.js";
import { GIT } from "./git.js";
import { addedIn } from "./history.js";
import { servedMirror } from "./mirror-view.js";
import { textFor } from "./page-text.js";
import { printable } from "./printable.js";
import type { Page, Repo } from "./repo.js";
import { wordsOf } from "./words.js";

// Pages that hold largely the same text (`docsworth duplicates`), for a person to say which one stays. It looks for
// copied text, not for one subject: nearly every page has another on its subject (`SearchIndex.similar`), and few a copy.
//
// It answers one reader: only pages they can see are compared, each by its text as they're shown it. So what's grouped, and
// every number, comes only of what they can read. What a run, FEW and HALF are was set on real docs, and judged
// by hand: before changing one, run it over a few hundred real pages again and read each group.

/** This many words running that two pages have is text they share. */
const RUN = 8;
/** A run on more pages than this is a template's or a notice's, not a copy's. */
const FEW = 3;
/** What of the shorter page's words the other has: at least this, by runs that few pages have. */
const HALF = 0.5;
/** Or this, by any run: whole copies count however many there are of them. */
const NEARLY_ALL = 0.9;
/** But a run on more pages than this is never read as copied: its pairs grow with the square. */
const MANY = 50;
/** Fewer words than this in common say nothing. */
const LEAST = 50;
/** Of the longest passage shared, how many characters are given. */
const QUOTED = 200;

/** Two texts with much of the shorter one in the longer, by their places in the list given. */
export interface Shared {
  shorter: number;
  longer: number;
  /** The words of each, and how many of them the other has. */
  words: [shorter: number, longer: number];
  shared: [shorter: number, longer: number];
  /** The longest passage of the shorter that the longer has too, as it's written there. */
  passage: string;
}

/** What a hidden page's name was made, in the text a reader is shown: one character that's in no word, `RESTRICTED`'s length of them. */
const HIDDEN = "\ufffc".repeat(RESTRICTED.length);

/** `text` with its comments and the addresses of its links made spaces, so each word stays where it is, and so does each hidden name. In time linear in its length. */
function blanked(text: string): string {
  const blank = (s: string) => s.replace(/[^\ufffc]/g, " ");
  const marked = text.replaceAll(RESTRICTED, HIDDEN);
  let out = "";
  let at = 0;
  for (let open = marked.indexOf("<!--"); open >= 0; open = marked.indexOf("<!--", open + 4)) {
    // One that starts a line, as a template's unused headings do: `<!--` in a line can be shown as code.
    if (open < at || !/(?:^|\n) {0,3}$/.test(marked.slice(Math.max(0, open - 4), open))) continue;
    const close = marked.indexOf("-->", open);
    if (close < 0) break;
    out += marked.slice(at, open) + blank(marked.slice(open, close + 3));
    at = close + 3;
  }
  return (out + marked.slice(at)).replace(/\]\((?:[^()[\]\s]|\([^()[\]\s]*\))*\)?/g, blank).replace(/^ {0,3}\[[^\]\n]*\]:[ \t]*\S*/gm, blank).replace(/https?:\/\/[^\s)>]+/g, blank);
}

/** A text's words, where each starts and ends in it, and a number for each run of them. */
interface Words {
  /** The text the words are read from, and quoted from: what isn't a word of both is in no quote. */
  shown: string;
  count: number;
  starts: Uint32Array;
  ends: Uint32Array;
  runs: Float64Array;
}

function read(text: string, ids: Map<string, number>): Words {
  const shown = blanked(text);
  const words = wordsOf(shown);
  const [starts, ends, word] = [new Uint32Array(words.length), new Uint32Array(words.length), new Uint32Array(words.length)];
  /** The first word after the last place a name is hidden: no run goes over one, so what stood there never makes two texts alike. */
  let piece = 0;
  const pieces = new Uint32Array(words.length);
  let at = 0;
  for (const [i, w] of words.entries()) {
    const from = at;
    starts[i] = at = shown.indexOf(w, at); // only what's between words is passed over
    if (shown.slice(from, at).includes(HIDDEN[0]!)) piece = i;
    pieces[i] = piece;
    ends[i] = at += w.length;
    const key = w.toLowerCase();
    let id = ids.get(key);
    if (id === undefined) ids.set(key, (id = ids.size + 1));
    word[i] = id;
  }
  const runs = new Float64Array(Math.max(0, words.length - RUN + 1));
  for (let i = 0; i < runs.length; i++) {
    if (pieces[i + RUN - 1]! > i) {
      runs[i] = Number.NaN;
      continue;
    }
    // Two hashes in the 53 bits a double holds whole: among five million runs, two alike by chance are 1 in 1,000.
    let [a, b] = [0, 0x9e3779b9];
    for (let j = i; j < i + RUN; j++) {
      a = Math.imul(a ^ word[j]!, 0x01000193) + 0x5bd1e995;
      b = Math.imul(b ^ (word[j]! + (b >>> 15)), 0x85ebca6b);
    }
    runs[i] = ((a ^ (a >>> 16)) >>> 0) * 0x200000 + ((b ^ (b >>> 13)) >>> 11);
  }
  return { shown, count: words.length, starts, ends, runs };
}

/** The pairs of `texts` where one holds much of the other, the surest first. Pure: it compares them, and knows nothing of pages. */
export function sharedText(texts: readonly string[]): Shared[] {
  const ids = new Map<string, number>();
  const pages = texts.map((text) => read(text, ids));
  // The runs on two texts or more: every text's, once each, sorted, so that a big folder's millions take no map of their own.
  const once = pages.map((p) => new Set(p.runs.filter((run) => !Number.isNaN(run))));
  const all = new Float64Array(once.reduce((n, runs) => n + runs.size, 0));
  let n = 0;
  for (const runs of once) for (const run of runs) all[n++] = run;
  all.sort();
  const on = new Map<number, number[]>();
  for (let i = 0; i < all.length; ) {
    let end = i + 1;
    while (all[end] === all[i]) end++;
    if (end - i > 1 && end - i <= MANY) on.set(all[i]!, []);
    i = end;
  }
  for (const [page, runs] of once.entries()) for (const run of runs) on.get(run)?.push(page);

  // The pairs that share a run. Of those that a dozen pages have, one in four is enough to find a whole copy by.
  const pairs = new Set<number>();
  for (const [run, list] of on) {
    if (list.length > 12 && run % 4) continue;
    for (const [i, a] of list.entries()) for (const b of list.slice(i + 1)) pairs.add(a * texts.length + b);
  }
  const out: (Shared & { share: number })[] = [];
  for (const pair of pairs) {
    const [a, b] = [Math.floor(pair / texts.length), pair % texts.length];
    const [shorter, longer] = pages[a]!.count <= pages[b]!.count ? [a, b] : [b, a];
    const [own, any] = [common(pages[shorter]!, longer, on, FEW), common(pages[shorter]!, longer, on, MANY)];
    const { count } = pages[shorter]!;
    if (own < Math.max(LEAST, HALF * count) && any < Math.max(LEAST, NEARLY_ALL * count)) continue;
    out.push({ shorter, longer, words: [count, pages[longer]!.count], shared: [any, common(pages[longer]!, shorter, on, MANY)], passage: longest(pages[shorter]!, pages[longer]!), share: any / count });
  }
  return out.sort((x, y) => y.share - x.share || y.shared[0] - x.shared[0] || x.shorter - y.shorter || x.longer - y.longer).map(({ share: _, ...s }) => s);
}

/** How many words of `page` are in a run that `other` has too and that at most `most` texts have. */
function common(page: Words, other: number, on: ReadonlyMap<number, readonly number[]>, most: number): number {
  let [words, to] = [0, 0];
  for (const [i, run] of page.runs.entries()) {
    const list = on.get(run);
    if (!list || list.length > most || !list.includes(other)) continue;
    words += i + RUN - Math.max(i, to);
    to = i + RUN;
  }
  return words;
}

/** The longest stretch of `page` that stands unbroken in `other`: two passages it has side by side can be apart there, or have words put between them. */
function longest(page: Words, other: Words): string {
  const places = new Map<number, number[]>();
  for (const [j, run] of other.runs.entries()) {
    if (Number.isNaN(run)) continue; // over a hidden name: a Map finds NaN by NaN
    const at = places.get(run) ?? [];
    // A run said over and over is looked for at its first places alone, or a page of one word would take the square of its length.
    if (at.length < 4) places.set(run, [...at, j]);
  }
  let before = new Map<number, number>();
  let [most, end] = [0, 0];
  for (const [i, run] of page.runs.entries()) {
    const here = new Map<number, number>();
    for (const j of places.get(run) ?? []) {
      const n = (before.get(j - 1) ?? 0) + 1;
      here.set(j, n);
      if (n > most) [most, end] = [n, i];
    }
    before = here;
  }
  return page.shown.slice(page.starts[end - most + 1]!, page.ends[end + RUN - 1]!);
}

// ---- The report ------------------------------------------------------------------------------------

export interface DuplicatePage {
  id: string;
  title: string;
  path: string;
  owner_team: string;
  status: Page["status"];
  /** The day it was verified; null for a draft, which nobody has. */
  verified: string | null;
  /** With `--as-of` a day gone by: when it was verified, after that day. It counts as not verified by then. */
  verified_since?: string;
  /** That day's review date, and whether it has passed. */
  due: string | null;
  overdue: boolean;
  citable: boolean;
  /** How many files it names in `sources`. */
  sources: number;
  /** The day of the commit that added it, moves followed; null where git doesn't say. */
  added: string | null;
}

export interface DuplicateGroup {
  pages: DuplicatePage[];
  /** The path of the page the history had first; null where it can't be told. */
  first: string | null;
  /** Why it can't. */
  first_why?: string;
  /** What each pair of them shares: how many of each one's words the other has, and the longest passage. */
  shared: { page: string; of: number; words: number; with: string; with_of: number; with_words: number; passage: string }[];
}

export interface DuplicateReport {
  /** How many pages were compared: those the reader can see that aren't deprecated. */
  compared: number;
  groups: DuplicateGroup[];
}

/** The pages of `repo` that hold largely the same text, as `who` may be told of them. It reads the pages and git, and changes nothing. */
export async function duplicates(repo: Repo, who: Identity, now: Date): Promise<DuplicateReport> {
  const pages = visiblePages(repo, who).filter((p) => p.status !== "deprecated");
  const mirror = repo.config.mirror.serve ? servedMirror(repo.root, repo.config.mirror.out_dir) : [];
  const shown = (p: Page, text: string) => textFor(repo, mirror, p.path, who, text);
  const answered = (a: Page, b: Page) => [[a, b] as const, [b, a] as const].some(([x, y]) => x.supersedes?.includes(y.id));
  const pairs = sharedText(pages.map((p) => shown(p, p.body))).filter((s) => !answered(pages[s.shorter]!, pages[s.longer]!));

  // A page and those it shares text with, and those they do, are one group, in the order of its surest pair.
  const group = new Map<number, number[]>();
  for (const { shorter, longer } of pairs) {
    const [a, b] = [group.get(shorter) ?? [shorter], group.get(longer) ?? [longer]];
    if (a === b) continue;
    a.push(...b);
    for (const i of a) group.set(i, a);
  }
  const groups = [...new Set(pairs.map((s) => group.get(s.shorter)!))];
  const added = groups.length ? await addedIn(GIT, repo.root, repo.config.knowledge_root, groups.flat().map((i) => pages[i]!.path)) : { why: "" };

  return {
    compared: pages.length,
    groups: groups.map((members) => {
      const theirs = members.map((i) => pages[i]!).sort((a, b) => a.path.localeCompare(b.path));
      return {
        pages: theirs.map((p) => {
          const s = pageStatus(p, repo, now);
          const verified = p.status === "canonical" && s.sla.state !== "unverified" ? p.last_verified.trim() : null;
          return {
            id: p.id,
            title: shown(p, p.title),
            path: p.path,
            owner_team: p.owner_team,
            status: p.status,
            verified,
            ...(p.verified_since ? { verified_since: p.last_verified.trim() } : {}),
            due: verified && s.sla.due,
            overdue: verified !== null && s.sla.state === "overdue",
            citable: s.citable,
            sources: p.sources?.length ?? 0,
            added: "why" in added ? null : (added.get(p.path)?.day ?? null),
          };
        }),
        ...firstOf(theirs, added),
        shared: pairs
          .filter((s) => members.includes(s.shorter))
          .map((s) => ({ page: pages[s.shorter]!.path, of: s.words[0], words: s.shared[0], with: pages[s.longer]!.path, with_of: s.words[1], with_words: s.shared[1], passage: quoted(s.passage) })),
      };
    }),
  };
}

/** `passage` on one line, cut at a word where it can be. */
function quoted(passage: string): string {
  const line = passage.replace(/\s+/g, " ").trim();
  if (line.length <= QUOTED) return line;
  // Where the last space is far back, the text is in a script that has few.
  const space = line.lastIndexOf(" ", QUOTED);
  return `${space > QUOTED - 40 ? line.slice(0, space) : line.slice(0, QUOTED).replace(/[\ud800-\udbff]$/, "")}\u2026`;
}

/** The page of `pages` that the history had first: by the order of its commits, never by their dates. */
function firstOf(pages: readonly Page[], added: Awaited<ReturnType<typeof addedIn>>): Pick<DuplicateGroup, "first" | "first_why"> {
  if ("why" in added) return { first: null, first_why: added.why };
  const known = pages.flatMap((p) => (added.has(p.path) ? [{ path: p.path, ...added.get(p.path)! }] : [])).sort((a, b) => b.back - a.back);
  if (!known.length) return { first: null, first_why: "none is committed yet" };
  return known[0]!.back === known[1]?.back ? { first: null, first_why: known.at(-1)!.back === known[0]!.back && known.length === pages.length ? "one commit added them" : "one commit added the oldest of them" } : { first: known[0]!.path };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const percent = (words: number, of: number) => `${Math.floor((100 * words) / of)}%`;

/** The report as text, escaped for a terminal. */
export function formatDuplicates({ compared, groups }: DuplicateReport): string {
  if (!groups.length) return `No two pages hold largely the same text (${plural(compared, "page")} compared).`;
  const lines = groups.flatMap((g, i) => {
    const wide = Math.max(...g.pages.map((p) => p.path.length));
    return [
      // Each page once, with the one that has most of it: a group of five has ten pairs. `--json` gives them all.
      ...g.shared
        .filter((s, at) => g.shared.findIndex((x) => x.page === s.page) === at)
        .map((s, at) => `${at ? "  " : `${i + 1}.`} ${percent(s.words, s.of)} of ${s.page} (${s.words} of its ${s.of} words) is on ${s.with} too, and is ${percent(s.with_words, s.with_of)} of it`),
      ...g.pages.map((p) => {
        const verified = p.verified ? `, verified ${p.verified}${p.overdue ? `, overdue since ${p.due}` : ""}` : p.verified_since ? `, verified since, on ${p.verified_since}` : p.status === "canonical" ? ", never verified" : "";
        const came = p.added ? `added ${p.added}${g.first === p.path ? ", first" : ""}` : g.first || g.pages.some((x) => x.added) ? "not committed yet" : "";
        return `   ${p.path.padEnd(wide)}  @${p.owner_team}  ${[`${p.status}${verified}`, p.sources ? `names ${plural(p.sources, "source file")}` : "", came].filter(Boolean).join("; ")}`;
      }),
      ...(g.first_why ? [`   Which came first can't be told: ${g.first_why}.`] : []),
      `   In both, as ${g.shared[0]!.page} has it: "${g.shared[0]!.passage}"`,
      "",
    ];
  });
  const pages = groups.reduce((n, g) => n + g.pages.length, 0);
  return [
    ...lines,
    `${plural(groups.length, "group")}, ${plural(pages, "page")} of ${compared} compared. To see how two differ: git diff --no-index --word-diff <one> <other>`,
    "Where one replaces the other, add the other's id to `supersedes` on the page that stays, and set `status: deprecated` on the other. Nothing was changed.",
  ]
    .map(printable)
    .join("\n");
}
