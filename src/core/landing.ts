import { createHash } from "node:crypto";
import { lstatSync, type Stats, mkdirSync, readdirSync, readlinkSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join, posix, sep } from "node:path";
import { assetsDir, MAX_ATTACHMENT_BYTES, ownsAttachment } from "./attachments.js";
import type { Config } from "./config.js";
import { decodeContent, type GitHubClient, GitHubError, type GitTreeEntry } from "./github.js";
import { writeAtomically } from "./atomic-write.js";
import { copyNow, copyPath, CopyRefusal, removeCopiesDirIfEmpty, removeCopy, writeCopy } from "./verified-copies.js";
import { folderWrite, readRegular } from "./store.js";
import { AGENT_TRAILER } from "./agents.js";
import { withCredit } from "./team/writes.js";
import { type ChangeRequest, EMPTY_CHANGE, type FileChange, gitBlobSha, openChangePr, openPagePr, type PrRequest, type PrResult, WriteError } from "./writes.js";

// Where a write lands. Every check a write makes is the service's, and the same in both modes; the
// lander is only the last step: a pull request on GitHub, or the folder on disk. Its reads, at the
// commit the write builds on, come through a RepoTree, so the checks read either the same way.

/**
 * The reads a write makes of the repository at `ref`, in GitHub's shapes. A tree's `sha` is a
 * handle the same tree takes back: a git tree id on GitHub, something else on disk.
 */
export interface RepoTree {
  /** The file at `path` (its text and blob id), or null where there's none. */
  file(path: string, ref: string): Promise<{ text: string; sha: string } | null>;
  /** The handle of the root tree at `ref`. */
  rootTree(ref: string): Promise<string>;
  /** A tree's entries, by handle. `truncated` when it was listed only in part. */
  tree(sha: string, opts?: { recursive?: boolean }): Promise<{ tree: GitTreeEntry[]; truncated: boolean }>;
}

/** The repository's reads through GitHub's API. */
export class GitHubTree implements RepoTree {
  constructor(
    private readonly gh: GitHubClient,
    private readonly repo: string,
  ) {}

  async file(path: string, ref: string) {
    try {
      const f = await this.gh.getFile(this.repo, path, ref);
      return { text: decodeContent(f), sha: f.sha };
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return null;
      throw err;
    }
  }

  async rootTree(ref: string) {
    return (await this.gh.getCommit(this.repo, ref)).tree.sha;
  }

  tree(sha: string, opts?: { recursive?: boolean }) {
    return this.gh.getTree(this.repo, sha, opts);
  }
}

/** What a write did: a pull request opened, or the folder changed (with the history's commit after it, if it keeps one). */
/** `note`: what the caller should know of a PR that opened (team mode: one the server couldn't note as theirs). */
export type Landed = { kind: "pr"; number: number; url: string; branch: string; note?: string } | { kind: "applied"; history: string | null };

/**
 * Team mode: the person the server's account writes for. Each commit message ends with `credit`,
 * and each PR opened is noted as theirs (`record`, which throws where it can't be kept).
 */
export interface OpenedFor {
  credit: string;
  record(n: number, branch: string): void;
}

/** A PR opened for a person that the ledger couldn't keep: it stands, and is nobody's to add to. */
export const NOT_NOTED = "the PR is open, but the server couldn't note it as yours, so it can't be added to from Docsworth: change it on GitHub, or close it and propose again";

/**
 * A page's verified copy that a folder write changes beside the page (local mode, verified-copies.ts).
 * Each kind lands where a stop part-way leaves a state that cites no agent text and reads no copy
 * from the wrong path (`CopySteps`).
 */
export type CopyOp =
  /** A new copy: the bytes this write read at `keep` (the page, canonical until this write). Before the page. */
  | { id: string; keep: string }
  /** A new copy of these bytes (a canonical page moved and changed: what it read, its links rewritten for where it goes). Before the page. */
  | { id: string; fresh: Buffer }
  /** A copy rewritten (a move): `expect` is the blob the change was built from. Removed first, written last. */
  | { id: string; rewrite: Buffer; expect: string }
  /**
   * The copy removed, if there's one (verify). After the page. With `expect` (discard), only that
   * copy: any other, or none, refuses the write.
   */
  | { id: string; remove: true; expect?: string };

/**
 * openPagePr's request, without where it goes: the lander knows that. `copies`, read after the
 * transform (local mode only): the verified copies the write changes too. `agent`: an agent wrote the
 * change, which its commit says.
 */
export type FileRequest = Omit<PrRequest, "repo" | "baseBranch"> & { copies?: () => CopyOp[]; agent?: boolean };

/** openChangePr's, with the tree the change reads through, and `copies` read after `changes`. */
export type LandChangeRequest = Omit<ChangeRequest, "repo" | "baseBranch" | "changes"> & {
  changes: (ref: string, tree: RepoTree) => Promise<FileChange[]>;
  copies?: () => CopyOp[];
  agent?: boolean;
};

/** Writes as pull requests, from a fresh `docsworth/` branch: never the default branch. */
export class GitHubLander {
  readonly kind = "github" as const;
  readonly tree: GitHubTree;

  constructor(
    readonly gh: GitHubClient,
    readonly repo: string,
    /** The default branch: what refusals name as where the page is. */
    readonly base: string,
    /** Team mode: the person these writes are for. */
    readonly openedFor: OpenedFor | null = null,
  ) {
    this.tree = new GitHubTree(gh, repo);
  }

  /** The trailers a commit message ends with, in one block, or null: that an agent wrote the change, and in team mode the person it's for. */
  trailers(agent = false): string | null {
    return [...(agent ? [AGENT_TRAILER] : []), ...(this.openedFor ? [this.openedFor.credit] : [])].join("\n") || null;
  }

  async landFile(req: FileRequest): Promise<Landed> {
    if (req.copies) throw new Error("a pull request keeps no verified copy");
    const pr = await openPagePr(this.gh, { ...req, commitMessage: this.credited(req), repo: this.repo, baseBranch: this.base });
    return this.noted(pr);
  }

  async landChange(req: LandChangeRequest): Promise<Landed> {
    if (req.copies) throw new Error("a pull request keeps no verified copy");
    const pr = await openChangePr(this.gh, { ...req, commitMessage: this.credited(req), repo: this.repo, baseBranch: this.base, changes: (at) => req.changes(at, this.tree) });
    return this.noted(pr);
  }

  /** What a change would read, at the default branch's commit now: nothing is written. */
  async look<T>(read: (ref: string, tree: RepoTree) => Promise<T>): Promise<T> {
    return read(await this.gh.getBranchSha(this.repo, this.base), this.tree);
  }

  private credited({ commitMessage: message, agent }: Pick<FileRequest, "commitMessage" | "agent">): () => string {
    return () => withCredit(typeof message === "function" ? message() : message, this.trailers(agent));
  }

  /** The PR as landed, noted as the person's first (team mode). */
  private noted(pr: PrResult): Landed {
    if (!this.openedFor) return { kind: "pr", ...pr };
    try {
      this.openedFor.record(pr.number, pr.branch);
      return { kind: "pr", ...pr };
    } catch (err) {
      process.stderr.write(`docsworth: couldn't note PR #${pr.number} in the team's PR ledger: ${(err as Error)?.message ?? String(err)}\n`);
      return { kind: "pr", ...pr, note: NOT_NOTED };
    }
  }
}

// The folder's: writes land on disk, in local mode.

/** A write the folder refuses: the service says it with this code. */
export class FolderRefusal extends WriteError {
  constructor(
    message: string,
    readonly code: "unavailable" | "invalid",
  ) {
    super(message);
  }
}

/** R7: a file changed on disk between the write's read and its rename. */
export const changedOnDisk = (pageId: string) => `\`${pageId}\` changed on disk while this was written; try again`;

/** A tree listing that no longer matches the disk: the change is built again by a later try. */
class ListingMoved extends Error {}

/**
 * What a path held when a write read it: a blob id, `dir`, `other` (a FIFO, a socket), null for
 * nothing, or, for a file past the attachment limit that isn't a page, `over <size>:<time>:<inode>`:
 * a write never reads one (only a page is read whatever its size, as the loader reads it).
 */
type Seen = string | "dir" | "other" | null;

/** A file past the attachment limit, which no write reads, as `Seen` names it; null for any other. */
function overLimit(abs: string, s: Stats): string | null {
  return s.isFile() && !abs.endsWith(".md") && s.size > MAX_ATTACHMENT_BYTES ? `over ${s.size}:${s.mtimeMs}:${s.ino}` : null;
}

/**
 * The folder's files, in GitHub's shapes, at `disk` (the only ref there is). A tree's handle is its
 * path from the folder. Every read is recorded (`seen`), so a change can be checked, path by path,
 * against what it was built from just before it's written. A file's blob id is worked out when it's
 * asked for, and recorded then: an entry no one asked about isn't known.
 */
export class DiskTree implements RepoTree {
  private readonly files = new Map<string, Seen>();
  private readonly listed = new Map<string, Set<string>>();
  /** The paths read as files (a page, a linking page): what the change was built from. */
  readonly read = new Set<string>();

  constructor(private readonly root: string) {}

  /**
   * What `path` held, as a read saw it. A second look that sees something else is refused: the change
   * is built from the first, and taking the second would let a save made between them be written
   * over unseen.
   */
  private record(path: string, seen: Seen): void {
    if (this.files.has(path) && this.files.get(path) !== seen) throw new ListingMoved();
    this.files.set(path, seen);
  }

  async file(path: string, _ref: string): Promise<{ text: string; sha: string } | null> {
    this.read.add(path);
    const r = readRegular(join(this.root, path));
    if (!r?.bytes) {
      this.record(path, r || existsAt(join(this.root, path)) ? "other" : null);
      return null;
    }
    const sha = gitBlobSha(r.bytes);
    this.record(path, sha);
    return { text: r.bytes.toString("utf8"), sha };
  }

  async rootTree(_ref: string): Promise<string> {
    return "";
  }

  async tree(handle: string, opts?: { recursive?: boolean }): Promise<{ tree: GitTreeEntry[]; truncated: boolean }> {
    const tree: GitTreeEntry[] = [];
    const walk = (dir: string, prefix: string) => {
      const abs = join(this.root, dir);
      const s = lstatAt(abs);
      if (!s?.isDirectory()) throw new ListingMoved();
      const names = readdirSync(abs).sort();
      this.listed.set(dir, new Set(names));
      for (const name of names) {
        const rel = dir ? `${dir}/${name}` : name;
        const e = this.entry(rel, `${prefix}${name}`);
        tree.push(e);
        if (e.type === "tree" && opts?.recursive) walk(rel, `${prefix}${name}/`);
      }
    };
    walk(handle, "");
    return { tree, truncated: false };
  }

  /** One entry, named `name` in its listing: what lstat says, its blob id worked out (and recorded) only when read. */
  private entry(rel: string, name: string): GitTreeEntry {
    const abs = join(this.root, rel);
    const s = lstatAt(abs);
    if (!s) throw new ListingMoved();
    if (s.isDirectory()) {
      this.record(rel, "dir");
      return { path: name, mode: "040000", type: "tree", sha: rel };
    }
    if (s.isSymbolicLink()) {
      const sha = gitBlobSha(Buffer.from(readlinkSync(abs)));
      this.record(rel, "other");
      return { path: name, mode: "120000", type: "blob", sha };
    }
    if (!s.isFile()) {
      // A FIFO, a socket, a device: nothing a write reads or moves (a submodule, to the checks).
      this.record(rel, "other");
      return { path: name, mode: "160000", type: "commit", sha: "0".repeat(40) };
    }
    // Past the limit, it's known by its size, time and inode, never read.
    const over = overLimit(abs, s);
    if (over) {
      this.record(rel, over);
      return { path: name, mode: s.mode & 0o111 ? "100755" : "100644", type: "blob", sha: over };
    }
    const record = (seen: Seen) => this.record(rel, seen);
    let sha: string | undefined;
    return {
      path: name,
      mode: s.mode & 0o111 ? "100755" : "100644",
      type: "blob",
      get sha() {
        if (sha === undefined) {
          const r = readRegular(abs);
          if (!r?.bytes) throw new ListingMoved();
          sha = gitBlobSha(r.bytes);
          record(sha);
        }
        return sha;
      },
    };
  }

  /** What `path` held when it was read: recorded itself, or known by a listing of a directory above it. Undefined when nothing read it. */
  seen(path: string): Seen | undefined {
    if (this.files.has(path)) return this.files.get(path);
    const parts = path.split("/");
    for (let i = parts.length - 1; i >= 0; i--) {
      const dir = parts.slice(0, i).join("/");
      const names = this.listed.get(dir);
      if (!names) continue;
      // Listed, and the next name down isn't there: nothing at `path` either.
      if (!names.has(parts[i]!)) return null;
      // There, but nothing recorded below it: unknown.
      return undefined;
    }
    return undefined;
  }
}

const lstatAt = (abs: string) => {
  try {
    return lstatSync(abs);
  } catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return null;
    throw err;
  }
};
const existsAt = (abs: string) => lstatAt(abs) !== null;

/** What's at `abs` now, as `Seen` has it, and its bytes when it's a file. */
function now(abs: string): { seen: Seen; bytes: Buffer | null; mode: number } {
  const s = lstatAt(abs);
  if (!s) return { seen: null, bytes: null, mode: 0 };
  if (s.isDirectory()) return { seen: "dir", bytes: null, mode: s.mode };
  if (!s.isFile()) return { seen: "other", bytes: null, mode: s.mode };
  const over = overLimit(abs, s);
  if (over) return { seen: over, bytes: null, mode: s.mode };
  const r = readRegular(abs);
  if (!r?.bytes) return { seen: "other", bytes: null, mode: s.mode };
  return { seen: gitBlobSha(r.bytes), bytes: r.bytes, mode: s.mode };
}

/**
 * Which version of a page a person verifies, in local mode: its file's blob (`mdBlob`), and each of
 * its own attachments under its `.assets/`, by path and blob. On a draft an agent can add a file the
 * page already links to, which leaves the Markdown as it was: verify must refuse that too. A page
 * with no attachments is its file's blob. Links and anything else that isn't a regular file are
 * named as such, so one put in an attachment's place changes the version as well.
 */
export function pageVersion(root: string, pagePath: string, mdBlob: string): string {
  const dir = assetsDir(pagePath);
  const entries: string[] = [];
  // What can't be read is counted by what can (a directory that can't be listed, by its own time
  // and inode, which change when anything is added there or removed), never thrown: the page is read
  // all the same. Docsworth's own write can't add to what it can't list either.
  const look = (abs: string) => {
    try {
      return lstatAt(abs);
    } catch {
      return "unreadable" as const;
    }
  };
  const walk = (rel: string) => {
    const abs = join(root, rel);
    const s = look(abs);
    if (s === "unreadable") return entries.push(`${rel}/\0unreadable`);
    if (!s?.isDirectory()) return;
    let names: string[];
    try {
      names = readdirSync(abs).sort();
    } catch {
      return entries.push(`${rel}/\0not listed ${s.mtimeMs}:${s.ino}`);
    }
    for (const name of names) {
      const path = `${rel}/${name}`;
      const e = look(join(root, path));
      if (!e) continue;
      if (e === "unreadable") entries.push(`${path}\0unreadable`);
      else if (e.isDirectory()) walk(path);
      else if (ownsAttachment(pagePath, path)) entries.push(`${path}\0${attachmentState(join(root, path), e)}`);
    }
  };
  walk(dir);
  if (!entries.length) return mdBlob;
  return createHash("sha1").update(`docsworth page version\0${mdBlob}\0${entries.join("\n")}`).digest("hex");
}

/**
 * An attachment as a page's version counts it: its blob, read only within the attachment limit
 * (which is all a write can add); past it, or when it can't be read, its size, time and inode, so a
 * huge file put there is never read by a page view, and one that can't be read is said, not thrown.
 */
function attachmentState(abs: string, s: Stats): string {
  if (!s.isFile()) return "not a file";
  const stat = `${s.size}:${s.mtimeMs}:${s.ino}`;
  if (s.size > MAX_ATTACHMENT_BYTES) return `past the limit ${stat}`;
  try {
    const r = readRegular(abs, { cap: MAX_ATTACHMENT_BYTES });
    return r?.bytes ? gitBlobSha(r.bytes) : `not read ${stat}`;
  } catch {
    return `unreadable ${stat}`;
  }
}

/**
 * R7: a write's path, checked before a byte of it is read. No segment from the folder down may be a
 * symbolic link, each but the last must be a directory where there is one, and the deepest that
 * exists must be inside the knowledge root, by its real path. A segment not there yet is fine: the
 * write makes it.
 */
export function checkWritePath(root: string, knowledgeRoot: string, rel: string): void {
  const refuse = (why: string) => new FolderRefusal(`\`${rel}\` ${why}, so Docsworth won't write it`, "unavailable");
  if (knowledgeRoot && !rel.startsWith(`${knowledgeRoot}/`)) throw refuse("isn't under the knowledge root");
  const segments = rel.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) throw refuse("isn't a plain path");
  let at = root;
  let deepest = root;
  for (let i = 0; i < segments.length; i++) {
    at = join(at, segments[i]!);
    const s = lstatAt(at);
    if (!s) break;
    if (s.isSymbolicLink()) throw refuse("is reached through a symbolic link");
    if (i < segments.length - 1) {
      if (!s.isDirectory()) throw refuse("is under a file, not a directory");
      deepest = at;
    } else if (!s.isFile()) throw refuse("isn't a regular file");
  }
  // A knowledge root not there yet (a folder's first page): the write makes it, below the deepest
  // directory found, every segment down to it checked above as no link.
  if (!lstatAt(join(root, knowledgeRoot))) return;
  const inside = realpathSync(join(root, knowledgeRoot));
  const real = realpathSync(deepest);
  if (real !== inside && !real.startsWith(inside + sep)) throw refuse("is outside the knowledge root");
}

/** The directories above `rel` that aren't there, made one at a time, each checked to be a directory once made. Returns those made, deepest last. */
function makeDirs(root: string, rel: string): string[] {
  const made: string[] = [];
  const parts = rel.split("/").slice(0, -1);
  let at = root;
  for (const p of parts) {
    at = join(at, p);
    if (lstatAt(at)) continue;
    mkdirSync(at);
    made.push(at);
    const s = lstatAt(at);
    if (!s?.isDirectory() || s.isSymbolicLink()) throw new FolderRefusal(`\`${posix.relative("", rel)}\`'s directory changed while it was made`, "unavailable");
  }
  return made;
}

/** Remove a directory if it's empty; whether it was. A directory not empty, or gone, is left as it is. */
const removeIfEmpty = (abs: string): boolean => {
  try {
    rmdirSync(abs);
    return true;
  } catch {
    return false;
  }
};

/**
 * Writes to the folder itself (local mode): R7's rules, holding the folder's lock, between a snapshot
 * of what's on disk and one of the write when the folder keeps a store (R11).
 */
export class FolderLander {
  readonly kind = "folder" as const;
  /** Where refusals say the page is. */
  readonly base = "disk";

  constructor(
    readonly root: string,
    private readonly config: Config,
    /** Who the history's commit of the write names. */
    private readonly author: string,
    private readonly log?: (msg: string) => void,
    /** Tests: after each file of a change is written. */
    private readonly onWritten?: (path: string) => void,
  ) {}

  /** The tree a read outside a write uses (ui_attachment, say): not recorded for any change. */
  get tree(): RepoTree {
    return new DiskTree(this.root);
  }

  /** What a change would read, from the disk as it is: nothing is written, and no lock is taken. */
  async look<T>(read: (ref: string, tree: RepoTree) => Promise<T>, what: string): Promise<T> {
    try {
      return await read(this.base, new DiskTree(this.root));
    } catch (err) {
      if (err instanceof ListingMoved) throw new FolderRefusal(changedOnDisk(what), "unavailable");
      throw err;
    }
  }

  private async write({ agent }: { agent?: boolean }, fn: () => Promise<void>): Promise<Landed> {
    const { history } = await folderWrite(this.root, this.config, this.author, fn, this.log, agent);
    return { kind: "applied", history };
  }

  /** One file, as openPagePr writes one: read, transformed, compared with the disk again, then renamed into place. */
  landFile(req: FileRequest): Promise<Landed> {
    return this.write(req, async () => {
      checkWritePath(this.root, this.config.knowledge_root, req.path);
      const abs = join(this.root, req.path);
      const read = now(abs);
      if (req.create) {
        if (read.seen !== null) throw new WriteError(`${req.path} already exists on ${this.base}`);
      } else if (!read.bytes) throw new FolderRefusal(changedOnDisk(req.pageId), "unavailable");
      const before = read.bytes?.toString("utf8") ?? "";
      const after = req.transform(before);
      const copies = new CopySteps(this.root, req.copies?.() ?? [], (path) => (path === req.path ? read.bytes : null), req.pageId);
      // A change to the copies alone (verify's of a page that needed none) is a change.
      if (after === before && copies.empty) throw new WriteError(EMPTY_CHANGE);
      // An editor's save since the read: nothing is written.
      if (now(abs).seen !== read.seen) throw new FolderRefusal(changedOnDisk(req.pageId), "unavailable");
      const undo: Undo[] = [];
      try {
        copies.first(undo, this.onWritten);
        if (after !== before) {
          const made = req.create ? makeDirs(this.root, req.path) : [];
          const bytes = Buffer.from(after, "utf8");
          try {
            writeAtomically(abs, bytes, req.create ? null : read.mode, Boolean(req.create));
          } catch (err) {
            for (const d of made.reverse()) removeIfEmpty(d);
            if (req.create && (err as NodeJS.ErrnoException).code === "EEXIST") throw new WriteError(`${req.path} already exists on ${this.base}`);
            throw err;
          }
          undo.push(() => {
            if (!now(abs).bytes?.equals(bytes)) return req.path;
            if (read.bytes) writeAtomically(abs, read.bytes, read.mode, false);
            else unlinkSync(abs);
            for (const d of made.reverse()) removeIfEmpty(d);
            return null;
          });
          this.onWritten?.(req.path);
        }
        copies.last(undo, this.onWritten);
      } catch (err) {
        putBack(undo, err);
      }
    });
  }

  /**
   * A change of several files, as openChangePr makes one: built from the disk through a recording
   * tree, every path it touches checked still to be as that read it, then written in order. A failure
   * puts back what it wrote, each file only if it still holds what this write put there.
   */
  landChange(req: LandChangeRequest): Promise<Landed> {
    return this.write(req, async () => {
      const tree = new DiskTree(this.root);
      let changes: FileChange[];
      try {
        changes = await req.changes(this.base, tree);
      } catch (err) {
        if (err instanceof ListingMoved) throw new FolderRefusal(changedOnDisk(req.pageId), "unavailable");
        throw err;
      }
      if (new Set(changes.map((c) => c.path)).size !== changes.length) throw new WriteError("a change names one path twice");
      const state = new Map<string, ReturnType<typeof now>>();
      for (const c of changes) {
        checkWritePath(this.root, this.config.knowledge_root, c.path);
        const seen = tree.seen(c.path);
        // Every path a change writes was read first: one that wasn't is the change's fault, not the disk's.
        if (seen === undefined) throw new Error(`a change wrote ${c.path} without reading it`);
        const at = now(join(this.root, c.path));
        if (at.seen !== seen) throw new FolderRefusal(changedOnDisk(req.pageId), "unavailable");
        state.set(c.path, at);
      }
      // And everything it read as a file, written or not: a page an attachment is added to, made
      // canonical meanwhile, would keep the attachment unreviewed.
      for (const p of tree.read) {
        if (state.has(p)) continue;
        if (now(join(this.root, p)).seen !== tree.seen(p)) throw new FolderRefusal(changedOnDisk(req.pageId), "unavailable");
      }
      // A file moved as it is: its bytes, from the file the change deletes.
      const byBlob = new Map<string, Buffer>();
      for (const c of changes) if ("delete" in c) for (const b of [state.get(c.path)!.bytes]) if (b) byBlob.set(gitBlobSha(b), b);
      // Before anything is written: a file past the limit is never read, so a move can't carry one.
      const tooBig = (path: string) =>
        new FolderRefusal(`\`${path}\` is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB, which a move in the folder doesn't carry: move the page by hand`, "invalid");
      for (const c of changes) {
        if ("delete" in c && state.get(c.path)!.seen?.startsWith("over ")) throw tooBig(c.path);
        if ("blob" in c && !byBlob.has(c.blob) && c.blob.startsWith("over ")) throw tooBig(c.from ?? c.path);
      }
      // The copies, once the change is built (it says which). Each is read again as it's written or
      // removed, and a rewrite must still be the copy its change was built from.
      const copies = new CopySteps(this.root, req.copies?.() ?? [], (path) => state.get(path)?.bytes ?? null, req.pageId);
      if (!changes.length && copies.empty) throw new WriteError(EMPTY_CHANGE);
      const undo: Undo[] = [];
      const emptied = new Set<string>();
      try {
        copies.first(undo, this.onWritten);
        for (const c of changes) {
          const abs = join(this.root, c.path);
          const was = state.get(c.path)!;
          if ("delete" in c) {
            if (!was.bytes) throw new Error(`a change deleted ${c.path}, which isn't a file`);
            unlinkSync(abs);
            emptied.add(dirname(abs));
            undo.push(() => {
              if (existsAt(abs)) return c.path;
              writeAtomically(abs, was.bytes!, was.mode, true);
              return null;
            });
            continue;
          }
          const bytes = "bytes" in c ? c.bytes : byBlob.get(c.blob);
          if (!bytes) throw new Error(`a change moved ${c.path} from a blob it doesn't delete`);
          // A file keeps its permissions, and a moved one the permissions of the file it was; a new
          // one takes the umask.
          const mode = c.from !== undefined ? (state.get(c.from)?.mode ?? null) : was.bytes ? was.mode : null;
          const made = makeDirs(this.root, c.path);
          undo.push(() => {
            for (const d of [...made].reverse()) removeIfEmpty(d);
            return null;
          });
          writeAtomically(abs, bytes, mode, !was.bytes);
          undo.push(() => {
            const there = now(abs);
            if (!there.bytes?.equals(bytes)) return c.path;
            if (was.bytes) writeAtomically(abs, was.bytes, was.mode, false);
            else unlinkSync(abs);
            return null;
          });
          this.onWritten?.(c.path);
        }
        copies.last(undo, this.onWritten);
      } catch (err) {
        putBack(undo, err);
      }
      // The directories a move left empty (an old `.assets/`, say), as git keeps no empty directory:
      // left behind, one would read as a destination already taken.
      const inside = join(this.root, this.config.knowledge_root);
      for (const d of [...emptied].sort((a, b) => b.length - a.length))
        for (let at = d; at.startsWith(inside + sep); at = dirname(at)) {
          // Only a directory that is empty now, and no further up once one isn't.
          if (!removeIfEmpty(at)) break;
        }
    });
  }
}

export type Lander = GitHubLander | FolderLander;

/** One step of a folder write taken back: null, or the path it couldn't put back as it was. */
type Undo = () => string | null;

/** A failed folder write's steps taken back, last first; then its error, saying what couldn't be. */
function putBack(undo: Undo[], err: unknown): never {
  const left: string[] = [];
  for (const u of undo.reverse()) {
    try {
      const p = u();
      if (p) left.push(p);
    } catch {
      left.push("a file");
    }
  }
  if (left.length) throw new WriteError(`${(err as Error).message}; and ${[...new Set(left)].join(", ")} couldn't be put back as it was`);
  throw err;
}

/**
 * The verified copies a folder write changes beside its pages, each read as it's written or removed
 * (a rewrite refused unless it's still the copy its change was built from), landed in an order that
 * leaves a closed state at every point a stop could come:
 * - a new copy (`keep`, `fresh`) before the page: stopped there, a copy beside a page still
 *   canonical, which no load serves (repo.ts, `servedCopy`);
 * - a copy rewritten (`rewrite`, a move) removed first and written last: stopped between, a draft
 *   with no copy, excluded as it was before copies, never a copy read from where it no longer is;
 * - a removal (`remove`) after the page: stopped before it, a copy beside a canonical page.
 */
class CopySteps {
  private readonly planned: { op: CopyOp; path: string; bytes: Buffer | null }[] = [];

  constructor(
    private readonly root: string,
    ops: CopyOp[],
    read: (path: string) => Buffer | null,
    private readonly pageId: string,
  ) {
    for (const op of ops) {
      const path = copyPath(op.id);
      // An id too long for a file name has no copy to remove; only keeping one is refused.
      if (!path && "remove" in op) continue;
      if (!path) throw new FolderRefusal(`\`${op.id}\`'s id is too long for a file name, so its verified version can't be kept while the change waits: give the page a shorter id first`, "invalid");
      const was = copyNow(root, op.id);
      // Discard's: the copy it made the page, and no other, goes with it.
      if ("remove" in op && op.expect !== undefined && was.seen !== op.expect) throw new FolderRefusal(changedOnDisk(pageId), "unavailable");
      if ("remove" in op) {
        // Nothing there, or nothing Docsworth would remove (lint reports it): nothing to do.
        if (was.seen === null || was.seen === "other") continue;
      } else if (was.seen === "other") throw new FolderRefusal(`\`${path}\` isn't a regular file in a directory of the folder's own, so Docsworth won't write \`${op.id}\`'s verified copy there`, "unavailable");
      if ("rewrite" in op && was.seen !== op.expect) throw new FolderRefusal(changedOnDisk(pageId), "unavailable");
      const bytes = "keep" in op ? read(op.keep) : "fresh" in op ? op.fresh : "rewrite" in op ? op.rewrite : null;
      if ("keep" in op && !bytes) throw new Error(`a copy kept ${op.keep}, which the write didn't read`);
      this.planned.push({ op, path, bytes });
    }
  }

  get empty(): boolean {
    return this.planned.length === 0;
  }

  /** Before the pages: the copies a move rewrites removed, the new ones written. */
  first(undo: Undo[], onWritten?: (path: string) => void): void {
    for (const p of this.planned) if ("rewrite" in p.op) this.remove(p, undo, onWritten);
    for (const p of this.planned) if ("keep" in p.op || "fresh" in p.op) this.write(p, undo, onWritten);
  }

  /** After the pages: the rewritten copies written, the removals made. */
  last(undo: Undo[], onWritten?: (path: string) => void): void {
    for (const p of this.planned) if ("rewrite" in p.op) this.write(p, undo, onWritten);
    for (const p of this.planned) if ("remove" in p.op) this.remove(p, undo, onWritten);
  }

  /** Write a copy; its undo puts back what was there just before, if it still holds what was written. */
  private write(p: (typeof this.planned)[number], undo: Undo[], onWritten?: (path: string) => void): void {
    const before = copyNow(this.root, p.op.id);
    let madeDir = false;
    try {
      madeDir = writeCopy(this.root, p.op.id, p.bytes!).madeDir;
    } catch (err) {
      if (err instanceof CopyRefusal) throw new FolderRefusal(err.message, "unavailable");
      throw err;
    }
    const written = gitBlobSha(p.bytes!);
    undo.push(() => {
      if (copyNow(this.root, p.op.id).seen !== written) return p.path;
      if ("bytes" in before) writeCopy(this.root, p.op.id, before.bytes);
      else removeCopy(this.root, p.op.id, written);
      if (madeDir) removeCopiesDirIfEmpty(this.root);
      return null;
    });
    onWritten?.(p.path);
  }

  /** Remove a copy, if it still holds what was planned; its undo writes it back where nothing has taken its place. */
  private remove(p: (typeof this.planned)[number], undo: Undo[], onWritten?: (path: string) => void): void {
    const before = copyNow(this.root, p.op.id);
    // Discard's copy, the one it wrote over the page, and no other: one changed since refuses, and the page goes back.
    if ("remove" in p.op && p.op.expect !== undefined && before.seen !== p.op.expect) throw new FolderRefusal(changedOnDisk(this.pageId), "unavailable");
    if (!("bytes" in before)) return;
    try {
      removeCopy(this.root, p.op.id, before.seen);
    } catch (err) {
      if (err instanceof CopyRefusal) throw new FolderRefusal(changedOnDisk(this.pageId), "unavailable");
      throw err;
    }
    undo.push(() => {
      if (copyNow(this.root, p.op.id).seen !== null) return p.path;
      writeCopy(this.root, p.op.id, before.bytes);
      return null;
    });
    onWritten?.(p.path);
  }
}
