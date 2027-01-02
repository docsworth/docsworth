import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { canSee, RESTRICTED } from "./acl.js";
import { type ChangedAlert, changedAlerts, type ChangedFile } from "./changed-alerts.js";
import { channelViews } from "./channel-view.js";
import { type Config, CONFIG_PATH, loadConfig, pageFolders, parseConfig } from "./config.js";
import { UserError } from "./errors.js";
import { asText, latin1, PAGE_READ_MAX } from "./freshness.js";
import { splitFrontmatter } from "./frontmatter.js";
import { GIT } from "./git.js";
import { changedPaths, type Checkout, inspectKept, listTree, NOT_A_CHECKOUT, readBlobs } from "./history.js";
import { linkReader, originOf } from "./link-reader.js";
import { busyFiles, type Change, type Diff, failed, filesNamed, type Hit, type Named, named, treeAt } from "./naming.js";
import { ANYONE } from "./page-templates.js";
import { printable } from "./printable.js";
import { type InvalidPage, isPage, knowledgeOf, loadRepo, type Page, parsePage, type Repo } from "./repo.js";
import { COMMIT_RE, isAt, outsidePages, parseSources, SOURCE_REPO_RE } from "./schema.js";
import { codeSpan } from "./sources.js";

// `docsworth affected`: the pages that describe a file a change touches, told to whoever made the
// change, while they still know what it does. A page describes a file by naming it in `sources`, or in
// its text. And it's the runbook of an alert the change touches where the alert's link leads to it.
// Offline: git and the files, nothing fetched and nothing written.
//
// A pull request's readers aren't identified, so only pages open to everyone are named, as a shared
// channel is told them (channel-view.ts), and the rest are counted. The pull request holds the pages
// too, and can say what it likes about who sees one: a page is open only if it was before it as well.

export class AffectedError extends UserError {}

export interface AffectedOptions {
  /** The branch, tag or commit the change goes into. */
  base: string;
  now: Date;
  /** The checkout the change is in, where that isn't the pages' own repository. */
  code?: string;
  /** What `sources` call the repository the change is in: `owner/name`. Default: the config's `github.repo`, else the one the checkout's `origin` names. */
  repo?: string;
  /** No page that only mentions a file in its text. */
  sourcesOnly?: boolean;
}

export type AffectedFile = Change & {
  path: string;
  /** Where the page names it: in its `sources`, or only in its text. `alert`: it's a rules file, and alerts in it link to the page. */
  named_in: "sources" | "text" | "alert";
  /** Those of them the change touches, for `alert`. */
  alerts?: Pick<ChangedAlert, "alert" | "change">[];
  /** It's a folder, told once: how many of its files the change touches. `removed` where the folder is gone. */
  files?: number;
  /** With it, the first of them that's still there, by path: where a note on the change can be put. */
  first?: string;
};

export interface AffectedPage {
  id: string;
  title: string;
  /** From the repository's top, as every path here. */
  path: string;
  owner_team: string;
  status: Page["status"];
  last_verified: string;
  /** The same change edits the page. */
  updated: boolean;
  files: AffectedFile[];
}

export interface Affected {
  /** The two commits compared: where the change left the base, and its last. */
  base: string;
  head: string;
  /** Those that name a file in `sources`, or that an alert links to, first; then by path. */
  pages: AffectedPage[];
  /** Pages it didn't edit that aren't named: not everyone can see them, or they can't be read. */
  others: number;
  /**
   * Changed alerts whose link leads to no page that everyone is known to see: not all can see it, it can't be read, or it isn't there. They're
   * told as one, since whoever writes an alert can guess at a page. Absent where there's none.
   */
  alerts_unnamed?: number;
  /** Changed files that may hold alerts and couldn't be compared, so which pages those link to isn't known. Absent where there's none. */
  unread?: { path: string; why: string }[];
}

/** How many changed files are read at a time, to tell whether more than their line endings changed. */
const FILES_READ = 200;
/** The largest page read as it was before the change; past it, it counts as one not everyone could see. */
const PAGE_MAX = 8 << 20;

export async function affected(dir: string, opts: AffectedOptions): Promise<Affected> {
  if (opts.repo !== undefined && !SOURCE_REPO_RE.test(opts.repo)) throw new AffectedError("--repo is a repository on GitHub, as `owner/name`");
  if (opts.code !== undefined && opts.repo === undefined) throw new AffectedError("--code needs --repo <owner/name>: what the pages' `sources` call that repository");
  const config = loadConfig(dir);
  const at = await checkout(opts.code ?? dir);
  const pagesAt = opts.code === undefined ? at : await inspectKept(GIT, dir, { shallowToo: true });
  // The pages' own repository, however it was named: only there can the change hold pages, and a path in a page's text name a file of it.
  const own = "top" in pagesAt && pagesAt.top === at.top ? pagesAt : null;
  if (own && isLink(dir, config.knowledge_root)) throw linked(config.knowledge_root); // before a page is read: it can lead anywhere
  const repo = loadRepo(dir, config, { now: opts.now, quiet: true });
  const base = await leftFrom(at, opts.base);
  if (own) await refuseUncommitted(repo, own);
  const { diff, files } = await changes(at, base);
  const { changed: alerts, unread } = await changedAlerts(GIT, at.top, files);

  const slug = (opts.repo ?? config.github.repo ?? originOf(at.top)()?.repo)?.toLowerCase();
  const trees = own && !opts.sourcesOnly && diff.size ? { now: await treeAt(at, at.head), then: await treeAt(at, base) } : null;
  // A file that's always changing would put each page that mentions it in most reports, which people then stop reading.
  const busy = trees ? await busyFiles(at, base) : new Set<string>();
  const prefix = own?.prefix ?? "";

  // One of the pages is no source. The loader refuses it by the config's name for this repository, and the config needn't give one.
  const knowledge = knowledgeOf(repo.root, config);
  const isSource = ({ repo: of, path }: Named["sources"][number]) => !own || of.toLowerCase() !== slug || !path.startsWith(prefix) || outsidePages(path.slice(prefix.length), knowledge.pageFolders);
  /** The changed files a page names: in `sources`, then in `body`, its text. */
  const naming = (page: Named, body = page.body): Hit[] => filesNamed(page, body, latin1(prefix + page.path), { diff, slug, trees, busy });
  // Of the change's own repository, only the pages its last commit has: not one git doesn't have yet, nor a submodule's.
  const committed = own ? await listTree(GIT, dir, at.head, config.knowledge_root) : null;
  if (own && !committed) throw new AffectedError("couldn't read which pages the commit has");
  const has = ({ path }: { path: string }) => !committed || committed.has(path);
  const pages = [...repo.pages.filter(has).map(named), ...repo.invalid.filter(has).map((p) => unreadable(repo, p))]
    .filter((page) => page.status !== "deprecated")
    .map((p) => ({ ...p, sources: p.sources.filter(isSource) }))
    .map((page) => ({ page, hits: naming(page) }));
  if (!pages.some(({ hits }) => hits.length) && !alerts.length && !unread.length) return { base, head: at.head, pages: [], others: 0 };

  const { closed: before, config: then } = own ? await closedBefore(repo, own, base, diff) : { closed: [], config: null };
  // As a page that can't be read is: its path, id and route are hidden, whatever the file there says now.
  const hidden = { ...repo, invalid: [...repo.invalid, ...before] };
  // As links are read by the config there is, and by the one there was where the change is to it: another docs site's
  // address, or folder, named a page then. Each only takes away, so what either hides stays hidden.
  const views = [hidden, ...(then && JSON.stringify(then) !== JSON.stringify(config) ? [{ ...hidden, config: then }] : [])].map((r) => channelViews(r)());
  const view = { sees: views[0]!.sees, text: (page: Pick<Page, "path">, text: string) => views.reduce((shown, v) => v.text(page, shown), text) };
  const movedFrom = new Map([...diff].flatMap(([from, c]) => (c.change === "moved" ? [[asText(c.to), asText(from)] as const] : [])));
  const closedPaths = new Set(before.map((b) => prefix + b.path));
  // By id, each page not everyone can see: one taken away can be written again elsewhere, and two can have one id.
  const closedIds = new Set([...before, ...repo.invalid, ...repo.pages.filter((p) => !view.sees(p))].map((p) => p.id));
  const open = (page: Page) => !closedIds.has(page.id) && !closedPaths.has(movedFrom.get(prefix + page.path) ?? prefix + page.path);

  const { byPage, unnamed } = linkedFrom(repo, repo.pages.filter((p) => has(p) && open(p)), alerts, diff);
  const found = pages.map(({ page, hits }) => ({ page, hits, linked: byPage.get(page.path) ?? [] })).filter(({ hits, linked }) => hits.length || linked.length);
  const pageAt = (page: Named) => latin1(prefix + page.path);
  const looked = [...new Set(found.flatMap(({ page, hits }) => [...hits.flatMap((h) => (h.files ? [...h.files] : [h.path])), ...(own ? [pageAt(page)] : [])]))];
  const same = new Set<string>();
  // Some at a time: a folder can have any number of files in it, and each is read whole.
  for (let i = 0; i < looked.length; i += FILES_READ) for (const path of await onlyLineEndings(at, diff, new Set(looked.slice(i, i + FILES_READ)))) same.add(path);
  // A folder can have held the pages before the change, or hold them where the knowledge base is a folder of the repository: a count with those in it says how many hidden ones changed.
  const roots = own ? [...knowledge.pageFolders, ...(then ? pageFolders(then) : [])] : [];
  const isPages = (path: string) => own !== null && path.startsWith(prefix) && !outsidePages(path.slice(prefix.length), roots);
  const counted = (inIt: ReadonlySet<string>) =>
    [...inIt].filter((f) => {
      const c = diff.get(f)!;
      return !same.has(f) && !isPages(asText(f)) && !(c.change === "moved" && isPages(asText(c.to)));
    });
  const isSame = (h: Hit) => (h.files ? !counted(h.files).length : same.has(h.path));
  const folders = found.some(({ hits }) => hits.some((h) => h.files)) ? (trees?.now ?? (await treeAt(at, at.head))).dirs : null;

  // Every name goes through the view, a team's, a file's and an alert's too: it can hold a hidden page's path, or its id.
  const tell = (from: Pick<Page, "path">, path: string) => (path.startsWith(prefix) ? prefix + view.text(from, path.slice(prefix.length)) : view.text(from, path));

  const toldFolder = (p: Page, h: Tie, inIt: ReadonlySet<string>): AffectedFile => {
    const files = counted(inIt);
    const there = files.flatMap((f) => {
      const c = diff.get(f)!;
      return c.change === "removed" ? [] : [c.change === "moved" ? c.to : f];
    });
    const first = there.filter((f) => isAt(h.path, f)).sort()[0]; // not where it moved out to
    return { path: tell(p, asText(h.path)), change: folders!.has(h.path) ? "changed" : "removed", named_in: h.named_in, files: files.length, ...(first !== undefined && { first: tell(p, asText(first)) }) };
  };

  const out: Affected = { base, head: at.head, pages: [], others: 0 };
  if (unnamed) out.alerts_unnamed = unnamed;
  if (unread.length) out.unread = unread.map(({ file, why }) => ({ path: tell({ path: CONFIG_PATH }, asText((file.is ?? file.was)!.path)), why }));
  for (const { page, hits, linked } of found) {
    const left = hits.filter((h) => !isSame(h));
    const edited = own ? diff.get(pageAt(page)) : undefined;
    // One the change adds was written with it: what it describes is as it says, and the pictures it names are new too.
    if (!(left.length || linked.length) || edited?.change === "added") continue;
    const updated = edited !== undefined && !same.has(pageAt(page));
    const p = page.page;
    // What it names is read again from the text as everyone is shown it, never from what's hidden of it. An alert's link isn't in it.
    const shown = p && open(p) ? view.text(p, p.body) : null;
    const told: Tie[] = shown === null ? [] : [...(shown === page.body ? left : naming(page, shown).filter((h) => !isSame(h))), ...linked];
    if (!p || !told.length) {
      if (!updated) out.others++;
      continue;
    }
    out.pages.push({
      id: view.text(p, p.id),
      title: view.text(p, p.title),
      path: tell(p, prefix + p.path),
      owner_team: view.text(p, p.owner_team),
      status: p.status,
      last_verified: p.last_verified,
      updated,
      files: told.map((h) => {
        if (h.files) return toldFolder(p, h, h.files);
        const c = diff.get(h.path)!;
        return {
          path: tell(p, asText(h.path)),
          ...(c.change === "moved" ? { change: c.change, to: tell(p, asText(c.to)) } : { change: c.change }),
          named_in: h.named_in,
          ...(h.alerts && { alerts: [...h.alerts].map(([alert, change]) => ({ alert: view.text(p, alert), change })) }),
        };
      }),
    });
  }
  const rank = (p: AffectedPage) => (isDeliberate(p) ? 0 : 1);
  out.pages.sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

/** The pages left to look at: named, and not edited by the change. */
export const toCheck = (r: Affected): AffectedPage[] => r.pages.filter((p) => !p.updated);
/** Whether someone tied a page to what changed, in its `sources` or in an alert's link, and it doesn't only mention it. */
export const isDeliberate = (p: AffectedPage): boolean => p.files.some((f) => f.named_in !== "text");
/** Whether `--fail` fails for a page the change doesn't edit: one tied to what changed. A folder changes with nearly every change to a service, so one fails only once it's gone. */
export const mustEdit = (p: AffectedPage): boolean => p.files.some((f) => f.named_in !== "text" && (f.files === undefined || f.change === "removed"));

type AlertChanges = Map<string, ChangedAlert["change"]>;
/** A changed file, or a folder with some in it, that ties a page to the change: one it names, or a rules file with alerts that link to it. */
type Tie = { path: string; named_in: AffectedFile["named_in"]; alerts?: AlertChanges; files?: ReadonlySet<string> };

/**
 * By page, the changed files with alerts that link to it and that the change touches, of the pages in `open` alone: `docsworth alerts`' own reader,
 * against the pages' repository, given no other page. So it can't tell a hidden page from none, and neither can the report. `unnamed`: the
 * alerts whose link should lead to a page here, and leads to none of those.
 */
function linkedFrom(repo: Repo, open: Page[], alerts: ChangedAlert[], diff: Diff): { byPage: Map<string, Tie[]>; unnamed: number } {
  const read = linkReader({ ...repo, pages: open, invalid: [], byId: new Map(open.map((p) => [p.id, p])), byPath: new Map(open.map((p) => [p.path, p])) }, undefined, true);
  const pages = new Map<string, Map<string, AlertChanges>>();
  const unnamed = new Set<string>();
  for (const { file, alert, link, change } of alerts) {
    if (link === null) continue;
    const path = [file.is, file.was].find((side) => side && diff.has(side.path))!.path;
    const target = read(link);
    if ("gone" in target) unnamed.add(JSON.stringify([path, alert, link]));
    if (!("page" in target)) continue;
    const files = pages.get(target.page.path) ?? new Map<string, AlertChanges>();
    const said = files.get(path) ?? new Map<string, ChangedAlert["change"]>();
    // Several rules, one for each severity say, are one alert.
    said.set(alert, (said.get(alert) ?? change) === change ? change : "changed");
    pages.set(target.page.path, files.set(path, said));
  }
  const byPage = new Map([...pages].map(([page, files]) => [page, [...files].map(([path, of]): Tie => ({ path, named_in: "alert", alerts: of }))]));
  return { byPage, unnamed: unnamed.size };
}

function unreadable(repo: Repo, { path }: InvalidPage): Named {
  const { data, body } = splitFrontmatter(readFileSync(join(repo.root, path), "utf8"), { quiet: true });
  const parsed = parseSources(data?.sources);
  return { path, body, status: data?.status, sources: "problem" in parsed ? [] : parsed.sources };
}

async function checkout(dir: string): Promise<Checkout> {
  const at = await inspectKept(GIT, dir, { shallowToo: true });
  if ("top" in at) return at;
  throw new AffectedError(at.why === NOT_A_CHECKOUT ? `${dir} isn't a git checkout with commits, so there's no change to read` : `couldn't read the change in ${dir}: ${at.why}`);
}

/** The commit where the checked-out one left `ref`. */
async function leftFrom({ top, head }: Checkout, ref: string): Promise<string> {
  const ask = async (...args: string[]) => {
    const r = await GIT.run(top, args);
    const sha = r.stdout.toString("latin1").split("\n")[0]!;
    return r.status === 0 && COMMIT_RE.test(sha) ? sha : null;
  };
  const deeper = "in GitHub Actions, give actions/checkout `fetch-depth: 0`";
  // --end-of-options: a branch can be called anything, `--git-dir` too.
  const base = await ask("rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`);
  if (!base) throw new AffectedError(`no commit here is called \`${ref}\`: fetch it first (${deeper})`);
  const left = await ask("merge-base", base, head);
  if (left) return left;
  const shallow = (await GIT.run(top, ["rev-parse", "--is-shallow-repository"])).stdout.toString("latin1").trim() === "true";
  throw new AffectedError(shallow ? `this is a shallow clone, without the commit where the change left \`${ref}\`: fetch its whole history (${deeper})` : `the checked-out commit and \`${ref}\` share no history`);
}

/** What changed from `base` to the checked-out commit, by path, and each file as git has it on both sides. A change of mode alone is none. Without `moves`, one that moved is one removed and one added. */
export async function changes({ top, head }: Pick<Checkout, "top" | "head">, base: string, moves = true): Promise<{ diff: Diff; files: ChangedFile[] }> {
  const r = await GIT.run(top, ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", moves ? "-M" : "--no-renames", base, head]);
  if (r.status !== 0) throw failed("the change", r.stderr);
  const diff: Diff = new Map();
  const files: ChangedFile[] = [];
  // `:<mode> <mode> <old> <new> <status>`, then the path, and a move's second, each ended by a NUL.
  const fields = r.stdout.toString("latin1").split("\0");
  for (let i = 0; i + 1 < fields.length; ) {
    const [wasMode, isMode, old, now, status] = fields[i++]!.slice(1).split(" ") as [string, string, string, string, string];
    const path = fields[i++]!;
    const moved = status[0] === "R" ? fields[i++]! : path;
    files.push({ was: status === "A" ? null : { path, mode: wasMode, blob: old }, is: status === "D" ? null : { path: moved, mode: isMode, blob: now } });
    if (moved !== path) {
      diff.set(path, { change: "moved", to: moved });
      if (old !== now) diff.set(moved, { change: "changed", blobs: [old, now] });
    } else if (status === "A") diff.set(path, { change: "added" });
    else if (status === "D") diff.set(path, { change: "removed" });
    else if (old !== now) diff.set(path, { change: "changed", blobs: [old, now] });
  }
  return { diff, files };
}

/** Those of `paths` that changed in their line endings alone. A file over 1 MB, or not text, isn't compared: it counts as changed. */
export async function onlyLineEndings({ top }: Pick<Checkout, "top">, diff: Diff, paths: ReadonlySet<string>): Promise<Set<string>> {
  const pairs = [...paths].flatMap((path) => {
    const blobs = diff.get(path)?.blobs;
    return blobs ? [{ path, blobs }] : [];
  });
  const texts = await readBlobs(GIT, top, pairs.flatMap((p) => p.blobs), PAGE_READ_MAX);
  const lines = (text: string) => text.replace(/\r\n?/g, "\n");
  return new Set(
    pairs.flatMap(({ path, blobs }) => {
      const [old, now] = blobs.map((id) => texts.get(id));
      // U+FFFD: bytes that aren't text, which two different files can both be read as.
      return old !== undefined && now !== undefined && !old.includes("\ufffd") && lines(old) === lines(now) ? [path] : [];
    }),
  );
}

/**
 * Refuses pages that aren't the commit's. They're read from the disk, and who could see them before from git, for
 * those the commits change: one opened to everyone on the disk alone would be named with nothing asked of git.
 */
async function refuseUncommitted(repo: Repo, { head }: Checkout): Promise<void> {
  for (const path of [repo.config.knowledge_root, CONFIG_PATH]) {
    const changed = await changedPaths(GIT, repo.root, head, path);
    if (!changed) throw new AffectedError("couldn't tell whether the pages here are as they're committed");
    if (changed.size) throw new AffectedError("pages here, or their config, have changes that aren't committed, and this reads what the branch commits: commit them first, or put them aside");
  }
}

const linked = (folder: string) =>
  new AffectedError(`the folder \`${folder}\`, where the pages are, is a symbolic link or a submodule here, or was one before the change, so who could see them then can't be told: give a folder of this repository as \`knowledge_root\``);

/** Whether `folder` of `root`, or one above it, is a symbolic link: git has what's in it under another path. */
function isLink(root: string, folder: string): boolean {
  const at = join(realpathSync(root), folder);
  return existsSync(at) && realpathSync(at) !== at;
}

/** The same at `commit`, or a submodule, or whether one was in it: this repository's history doesn't have their pages. */
async function wasLink({ top, prefix }: Checkout, commit: string, folder: string): Promise<boolean> {
  const names = join(prefix, folder).split("/");
  const modes = async (...args: string[]) => {
    const r = await GIT.run(top, ["ls-tree", "-z", ...args]);
    if (r.status !== 0) throw new AffectedError("couldn't read the pages' folder as it was before the change");
    return new Set(r.stdout.toString("latin1").split("\0").map((entry) => entry.slice(0, 6)));
  };
  const above = await modes(commit, "--", ...names.map((_, i) => names.slice(0, i + 1).join("/")));
  return above.has("120000") || above.has("160000") || (await modes("-r", commit, "--", names.join("/"))).has("160000");
}

/**
 * The pages not everyone could see before the change, each by its path then: of those it edited, moved or took away, and of
 * all in a folder that isn't the pages' any more. Any other is as it is now. And the config there was; null, and no pages, where there was none.
 */
async function closedBefore(repo: Repo, own: Checkout, base: string, diff: Diff): Promise<{ closed: InvalidPage[]; config: Config | null }> {
  const { top, prefix } = own;
  // No config is one answer, and one that git can't give, as in a partial clone, is another: then nothing says who saw what.
  const noConfig = new AffectedError("couldn't read the config as it was before the change");
  const listed = await listTree(GIT, repo.root, base, CONFIG_PATH);
  if (!listed) throw noConfig;
  const blob = listed.get(CONFIG_PATH);
  if (blob === undefined) return { closed: [], config: null };
  const configAt = await GIT.run(top, ["cat-file", "blob", blob]);
  if (configAt.status !== 0) throw noConfig;
  let config: Config;
  try {
    config = parseConfig(configAt.stdout.toString("utf8"));
  } catch {
    throw noConfig; // it was another folder's then, for all it says
  }
  const pages = new Map<string, string>();
  for (const root of new Set([repo.config.knowledge_root, config.knowledge_root])) {
    if (await wasLink(own, base, root)) throw linked(root);
    const listed = await listTree(GIT, repo.root, base, root);
    if (!listed) throw new AffectedError("couldn't read the pages as they were before the change");
    for (const [path, blob] of listed) if (path.endsWith(".md") && (root !== repo.config.knowledge_root || diff.has(latin1(prefix + path)))) pages.set(path, blob);
  }
  const texts = await readBlobs(GIT, top, [...pages.values()], PAGE_MAX);
  // One that isn't there has an id that can't be known, and that's how a page written again elsewhere is told.
  if ([...pages.values()].some((blob) => !texts.has(blob))) throw new AffectedError("couldn't read the pages as they were before the change");
  const closed = [...pages].flatMap(([path, blob]) => {
    const page = parsePage(path, texts.get(blob)!, { quiet: true });
    return isPage(page) && canSee(page, ANYONE) ? [] : [{ path, id: page.id, slug: page.slug, issues: [] }];
  });
  return { closed, config };
}

const FILES_SHOWN = 10;
const ALERTS_SHOWN = 5;
const PAGES_SHOWN = 100;
const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
const day = (p: AffectedPage) => (p.status === "draft" ? "a draft" : `verified ${p.last_verified}`);
const othersLine = (n: number) => `${count(n, "more page")} ${n === 1 ? "isn't" : "aren't"} named here: not everyone can see ${n === 1 ? "it" : "them"}, or \`docsworth lint\` can't read ${n === 1 ? "it" : "them"}.`;

const unnamedLine = (n: number) => `${count(n, "changed alert")} ${n === 1 ? "links" : "link"} to a page that isn't named here: not everyone can see it, \`docsworth lint\` can't read it, or it isn't there.`;

/** The first of `alerts`, by `say`, and how many more there are. */
function alertNames<A>(alerts: readonly A[], say: (alert: A) => string): string {
  const more = alerts.length - ALERTS_SHOWN;
  return `alert${alerts.length === 1 ? "" : "s"} ${alerts.slice(0, ALERTS_SHOWN).map(say).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** The alerts of a rules file that link to a page, and what the change did to each, unless that's what it did to the file. */
function linkedBy({ change, alerts = [] }: AffectedFile, name: (alert: string) => string): string {
  const same = alerts.every((a) => a.change === change);
  return `linked by ${alertNames(alerts, (a) => `${name(a.alert)}${same ? "" : ` (${a.change})`}`)}`;
}

/** Each file a page names, or that links to it, and what happened to it, with `name` around each path. */
function fileLines(p: AffectedPage, name: (path: string) => string): string[] {
  const lines = p.files.slice(0, FILES_SHOWN).map((f) => {
    const what = f.change === "moved" ? `moved to ${name(f.to)}` : f.files !== undefined && f.change !== "removed" ? `${count(f.files, "file")} changed` : f.change;
    return `${name(f.files === undefined ? f.path : `${f.path}/`)}: ${what}, ${f.alerts ? linkedBy(f, name) : f.named_in === "sources" ? "named in its sources" : "mentioned in its text"}`;
  });
  return p.files.length > FILES_SHOWN ? [...lines, `and ${count(p.files.length - FILES_SHOWN, "more file")}`] : lines;
}

/** The report for a terminal, every line escaped: names and titles come from the repository. */
export function formatAffected(r: Affected): string {
  const left = toCheck(r);
  const done = r.pages.filter((p) => p.updated);
  const out: string[] = [];
  if (left.length) {
    out.push(`${count(left.length, "page")} ${left.length === 1 ? "describes" : "describe"} what this change touches. Check ${left.length === 1 ? "it's" : "each is"} still right:`);
    for (const p of left) out.push("", `${p.path}: ${p.title} (${p.owner_team}, ${day(p)})`, ...fileLines(p, (path) => path).map((l) => `  ${l}`));
  } else if (!r.others && !r.alerts_unnamed) out.push(done.length ? "Every page that describes what this change touches is updated in it." : "No page describes what this change touches.");
  if (done.length) out.push(...(out.length ? [""] : []), "Updated in this change:", ...done.map((p) => `  ${p.path}: ${p.title}`));
  if (r.others) out.push(...(out.length ? [""] : []), othersLine(r.others));
  if (r.alerts_unnamed) out.push(...(out.length ? [""] : []), unnamedLine(r.alerts_unnamed));
  return out.map(printable).join("\n");
}

/**
 * The report for a pull request's summary, or nothing where there's nothing to say. What the pull request
 * can write (titles, paths) is in code spans, on one line: no markup, link or mention comes of it.
 */
export function markdownAffected(r: Affected): string {
  if (!r.pages.length && !r.others && !r.alerts_unnamed) return "";
  const code = (text: string) => codeSpan(printable(text));
  const left = toCheck(r);
  const done = r.pages.filter((p) => p.updated);
  const list = (pages: AffectedPage[], line: (p: AffectedPage) => string[]) =>
    [
      ...pages.slice(0, PAGES_SHOWN).flatMap(line),
      ...(pages.length > PAGES_SHOWN ? [`- and ${count(pages.length - PAGES_SHOWN, "more page")}: run \`docsworth affected\` to see them all`] : []),
    ].join("\n");
  const parts = ["### Pages that describe what this change touches"];
  if (left.length)
    parts.push(
      `Check ${left.length === 1 ? "it's" : "each is"} still right:`,
      list(left, (p) => [`- ${code(p.title)}, ${code(p.path)} (${code(p.owner_team)}, ${day(p)})`, ...fileLines(p, code).map((l) => `  - ${l}`)]),
    );
  if (done.length) parts.push("Updated in this change:", list(done, (p) => [`- ${code(p.title)}, ${code(p.path)}`]));
  if (r.others) parts.push(othersLine(r.others));
  if (r.alerts_unnamed) parts.push(unnamedLine(r.alerts_unnamed));
  return parts.join("\n\n");
}

/** As many as GitHub shows of one step. */
const NOTES_SHOWN = 10;
const NOTE_PAGES_SHOWN = 5;

/** Why a page has a note on file `f`: what comes after its title. */
const reason = (f: AffectedFile): string =>
  f.alerts ? `is the runbook of ${alertNames(f.alerts, (a) => a.alert)}` : f.files !== undefined ? `names ${f.path}/ in its sources` : f.change === "moved" ? "names its old path" : f.named_in === "sources" ? "names it in its sources" : "mentions it in its text";

/** The changed files that have pages to check, by their names now, and why each page is one: for a folder, the first in it. One the change removes has nowhere to put a note, and one whose name isn't told whole can't be found by it. */
function noted(r: Affected): [path: string, pages: Map<AffectedPage, Set<string>>][] {
  const notes = new Map<string, Map<AffectedPage, Set<string>>>();
  for (const p of toCheck(r))
    for (const f of p.files) {
      const path = f.files !== undefined ? f.first : f.change === "moved" ? f.to : f.change === "removed" ? undefined : f.path;
      if (path === undefined || path.includes(RESTRICTED)) continue;
      const pages = notes.get(path) ?? new Map<AffectedPage, Set<string>>();
      notes.set(path, pages.set(p, (pages.get(p) ?? new Set()).add(reason(f))));
    }
  return [...notes];
}

/** For each file a note is shown on, the first line the change touches in it as it is now, so the note is inside the diff. None for one that only moved, or where git in `dir`, the change's checkout, can't say. */
export async function firstLines(dir: string, r: Affected): Promise<Map<string, number>> {
  const lines = new Map<string, number>();
  try {
    const at = { ...(await checkout(dir)), head: r.head };
    const { diff } = await changes(at, r.base);
    for (const [path] of noted(r).slice(0, NOTES_SHOWN)) {
      const change = diff.get(latin1(path));
      if (change?.change === "added") lines.set(path, 1);
      if (!change?.blobs) continue;
      // Up to the first `@@ -<line>,<how many> +<line>,<how many> @@`. Where lines only went, it's the line above them: 0 at the top.
      await GIT.lines(at.top, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0", ...change.blobs], (line) => {
        const hunk = /^@@ -\S+ \+(\d+)/.exec(line);
        if (hunk) lines.set(path, Math.max(1, Number(hunk[1])));
        return !hunk;
      });
    }
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
  }
  return lines;
}

/** The report as notes on the pull request's own files: a workflow command for each that has pages to check, on its line in `lines`, or nothing. What has no note is in the summary. */
export function annotateAffected(r: Affected, lines: ReadonlyMap<string, number> = new Map()): string {
  const notes = noted(r);
  const more = notes.length - NOTES_SHOWN;
  return notes
    .slice(0, NOTES_SHOWN)
    .map(([path, pages], i) => {
      const said = [...pages].slice(0, NOTE_PAGES_SHOWN).map(([p, why]) => `${p.title}: ${[...why].join(" and ")}, so check it's still right (${p.path}, ${day(p)})`);
      if (pages.size > NOTE_PAGES_SHOWN) said.push(`and ${count(pages.size - NOTE_PAGES_SHOWN, "more page")}`);
      if (more > 0 && i === NOTES_SHOWN - 1) said.push(`${count(more, "more changed file")} ${more === 1 ? "has" : "have"} pages to check: this run's summary lists them`);
      const line = lines.get(path);
      return `::notice file=${property(path)},${line === undefined ? "" : `line=${line},`}title=${property(`Docsworth: ${count(pages.size, "page")} to check`)}::${data(said.map(printable).join("\n"))}`;
    })
    .join("\n");
}

/** A workflow command's text, and a property of one, escaped as GitHub's own `@actions/core` does: neither can end the command, or start another. */
const data = (text: string) => text.replace(/[%\r\n]/g, (c) => encodeURIComponent(c));
const property = (text: string) => data(printable(text)).replace(/[:,]/g, (c) => encodeURIComponent(c));

/** GitHub's runner takes `##[` for a command's start anywhere in a line of a log, so a path can't have it whole. */
const inLog = (path: string) => path.replaceAll("##[", "##\\[");
/** What a log says of a file whose alerts weren't read. */
export const notRead = ({ path, why }: { path: string; why: string }): string => `alerts not read: ${inLog(path)} ${why}`;

const FAILING_SHOWN = 10;
/** What a log says of the pages that `--fail` fails for (`mustEdit`), which are some of those the report lists; null where there's none. */
export function failing(r: Affected): string | null {
  const pages = toCheck(r).filter(mustEdit);
  const more = pages.length - FAILING_SHOWN;
  return pages.length ? `--fail: ${count(pages.length, "page")} this change doesn't edit: ${pages.slice(0, FAILING_SHOWN).map((p) => inLog(p.path)).join(", ")}${more > 0 ? ` and ${more} more` : ""}` : null;
}
