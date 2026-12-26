import { lstatSync, mkdirSync, readdirSync, type Stats } from "node:fs";
import { join } from "node:path";
import { writeAtomically } from "./atomic-write.js";
import { audiencesOf, COMMENTS_BRANCH, COMMENTS_READ_MAX, type CommentsFile, parseComments, serializeComments } from "./comments.js";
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
}

export class CommentStore {
  private clone: Clone | null = null;
  /** The branch's files at `commit`, and each page's parsed, with the blob it was: a new commit reads only what changed. By page too, since one file under two pages' names is only one's. */
  private listed: { commit: string; files: Map<string, { sha: string; size: number | null }> } | null = null;
  private parsed = new Map<string, { sha: string; file: CommentsFile | null }>();
  /** What this server wrote, by page: the file, the commit, and which write it was. */
  private readonly written = new Map<string, { file: CommentsFile; commit: string; order: number; missing?: string }>();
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
    const bytes = readBlobs(this.root, [...new Set(wanted.values())], COMMENTS_READ_MAX);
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
  /**
   * Write page `id`'s comments in the folder: its caller holds the folder's lock. The directory
   * ignores itself (a `.gitignore` of `*`, written first), so a checkout's status shows nothing and
   * no file of the folder's own changes.
   */
  writeLocal(id: string, file: CommentsFile): void {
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
    put(`${LOCAL_DIR}/${name}`, serializeComments(file));
  }
}
