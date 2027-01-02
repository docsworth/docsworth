import { posix } from "node:path";
import { changes, onlyLineEndings } from "./affected.js";
import { parseDate } from "./duration.js";
import { UserError } from "./errors.js";
import { asText, type Candidate, candidatesIn, latin1, PAGE_READ_MAX, type TreeIndex } from "./freshness.js";
import { GIT, type GitRunner } from "./git.js";
import { type Checkout, inspectKept, NOT_A_CHECKOUT, readBlobs } from "./history.js";
import { originOf } from "./link-reader.js";
import { busyFiles, type Change, type Diff, isRecord, mentions, named as asNamed, treeAt } from "./naming.js";
import type { Page, Repo } from "./repo.js";
import { ofNamed } from "./since-words.js";
import { isAt } from "./source-rules.js";

// What changed under a page since it was verified: of the files of its own repository that it names, in `sources` or, by
// `affected`'s rule (naming.ts), in its text, those that aren't as they were on that day. It's for whoever is asked whether the page is still true. It
// says where to look and never that the page is right: what a page says can go wrong with none of the files it names changed.
//
// Offline, from the checkout's commits: what's changed on the disk and not committed isn't read. A source in another repository
// can't be compared here, and is only counted: sources.ts asks GitHub of each, by the commit the page names.

export interface FileSince {
  /** From the repository's top. */
  path: string;
  /** `added`: to a folder in its sources, and nothing done to it after. One the page names itself that came since is `changed`, once something was done to it. */
  change: "changed" | "moved" | "removed" | "added";
  /** It's a folder in its sources, told of whole: how many files in it changed. */
  files?: number;
  /** Where it is now, for one that `moved`. One that moved where its reader can't see is `removed`. */
  to?: string;
  /** It moved, and its text isn't what it was, whenever that was done. */
  edited?: true;
  /** How many commits touched it since, along the default branch: a merge is one. Not those that changed the page too; but all, up to the one that took it, of one that isn't there now. */
  commits: number;
  /** The last of them, which for one that isn't there now is the one that moved or removed it: its day (UTC) and id. */
  day: string;
  commit: string;
}

export interface SinceVerified {
  /** The day it was verified. */
  since: string;
  /** How many files it names, those in `files` among them. Those in `busy` aren't. */
  named: number;
  /** How many of those are folders, each counted as one: with nothing changed in it, or told of whole. Absent for none. */
  folders?: number;
  /** How many of its sources are in other repositories, which this can't compare: "none changed" says nothing of them. Absent for none. */
  elsewhere?: number;
  /** Those that changed, the last changed first. */
  files: FileSince[];
  /** Those it names that changed, and are always changing: that one did says nothing. */
  busy: string[];
  /** How many more changed only in commits that changed the page too, so whoever made them had both in front of them. */
  together: number;
  /** Why others may have changed too. Without it `files` is all of them, and only then does an empty one say that none did. */
  why?: string;
  /** The commits compared. Absent where none was read. */
  compared?: { base: string; head: string };
}

/** A page, and its text as whoever is told is shown it: a file named only in what they aren't shown is never told of. */
export interface AskedPage {
  page: Page;
  shown: string;
  /** Whether they aren't told of a file, by its path from the repository's top: one hidden from them is as one that isn't there. */
  hides?: (path: string) => boolean;
}

export interface Answer {
  /** Null where there's nothing to say. */
  said: SinceVerified | null;
  /** Every file it looked at, from the repository's top: those its reader may be told of that a path could mean, or that one could have moved to. The answer can rest on each. */
  seen: string[];
}

/**
 * What one look reads at most: commits back from the last; days that pages were verified on, each of which is a comparison; and files for a page. Where more
 * than those went from its folders, one that moved is found by its very text alone: edited too, it's one gone and one that came. And where more than those
 * differ, a line's end is what git takes for one, LF or CRLF, and not a CR by itself.
 */
export const SINCE_LIMITS = { commits: 50_000, days: 200, read: 100 };
/** In a folder with more files changed than these, they're counted. */
const FOLDER_FILES = 5;
/** How many comparisons are read at once. */
const AT_ONCE = 4;
/** Up to how many paths git is asked for by name: for more, reading every commit's is quicker. */
const PATHS = 40;
/** How many it's given at once, where it can't be asked for all. */
const PATHS_ASKED = 1000;
const READ_AT_ONCE = 200;

const WHY = {
  starts: "the history here starts after that day",
  far: "that day is further back than one look reads",
  many: "too many pages were verified on days of their own to look at in one go",
  order: "commits here aren't in the order of their dates",
  behind: "it was verified at a commit this clone doesn't have on its branch",
  git: "git couldn't read the files as they were then",
};

/** What's said of each of `asked`, in order: nothing for a page that was never verified, or that names no file here. The text of one about one time names none. */
export async function sinceVerified(git: GitRunner, repo: Repo, asked: readonly AskedPage[], within: Partial<typeof SINCE_LIMITS> = {}): Promise<Answer[]> {
  const limits = { ...SINCE_LIMITS, ...within };
  const out = asked.map((): Answer => ({ said: null, seen: [] }));
  // Nothing is asked of git for a page that names nothing.
  const open = asked.flatMap(({ page, shown, hides }, i): Open[] => {
    if (page.status !== "canonical" || !parseDate(page.last_verified)) return [];
    const paths = isRecord(asNamed(page)) ? [] : candidatesIn(shown, true);
    return paths.length || page.sources?.length ? [{ i, page, paths, hides }] : [];
  });
  if (!open.length) return out;
  const at = await inspectKept(git, repo.root, { shallowToo: true });
  if ("why" in at && at.why === NOT_A_CHECKOUT) return out;
  const slug = (repo.config.github.repo ?? (open.some(({ page }) => page.sources?.length) ? originOf(repo.root)()?.repo : undefined))?.toLowerCase();
  const isOurs = (s: { repo: string }) => s.repo.toLowerCase() === slug;
  const elsewhere = (page: Page) => (page.sources ?? []).filter((s) => !isOurs(s)).length;
  const untold = (pages: readonly Open[], why: string) => {
    for (const { i, page } of pages) out[i]!.said = { since: page.last_verified, named: 0, files: [], busy: [], together: 0, ...(elsewhere(page) && { elsewhere: elsewhere(page) }), why };
    return out;
  };
  if ("why" in at) return untold(open, at.why);
  try {
    const key = `${at.top}\0${at.head}\0${limits.commits}`;
    const look = await kept(LOOKS, key, 3, () => lookAt(git, at, limits.commits));
    if (look.shallow) LOOKS.delete(key); // it can be given the rest of its history, with the same last commit
    const { chain, now } = look;
    const prefix = latin1(at.prefix);
    /** The pages by the commit each is compared with: its place in the chain. */
    const from = new Map<number, Open[]>();
    for (const one of open) {
      if (!one.paths.length && !one.page.sources?.some(isOurs)) continue; // all it names is another repository's
      const { base, why } = baseOf(one.page, look);
      if (base === null) untold([one], why!);
      else from.set(base, [...(from.get(base) ?? []), { ...one, why }]);
    }
    const bases = [...from].sort(([a], [b]) => a - b);
    for (const [, pages] of bases.splice(limits.days)) untold(pages, WHY.many);

    const found: Found[] = [];
    const compareAll = async ([base, pages]: [number, Open[]]) => {
      const compared = await kept(THEN, `${at.top}\0${at.head}\0${chain[base]!.sha}`, 8, () => compare(at, chain[base]!.sha, now));
      const its: Found[] = [];
      for (const { hides: isHidden, ...one } of pages) {
        const hidden = new Map<string, boolean>();
        const hides = (path: string) => {
          if (!isHidden) return false; // someone with the checkout: nothing is, and nothing's kept of it
          if (!hidden.has(path)) hidden.set(path, isHidden(asText(path)));
          return hidden.get(path)!;
        };
        const own = (one.page.sources ?? []).filter(isOurs).map((s) => latin1(s.path)).filter((path) => !hides(path));
        // That nothing in a folder changed is said of every file there: each is one that was looked at.
        if (isHidden) for (const tree of [now, compared.then]) await filesIn(tree, own.filter((path) => tree.dirs.has(path)), hides);
        // A folder of its sources, with what changed in it. A file put where one was is new, and what the page named is the folder, as `affected` has it.
        const isFolder = (path: string) => (holds(now, path, hides) || holds(compared.then, path, hides)) && (compared.diff.get(path)?.change ?? "added") === "added";
        const folders = new Map(own.filter(isFolder).map((path) => [path, [...compared.diff.keys()].filter((file) => file !== path && isAt(path, file) && !hides(file))]));
        const naming = (diff: Pick<Diff, "get">) => {
          const { named, changed } = mentions(one.paths, prefix + latin1(one.page.path), diff, { now, then: compared.then }, hides);
          for (const path of own) {
            if (folders.has(path)) continue;
            if (diff.get(path)) changed.add(path);
            else if (now.files.has(path)) named.add(path);
          }
          return { named, changed };
        };
        // Where each that isn't there now went, of the places its reader may be told of; then again, knowing that.
        const first = naming(compared.diff);
        const inFolders = new Set([...folders.values()].flat().filter((path) => compared.gone.has(path)));
        const moves = new Map<string, string>();
        /** By where each is now, those that moved and have another text there: what it is against what it was at its old name. */
        const edits: Diff = new Map();
        const whereTo = finder(at, compared, hides);
        for (const path of new Set([...first.changed, ...inFolders])) {
          const was = compared.gone.get(path);
          const to = was && (await whereTo({ path, blob: was }, first.changed.has(path) || inFolders.size <= limits.read));
          if (!to) continue;
          moves.set(path, to.path);
          if (to.blob !== was) edits.set(to.path, { change: "changed", blobs: [was, to.blob] });
        }
        for (const path of await onlyLineEndings(at, edits, new Set(edits.keys()))) edits.delete(path);
        // The text's words may find it where it is: then it's one that changed there, by the rule for one that stayed.
        const diff = { get: (path: string): Change | undefined => (moves.has(path) ? { change: "moved", to: moves.get(path)! } : (edits.get(path) ?? compared.diff.get(path))) };
        const { named, changed } = moves.size ? naming(diff) : first;
        its.push({ ...one, base, hidden, diff, moves, edits: new Set(edits.keys()), own: new Set(own), named, changed, folders, there: new Set([...folders.keys()].filter((path) => holds(now, path, hides))), elsewhere: elsewhere(one.page) });
      }
      // Asked once for them all, too.
      const same = await endingsAlone(git, at, chain[base]!.sha, compared.diff, its, limits.read);
      for (const [n, f] of its.entries()) {
        for (const path of f.changed) if (same[n]!(path)) f.changed.delete(path), f.named.add(path);
        for (const [folder, files] of f.folders) f.folders.set(folder, files.filter((path) => !same[n]!(path)));
      }
      found.push(...its);
    };
    for (let n = 0; n < bases.length; n += AT_ONCE) await Promise.all(bases.slice(n, n + AT_ONCE).map(compareAll));

    // Every file's commits by one walk, as far back as the first of those days: a process for each page is most of the time a list takes.
    const changing = (f: Found) => [...f.changed, ...[...f.folders.values()].flat()];
    const oldest = found.reduce((most, f) => (changing(f).length ? Math.max(most, f.base) : most), 0);
    const touched = await touches(git, at, look, oldest, new Set(found.flatMap((f) => (changing(f).length ? [prefix + latin1(f.page.path), ...changing(f), ...[...f.moves].flat()] : []))));
    for (const f of found) {
      const said = tell(f, look, touched, prefix + latin1(f.page.path));
      out[f.i] = { said, seen: [...f.hidden].flatMap(([path, hidden]) => (hidden ? [] : [asText(path)])) };
    }
    return out;
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    return untold(open, WHY.git);
  }
}

/** What's said of one page's files, from what `found` has of them and the commits that touched each; null where it names none here. */
function tell({ page, why, base, diff, moves, edits, named, changed, own, folders, there, elsewhere }: Found, { chain, busy }: Look, touched: ReadonlyMap<string, Touched>, itself: string): SinceVerified | null {
  const withPage = new Set(touched.get(itself)?.all);
  const inFolders = new Set([...folders.values()].flat());
  let unread = why;
  /** The commits that touched what was at `path` then, or, `since` it came, what's there now: not what was there in between. The last first. */
  const commitsOf = (path: string, since: boolean) => {
    const { all = [], came = base } = touched.get(path) ?? {};
    return all.filter((n) => n < base && (!since || n <= came));
  };
  const isApart = (n: number) => !withPage.has(n);
  const arrived = new Set(moves.values());
  const isNew = (path: string) => arrived.has(path) || diff.get(path)!.change === "added";
  /** Those that touched the file that's at `path`, or was, wherever it is now. */
  const everyCommitOf = (path: string) => [...commitsOf(path, isNew(path)), ...(moves.has(path) ? commitsOf(moves.get(path)!, true) : [])];
  /** What to tell of the file that's at `path`, or was; `together` where it changed only along with the page; null where that can't be told, or it only came. */
  const look = (path: string): Told | "together" | null => {
    const change = diff.get(path)!;
    const its = commitsOf(path, isNew(path));
    if (!its.length) {
      unread = WHY.git; // its name isn't text, say: it changed, and that's all there is to go by
      return null;
    }
    if (change.change === "moved" || change.change === "removed") {
      // One the page names by itself is told of whoever took it, since the page still does. One that's only in a folder is, where anything was done to it apart
      // from the page, there or where it is now. Either way by the commit that took it from there, of all that touched it there.
      if (!changed.has(path) && !everyCommitOf(path).some(isApart)) return "together";
      if (change.change !== "moved") return { change: "removed", places: its };
      // Its day is the day it moved. That its text isn't what it was is said too, or it'd read as the same file elsewhere.
      return { change: "moved", to: asText(change.to), ...(edits.has(change.to) && { edited: true }), places: its };
    }
    // What counts of one the page named before it came is what was done to it after. In a folder, that it came does.
    const counting = change.change === "added" && !inFolders.has(path) ? its.slice(0, -1) : its;
    if (!counting.length) return null;
    const apart = counting.filter(isApart);
    // Added, where that's all that was done to it: its day is then the day it came.
    return apart.length ? { change: change.change === "added" && its.length === 1 ? "added" : "changed", places: apart } : "together";
  };
  // One that came to a folder from where the text named it, too, though its words now find it there.
  const came = [...moves].flatMap(([path, to]) => (inFolders.has(to) ? [path] : []));
  const told = new Map([...new Set([...changed, ...inFolders, ...came])].map((path) => [path, look(path)] as const));

  // A file is told of once, and one that moved where it was: whatever names the place it's at, names it.
  const was = new Map([...moves].filter(([path]) => told.get(path)).map(([path, to]) => [to, path]));
  const file = (path: string) => was.get(path) ?? path;
  // One it only mentions, that's there and always changing, is named apart. One in its sources, now or before it moved, is there to be told of.
  const always = [...changed].filter((path) => busy.has(path) && told.get(path) && file(path) === path && !moves.has(path) && diff.get(path)!.change !== "removed" && !own.has(path) && !inFolders.has(path));
  /** What it names, each once: a file, and a folder that's told of whole or didn't change. */
  const names = new Set([...named, ...changed].filter((path) => !always.includes(path)).map(file));
  const byText = new Set(names);
  const inside = [...folders].map(([folder, files]) => {
    const its = new Set(files.map(file).filter((path) => told.get(path)));
    return { folder, files, its, home: new Set(files.filter((path) => its.has(path))) };
  });
  const whole = new Set<string>();
  /** The files a folder tells of: those that were in it, or came from nowhere the page names; and one that came from where it isn't told of by itself. */
  const left = ({ its, home }: (typeof inside)[number]) => [...its].filter((path) => home.has(path) || !(byText.has(path) || inside.some((from) => from.home.has(path) && !whole.has(from.folder))));
  const rowsOf = (paths: string[]) => paths.filter((path) => isRow(told.get(path)));
  // One with more than it lists is told of whole, and then what went from it to another folder is that one's to tell of, which may be too many for it.
  for (let more = true; more; ) {
    const full = inside.filter((one) => !whole.has(one.folder) && rowsOf(left(one)).length > FOLDER_FILES);
    for (const { folder } of full) whole.add(folder);
    more = full.length > 0;
  }
  for (const one of inside) if (!whole.has(one.folder) && rowsOf(left(one)).length) for (const path of left(one)) names.add(path);
  const rows = new Map([...names].flatMap((path) => (isRow(told.get(path)) ? [[path, told.get(path) as Told] as const] : [])));
  let together = [...names].filter((path) => told.get(path) === "together").length;
  let asOne = 0;
  for (const one of inside) {
    const its = left(one);
    if (one.its.size && its.every((path) => names.has(path))) continue; // a file at a time, here or by what else names it
    asOne++;
    names.add(one.folder);
    // One that isn't there now is told of whoever took it, with all its files, since the page still names it.
    const isThere = there.has(one.folder);
    const changes = isThere ? rowsOf(its).length : its.length;
    if (changes) {
      // By every commit that touched what changed in it, where that was and where it is, but the page's own, unless there's no other. One that isn't there goes by
      // the rule for a file that isn't: all that touched them where they were, of which the last took them.
      const all = [...new Set(isThere ? one.files.map(file).flatMap(everyCommitOf) : one.files.flatMap((path) => commitsOf(path, false)))].sort((a, b) => a - b);
      const apart = isThere ? all.filter(isApart) : [];
      rows.set(one.folder, { change: isThere ? "changed" : "removed", files: changes, places: apart.length ? apart : all });
    } else if (its.length) together++;
  }
  if (!names.size && !always.length) return null; // what it names is another repository's
  const files = [...rows].map(([path, { places, ...what }]): FileSince => ({ path: asText(path), ...what, commits: places.length, day: dayOf(chain[places[0]!]!.at), commit: chain[places[0]!]!.sha }));
  return {
    since: page.last_verified,
    named: names.size,
    ...(asOne && { folders: asOne }),
    files: files.sort((a, b) => b.day.localeCompare(a.day) || a.path.localeCompare(b.path)),
    busy: always.map(asText).sort(),
    together,
    ...(elsewhere && { elsewhere }),
    ...(unread && { why: unread }),
    compared: { base: chain[base]!.sha, head: chain[0]!.sha },
  };
}

/** What's told of one file, or of a folder whole, and the commits it's told by, by their places in the chain, the last first. */
type Told = Pick<FileSince, "change" | "to" | "edited" | "files"> & { places: number[] };
const isRow = (told: Told | "together" | null | undefined): told is Told => typeof told === "object" && told !== null;

/**
 * Where GitHub shows, under `repo`, a repository's address, what happened to a file: its one commit, or the last of a file that isn't there now, else its commits since that
 * day. For one that moved and has another text now, those where it is.
 */
export function changeUrl(repo: string, f: FileSince, { head }: NonNullable<SinceVerified["compared"]>, since: string): string {
  if (!f.edited && (f.commits === 1 || f.change === "moved" || f.change === "removed")) return `${repo}/commit/${f.commit}`;
  return `${repo}/commits/${head}/${(f.edited ? f.to! : f.path).split("/").map(encodeURIComponent).join("/")}?since=${since}`;
}

/** Files named in one line of a terminal's. */
const SHOWN = 3;
const later = (f: FileSince) => (f.edited ? ", and its text changed" : "");
const happened = (f: FileSince) => `${f.files ? `${f.files} ${f.files === 1 ? "file" : "files"}, ` : ""}${f.change === "moved" ? `moved to ${f.to} ` : f.change === "changed" ? "" : `${f.change} `}${f.day}`;

/** What `docsworth stale` says of an overdue page's files, after when it was due: nothing where none is known to have changed. */
export function sinceText({ files, ...of }: SinceVerified): string {
  if (!files.length) return "";
  const more = files.length - SHOWN;
  return `${ofNamed(files.length, of)} changed since: ${files.slice(0, SHOWN).map((f) => `${f.path} (${happened(f)}${later(f)})`).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** What `docsworth verify` says, under its count, of the files that changed under the pages it verified until then. It verifies them all the same: that's for their owner to judge. */
export function sinceLines(found: ReadonlyMap<string, SinceVerified>): string[] {
  const pages = [...found].filter(([, s]) => s.files.length);
  if (!pages.length) return [];
  return [
    `${pages.length === 1 ? "1 page names" : `${pages.length} pages name`} files that changed since ${pages.length === 1 ? "it was" : "they were"} last verified. Check what ${pages.length === 1 ? "it says" : "they say"} of them:`,
    ...pages.flatMap(([page, { files, since }]) => files.map((f) => `  ${page}, verified ${since}: ${f.path}, ${f.change === "changed" && !f.files ? `changed ${f.day}` : happened(f)} (${f.commit.slice(0, 7)})${later(f)}`)),
  ];
}

/** What's said on the terminal's error stream of the pages it couldn't be told of, by reason. */
export function sinceUntold(found: ReadonlyMap<string, SinceVerified>): string[] {
  const by = new Map<string, number>();
  for (const { why } of found.values()) if (why) by.set(why, (by.get(why) ?? 0) + 1);
  return [...by].map(([why, n]) => `couldn't tell of ${n === 1 ? "1 page" : `${n} pages`} whether every file ${n === 1 ? "it names" : "they name"} is as it was when last verified: ${why}`);
}

/** A page something may be said of, by its place in what was asked. `why`: the history doesn't go back to the day it was verified. */
interface Open {
  i: number;
  page: Page;
  /** What its text, as it's shown, has that could be a file's path. */
  paths: Candidate[];
  hides?: (path: string) => boolean;
  why?: string;
}
/** What it names, compared: its paths in latin1, as git's names are. */
interface Found extends Omit<Open, "hides"> {
  base: number;
  /** Whether each file that was looked at is hidden from its reader: `hides`, kept. */
  hidden: ReadonlyMap<string, boolean>;
  /** What happened to a file, moves too. */
  diff: { get: (path: string) => Change | undefined };
  /** Where each file that went is now. */
  moves: ReadonlyMap<string, string>;
  /** Of the places they're at, those where the text isn't what it was: more than its line endings. */
  edits: ReadonlySet<string>;
  /** The paths in its sources, in this repository. */
  own: ReadonlySet<string>;
  named: Set<string>;
  changed: Set<string>;
  /** The folders in its sources, each with the files in it that changed. */
  folders: Map<string, string[]>;
  /** Those of them that are there now. */
  there: ReadonlySet<string>;
  elsewhere: number;
}

/** A commit of the default branch, and when it was made there, in seconds. */
interface Step {
  sha: string;
  at: number;
}
const dayOf = (at: number) => new Date(at * 1000).toISOString().slice(0, 10);

interface Look {
  /** The default branch's commits, the last first: a merge is one. */
  chain: Step[];
  /** Whether the chain ends at the repository's first. */
  whole: boolean;
  shallow: boolean;
  /** From each place in it on, the latest that any commit was made. */
  latest: readonly number[];
  /** Each commit's place in it. */
  place: ReadonlyMap<string, number>;
  now: TreeIndex;
  busy: ReadonlySet<string>;
}

/** Which commit `page` was verified at: a record's, else the last there was as its day ended. Null, or with `why`, where the history doesn't say. */
function baseOf(page: Page, { chain, latest, whole, place }: Look): { base: number | null; why?: string } {
  if (page.verification) {
    const base = place.get(page.verification.commit);
    return base === undefined ? { base: null, why: WHY.behind } : { base };
  }
  const end = parseDate(page.last_verified)!.getTime() / 1000 + 86_400;
  const base = asOf(chain, end);
  // What changed since the oldest commit there is has changed since that day too. There may be more.
  if (base === null) return { base: chain.length - 1, why: whole ? WHY.starts : WHY.far };
  // One made after it further down: brought in late, and what's under it too, or a clock that was wrong. Which can't be told.
  return (latest[base + OUT_OF_ORDER + 1] ?? 0) >= end ? { base, why: WHY.order } : { base };
}

/**
 * How many commits past the first of that day or before are looked at for one made after it. A branch merged by moving the default
 * branch onto it brings its commits with the days they were written on, so a later one can be under an earlier.
 */
const OUT_OF_ORDER = 50;

/** The place in `chain` of the last commit there was at `end`, as a day ended in UTC; null where it goes no further back. */
function asOf(chain: readonly Step[], end: number): number | null {
  let base: number | null = null;
  for (const [n, { at }] of chain.entries()) {
    if (at >= end) base = null;
    else base ??= n;
    if (base !== null && n - base >= OUT_OF_ORDER) break;
  }
  return base;
}

/** The last few looks at a checkout, by its HEAD, and the last few comparisons: a page is asked about on every view. */
const LOOKS = new Map<string, Promise<Look>>();
const THEN = new Map<string, Promise<Compared>>();

/** What `map` has by `key`, else what `make` gives. The `most` last asked for are kept, but none that failed. */
function kept<T>(map: Map<string, Promise<T>>, key: string, most: number, make: () => Promise<T>): Promise<T> {
  let value = map.get(key);
  map.delete(key);
  if (!value) (value = make()).catch(() => map.delete(key));
  map.set(key, value);
  while (map.size > most) map.delete(map.keys().next().value!);
  return value;
}

async function lookAt(git: GitRunner, at: Checkout, most: number): Promise<Look> {
  const read = async (...args: string[]) => {
    const r = await git.run(at.top, args);
    if (r.status !== 0) throw new UserError(WHY.git);
    return r.stdout.toString("latin1").trim();
  };
  const [log, shallow, now, busy] = await Promise.all([
    read("log", "--first-parent", "--format=%H %ct", `-n${most}`, at.head),
    read("rev-parse", "--is-shallow-repository"),
    treeAt(at, at.head),
    busyFiles(at, at.head),
  ]);
  const chain = log.split("\n").map((line): Step => {
    const [sha, seconds] = line.split(" ");
    return { sha: sha!, at: Number(seconds) };
  });
  const latest = chain.map(({ at }) => at);
  for (let n = latest.length - 2; n >= 0; n--) latest[n] = Math.max(latest[n]!, latest[n + 1]!);
  return { chain, latest, whole: chain.length < most && shallow === "false", shallow: shallow !== "false", place: new Map(chain.map(({ sha }, n) => [sha, n])), now, busy };
}

/** What changed since a commit, no move among it, the files there were, and the text (by its id) of each file that went and each that came. */
interface Compared {
  diff: Diff;
  then: TreeIndex;
  gone: ReadonlyMap<string, string>;
  went: Texts;
  came: Texts;
}
/** Files by their text, and by their name. */
interface Texts {
  text: Map<string, Text[]>;
  name: Map<string, Text[]>;
}
interface Text {
  path: string;
  blob: string;
}

async function compare(at: Checkout, base: string, now: TreeIndex): Promise<Compared> {
  const [went, came] = [1, 2].map((): Texts => ({ text: new Map(), name: new Map() })) as [Texts, Texts];
  const gone = new Map<string, string>();
  if (base === at.head) return { diff: new Map(), then: now, gone, went, came };
  const [{ diff, files }, then] = await Promise.all([changes(at, base, false), treeAt(at, base)]);
  for (const { was, is } of files) {
    if (Boolean(was) === Boolean(is)) continue;
    const [file, by] = was ? [was, went] : [is!, came];
    if (was) gone.set(was.path, was.blob);
    for (const [map, key] of [[by.text, file.blob], [by.name, posix.basename(file.path)]] as const) {
      const its = map.get(key);
      if (its) its.push(file);
      else map.set(key, [file]);
    }
  }
  return { diff, then, gone, went, came };
}

/** No attributes, as a tree: `-diff` in a repository's `.gitattributes`, which many give a lockfile, would have git not compare the file. (Before 2.41 git doesn't know to, and that file counts as changed.) */
const NO_ATTRIBUTES = { 40: "4b825dc642cb6eb9a060e54bf8d69288fbee4904", 64: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321" };

/** Whether `folder` is in `tree` for someone: with a file in it that they may be told of. One with none is as one that isn't there. */
function holds(tree: TreeIndex, folder: string, hides: (path: string) => boolean): boolean {
  if (!tree.dirs.has(folder)) return false;
  for (const file of tree.files) if (file.startsWith(`${folder}/`) && !hides(file)) return true;
  return false;
}

/** How many files are looked at before other requests to the server have their turn. */
const IN_A_TURN = 500;

/** Asks `look` of every file of `tree` in one of `folders`. */
async function filesIn(tree: TreeIndex, folders: readonly string[], look: (path: string) => unknown): Promise<void> {
  if (!folders.length) return;
  let n = 0;
  for (const file of tree.files) {
    if (!folders.some((folder) => file.startsWith(`${folder}/`))) continue;
    look(file);
    if (++n % IN_A_TURN === 0) await new Promise((next) => setImmediate(next));
  }
}

/**
 * For each of `pages`, whether a file it names changed since `base` in its line endings alone. git compares them all, and gives how many lines differ but for
 * their ends: so none is too large, or too many, to be told. It leaves out one where none do, or says 0 where its mode changed too, or from an older git.
 * A CR by itself, as a line's end, is no such thing to git: of a page with at most `most` files that differ, those are read.
 */
async function endingsAlone(git: GitRunner, at: Checkout, base: string, diff: Diff, pages: readonly Pick<Found, "changed" | "folders">[], most: number): Promise<((path: string) => boolean)[]> {
  // One whose name isn't text can't be asked about by it, though it's compared in a folder.
  const asked = (path: string) => latin1(asText(path)) === path;
  const isAsked = (path: string) => Boolean(diff.get(path)?.blobs) && asked(path);
  const files = pages.map((f) => [...new Set([...f.changed, ...[...f.folders.values()].flat()])].filter(isAsked));
  const ask = [...new Set(pages.flatMap((f) => [...[...f.changed].filter(isAsked), ...[...f.folders].flatMap(([folder, its]) => (its.length && asked(folder) ? [folder] : []))]))].map(asText);
  /** Those that differ, and whether as text. */
  const differs = new Map<string, boolean>();
  for (let n = 0; n < ask.length; n += PATHS_ASKED) {
    const env = { GIT_ATTR_SOURCE: NO_ATTRIBUTES[at.head.length as 40 | 64] };
    const r = await git.run(at.top, ["diff-tree", "-r", "-z", "--numstat", "--no-renames", "--diff-filter=MT", "--ignore-cr-at-eol", "--no-ext-diff", "--no-textconv", base, at.head, "--", ...ask.slice(n, n + PATHS_ASKED)], { env });
    if (r.status !== 0) throw new UserError(WHY.git);
    // `<added> <removed> <path>` by tabs, each ended by a NUL; `-` for one that isn't text.
    for (const line of r.stdout.toString("latin1").split("\0")) {
      const m = /^(\S+)\t(\S+)\t([\s\S]+)$/.exec(line);
      if (m && (m[1] !== "0" || m[2] !== "0")) differs.set(m[3]!, m[1] !== "-");
    }
  }
  const left = files.map((its) => its.filter((path) => differs.get(path))).map((its) => (its.length <= most ? its : []));
  const read = [...new Set(left.flat())];
  const same = new Set<string>();
  // Some at a time: each is read whole, on both sides.
  for (let n = 0; n < read.length; n += READ_AT_ONCE) for (const path of await onlyLineEndings(at, diff, new Set(read.slice(n, n + READ_AT_ONCE)))) same.add(path);
  return left.map((its) => {
    const own = new Set(its.filter((path) => same.has(path)));
    return (path) => isAsked(path) && (!differs.has(path) || own.has(path));
  });
}

/** Where more files of one name went, or came, than these, which is which isn't asked. */
const ALIKE = 20;

/**
 * Where each file that went is now, of those that came since. First every one whose very text is there, where the path ends most like its own before another; then, of what's left
 * on both sides, one that shares its name and at least half of its lines with one that came, and with no other, nor that one with another that went. What's
 * unclear is one gone and one that came. It looks only among the files its reader may be told of, on both sides. So for them one moved out of sight is a file
 * removed, and nothing done to it there changes what they're told; git's own search for moves takes the best match wherever it is. Without `read`, by its very
 * text alone, which asks git nothing.
 */
function finder(at: Checkout, { went, came }: Compared, hides: (path: string) => boolean): (was: Text, read: boolean) => Promise<Text | null> {
  const seen = (files: readonly Text[] = []) => files.filter((f) => !hides(f.path));
  /** By its path, where each file with this text went; and the places so taken. */
  const byText = remember((blob: string) => {
    const [was, is] = [seen(went.text.get(blob)), seen(came.text.get(blob))];
    const to = new Map<string, Text>();
    const left = new Set(is);
    // First by its name and as much of what's before it as they share, the most first; then by its text alone.
    const deepest = Math.max(0, ...[...was, ...is].map((f) => f.path.split("/").length));
    for (let depth = deepest; depth >= 0 && left.size; depth--) {
      const end = (f: Text) => (depth ? f.path.split("/").slice(-depth).join("/") : "");
      const places = new Map<string, Text[]>();
      for (const f of left) {
        const its = places.get(end(f));
        if (its) its.push(f);
        else places.set(end(f), [f]);
      }
      for (const f of was) {
        const there = to.has(f.path) ? undefined : places.get(end(f))?.shift();
        if (there) to.set(f.path, there), left.delete(there);
      }
    }
    return { to, taken: new Set([...to.values()].map((f) => f.path)) };
  });
  /** By its path, where each that's left with this name went. */
  const byName = remember(async (name: string) => {
    const was = seen(went.name.get(name)).filter((f) => !byText(f.blob).to.has(f.path));
    const is = seen(came.name.get(name)).filter((f) => !byText(f.blob).taken.has(f.path));
    const to = new Map<string, Text>();
    if (!was.length || !is.length || Math.max(was.length, is.length) > ALIKE) return to;
    const texts = await readBlobs(GIT, at.top, [...was, ...is].map((f) => f.blob), PAGE_READ_MAX);
    const lines = remember((blob: string) => (texts.get(blob) ?? "").split(/\r\n?|\n/).filter((line) => line.trim()));
    const alike = was.flatMap((f) => is.filter((g) => share(lines(f.blob), lines(g.blob)) >= 0.5).map((g) => [f, g] as const));
    for (const [f, g] of alike) if (alike.filter(([a, b]) => a === f || b === g).length === 1) to.set(f.path, g);
    return to;
  });
  return async (was, read) => byText(was.blob).to.get(was.path) ?? (read ? (await byName(posix.basename(was.path))).get(was.path) : null) ?? null;
}

/** How much of the longer of two files' lines both have. */
function share(a: readonly string[], b: readonly string[]): number {
  const left = new Map<string, number>();
  for (const line of a) left.set(line, (left.get(line) ?? 0) + 1);
  const both = b.filter((line) => left.get(line) && left.set(line, left.get(line)! - 1)).length;
  return both / Math.max(a.length, b.length, 1);
}

/** `make`, asked once for each of what it's given. */
function remember<T>(make: (of: string) => T): (of: string) => T {
  const known = new Map<string, T>();
  return (of) => {
    if (!known.has(of)) known.set(of, make(of));
    return known.get(of)!;
  };
}

/** The commits that touched a path, by their places in the chain, the last first; and the last where a file came to be there, if one did. */
interface Touched {
  all: number[];
  came?: number;
}

/** For each of `paths`, the commits that touched it, down to `oldest`. */
async function touches(git: GitRunner, at: Checkout, { chain, place }: Look, oldest: number, paths: ReadonlySet<string>): Promise<Map<string, Touched>> {
  const out = new Map<string, Touched>();
  if (!paths.size) return out;
  const some = paths.size > PATHS ? [] : ["--", ...[...paths].map(asText)];
  const r = await git.run(at.top, ["log", "-z", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--name-status", "--format=%x01%H", `${chain[oldest]!.sha}..${at.head}`, ...some]);
  if (r.status !== 0) throw new UserError(WHY.git);
  let commit = 0;
  const fields = r.stdout.toString("latin1").split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!.replace(/^\n/, ""); // a commit's first status comes after a line end
    if (field.startsWith("\x01")) commit = place.get(field.slice(1))!;
    else if (field) {
      const path = fields[++i]!; // `<status>`, then the path
      if (!paths.has(path)) continue;
      const its = out.get(path) ?? { all: [] };
      its.all.push(commit);
      if (field === "A") its.came ??= commit;
      out.set(path, its);
    }
  }
  return out;
}
