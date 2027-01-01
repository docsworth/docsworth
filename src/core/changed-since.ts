import { assetsDir, attachmentOwner } from "./attachments.js";
import { formatDate, parseDate, subtractDuration } from "./duration.js";
import { pageStatus } from "./gate.js";
import { gitBytesAt, READ_ONLY } from "./git.js";
import { EXTERNAL, linkPath, readDestination } from "./links.js";
import { isPage, type Page, parsePage, type Repo, resolveLink } from "./repo.js";
import { ACL_INTERNAL, COMMIT_RE, type Source } from "./schema.js";
import { cloneRemote, NO_FETCH } from "./verifications.js";

// Which citable pages say something else than when they were last verified (docs/format-spec.md,
// "Changed since it was verified"). On GitHub a change merged to a page leaves its verified date,
// so its page says so: agents still cite it, and are told. In a folder such a change makes the page
// a draft instead, so there's nothing here to say.
//
// Git is asked once per load, the first time an answer needs it, in as many calls for 3,000 pages
// as for three. It compares two versions of a page, the verified one and today's, and only where
// everyone who can see today's could see the other. It never says when a page changed, or by whom.

export interface ChangedSince {
  /** The pages, as the repo holds them, whose text isn't what was verified. */
  changed: ReadonlySet<Page>;
  /** The citable pages it couldn't be told of: never as good as unchanged. */
  untold: ReadonlySet<Page>;
  /** Of each of those, why: words that follow the page's name (`WHY`). */
  why: ReadonlyMap<Page, string>;
  /** Of the citable pages that name files (`sources`), those they named then; none for a page it can't be told of. */
  named: ReadonlyMap<Page, NamedThen>;
}

/** The files a page named as it was verified, and in its version just before: null where it was new, undefined where that can't be told. */
export interface NamedThen {
  verified: readonly Source[];
  before: readonly Source[] | null | undefined;
}

/** Why a page can't be told of: what the folder is first, then the page. They read after one page's name, or several. */
const WHY = {
  noHistory: "this folder is in no git repository with a commit git can read",
  notTop: "this folder isn't the top of its git repository",
  shallow: "this clone is shallow: run `git fetch --unshallow`",
  partial: "this is a partial clone, and this git could fetch what it lacks: use git 2.46 or later, or a full clone",
  log: "git couldn't read the history, which takes git 2.31 or later",
  sharedId: "another page has the same id",
  uncommitted: "no commit has a file at that path yet",
  unlike: "not committed as a page yet: the last commit's file there has another id, or none",
  unread: "a version can't be read: too large, with broken frontmatter, or not in this clone",
  dates: "the commit that set the verified date, or one since, is dated earlier itself",
  fetch: "the version that was verified isn't in this clone: run `git fetch`",
  behind: "this checkout is behind the version that was verified: pull the default branch",
  other: "the file that was verified was another page's",
  audience: "had another audience when verified",
  links: "where a link in the text led when it was verified can't be told",
} as const;

/** In bytes: an old version over the first isn't read, as history reads none; nor more than the second in all (tests lower it). */
export const LIMITS = { version: 1024 * 1024, all: 256 * 1024 * 1024 };

const KEPT = new WeakMap<Repo, ChangedSince>();

/** The citable pages of `repo` that changed since they were verified: worked out once for each load. */
export function changedSinceVerified(repo: Repo, now: Date): ChangedSince {
  let answer = KEPT.get(repo);
  if (!answer) KEPT.set(repo, (answer = compare(repo, now)));
  return answer;
}

/** A version of a page that was verified: its blob, the path it was at, and a commit whose tree has it there. */
interface Verified {
  blob: string;
  path: string;
  commit: string;
}

function compare(repo: Repo, now: Date): ChangedSince {
  const pages = repo.config.github.repo ? repo.pages.filter((p) => pageStatus(p, repo, now).citable) : [];
  const changed = new Set<Page>();
  const why = new Map<Page, string>();
  const at = pages.length ? headOf(repo) : { why: WHY.noHistory };
  if ("why" in at) return { changed, untold: new Set(pages), why: new Map(pages.map((p) => [p, at.why])), named: new Map() };
  const { head } = at;
  // An id two pages claim names the first of them: a record is that one's.
  const mine = pages.filter((p) => repo.byId.get(p.id) === p || void why.set(p, WHY.sharedId));
  const byDate = mine.filter((p) => !p.verification);
  const log = pageLog(repo, head, byDate);

  // Every version either way of finding one may need, by one look: its blob and its size.
  const recorded = new Map(mine.flatMap((p) => (p.verification ? [[p, `${p.verification.commit}:${p.verification.path}`] as const] : [])));
  const atHead = new Map(byDate.map((p) => [p, `${head}:${p.path}`]));
  const names = [...recorded.values(), ...atHead.values(), ...(log?.versions ?? [])];
  const objects = lookUp(repo.root, names);
  const own = new Set(mine.map((p) => p.blob));
  const read = readVersions(repo.root, objects, names, (blob) => !own.has(blob));
  for (const p of mine) if (p.blob) read.set(p.blob, p);

  const verified = new Map<Page, Verified>();
  for (const [p, name] of recorded) {
    const blob = objects.get(name);
    if (blob?.type === "blob") verified.set(p, { blob: blob.sha, path: p.verification!.path, commit: p.verification!.commit });
    else why.set(p, blob === undefined ? WHY.log : WHY.fetch);
  }
  const cut = new Set<Page>();
  const prior = new Map<Page, Verified | null | undefined>();
  for (const [p, name] of atHead) {
    // A page no commit has at its path may have been moved there, and changed, in the checkout.
    const committed = objects.get(name);
    const found = log && committed && verifiedAt(p, committed.sha, head, log, read);
    if (found) verified.set(p, found.version);
    if (found) prior.set(p, found.prior);
    if (found?.cut) cut.add(p);
    if (!found) {
      const there = committed && read.get(committed.sha);
      why.set(p, !log || committed === undefined ? WHY.log : !committed ? WHY.uncommitted : there && there.id !== p.id ? WHY.unlike : WHY.unread);
    }
  }

  /** The version `at` names, unless it isn't one of page `p`, or is one for an audience that today's readers may not be in. */
  const versionOf = (p: Page, at: Verified) => {
    const v = read.get(at.blob);
    return v && isPage(v) && v.id === p.id && (v.acl === ACL_INTERNAL || v.acl === p.acl) ? v : null;
  };
  const named = new Map<Page, NamedThen>();
  for (const [p, then] of verified) {
    if (!p.sources?.length) continue;
    // As the file has them: today's page may be the version, its pins moved by a record.
    const files = (at: Verified | undefined) => {
      const v = at && versionOf(p, at);
      return v && !v.sourcesProblem ? (v.frontmatter_sources ?? v.sources ?? []) : undefined;
    };
    const verifiedFiles = files(then);
    const was = prior.get(p);
    if (verifiedFiles) named.set(p, { verified: verifiedFiles, before: was === null ? null : files(was) });
  }

  // What's told of a page, and what's left to ask of the ones whose links alone differ.
  const told = new Set<Page>();
  const links = new Map<Page, { then: Verified; pairs: LinkPair[] }>();
  for (const [p, then] of verified) {
    const v = versionOf(p, then);
    if (!v) {
      const other = read.get(then.blob);
      why.set(p, other && other.id !== p.id ? WHY.other : other && isPage(other) ? WHY.audience : WHY.unread);
      continue;
    }
    const pairs = linksApart(v.body, p.body);
    if (!pairs) changed.add(p);
    else if (pairs.length) links.set(p, { then, pairs });
    else if (!cut.has(p)) told.add(p);
    else why.set(p, WHY.dates);
  }
  for (const [p, led] of whereLed(repo, links)) {
    if (led === "elsewhere") changed.add(p);
    else if (led === "same" && !cut.has(p)) told.add(p);
    else why.set(p, led === "same" ? WHY.dates : WHY.links);
  }

  // A record at a commit that isn't in this checkout's history: the text here is older than it, not changed since.
  const elsewhere = notIn(repo.root, head, [...new Set([...changed].flatMap((p) => (p.verification ? [p.verification.commit] : [])))]);
  for (const p of changed)
    if (p.verification && (!elsewhere || elsewhere.has(p.verification.commit))) {
      changed.delete(p);
      why.set(p, WHY.behind);
    }
  return { changed, untold: new Set(pages.filter((p) => !changed.has(p) && !told.has(p))), why, named };
}

const git = (root: string, args: string[], lines?: string[]) => {
  const r = gitBytesAt(root, [...READ_ONLY, ...args], NO_FETCH, lines && Buffer.from(lines.map((l) => `${l}\n`).join(""), "utf8"));
  return r.status === 0 ? r.stdout : null;
};

/** The checkout's HEAD; or why its history can't say: not the top of one, shallow, or a partial clone that would fetch. */
function headOf(repo: Repo): { head: string } | { why: string } {
  const out = git(repo.root, ["rev-parse", "--show-prefix", "--is-shallow-repository", "HEAD"])?.toString("utf8").split("\n");
  if (!out || !COMMIT_RE.test(out[2] ?? "")) return { why: WHY.noHistory };
  if (out[0] !== "") return { why: WHY.notTop };
  if (out[1] !== "false") return { why: WHY.shallow };
  const clone = cloneRemote(repo.root, repo.config.github.repo!);
  return clone?.readable ? { head: out[2]! } : { why: clone ? WHY.partial : WHY.log };
}

interface GitObject {
  sha: string;
  type: string;
  size: number;
}

/**
 * What each of `names` (an object id, or `<commit>:<path>`) is in git, as one call, nothing fetched:
 * null where git has none, and no entry where it couldn't be asked.
 */
function lookUp(root: string, names: readonly string[]): Map<string, GitObject | null> {
  // A line each: a file's name may hold a line break, which would put every answer after it out of step.
  const asked = [...new Set(names)].filter((n) => !n.includes("\n"));
  const out = asked.length ? git(root, ["cat-file", "--batch-check"], asked)?.toString("latin1").split("\n") : null;
  if (out?.length !== asked.length + 1) return new Map();
  return new Map(
    asked.map((name, i) => {
      const m = /^([0-9a-f]+) (\w+) (\d+)$/.exec(out[i]!);
      return [name, m && { sha: m[1]!, type: m[2]!, size: Number(m[3]) }];
    }),
  );
}

/** The versions `names` name, of those `objects` has and `wanted` takes, each parsed when first asked for. */
function readVersions(root: string, objects: ReturnType<typeof lookUp>, names: Iterable<string>, wanted = (_blob: string) => true) {
  const sizes = new Map<string, number>();
  let total = 0;
  for (const name of names) {
    const o = objects.get(name);
    if (o?.type !== "blob" || o.size > LIMITS.version || sizes.has(o.sha) || !wanted(o.sha) || total + o.size > LIMITS.all) continue;
    sizes.set(o.sha, o.size);
    total += o.size;
  }
  const texts = new Map<string, Buffer>();
  const out = sizes.size ? git(root, ["cat-file", "--batch"], [...sizes.keys()]) : null;
  let at = 0;
  if (out)
    for (const [sha, size] of sizes) {
      const start = out.indexOf(10, at) + 1;
      if (out.toString("latin1", at, start) !== `${sha} blob ${size}\n`) break;
      texts.set(sha, out.subarray(start, start + size));
      at = start + size + 1;
    }
  const parsed = new Map<string, ReturnType<typeof parsePage> | undefined>();
  return {
    set: (blob: string, page: Page) => void parsed.set(blob, page),
    /** The version, or undefined where it wasn't read. */
    get(blob: string) {
      if (!parsed.has(blob)) parsed.set(blob, texts.has(blob) ? parsePage("", texts.get(blob)!.toString("utf8")) : undefined);
      return parsed.get(blob);
    },
  };
}
type Versions = ReturnType<typeof readVersions>;

/** The pages a commit changed or took away, as they were before it, by id: each its path and blob. And one that couldn't be read, if any. */
interface Gone {
  byId: Map<string, [path: string, blob: string]>;
  unread: [path: string, blob: string] | null;
}

/** A commit, with what each page it changed was before it (null: not there), and the last commit before it that changed that path. */
interface Commit {
  sha: string;
  pages: Map<string, { before: string | null; older?: Commit }>;
  gone?: Gone;
}

interface PageLog {
  /** The last commit that changed each path. */
  last: Map<string, Commit>;
  /** Every earlier version there is. */
  versions: Set<string>;
}

/**
 * The changes to the knowledge root's pages since the earliest date one of `pages` has, along the
 * default branch (a merge as one change), a move as a page gone and one added: the commit that gave
 * a page its date is among them, unless the date was written ahead of it. Null when git can't say.
 */
function pageLog(repo: Repo, head: string, pages: readonly Page[]): PageLog | null {
  if (!pages.length) return null;
  const first = parseDate(pages.map((p) => p.last_verified).sort()[0]!);
  if (!first) return null;
  // The day before: a date is its writer's own, and a day may start there before it does in UTC.
  const since = `${formatDate(subtractDuration(first, { n: 1, unit: "d" }))}T00:00:00Z`;
  const out = git(repo.root, ["-c", "log.showRoot=true", "log", "-z", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--raw", "--no-abbrev", `--since=${since}`, "--format=%x01%H", head, "--", repo.config.knowledge_root]);
  if (!out) return null;
  const log: PageLog = { last: new Map(), versions: new Set() };
  /** The oldest commit so far that changed each path. */
  const oldest = new Map<string, Commit>();
  let commit: Commit | null = null;
  // `\x01<commit>`, then for each file `:<mode> <mode> <old> <new> <status>` and its path, each ended by a NUL.
  const fields = out.toString("utf8").split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!.replace(/^\n/, "");
    if (field.startsWith("\x01")) commit = { sha: field.slice(1), pages: new Map() };
    else if (field.startsWith(":")) {
      const path = fields[++i]!;
      const old = field.split(" ")[2]!;
      if (!commit || !path.endsWith(".md")) continue;
      const before = /^0+$/.test(old) ? null : old;
      commit.pages.set(path, { before });
      if (before) log.versions.add(before);
      const newer = oldest.get(path);
      if (newer) newer.pages.get(path)!.older = commit;
      else log.last.set(path, commit);
      oldest.set(path, commit);
    }
  }
  return log;
}

/**
 * The version of `page` that was verified, where its own date says so: going back from its file through
 * the versions with the date it has now, the last canonical one, so the one the date came with (a draft
 * may have had the same date first, or in between; one whose frontmatter was broken for a while is
 * looked past). `prior`: what the page was just before it; null where it wasn't, undefined where the log
 * doesn't say. `cut`: the log ends before that commit, so an earlier change could be missed. Null where a
 * version on the way can't be read, or the file at HEAD is another page: this one was moved there since.
 */
function verifiedAt(page: Page, atHead: string, head: string, log: PageLog, read: Versions): { version: Verified; prior: Verified | null | undefined; cut: boolean } | null {
  // The file as it was loaded, which may hold a change no commit has.
  let version: Verified = { blob: page.blob!, path: page.path, commit: head };
  let before: Verified | null = { blob: atHead, path: page.path, commit: head };
  let prior: Verified | null | undefined = before;
  let wrote = log.last.get(page.path);
  if (read.get(atHead)?.id !== page.id) return null;
  for (;;) {
    const v = read.get(before.blob);
    if (!v) return null;
    if (isPage(v) && v.last_verified !== page.last_verified) return { version, prior, cut: false };
    // Where its links led is as of the commit that wrote it, not of the one that changed it later.
    const dated = isPage(v) && v.status === "canonical";
    if (dated) version = wrote ? { ...before, commit: wrote.sha } : before;
    if (!wrote) return { version, prior: dated ? undefined : prior, cut: isPage(v) };
    before = beforeCommit(wrote, before.path, page.id, read);
    if (dated) prior = before;
    if (!before) return { version, prior, cut: false };
    wrote = wrote.pages.get(before.path)!.older;
  }
}

/**
 * What page `id`, at `path` after `commit`, was before it: at that path, or at another, moved from
 * there; else a file there that said no id (its frontmatter broken, or none yet). Null where it wasn't.
 */
function beforeCommit(commit: Commit, path: string, id: string, read: Versions): Verified | null {
  const at = (path: string, blob: string): Verified => ({ blob, path, commit: `${commit.sha}^1` });
  const here = commit.pages.get(path)!.before;
  if (here && read.get(here)?.id === id) return at(path, here);
  if (!commit.gone) {
    commit.gone = { byId: new Map(), unread: null };
    for (const [p, { before }] of commit.pages) {
      if (!before) continue;
      const was = read.get(before);
      if (!was) commit.gone.unread ??= [p, before];
      else if (was.id && !commit.gone.byId.has(was.id)) commit.gone.byId.set(was.id, [p, before]);
    }
  }
  // Created here, unless it was one that couldn't be read: that can't say it wasn't.
  const from = commit.gone.byId.get(id) ?? commit.gone.unread;
  if (from) return at(...from);
  return here && read.get(here)!.id === undefined ? at(path, here) : null;
}

type LinkPair = readonly [then: string, now: string];

/**
 * What comes before a link's destination, `](` or a definition's `]:`, and the destination: in angle
 * brackets, or with no space and its parentheses in pairs. Linear: each part ends where the next can start.
 */
const DESTINATION = /(\](?:\(|:)[ \t]*)(<[^<>]*>|[^\s<>()]*(?:\([^\s<>()]*\)[^\s<>()]*)*)/;

/**
 * Null where two texts differ in more than where their links go; else each pair of destinations
 * that differ, none where they're one text. Line endings aside: a checkout may have Windows' own.
 */
function linksApart(then: string, now: string): LinkPair[] | null {
  const [a, b] = [then, now].map((t) => t.replace(/\r\n/g, "\n").split("\n")) as [string[], string[]];
  if (a.length !== b.length) return null;
  const pairs: LinkPair[] = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    // The text between, what opens a destination, and the destination, over and over.
    const [x, y] = [a[i]!.split(DESTINATION), b[i]!.split(DESTINATION)];
    if (x.length !== y.length) return null;
    for (let k = 0; k < x.length; k++) {
      if (x[k] === y[k]) continue;
      if (k % 3 !== 2) return null;
      pairs.push([x[k]!, y[k]!]);
    }
  }
  return pairs;
}

/**
 * Where each page's differing links led when it was verified, and lead now: all to the `same` page, by
 * its id, or attachment of it, wherever each is now; one `elsewhere`; or it can't be told of one. That
 * they're the same is what a move leaves, in the page it moves and in those that link to it, and it's
 * no change to what they say.
 */
function whereLed(repo: Repo, links: ReadonlyMap<Page, { then: Verified; pairs: readonly LinkPair[] }>): Map<Page, "same" | "elsewhere" | "untold"> {
  /** The page a path under the repo is, or is an attachment of, and which one: null for anything else. */
  const fileOf = (path: string) => {
    const owner = path.endsWith(".md") ? path : attachmentOwner(path);
    return owner && !path.startsWith("../") ? { owner, rest: path === owner ? "" : path.slice(assetsDir(owner).length) } : null;
  };
  /** Of a page, each pair it needs git for: the page that was there then, and the id there now; null if one leads elsewhere. */
  const asks = (page: Page, { then, pairs }: { then: Verified; pairs: readonly LinkPair[] }) => {
    const out: { was: string; id: string }[] = [];
    for (const [a, b] of pairs) {
      const [was, is] = [a, b].map((d) => (d.startsWith("<") ? readDestination(d.slice(1, -1), true) : readDestination(d, false))) as [string, string];
      if (EXTERNAL.test(was) || EXTERNAL.test(is)) return null;
      const [from, to] = [linkPath(was), linkPath(is)];
      if (!from || !to || was.slice(from.length) !== is.slice(to.length)) return null;
      const [t0, t1] = [resolveLink(then.path, from), resolveLink(page.path, to)];
      // Written another way, from where the page is now.
      if (t0 === t1) continue;
      const [f0, f1] = [fileOf(t0), fileOf(t1)];
      const id = f1 && repo.byPath.get(f1.owner)?.id;
      if (!f0 || !id || f0.rest !== f1.rest) return null;
      out.push({ was: `${then.commit}:${f0.owner}`, id });
    }
    return out;
  };
  const asked = new Map([...links].map(([p, l]) => [p, asks(p, l)] as const));
  const names = [...asked.values()].flatMap((a) => a?.map((x) => x.was) ?? []);
  const objects = lookUp(repo.root, names);
  const read = readVersions(repo.root, objects, names);
  const led = ({ was, id }: { was: string; id: string }) => {
    // Null where nothing was there; undefined where it wasn't asked about, wasn't read, or said no id.
    const object = objects.get(was);
    const then = object && read.get(object.sha)?.id;
    return then === undefined ? "untold" : then === id ? "same" : "elsewhere";
  };
  return new Map(
    [...asked].map(([p, a]) => {
      const all = a ? a.map(led) : ["elsewhere" as const];
      return [p, all.includes("elsewhere") ? "elsewhere" : all.includes("untold") ? "untold" : "same"] as const;
    }),
  );
}

/** Of `commits`, those not in `head`'s history; null when git can't say. One that's a tree, which a record can name, is passed over. */
function notIn(root: string, head: string, commits: readonly string[]): Set<string> | null {
  if (!commits.length) return new Set();
  const out = git(root, ["rev-list", "--stdin"], [...commits, `^${head}`]);
  return out && new Set(out.toString("latin1").split("\n"));
}
