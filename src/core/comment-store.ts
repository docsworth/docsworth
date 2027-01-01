import { lstatSync, mkdirSync, readdirSync, type Stats } from "node:fs";
import { join } from "node:path";
import { writeAtomically } from "./atomic-write.js";
import { audiencesOf, COMMENTS_BRANCH, COMMENTS_READ_MAX, type CommentsFile, parseComments, serializeComments } from "./comments.js";
import { FOLLOWED_DIR, FOLLOWED_READ_MAX, type FollowedFile, parseFollowed, serializeFollowed } from "./followed.js";
import { readRegular } from "./regular-file.js";
import { ID_RE, SLUG_RE } from "./schema.js";
import { cloneRemote, contains, fetchRef, filesAt, readBlobs, type RecordsHooks, recordsStamp, resolveBranch, trackingRef } from "./verifications.js";

// Where a server's comments come from, one store for each repo it serves (RepoLoader's).
//
// On GitHub: from the clone, never GitHub's API. The branch as the clone last fetched it, and over
// it the files this server wrote since. Opening a page starts a fetch in the background, at most one
// a minute. In local mode: from `.knowledge/comments/` in the folder, which ignores itself.
//
// A file that can't be read is said to be (`unread`), and so is a branch never fetched: neither
// looks like a page with no comments.

/** At most one fetch in this long, however many pages are opened. */
export const COMMENTS_FETCH_MS = 60_000;
/** The clone's remotes are asked for again after this long, whatever its stamp says: a config file it includes can change unseen. */
const REMOTE_MS = 30_000;
/** All of a repo's comments past this aren't read at once: the overview says its list is short. */
const ALL_MAX = 32 * 1024 * 1024;

export const LOCAL_DIR = ".knowledge/comments";
const NAME_MAX = 255;

/** Git reading comments is waited for this long (ms), then they're said not to be read: a page's own text never waits on them for more. */
const GIT_WAIT_MS = 10_000;
/** After it was, `known` doesn't ask git for this long (ms): or each page with comments would wait again, and be known by it. */
const ASK_AGAIN_MS = 60_000;
/** `known` reads files of up to this in all at a time: about 4 KB on each of 1,000 pages. */
const TOGETHER_MAX = 4 * 1024 * 1024;

/** A page's comments: a file, none yet, or why they can't be read. */
export type CommentsRead = { file: CommentsFile | null } | { unread: string };

export interface FetchState {
  /** A fetch is running: asking again soon may show more. */
  checking: boolean;
  /** When the last fetch that worked was started, or null where none has since this server started. */
  fetched_at: string | null;
  /** The last one didn't work: the clone's own git access, say. */
  failed: boolean;
}

/** A local write refused: something in the way that isn't the folder's own. */
export class LocalCommentsRefusal extends Error {}

const TOO_LARGE = "this page's comments file is too large to read";
const NOT_HERE = "this server's clone is a partial one, without this page's comments";
const NOT_READ = "this page's comments file can't be read; a newer Docsworth may have written it";
/** What's said of a file that's there: the other reasons say that no one knows of any. */
const THERE: readonly string[] = [TOO_LARGE, NOT_HERE, NOT_READ];

interface Clone {
  commonDir: string;
  remote: string | null;
  readable: boolean;
  commit: string | null;
  stamp: string;
  at: number;
}

export interface StoreOptions {
  /** `fetchRef`, or a test's. */
  fetch?: (root: string, remote: string, refspec: string, opts: { prune?: boolean }) => Promise<boolean>;
  /** The real clock, or a test's (ms). */
  clock?: () => number;
  hooks?: RecordsHooks;
  /** The most bytes of files read at once, for every page's comments, or a test's. */
  atOnce?: number;
  /** Whoever asks has the clone itself (`docsworth stale`): `known` may tell a page with comments it can't read from one with none. */
  open?: boolean;
  /** GIT_WAIT_MS, or a test's. */
  gitWait?: number;
}

export class CommentStore {
  private clone: Clone | null = null;
  /** The branch's files at `commit`, and each page's parsed, with the blob it was: a new commit reads only what changed. By page too, since one file under two pages' names is only one's. */
  private listed: { commit: string; files: Map<string, { sha: string; size: number | null }>; together?: boolean; failed?: number } | null = null;
  private parsed = new Map<string, { sha: string; file: CommentsFile | null }>();
  /** What this server wrote, by page: the file, the commit, and which write it was. */
  private readonly written = new Map<string, { file: CommentsFile; commit: string; order: number; missing?: string }>();
  /** The same of who followed a page (followed.ts), which is kept beside its comments and fetched with them. */
  private followedAt: { commit: string; files: Map<string, { sha: string; size: number | null }>; parsed: Map<string, FollowedFile | null> } | null = null;
  private readonly writtenFollowed = new Map<string, { file: FollowedFile; commit: string; order: number }>();
  private writes = 0;
  private queue: Promise<void> = Promise.resolve();
  private fetching: Promise<void> | null = null;
  private lastStart = Number.NEGATIVE_INFINITY;
  private lastOk: number | null = null;
  private failed = false;

  constructor(
    private readonly root: string,
    private readonly opts: StoreOptions = {},
  ) {}

  private clock(): number {
    return (this.opts.clock ?? Date.now)();
  }

  /** The clone as it is: asked of git again when a file git moves a ref by has changed. */
  private cloneNow(githubRepo: string): Clone | null {
    const c = this.clone;
    if (c && this.clock() - c.at < REMOTE_MS && recordsStamp(c.commonDir, c.remote, COMMENTS_BRANCH) === c.stamp) return c;
    const found = cloneRemote(this.root, githubRepo, this.opts.hooks);
    if (!found) return (this.clone = null);
    // Stamped before the ref is read, so one that moves meanwhile is seen next time.
    const stamp = recordsStamp(found.commonDir, found.remote, COMMENTS_BRANCH);
    const commit = found.remote && found.readable ? resolveBranch(this.root, found.remote, COMMENTS_BRANCH) : null;
    return (this.clone = { ...found, commit, stamp, at: this.clock() });
  }

  /** The branch's files at `commit`, by page id. */
  private filesOf(commit: string): Map<string, { sha: string; size: number | null }> | null {
    if (this.listed?.commit === commit) return this.listed.files;
    const at = filesAt(this.root, commit, "pages");
    if (!at) return null;
    const files = new Map([...at].filter(([name]) => name.endsWith(".json") && ID_RE.test(name.slice(0, -5))).map(([name, f]) => [name.slice(0, -5), f]));
    this.listed = { commit, files };
    for (const [id, p] of this.parsed) if (files.get(id)?.sha !== p.sha) this.parsed.delete(id);
    return files;
  }

  /** Read and parse the files of `ids` not yet read. False where git couldn't. */
  private parse(files: Map<string, { sha: string; size: number | null }>, ids: readonly string[]): boolean {
    const wanted = new Map<string, string>();
    for (const id of ids) {
      const f = files.get(id);
      if (f && f.size !== null && f.size <= COMMENTS_READ_MAX && !this.parsed.has(id)) wanted.set(id, f.sha);
    }
    const bytes = readBlobs(this.root, [...new Set(wanted.values())], COMMENTS_READ_MAX, this.opts.gitWait ?? GIT_WAIT_MS);
    if (!bytes) return false;
    for (const [id, sha] of wanted) {
      const b = bytes.get(sha);
      if (b) this.parsed.set(id, { sha, file: parseComments(b, id) });
    }
    return true;
  }

  /** This server's own write of page `id`, while the clone may not have it: until the branch there contains it, or a fetch begun after it has brought whatever the branch is. */
  private own(id: string, commit: string | null): CommentsFile | null {
    const w = this.written.get(id);
    if (!w) return null;
    if (commit !== null && w.missing !== commit) {
      if (contains(this.root, w.commit, commit)) {
        this.written.delete(id);
        return null;
      }
      w.missing = commit;
    }
    return w.file;
  }

  /** Page `id`'s comments. `githubRepo` null: local mode, from the folder. */
  read(id: string, githubRepo: string | null): CommentsRead {
    return githubRepo === null ? this.readLocal(id) : this.readFrom(this.cloneNow(githubRepo), id, githubRepo);
  }

  private readFrom(clone: Clone | null, id: string, githubRepo: string): CommentsRead {
    const own = this.own(id, clone?.commit ?? null);
    if (own) return { file: own };
    if (!clone) return { unread: "this server's folder isn't a git clone, so it has no comments to read" };
    if (!clone.remote) return { unread: `this server's clone has no remote for ${githubRepo}, where comments are kept` };
    if (!clone.readable) return { unread: "this server's clone is a partial one, which comments can't be read from with this git" };
    if (!clone.commit) return this.lastOk === null ? { unread: "this server hasn't fetched the comments yet" } : { file: null };
    const files = this.filesOf(clone.commit);
    if (!files) return { unread: NOT_READ };
    const f = files.get(id);
    if (!f) return { file: null };
    if (f.size === null) return { unread: NOT_HERE };
    if (f.size > COMMENTS_READ_MAX) return { unread: TOO_LARGE };
    const file = this.parse(files, [id]) ? this.parsed.get(id)?.file : null;
    return file ? { file } : { unread: NOT_READ };
  }

  /**
   * Reads the next of the branch's files not read yet, up to TOGETHER_MAX, in the branch's own order; true once every
   * one that can be read is. Never by what page is asked about: that page's answer, or the time it took, would say that it
   * has comments, of whatever audience.
   */
  private gather(files: Map<string, { sha: string; size: number | null }>): boolean {
    const at = this.listed!;
    if (at.together) return true;
    if (at.failed !== undefined && Date.now() - at.failed <= ASK_AGAIN_MS) return false;
    // One this clone hasn't got (a partial one's), or more than is kept in memory: none is read, and nothing said of any.
    const able = [...files].filter(([, f]) => f.size === null || f.size <= COMMENTS_READ_MAX);
    if (able.some(([, f]) => f.size === null) || able.reduce((n, [, f]) => n + f.size!, 0) > (this.opts.atOnce ?? ALL_MAX)) return false;
    const left = able.filter(([id]) => !this.parsed.has(id));
    let size = 0;
    const next = left.filter(([, f]) => this.opts.open || (size += f.size!) <= TOGETHER_MAX).map(([id]) => id);
    const read = this.parse(files, next) && next.every((id) => this.parsed.has(id));
    at.failed = read ? undefined : Date.now();
    return (at.together = read && next.length === left.length);
  }

  /**
   * Page `id`'s file, for what's said of a page's problems beside the page itself: null where there's none
   * that's known of, `unread` where that can't be told. It never throws, and never fetches: the
   * clone's own fetch brings the comments with the pages.
   *
   * On GitHub it's `unread` for every page, with comments or without, until all of them are read (`gather`), and
   * where git can't read them. After that only for a page whose own file no Docsworth like this one writes.
   */
  known(id: string, githubRepo: string | null): CommentsFile | null | "unread" {
    try {
      const commit = githubRepo === null ? null : this.cloneNow(githubRepo)?.commit;
      if (commit) {
        // What this server wrote, on every page and not on this one: seeing whether the branch has it yet is a call of git.
        for (const page of [...this.written.keys()]) this.own(page, commit);
        const files = this.filesOf(commit);
        if (!files) return "unread";
        if (!this.gather(files) && (!this.opts.open || (files.has(id) && this.listed!.failed !== undefined))) return "unread";
      }
      const read = this.read(id, githubRepo);
      return "file" in read ? read.file : THERE.includes(read.unread) ? "unread" : null;
    } catch {
      return "unread";
    }
  }

  /** Every page's comments that can be read, of the pages `has` admits, by page id; `short`: there were more than are read at once, or some that can't be. */
  readAll(has: (id: string) => boolean, githubRepo: string | null): { files: Map<string, CommentsFile>; short: boolean } {
    const out = new Map<string, CommentsFile>();
    let short = false;
    const take = (id: string, r: CommentsRead) => {
      if ("unread" in r) short = true;
      else if (r.file?.comments.length) out.set(id, r.file);
    };
    if (githubRepo === null) {
      for (const id of this.localIds().filter(has)) take(id, this.readLocal(id));
      return { files: out, short };
    }
    const clone = this.cloneNow(githubRepo);
    const files = clone?.commit ? this.filesOf(clone.commit) : null;
    let size = 0;
    const most = this.opts.atOnce ?? ALL_MAX;
    const ids = [...(files ?? [])].filter(([id, f]) => {
      if (!has(id)) return false;
      if (f.size === null || f.size > COMMENTS_READ_MAX || size + f.size > most) return !(short = true);
      size += f.size;
      return true;
    });
    if (files) this.parse(files, ids.map(([id]) => id)); // in one go; what it couldn't read, `take` says
    for (const id of new Set([...ids.map(([id]) => id), ...[...this.written.keys()].filter(has)])) take(id, this.readFrom(clone, id, githubRepo));
    // None listed: only where a fetch worked, and brought no branch, are there none.
    if (!files && !(clone?.remote && clone.readable && !clone.commit && this.lastOk !== null)) short = true;
    return { files: out, short };
  }

  /** The teams comments on the pages `has` admits are for, or named pages of: valid slugs alone, since anyone with push access writes the branch. */
  audiences(has: (id: string) => boolean, githubRepo: string | null): Set<string> {
    const out = new Set<string>();
    for (const file of this.readAll(has, githubRepo).files.values()) for (const acl of audiencesOf(file)) if (SLUG_RE.test(acl)) out.add(acl);
    return out;
  }

  /** Run `write` once every comment write this server began before it has finished, failed or not: one at a time, so each builds on the last. */
  inTurn<T>(write: () => Promise<T>): Promise<T> {
    const run = this.queue.then(write);
    this.queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** Page `id`'s file as this server just wrote it in `commit`, or found it there: shown at once, over the clone's. */
  remember(id: string, file: CommentsFile, commit: string): void {
    this.written.set(id, { file, commit, order: ++this.writes });
  }

  /** Who followed page `id`, as the clone last fetched it or this server wrote it since; null for no one, and where it can't be read. It never throws. */
  followed(id: string, githubRepo: string | null): FollowedFile | null {
    try {
      if (githubRepo === null) return this.followedLocal(id);
      const commit = this.cloneNow(githubRepo)?.commit ?? null;
      const own = this.writtenFollowed.get(id);
      if (own && !(commit && contains(this.root, own.commit, commit))) return own.file;
      this.writtenFollowed.delete(id);
      if (!commit) return null;
      if (this.followedAt?.commit !== commit) {
        const at = filesAt(this.root, commit, FOLLOWED_DIR);
        if (!at) return null;
        this.followedAt = { commit, files: new Map([...at].map(([name, f]) => [name.replace(/\.json$/, ""), f])), parsed: new Map() };
      }
      const { files, parsed } = this.followedAt;
      const f = files.get(id);
      if (!f || f.size === null || f.size > FOLLOWED_READ_MAX) return null;
      if (!parsed.has(id)) {
        const bytes = readBlobs(this.root, [f.sha], FOLLOWED_READ_MAX, this.opts.gitWait ?? GIT_WAIT_MS)?.get(f.sha);
        if (!bytes) return null;
        parsed.set(id, parseFollowed(bytes, id));
      }
      return parsed.get(id) ?? null;
    } catch {
      return null;
    }
  }

  /** `remember`, for who followed page `id`. */
  rememberFollowed(id: string, file: FollowedFile, commit: string): void {
    this.writtenFollowed.set(id, { file, commit, order: ++this.writes });
  }

  /**
   * Fetch the branch in the background, unless one is running or began under a minute ago. By a
   * pattern, with what's gone dropped: a branch that isn't there yet is then a fetch that worked,
   * and one an admin replaced or deleted is taken as it is. One that works ends this server's memory
   * of every write before it began, or text deleted with the branch would stay on show.
   */
  refresh(githubRepo: string | null): void {
    if (githubRepo === null || this.fetching || this.clock() - this.lastStart < COMMENTS_FETCH_MS) return;
    const remote = this.cloneNow(githubRepo)?.remote;
    if (!remote) return;
    const started = (this.lastStart = this.clock());
    const before = this.writes;
    this.fetching = (this.opts.fetch ?? fetchRef)(this.root, remote, `+refs/heads/${COMMENTS_BRANCH}*:${trackingRef(remote, COMMENTS_BRANCH)}*`, { prune: true }).then((ok) => {
      this.failed = !ok;
      if (ok) {
        this.lastOk = started;
        for (const [id, w] of this.written) if (w.order <= before) this.written.delete(id);
        for (const [id, w] of this.writtenFollowed) if (w.order <= before) this.writtenFollowed.delete(id);
      }
      this.fetching = null;
    });
  }

  /** The fetch in progress, for a test or a script to wait for. */
  settled(): Promise<void> {
    return this.fetching ?? Promise.resolve();
  }

  state(): FetchState {
    return { checking: this.fetching !== null, fetched_at: this.lastOk === null ? null : new Date(this.lastOk).toISOString(), failed: this.failed };
  }

  // ---- Local mode: files in the folder, never through a link --------------------------------------

  private lstat(rel: string): Stats | null {
    try {
      return lstatSync(join(this.root, rel));
    } catch (err) {
      if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return null;
      throw err;
    }
  }
  /** Whether the comments' directory is the folder's own, each part of it a directory and no link. */
  private localDir(): "own" | "absent" | "not own" {
    if (!this.lstat(".knowledge")?.isDirectory()) return "not own";
    const d = this.lstat(LOCAL_DIR);
    return !d ? "absent" : d.isDirectory() ? "own" : "not own";
  }
  private localIds(): string[] {
    if (this.localDir() !== "own") return [];
    try {
      return readdirSync(join(this.root, LOCAL_DIR)).filter((n) => n.endsWith(".json") && ID_RE.test(n.slice(0, -5))).map((n) => n.slice(0, -5)).sort();
    } catch {
      return [];
    }
  }
  private readLocal(id: string): CommentsRead {
    const dir = this.localDir();
    if (dir === "not own") return { unread: `\`${LOCAL_DIR}\` isn't a directory of the folder's own, so no comments are read from it` };
    if (dir === "absent") return { file: null };
    const rel = `${LOCAL_DIR}/${id}.json`;
    try {
      const s = this.lstat(rel);
      if (!s) return { file: null };
      const r = s.isFile() ? readRegular(join(this.root, rel), { expect: { dev: s.dev, ino: s.ino }, cap: COMMENTS_READ_MAX }) : null;
      if (r && !r.bytes) return { unread: TOO_LARGE };
      const file = r?.bytes ? parseComments(r.bytes, id) : null;
      return file ? { file } : { unread: NOT_READ };
    } catch {
      return { unread: NOT_READ };
    }
  }
  private followedLocal(id: string): FollowedFile | null {
    const rel = `${LOCAL_DIR}/${FOLLOWED_DIR}`;
    if (this.localDir() !== "own" || !this.lstat(rel)?.isDirectory()) return null;
    const s = this.lstat(`${rel}/${id}.json`);
    const r = s?.isFile() ? readRegular(join(this.root, `${rel}/${id}.json`), { expect: { dev: s.dev, ino: s.ino }, cap: FOLLOWED_READ_MAX }) : null;
    return r?.bytes ? parseFollowed(r.bytes, id) : null;
  }
  /** Whether a file of who followed page `id` is in the folder, though it can't be read: it isn't written over. */
  followedUnread(id: string): boolean {
    return this.localDir() === "own" && this.lstat(`${LOCAL_DIR}/${FOLLOWED_DIR}/${id}.json`) !== null && this.followedLocal(id) === null;
  }
  /** Write who followed page `id` in the folder, as `writeLocal` does its comments. */
  writeFollowedLocal(id: string, file: FollowedFile): void {
    this.putLocal(id, serializeFollowed(file), FOLLOWED_DIR);
  }
  /**
   * Write page `id`'s comments in the folder: its caller holds the folder's lock. The directory
   * ignores itself (a `.gitignore` of `*`, written first), so a checkout's status shows nothing and
   * no file of the folder's own changes.
   */
  writeLocal(id: string, file: CommentsFile): void {
    this.putLocal(id, serializeComments(file));
  }
  /** `text` as page `id`'s file, in the comments' directory or in `under` there. */
  private putLocal(id: string, text: string, under?: string): void {
    const name = `${id}.json`;
    if (!ID_RE.test(id) || Buffer.byteLength(name) > NAME_MAX) throw new LocalCommentsRefusal(`\`${id}\` is too long for a file name, so comments on it can't be kept`);
    if (this.localDir() === "absent") mkdirSync(join(this.root, LOCAL_DIR));
    if (this.localDir() !== "own") throw new LocalCommentsRefusal(`\`${LOCAL_DIR}\` isn't a directory of the folder's own, so Docsworth won't write comments there`);
    const put = (rel: string, text: string) => {
      const there = this.lstat(rel);
      if (there && !there.isFile()) throw new LocalCommentsRefusal(`\`${rel}\` isn't a regular file, so Docsworth won't write over it`);
      writeAtomically(join(this.root, rel), Buffer.from(text, "utf8"), there ? there.mode : null, !there);
    };
    if (!this.lstat(`${LOCAL_DIR}/.gitignore`)) put(`${LOCAL_DIR}/.gitignore`, "*\n");
    if (under === undefined) return put(`${LOCAL_DIR}/${name}`, text);
    const dir = this.lstat(`${LOCAL_DIR}/${under}`);
    if (!dir) mkdirSync(join(this.root, LOCAL_DIR, under));
    else if (!dir.isDirectory()) throw new LocalCommentsRefusal(`\`${LOCAL_DIR}/${under}\` isn't a directory of the folder's own, so Docsworth won't write there`);
    put(`${LOCAL_DIR}/${under}/${name}`, text);
  }
}
