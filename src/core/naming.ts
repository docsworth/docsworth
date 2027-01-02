import { posix } from "node:path";
import { decodeHTMLStrict } from "entities";
import { UserError } from "./errors.js";
import { type Candidate, candidatesIn, indexTree, isPlan, latin1, resolveIn, type TreeIndex } from "./freshness.js";
import { GIT } from "./git.js";
import type { Checkout } from "./history.js";
import { percentDecoded } from "./references.js";
import type { Page } from "./repo.js";

// Which files a page describes: those it names in `sources`, and those its text names. One rule for `docsworth affected`
// (affected.ts), whose files are a change's, and for a file someone asks about (describes.ts, and search).

/** What the change did to a file. One `added` is named by a page written before it. */
export type Change = { change: "changed" | "added" | "removed" } | { change: "moved"; to: string };

/** A change by path, in latin1 as git's names are (freshness.ts), with the blobs either side where the file is still there. */
export type Diff = Map<string, Change & { blobs?: [string, string] }>;

/** A file a page names, and where: in its `sources`, or only in its text. With `files`, a folder: those in it that the change touches, by where each was. */
export type Hit = { path: string; named_in: "sources" | "text"; files?: ReadonlySet<string> };

/** A page as this reads it. `page` is absent for one that can't be read, which is only counted. */
export interface Named {
  path: string;
  body: string;
  status?: unknown;
  sources: { repo: string; path: string }[];
  page?: Page;
}
export const named = (page: Page): Named => ({ path: page.path, body: page.body, status: page.status, sources: page.sources ?? [], page });

/** What the files are looked up in. */
export interface Look {
  diff: Diff;
  /** What `sources` call the files' repository, in lower case. */
  slug: string | undefined;
  /** Its files as they are now and as they were; null where a page's text can't name one, being another repository's. */
  trees: { now: TreeIndex; then: TreeIndex } | null;
  /** Files that are always changing (`busyFiles`): a page has to name one in `sources`. */
  busy: ReadonlySet<string>;
}

/** By folder, the files of a change that were in it or are now, each by its path in the change: one that moved is told once, by where it was. */
const FOLDERS = new WeakMap<Diff, Map<string, Set<string>>>();
function folders(diff: Diff): Map<string, Set<string>> {
  const known = FOLDERS.get(diff);
  if (known) return known;
  const out = new Map<string, Set<string>>();
  const movedTo = new Set([...diff.values()].flatMap((c) => (c.change === "moved" ? [c.to] : [])));
  for (const [path, c] of diff) {
    if (c.change !== "moved" && movedTo.has(path)) continue;
    for (const at of c.change === "moved" ? [path, c.to] : [path])
      for (let i = at.indexOf("/"); i >= 0; i = at.indexOf("/", i + 1)) out.set(at.slice(0, i), (out.get(at.slice(0, i)) ?? new Set()).add(path));
  }
  FOLDERS.set(diff, out);
  return out;
}

/** The files of `diff` that a page names, and the folders with one of them in: in `sources`, then in `body`, its text, read from `from`, its path from the repository's top. */
export function filesNamed(page: Named, body: string, from: string, { diff, slug, trees, busy }: Look): Hit[] {
  const hits = new Map<string, Hit>();
  for (const s of page.sources) {
    if (s.repo.toLowerCase() !== slug) continue;
    const path = latin1(s.path);
    // A file put where a folder was is new, and what the page named is the folder.
    const file = diff.get(path);
    const files = !file || file.change === "added" ? folders(diff).get(path) : undefined;
    if (file || files) hits.set(path, { path, named_in: "sources", ...(files && { files }) });
  }
  if (!trees || isRecord(page)) return [...hits.values()];
  for (const path of mentioned(body, from, diff, trees)) {
    const always = busy.has(path) && diff.get(path)!.change === "changed";
    if (!hits.has(path) && !always) hits.set(path, { path, named_in: "text" });
  }
  return [...hits.values()];
}

/**
 * A page about one time: a plan, a decision, a postmortem, a release's notes, or one dated in its name. What it says
 * of a file was so then, and a later change to the file leaves nothing in it to put right.
 */
const RECORD_DIR = /^(?:adrs?|decisions?|post-?mortems?|release-?notes|changelogs?|archived?)$/i;
const RECORD_NAME = /(?:^|[-_.])(?:decisions?|post-?mortem|changelog)(?:[-_.]|$)|(?:19|20)\d{2}-?[01]\d-?[0-3]\d/i;
export function isRecord({ path, page }: Pick<Named, "path" | "page">): boolean {
  const folders = path.split("/");
  const name = folders.pop()!;
  return page?.type === "adr" || isPlan(path) || folders.some((f) => RECORD_DIR.test(f)) || RECORD_NAME.test(name);
}

export const failed = (what: string, stderr: string) => new UserError(`couldn't read ${what}: git says \`${stderr.trim().split("\n").at(-1)}\``);

export async function treeAt({ top }: Checkout, commit: string): Promise<TreeIndex> {
  const r = await GIT.run(top, ["ls-tree", "-r", "-z", "--name-only", commit]);
  if (r.status !== 0) throw failed("the repository's files", r.stderr);
  return indexTree(r.stdout.toString("latin1").split("\0").filter(Boolean));
}

/** The files that at least BUSY of the RECENT changes before `base` touched. None where there were fewer changes: a new repository touches everything. */
const RECENT = 30;
const BUSY = 6;
export async function busyFiles({ top }: Checkout, base: string): Promise<Set<string>> {
  const r = await GIT.run(top, ["log", "-z", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--name-only", `-n${RECENT}`, "--format=%x01", base]);
  // It only leaves out: where git can't say (a shallow clone, a partial one), nothing is.
  if (r.status !== 0) return new Set();
  const times = new Map<string, number>();
  let commits = 0;
  for (const field of r.stdout.toString("latin1").split("\0")) {
    if (field === "\x01") commits++;
    // A commit's first name comes after a line end.
    const name = field.replace(/^\n/, "");
    if (name && name !== "\x01") times.set(name, (times.get(name) ?? 0) + 1);
  }
  return new Set(commits < RECENT ? [] : [...times].filter(([, n]) => n >= BUSY).map(([name]) => name));
}

const PICTURE = /\.(?:png|jpe?g|gif|svg|webp|avif|mp4|webm|mov|pdf)$/i;

/**
 * The files `candidates` name, the paths of a page's text (`candidatesIn`), on the page at `from`: looked up in the files as they are now and as they were. `named`: each of them,
 * by its path now where it has one, but pictures. `changed`: those in `diff` that a reader of the page has something to check for. `hides`: files its
 * reader isn't told of (`resolveIn`). `affected` has none: whoever reads its report has the change itself.
 */
export function mentions(candidates: readonly Candidate[], from: string, diff: Pick<Diff, "get">, trees: { now: TreeIndex; then: TreeIndex }, hides?: (path: string) => boolean): { named: Set<string>; changed: Set<string> } {
  const files = new Set<string>();
  const out = new Set<string>();
  for (const c of candidates) {
    const [now, then] = [trees.now, trees.then].map((t) => resolveIn(c, from, t, hides)).map((r) => (r?.kind === "file" ? r.path : undefined));
    const file = now ?? then;
    if (file !== undefined && !PICTURE.test(file)) files.add(file);
    for (const path of [now, then]) {
      const change = path === undefined ? undefined : diff.get(path);
      if (!change) continue;
      // A new screenshot is the page's own, and it shows it already. One that's gone leaves a hole.
      if (change.change === "changed" && PICTURE.test(path!)) continue;
      // It moved, and what the page says finds it where it is now.
      if (change.change === "moved" && change.to === now) continue;
      // A file the change adds is one the page named before it was there only if it's named in full: `config/app.yaml` isn't another service's new one.
      if (change.change === "added" && !resolveIn({ ...c, exact: true }, from, trees.now, hides)) continue;
      out.add(path!);
    }
  }
  return { named: files, changed: out };
}
const mentioned = (body: string, ...at: [from: string, diff: Diff, trees: { now: TreeIndex; then: TreeIndex }]): Set<string> => mentions(candidatesIn(body, true), ...at).changed;

/**
 * The files of `paths` that `body` names by their whole path, from the page's folder or the top: none is told by how it ends, since only these are known.
 * `nearer`: files known to be there that a path in the text may be instead, being beside the page.
 */
export function namedInFull(body: string, from: string, paths: readonly string[], nearer: readonly string[] = []): Set<string> {
  const tree = { files: new Set([...paths, ...nearer]), dirs: new Set<string>(), byBase: new Map<string, string[]>() };
  return mentioned(body, from, new Map(paths.map((path) => [path, { change: "changed" }])), { now: tree, then: tree });
}

/** An escape or a character reference, as CommonMark reads one in a link's destination. */
const ESCAPED = /\\([!-/:-@[-`{-~])|&(?:#x[a-f0-9]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});/gi;
/** Whether `text` has what's looked for as it is, as code is read, or decoded, as a link's destination is. */
const reads = (text: string, has: (t: string) => boolean): boolean => has(text) || (/[%\\&]/.test(text) && has(percentDecoded(text.replace(ESCAPED, (m, c?: string) => c ?? decodeHTMLStrict(m)))));

/** Whether `text` has a file's name in it, however it's written (`free%20space.sh`, `deploy\_prod.sh`): asked before it's parsed, which costs a hundred times more. */
export const writes = (text: string, name: string): boolean => reads(text, (t) => t.includes(name));

/** A run of the characters nearly every path is written with: a path of these alone is whole in one. */
const PATH_RUN = /[\w@.+~/-]+/y;
const inPath = (c: string | undefined) => c !== undefined && /[\w@.+~/-]/.test(c);
export const isPlainPath = (path: string): boolean => /^[\w@.+~/-]*[\w@+~/-]$/.test(path);

/** The runs of `text` with `name` as a folder or a file in them. */
function* runsWith(text: string, name: string): Generator<string> {
  for (let i = text.indexOf(name), next = 0; i >= 0; i = text.indexOf(name, next)) {
    next = i + name.length;
    if (inPath(text[i - 1]) && text[i - 1] !== "/") continue; // `redeploy.sh`
    let start = i;
    while (inPath(text[start - 1])) start--;
    PATH_RUN.lastIndex = start;
    const run = PATH_RUN.exec(text)![0];
    next = Math.max(next, start + run.length);
    yield run;
  }
}

/**
 * Whether `text`, of the page at `from`, could name one of `files` by its whole path: from the top, or from the page's folder. Asked before it's parsed,
 * so it says no only where the page, parsed, wouldn't (`resolveIn`): where it can't tell, it says yes.
 */
export function mayName(text: string, from: string, ...files: string[]): boolean {
  const dir = posix.dirname(from);
  const leads = (path: string, to: string) => `${path}/`.startsWith(`${to}/`); // to it, or on from it and back: `deploy.sh/x y/..`
  const could = (run: string, file: string) => {
    const up = /^(?:\.\.?\/)*/.exec(run)![0];
    const rest = run.slice(up.length);
    // A step back over a folder: which one, what's before this run may say (`scripts/x y/../deploy.sh`).
    if (/(?:^|\/)\.\.?(?:\/|$)/.test(rest)) return true;
    const path = run.replace(/\.+$/, ""); // the end of a sentence
    // From the top only with a folder, `.` too: `package.json` alone, or `./package.json`, is a file beside the page.
    return leads(posix.join(dir, path), file) || (!up.includes("..") && (rest.includes("/") || up.length > 2) && leads(posix.join("/", path), `/${file}`));
  };
  const looks = files.map((file) => {
    const name = posix.basename(file);
    if (!isPlainPath(file)) return (t: string) => t.includes(name);
    return (t: string) => {
      for (const run of runsWith(t, name)) if (could(run, file)) return true;
      return false;
    };
  });
  return reads(text, (t) => looks.some((look) => look(t)));
}
