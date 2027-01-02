import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { type Codeowners, loadCodeowners } from "./codeowners.js";
import { type Config, loadConfig, pageFolders } from "./config.js";
import { splitFrontmatter, writtenFields } from "./frontmatter.js";
import type { WrittenFields } from "./page-fields.js";
import { amongPages, type FieldIssue, type Frontmatter, parseSources, type Source, truthProblem, validateFrontmatter } from "./schema.js";
import { applyRecords, contains, readRecords, type RecordsHooks, type Remembered, type Verification, type VerificationRecord } from "./verifications.js";
import { copiesStamp, copyIdOf, listCopies, readCopy } from "./verified-copies.js";
import { gitBlobSha } from "./writes.js";

export interface Page extends Frontmatter {
  /** Repo-relative posix path, e.g. `knowledge/runbooks/deploy.md`. */
  path: string;
  body: string;
  headings: string[];
  /** Relative markdown link targets as written (anchors stripped). */
  links: string[];
  sha256: string;
  unknownFields: string[];
  /** Its frontmatter `slug`, if a string: where a docs site serves it (`siteRoute`). Not in the format; read for redaction and lint. */
  slug?: string;
  /** The files it describes (`sources`), when it names any; empty when the field is malformed. */
  sources?: Source[];
  /** Why `sources` is malformed: lint's error, and the check's "not checked". The page still loads. */
  sourcesProblem?: string;
  /** Where it says its truth lives: `page`, `code` (the files in `sources`), or a link. Absent where it doesn't say. */
  source_of_truth?: string;
  /** Why the field is malformed: lint's error. The page still loads, as one that doesn't say. */
  truthProblem?: string;
  /** The values it has for its collection's fields (`fields`), as written. What they're of is the config's to say (`collectionAt`). */
  fields?: WrittenFields;
  /** Why `fields` holds none: lint's warning. */
  fieldsProblem?: string;
  /**
   * Set when a verification record counts for the page (verifications.ts): then `last_verified` is
   * the record's date, and this says whose it is. The file's own date is `frontmatter_verified`.
   */
  verification?: Verification;
  frontmatter_verified?: string;
  /** For a day gone by (`--as-of`): `last_verified` came after it, so by then the page isn't known to have been verified (`markVerifiedSince`). */
  verified_since?: true;
  /** The file's own `sources`, when a record moved one of their pins (`sources` has the moved ones). */
  frontmatter_sources?: Source[];
  /**
   * The git blob id of the bytes this load parsed (`loadRepo`): which version of the file the page
   * is. A write compares it with the file where it lands; absent from a page built elsewhere.
   */
  blob?: string;
}

export interface InvalidPage {
  path: string;
  /** The `id` field if present and a string, so lint can still report duplicates. */
  id?: string;
  /** The `slug` field if a string: redaction hides the route it gives the page too. */
  slug?: string;
  issues: FieldIssue[];
  /** As a page's: the blob id of the bytes the load read. */
  blob?: string;
}

export interface Repo {
  root: string;
  config: Config;
  codeowners: Codeowners;
  pages: Page[];
  invalid: InvalidPage[];
  byId: Map<string, Page>;
  byPath: Map<string, Page>;
  /** Where the verification records applied to the pages came from (`loadRepo`). */
  records?: RepoRecords;
  /**
   * Local mode: each draft page whose verified copy agents are answered from, to that copy, parsed
   * as a page at the draft's path (`servedCopy`). `pages`, `byId` and `byPath` stay the files: only
   * agents' reads look here, through `served`.
   */
  verified?: ReadonlyMap<Page, Page>;
  /** Local mode: each copy no page is answered from, and why, for lint. */
  copies?: CopyReport[];
  /** Local mode: every copy file this load saw, by page id: its blob, or "other" (`copyBlobs`). */
  copyBlobs?: ReadonlyMap<string, string>;
  /**
   * Local mode: the pages or the copies changed while this load read them, so it serves no copy
   * (a page read at one path with a copy written for another would be answered from), and nothing
   * may be built on which copies it has (a move's rewrites).
   */
  copiesUnsettled?: boolean;
}

/** A copy in `.knowledge/verified/` that no page is answered from, and why. */
export interface CopyReport {
  path: string;
  problem: string;
}

/** What `loadRepo` read of the records branch, for the loader to tell when to load again. */
export interface RepoRecords {
  /** The clone's common git directory, the remote that names `github.repo`, and the commit read; null where there was none. */
  commonDir: string | null;
  remote: string | null;
  commit: string | null;
  /** `recordsStamp`, taken before the ref was read; "" when nothing was read. */
  stamp: string;
  /** A record was set aside only for being dated after the load's day: a later day may count it. */
  futureIgnored: boolean;
  /** Remembered writes (`LoadOptions.remembered`) the records commit contains, which the loader can forget. */
  contained: string[];
  /** Remembered writes it doesn't contain yet: served from memory, so an answer names them too. */
  pending: string[];
}

// Linear without bounds on what a link may hold (main had none, and lint reads every link):
// each span stops where the next of its kind could start. Link text stops at a `[`, so `[a`
// repeated can't make each `[` scan on (to the end of the page: 1.1 s for 64 KB); the
// destination is matched once, in a lookahead, and never given back character by
// character (`[a](` repeated retried every length); an angle destination stops at `<`
// (CommonMark), a plain one at `[`. A title runs to its own closer; one in parentheses
// holds no unescaped `(` (CommonMark), so it stops there too. Only a definition's label is
// bounded, at CommonMark's 999 characters.
const TITLE = String.raw`(?:\s+(?:"[^"]*"|'[^']*'|\((?:[^()\\]|\\.)*\)))?`;
const LINK_RE = new RegExp(String.raw`!?\[[^\][]*\]\(\s*(?=(<[^<>\n]*>|[^)\s[]+))\1${TITLE}\s*\)`, "g");
const REF_DEF_RE = new RegExp(String.raw`^ {0,3}\[[^\][\n]{1,999}\]:[ \t]*(?=(<[^<>\n]*>|\S+))\1${TITLE}[ \t]*$`, "gm");
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;

/** Relative link targets (inline and reference definitions), without query or fragment. */
export function extractLinks(body: string): string[] {
  const out: string[] = [];
  for (const m of [...body.matchAll(LINK_RE), ...body.matchAll(REF_DEF_RE)]) {
    const target = m[1]!.replace(/^<|>$/g, "");
    if (EXTERNAL.test(target)) continue;
    const path = target.split(/[?#]/)[0]!;
    if (path) out.push(path);
  }
  return out;
}

export function extractHeadings(body: string): string[] {
  return body
    .split(/\r?\n/)
    .filter((l) => /^#{1,6}\s/.test(l))
    .map((l) => l.replace(/^#{1,6}\s+/, "").trim());
}

/**
 * The page a folder opens with, of the pages in it: its index.md, else its README.md, which GitHub
 * and MkDocs show there too. The knowledge root's is the root map.
 */
export function folderIndex<T extends { path: string }>(inDir: readonly T[]): T | undefined {
  const named = (name: RegExp) => inDir.find((p) => name.test(posix.basename(p.path)));
  return named(/^index\.md$/i) ?? named(/^readme\.md$/i);
}

/** Resolve a relative link from a page to a repo-relative posix path. */
export function resolveLink(fromPath: string, target: string): string {
  let t = target;
  try {
    t = decodeURI(target);
  } catch {
    /* malformed escape: resolve as written */
  }
  return t.startsWith("/") ? posix.normalize(t.slice(1)) : posix.normalize(posix.join(posix.dirname(fromPath), t));
}

/** The markdown files under `dir` that `loadRepo` reads, skipping dot-directories. */
export function walkMarkdown(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const abs = join(dir, e.name);
    if (e.isDirectory()) return e.name.startsWith(".") ? [] : walkMarkdown(abs);
    return e.isFile() && e.name.endsWith(".md") ? [abs] : [];
  });
}

/** `quiet` as `splitFrontmatter`'s: no YAML warning, which quotes the page's line on stderr. */
export function parsePage(path: string, text: string, { quiet = false } = {}): Page | InvalidPage {
  const doc = splitFrontmatter(text, { quiet });
  if (!doc.data) return { path, issues: [{ field: "(frontmatter)", message: doc.error ?? "missing frontmatter" }] };
  const rawId = typeof doc.data.id === "string" ? doc.data.id : undefined;
  const slug = typeof doc.data.slug === "string" ? { slug: doc.data.slug } : {};
  const v = validateFrontmatter(doc.data);
  if (!v.ok) return { path, id: rawId, ...slug, issues: v.issues };
  const parsed = doc.data.sources === undefined ? null : parseSources(doc.data.sources);
  const sources = !parsed ? {} : "problem" in parsed ? { sources: [], sourcesProblem: parsed.problem } : { sources: parsed.sources };
  // Out of the schema as `sources` is, and for the same reason: it never decides what is served or cited.
  const told = doc.data.source_of_truth;
  const problem = told === undefined ? null : truthProblem(told);
  const truth = told === undefined ? {} : problem ? { truthProblem: `\`source_of_truth\` ${problem}` } : { source_of_truth: told as string };
  return {
    ...v.value,
    ...slug,
    ...sources,
    ...truth,
    ...writtenFields(text, doc.data),
    path,
    body: doc.body,
    headings: extractHeadings(doc.body),
    links: extractLinks(doc.body),
    sha256: createHash("sha256").update(text).digest("hex"),
    unknownFields: v.unknownFields,
  };
}

/**
 * The knowledge repository, and where in it the pages are, for the rule on which of its files a page may
 * name (`outsidePages`): each folder as the config names it and, where that's a symbolic link, as git has it.
 */
export function knowledgeOf(root: string, config: Config): { knowledgeRepo?: string; pageFolders: string[] } {
  const inGit = (folder: string) => {
    try {
      return [relative(realpathSync(root), realpathSync(join(root, folder))).split(sep).join("/")];
    } catch {
      return []; // not there
    }
  };
  return { knowledgeRepo: config.github.repo, pageFolders: pageFolders(config).flatMap((folder) => [folder, ...inGit(folder)]) };
}

/**
 * A source among the knowledge repo's own pages is refused, by slug here and by id where the check
 * reads GitHub. The problem names the entry by its index, never its path.
 */
function refusePages(page: Page, { knowledgeRepo, pageFolders }: ReturnType<typeof knowledgeOf>): void {
  for (const [i, s] of (page.sources ?? []).entries()) {
    const why = s.repo.toLowerCase() === knowledgeRepo?.toLowerCase() ? amongPages(s.path, pageFolders) : null;
    if (!why) continue;
    page.sources = [];
    page.sourcesProblem = `\`sources[${i}]\` is ${why}`;
    return;
  }
}

export function isPage(p: Page | InvalidPage): p is Page {
  return (p as Page).sha256 !== undefined;
}

export interface LoadOptions extends RecordsHooks {
  /** The day records are judged on: one dated after it doesn't count. The evaluation clock, `--as-of` included. */
  now?: Date;
  /** Each page id's records, first preferred, in place of reading the clone's (tests). */
  records?: ReadonlyMap<string, readonly VerificationRecord[]>;
  /**
   * Records this server wrote: each is preferred to the clone's for its page until the records
   * commit contains its write, whatever the dates say (both still have to count).
   */
  remembered?: readonly Remembered[];
  /**
   * Local mode: the stamps of the pages and the copies, taken before anything was read (the shared
   * loader takes them for itself). Taken here when absent.
   */
  stamps?: { pages: string; copies: string };
  /** Say nothing of a page's YAML on stderr, for a caller whose output is read by people who can't see every page. */
  quiet?: boolean;
  /** Run after the pages are read, before the copies (tests). */
  afterPages?: () => void;
}

/**
 * Agents' version of `page`: its verified copy while one is served (local mode, a change waiting),
 * else the page itself. Taken only after the page was resolved and checked as the file: the copy
 * has the file's id, owner and audience (`servedCopy`), so the ACL reads the same either way.
 */
export function served(repo: Repo, page: Page): Page {
  return repo.verified?.get(page) ?? page;
}

/**
 * The copy agents are answered from in place of `page`, or why there's none. Only for a draft (the
 * draft rule made it one), and only a copy that is canonical and has the page's id, owner and
 * audience: an audience narrowed by hand since, or an owner changed, isn't answered with the copy's
 * text. Parsed at the draft's path, so its links resolve where the page is now.
 */
export function servedCopy(page: Page, bytes: Buffer, opts?: { quiet?: boolean }): { page: Page } | { problem: string } {
  if (page.status !== "draft") return { problem: `its page \`${page.id}\` isn't a draft` };
  const parsed = parsePage(page.path, bytes.toString("utf8"), opts);
  if (!isPage(parsed)) return { problem: "isn't a valid page" };
  if (parsed.status !== "canonical") return { problem: "isn't canonical" };
  if (parsed.id !== page.id) return { problem: `its id isn't its page's (\`${page.id}\`)` };
  if (parsed.owner_team !== page.owner_team) return { problem: `its owner_team isn't its page's (\`${page.id}\`)` };
  if (parsed.acl !== page.acl) return { problem: `its acl isn't its page's (\`${page.id}\`)` };
  parsed.blob = gitBlobSha(bytes);
  return { page: parsed };
}

/**
 * Load a knowledge repo from disk. Pages with invalid frontmatter are kept out of
 * `pages` (nothing downstream may serve them) and reported in `invalid` for the linter.
 * Verification records are applied to the pages before anything reads them.
 */
export function loadRepo(root: string, config: Config = loadConfig(root), opts: LoadOptions = {}): Repo {
  const local = !config.github.repo;
  // Before anything is read: a page or copy changed while they're read shows as a change. With no
  // copy yet, the pages needn't be stamped: one appearing changes the copies' stamp.
  const before = !local ? null : (opts.stamps ?? stampsNow(root, config));
  const knowledgeDir = join(root, config.knowledge_root);
  const pages: Page[] = [];
  const invalid: InvalidPage[] = [];
  for (const abs of walkMarkdown(knowledgeDir).sort()) {
    const path = relative(root, abs).split(sep).join("/");
    // The bytes once: parsed as text, and hashed as git hashes a blob, so the blob is the file's.
    const bytes = readFileSync(abs);
    const parsed = parsePage(path, bytes.toString("utf8"), opts);
    parsed.blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    (isPage(parsed) ? pages : invalid).push(parsed as never);
  }
  const knowledge = knowledgeOf(root, config);
  for (const p of pages) refusePages(p, knowledge);
  const records: RepoRecords = { commonDir: null, remote: null, commit: null, stamp: "", futureIgnored: false, contained: [], pending: [] };
  let candidates = opts.records;
  if (!candidates) {
    const read = readRecords(root, config.github.repo, pages.map((p) => p.id), opts);
    if (read) Object.assign(records, { commonDir: read.commonDir, remote: read.remote, commit: read.commit, stamp: read.stamp });
    const remembered = (opts.remembered ?? []).filter((r) => {
      const held = read?.commit ? contains(root, r.written, read.commit) : false;
      (held ? records.contained : records.pending).push(r.written);
      return !held;
    });
    const all = new Map<string, VerificationRecord[]>();
    for (const r of remembered) all.set(r.record.id, [...(all.get(r.record.id) ?? []), r.record]);
    for (const [id, r] of read?.records ?? []) all.set(id, [...(all.get(id) ?? []), r]);
    candidates = all;
  }
  records.futureIgnored = applyRecords(pages, candidates, opts.now ?? new Date()).futureIgnored;
  const byId = new Map<string, Page>();
  for (const p of pages) if (!byId.has(p.id)) byId.set(p.id, p);
  opts.afterPages?.();
  const copies = before ? loadCopies(root, config, byId, before, opts) : null;
  return {
    root,
    config,
    codeowners: loadCodeowners(root),
    pages,
    invalid,
    byId,
    byPath: new Map(pages.map((p) => [p.path, p])),
    records,
    ...(copies ?? {}),
  };
}

function stampsNow(root: string, config: Config): { pages: string; copies: string } {
  const copies = copiesStamp(root);
  return { copies: copies.stamp, pages: copies.count ? pagesStamp(root, config) : "" };
}

/**
 * The verified copies (local mode): each draft's that's served, and every other copy with why not.
 * If the pages or the copies changed since `before`, none is served: the load may hold a page read
 * before a move and a copy written after it, whose links would resolve from the wrong place.
 */
function loadCopies(root: string, config: Config, byId: ReadonlyMap<string, Page>, before: { pages: string; copies: string }, opts: LoadOptions): Pick<Repo, "verified" | "copies" | "copiesUnsettled" | "copyBlobs"> {
  const verified = new Map<Page, Page>();
  const copies: CopyReport[] = [];
  const copyBlobs = new Map<string, string>();
  const listing = listCopies(root);
  copies.push(...listing.problems);
  for (const p of listing.problems) {
    const id = copyIdOf(p.path);
    if (id) copyBlobs.set(id, "other");
  }
  for (const file of listing.files) {
    const page = byId.get(file.id);
    const bytes = readCopy(root, file);
    copyBlobs.set(file.id, bytes ? gitBlobSha(bytes) : "other");
    const r = !page ? { problem: "names no page" } : !bytes ? { problem: "can't be read" } : servedCopy(page, bytes, opts);
    if ("page" in r) verified.set(page!, r.page);
    else copies.push({ path: file.path, problem: r.problem });
  }
  if (!verified.size) return { verified, copies, copyBlobs };
  if (copiesStamp(root).stamp === before.copies && pagesStamp(root, config) === before.pages) return { verified, copies, copyBlobs };
  return { verified: new Map(), copies, copyBlobs, copiesUnsettled: true };
}

/**
 * The pages under the knowledge root as stat sees them, the ones `loadRepo` reads: each one's path,
 * size, inode, and modification and change times, hashed. A write sets a file's change time (no
 * call sets it back), so two stamps differ when a page was added, removed, renamed or written
 * between them.
 */
export function pagesStamp(root: string, config: Config): string {
  const h = createHash("sha256");
  for (const abs of walkMarkdown(join(root, config.knowledge_root)).sort()) {
    try {
      const s = statSync(abs, { bigint: true });
      h.update(`${abs}\0${s.size}\0${s.ino}\0${s.mtimeNs}\0${s.ctimeNs}\0`);
    } catch {
      h.update(`${abs}\0gone\0`); // removed since it was listed
    }
  }
  return h.digest("hex");
}

/** Latest mtime under the knowledge dir; the MCP server uses it to detect edits. */
export function knowledgeMtime(root: string, config: Config): number {
  return walkMarkdown(join(root, config.knowledge_root)).reduce((max, f) => Math.max(max, statSync(f).mtimeMs), 0);
}
