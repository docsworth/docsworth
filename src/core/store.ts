import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join, posix } from "node:path";
import { deflateSync } from "node:zlib";
import { AGENT_TRAILER } from "./agents.js";
import { MAX_ATTACHMENT_BYTES } from "./attachments.js";
import { CONFIG_PATH, type Config } from "./config.js";
import { UserError } from "./errors.js";
import { GIT, type GitResult, type GitRunner, gitAtLeast, parseGitVersion } from "./git.js";
import { gitAbove } from "./history.js";
import { readRegular, SnapshotFailed } from "./regular-file.js";
import { gitBlobSha } from "./writes.js";
import { logToStderr } from "./printable.js";

// A folder's hidden history: in local mode (no `github.repo`), when the folder isn't in a git
// checkout, its pages are kept in a git directory of Docsworth's own, `.knowledge/git`, reached
// through `GIT_DIR` and `GIT_WORK_TREE` set here. The web app's history reads it as it reads a
// checkout.
//
// What it guards against, each with a test that deletes the guard:
//   - git run by the person's own config: every call here reads no system or global config, so no
//     filter, fsmonitor or hook of theirs runs; and git never reads the folder's files: Docsworth
//     reads each one (not through a link) and writes its blob;
//   - a store that sends git elsewhere: a link, a `commondir`, alternates or a reflog would make
//     git write outside the folder, so the store is refused before git runs (`checkStore`), at the
//     start of each read and snapshot and again before the branch moves. A store changed by someone
//     else between those checks is the residual of keeping it in a folder others can write;
//   - two processes writing one folder: every snapshot (and, later, every write) holds the
//     folder's lock, which is never taken over, as git's own lock files aren't.

export const STORE = ".knowledge/git";
export const LOCK = ".knowledge/write.lock";
export const UNLOCK_GUARD = ".knowledge/write.lock.unlock";
/** The lines `.knowledge/.gitignore` needs for the store and the lock. */
export const STORE_IGNORES = ["git/", "git.tmp-*/", "write.lock*"];
/** Who a snapshot of changes made outside Docsworth is attributed to. */
export const OUTSIDE = "edited outside Docsworth";
/** Why a folder outside git has no history without a recent enough git. */
export const NEEDS_GIT = "history in a folder that isn't a git repository needs git 2.32 or later";

const STAT_CACHE = "docsworth-stat.json";
/** The stat cache is a line per file: larger than this, it's ignored (every file is hashed again). */
const STAT_CACHE_MAX = 256 * 1024 * 1024;
const SCRATCH_INDEX = "docsworth-snapshot.index";
const ZERO = "0".repeat(40);
/** A page larger isn't read into a snapshot: snapshots stop (said, and logged) rather than hold a fraction of it. */
export const SNAPSHOT_PAGE_MAX = 64 * 1024 * 1024;
/** A file changed this close to the cache's time may change again within the same mtime: hashed again. */
const RACY_MS = 2000;
const LOCK_POLL_MS = 25;
/** A lock file is a line of JSON: anything larger isn't one. */
const LOCK_MAX_BYTES = 4096;

/**
 * How every call reaches the store, by environment so its arguments are a checkout's: the store and
 * the folder (set after `gitEnv` takes out any inherited redirect), no system or global config (so
 * none of the person's filters, hooks or object format), no `-c` passed down from a parent git,
 * and fsmonitor and hooks off whatever a config says (`GIT_CONFIG_COUNT` is command-line scope).
 */
function storeEnv(root: string, gitDir = storeDir(root)): Record<string, string> {
  return {
    GIT_DIR: gitDir,
    GIT_WORK_TREE: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_PARAMETERS: "",
    // The formats the store is read and written in (SHA-1 loose objects, refs as files), whatever
    // the environment or a later git's defaults would choose.
    GIT_DEFAULT_HASH: "sha1",
    GIT_DEFAULT_REF_FORMAT: "files",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** The keys a store's config may hold: what `git init` writes, and what Docsworth sets. A value, where given, is required. */
const CONFIG_KEYS = new Map<string, string | null>([
  ["core.repositoryformatversion", "0"],
  ["core.filemode", null],
  ["core.bare", "false"],
  ["core.ignorecase", null],
  ["core.precomposeunicode", null],
  ["core.symlinks", null],
  ["core.logallrefupdates", "false"],
  ["docsworth.store", "1"],
]);
const REQUIRED_KEYS = ["core.logallrefupdates", "docsworth.store"];
/** Files that would send git's reads or writes outside the store. */
const REDIRECTS = ["commondir", "gitdir", "objects/info/alternates", "objects/info/http-alternates", "info/grafts", "shallow", "logs"];
/** Where git writes, or what it reads to find where: none may be a link. */
const NO_LINKS = ["config", "HEAD", "index", "packed-refs", STAT_CACHE, SCRATCH_INDEX, "objects", "objects/info", "objects/pack", "info", "refs", "refs/heads", "refs/heads/main"];
/** What each of those must be when there: a FIFO, a socket or a device where git or Docsworth reads would stop it. */
const DIRS = new Set(["objects", "objects/info", "objects/pack", "info", "refs", "refs/heads"]);

export class StoreError extends UserError {}

const storeDir = (root: string) => join(root, STORE);

/**
 * The longest any git call on the store may take. A git stopped by something in the store (a FIFO
 * where it reads an object, say) is killed, so a snapshot fails and lets go of the folder's lock
 * rather than hold it, and the reads behind it, for ever.
 */
export const STORE_GIT_TIMEOUT_MS = 60_000;

/** git on the store (or on `gitDir`, one being made), with `extra` added to its environment. */
function storeGit(root: string, args: string[], opts: { input?: Buffer; env?: Record<string, string>; gitDir?: string } = {}): Promise<GitResult> {
  return GIT.run(root, args, { input: opts.input, env: { ...storeEnv(root, opts.gitDir), ...opts.env }, timeoutMs: STORE_GIT_TIMEOUT_MS });
}

const out = (r: GitResult) => r.stdout.toString("utf8").trim();

export { readRegular, SnapshotFailed };

function failed(what: string, r: GitResult): SnapshotFailed {
  return new SnapshotFailed(`${what} failed${r.stderr.trim() ? `: ${r.stderr.trim().split("\n")[0]}` : ""}`);
}

/** What a reader is told when a snapshot failed: the detail is in the server's log. */
export const SNAPSHOT_FAILED = "this history is as of its last snapshot: the folder's history couldn't be updated (the server's log says why)";
export const STORE_NOT_STARTED = "the folder's history couldn't be started (the server's log says why)";


/**
 * `bytes` as a loose blob in the store (zlib over a `blob <size>` header, a NUL and the bytes, at
 * `objects/xx/yyyy`), written here rather than by git, so git never reads the folder's files.
 */
function writeBlob(root: string, bytes: Buffer): string {
  const sha = gitBlobSha(bytes);
  const dir = join(storeDir(root), "objects", sha.slice(0, 2));
  const file = join(dir, sha.slice(2));
  try {
    mkdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  if (!isRealDir(dir)) throw new SnapshotFailed(`objects/${sha.slice(0, 2)} isn't a directory of the store's own`);
  const there = kindOf(file);
  if (there === "file") return sha;
  // Anything else there (a FIFO, a link) would stop, or mislead, the git that reads it.
  if (there !== null) throw new SnapshotFailed(`objects/${sha.slice(0, 2)}/${sha.slice(2)} isn't a blob Docsworth wrote`);
  const tmp = join(dir, `tmp_obj_${randomBytes(6).toString("hex")}`);
  writeFileSync(tmp, deflateSync(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])), { flag: "wx", mode: 0o444 });
  renameSync(tmp, file);
  return sha;
}

/**
 * The runner history reads the store with: every call reaches the store as above, its arguments
 * left as a checkout's, and `store.disk` tells `changedPaths` what the disk holds. It wraps
 * `inner`, so a runner a test swaps in (paused, counting) still drives it.
 */
export function storeRunner(inner: GitRunner, root: string, config: Config, note?: string): GitRunner {
  return {
    run: (cwd, args, opts = {}) => inner.run(cwd, args, { ...opts, env: { ...storeEnv(root), ...opts.env }, timeoutMs: opts.timeoutMs ?? STORE_GIT_TIMEOUT_MS }),
    lines: (cwd, args, onLine, sep, env, timeoutMs) => inner.lines(cwd, args, onLine, sep, { ...storeEnv(root), ...env }, timeoutMs ?? STORE_GIT_TIMEOUT_MS),
    store: { disk: (dir) => diskBlobs(root, config, dir) },
    ...(note ? { note } : {}),
  };
}

/** A runner that reads no history, and says why. */
export function noHistoryRunner(why: string): GitRunner {
  return {
    run: async () => ({ status: 1, stdout: Buffer.alloc(0), stderr: why }),
    lines: async () => 1,
    why,
  };
}

let version: Promise<boolean> | null = null;
/** Whether this git is 2.32 or later (`GIT_CONFIG_GLOBAL` began there), asked once. */
export function storeGitUsable(): Promise<boolean> {
  version ??= GIT.run(".", ["--version"]).then((r) => {
    const v = r.status === 0 ? parseGitVersion(r.stdout.toString("utf8")) : null;
    return Boolean(v && gitAtLeast(v, 2, 32));
  });
  return version;
}

/** What's at `path` by lstat: a regular file, a directory, something else (a FIFO, a socket, a device, a link), or nothing. */
function kindOf(path: string): "file" | "dir" | "other" | null {
  try {
    const s = lstatSync(path);
    return s.isFile() ? "file" : s.isDirectory() ? "dir" : "other";
  } catch {
    return null;
  }
}

/** A small regular file's text, read without blocking; null when it isn't one, or is larger than `cap`. */
function readSmall(path: string, cap: number): string | null {
  try {
    const r = readRegular(path, { cap });
    return r?.bytes ? r.bytes.toString("utf8") : null;
  } catch {
    return null;
  }
}

const isLink = (path: string) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};
const isRealDir = (path: string) => {
  try {
    const s = lstatSync(path);
    return s.isDirectory() && !s.isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Why the store can't be used, or null: it must be the folder's own directory, with nothing that
 * sends git elsewhere (a redirect file, a link where git reads or writes, a config Docsworth didn't
 * write), and git must agree it is both the git directory and the common one.
 */
export async function checkStore(root: string): Promise<string | null> {
  const why = checkStoreFiles(root);
  if (why) return why;
  const real = realpathSync(storeDir(root));
  const dirs = await storeGit(root, ["rev-parse", "--absolute-git-dir", "--git-common-dir"]);
  if (dirs.status !== 0) return `git can't read \`${STORE}\``;
  for (const d of out(dirs).split("\n")) {
    try {
      if (realpathSync(d) !== real) return `git reads \`${STORE}\` as another repository (${d})`;
    } catch {
      return `git reads \`${STORE}\` as another repository (${d})`;
    }
  }
  return null;
}

/** `checkStore`'s checks of the store's files, without git: cheap enough to run again just before the branch moves. */
function checkStoreFiles(root: string): string | null {
  const dir = storeDir(root);
  const where = `${STORE}`;
  if (!isRealDir(join(root, ".knowledge"))) return "`.knowledge` isn't a directory of the folder's own";
  if (!isRealDir(dir)) return `\`${where}\` isn't a directory of the folder's own`;
  try {
    if (realpathSync(dir) !== join(realpathSync(root), STORE)) return `\`${where}\` resolves outside the folder`;
  } catch {
    return `\`${where}\` can't be resolved`;
  }
  for (const f of REDIRECTS) if (existsSync(join(dir, f)) || isLink(join(dir, f))) return `\`${where}/${f}\` would send git outside the folder: remove it`;
  for (const f of NO_LINKS) {
    if (isLink(join(dir, f))) return `\`${where}/${f}\` is a link, which git would follow outside the folder: remove it`;
    const kind = kindOf(join(dir, f));
    if (kind && kind !== (DIRS.has(f) ? "dir" : "file")) return `\`${where}/${f}\` isn't the ${DIRS.has(f) ? "directory" : "file"} Docsworth made: remove it`;
  }
  try {
    for (const e of readdirSync(join(dir, "objects"), { withFileTypes: true })) {
      if (e.isSymbolicLink()) return `\`${where}/objects/${e.name}\` is a link, which git would follow outside the folder: remove it`;
      if (!e.isDirectory()) return `\`${where}/objects/${e.name}\` isn't a directory Docsworth made: remove it`;
      // Every object, by its directory entry's type (no call per file): one that isn't a regular file
      // (a FIFO in place of a commit, say) would stop the git that reads it.
      for (const o of readdirSync(join(dir, "objects", e.name), { withFileTypes: true }))
        if (!o.isFile()) return `\`${where}/objects/${e.name}/${o.name}\` isn't a file Docsworth made: remove it`;
    }
  } catch {
    return `\`${where}/objects\` can't be read`;
  }
  // refs holds what Docsworth makes and nothing else: `heads/main` and init's empty `tags/`. Any
  // other ref (or a link among them) could be one `main` names, and git would write through it.
  const refs = { refs: ["heads", "tags"], "refs/heads": ["main"], "refs/tags": [] as string[] };
  for (const [sub, allowed] of Object.entries(refs)) {
    let names: string[];
    try {
      names = readdirSync(join(dir, sub));
    } catch {
      return `\`${where}/${sub}\` can't be read`;
    }
    const other = names.find((n) => !allowed.includes(n));
    if (other) return `\`${where}/${sub}/${other}\` isn't a ref Docsworth made: remove it`;
  }
  // Read as a page file is: a regular file, small, never through a link or waiting on a FIFO.
  if (readSmall(join(dir, "HEAD"), 256) !== "ref: refs/heads/main\n") return `\`${where}/HEAD\` isn't the one Docsworth wrote`;
  // The branch, once there, names its commit directly: a symbolic ref would send update-ref elsewhere.
  if (kindOf(join(dir, "refs", "heads", "main")) !== null && !/^[0-9a-f]{40}\n$/.test(readSmall(join(dir, "refs", "heads", "main"), 256) ?? ""))
    return `\`${where}/refs/heads/main\` isn't a commit Docsworth wrote: remove the store to start its history again`;
  const text = readSmall(join(dir, "config"), 64 * 1024);
  if (text === null) return `\`${where}/config\` can't be read as the file Docsworth wrote`;
  const cfg = storeConfig(text);
  if (typeof cfg === "string") return `\`${where}/config\` ${cfg}`;
  for (const [key, value] of cfg) {
    if (!CONFIG_KEYS.has(key)) return `\`${where}/config\` holds \`${key}\`, which Docsworth didn't write`;
    const want = CONFIG_KEYS.get(key);
    if (want !== null && value.toLowerCase() !== want) return `\`${where}/config\` sets \`${key}\` to \`${value}\`, not \`${want}\``;
  }
  for (const k of REQUIRED_KEYS) if (!cfg.has(k)) return `\`${where}/config\` isn't one Docsworth wrote (no \`${k}\`)`;
  return null;
}

/**
 * The store's config, read as `git init` and `git config --file` write it: `[section]` lines and
 * `<tab>key = value` lines, plain words only. git reads more (quotes, subsections, includes, line
 * continuations, a key twice), and anything of that refuses, so what's read here is what git reads.
 * The keys are `section.key`, lowercased; a string says why it was refused.
 */
export function storeConfig(text: string): Map<string, string> | string {
  const keys = new Map<string, string>();
  let section: string | null = null;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === "" && i === lines.length - 1) break;
    const head = /^\[([A-Za-z][A-Za-z0-9-]*)\]$/.exec(line);
    if (head) {
      section = head[1]!.toLowerCase();
      continue;
    }
    const entry = /^\t([A-Za-z][A-Za-z0-9-]*) = ([A-Za-z0-9.-]+)$/.exec(line);
    if (!entry || !section) return `has a line Docsworth didn't write (line ${i + 1})`;
    const key = `${section}.${entry[1]!.toLowerCase()}`;
    if (keys.has(key)) return `sets \`${key}\` twice`;
    keys.set(key, entry[2]!);
  }
  return keys;
}

/** `.knowledge/.gitignore` with the store's lines, written before the store, so a later `git init` leaves it out. */
function ignoreStore(root: string): void {
  const file = join(root, ".knowledge", ".gitignore");
  if (isLink(file)) throw new StoreError("`.knowledge/.gitignore` is a link: Docsworth won't write through it");
  const kind = kindOf(file);
  if (kind !== null && kind !== "file") throw new StoreError("`.knowledge/.gitignore` isn't a file: Docsworth won't write it");
  const before = kind === null ? "" : readSmall(file, 1024 * 1024);
  if (before === null) throw new StoreError("`.knowledge/.gitignore` can't be read as a file Docsworth can add to");
  // As git reads a line: a CR before the line end and unescaped trailing spaces dropped, leading
  // spaces kept (`  git/` is another pattern). A line counts only if no negation comes after it,
  // since a later `!` line can take back what it ignored.
  const lines = before.split("\n").map((l) => l.replace(/\r$/, "").replace(/(?<!\\) +$/, ""));
  const lastNegation = lines.reduce((at, l, i) => (l.startsWith("!") ? i : at), -1);
  const missing = STORE_IGNORES.filter((l) => lines.lastIndexOf(l) <= lastNegation);
  if (!missing.length) return;
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${before}${before && !before.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`, { flag: "wx" });
  renameSync(tmp, file);
}

/**
 * Make the store if it isn't there: `.gitignore` first, then the whole store (`git init`, then its
 * config) in a new directory of its own, renamed into place last. So a store is there complete or
 * not at all: one cut short is never left to be refused on every read. A store, or a link, that
 * appears meanwhile is left as it is, for the boundary check to judge.
 */
export async function ensureStore(root: string): Promise<void> {
  if (!isRealDir(join(root, ".knowledge"))) throw new StoreError("`.knowledge` isn't a directory of the folder's own");
  if (existsSync(storeDir(root)) || isLink(storeDir(root))) return;
  ignoreStore(root);
  const making = join(root, ".knowledge", `git.tmp-${randomBytes(6).toString("hex")}`);
  mkdirSync(making);
  try {
    // `git init <dir>` would make `<dir>/.git`; with `GIT_DIR` it makes the store itself.
    const init = await storeGit(root, ["init", "--quiet", "--template=", "--initial-branch=main", "--object-format=sha1"], { gitDir: making });
    if (init.status !== 0) throw failed("git init", init);
    const file = join(making, "config");
    for (const args of [
      ["docsworth.store", "1"],
      // No reflog: git appends to one through a link, whatever the config says later.
      ["core.logAllRefUpdates", "false"],
      // init records the work tree's absolute path; the folder may move, and every call names it.
      ["--unset", "core.worktree"],
    ]) {
      const r = await storeGit(root, ["config", "--file", file, ...args], { gitDir: making });
      if (r.status !== 0 && !(args[0] === "--unset" && r.status === 5)) throw failed("git config", r);
    }
    try {
      renameSync(making, storeDir(root));
    } catch (err) {
      // Something is there now (a store, a link, a file): left as it is.
      if (!["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    }
  } finally {
    rmSync(making, { recursive: true, force: true });
  }
}

/**
 * A name git takes for its own directory (`.git` in any case, with trailing dots or spaces, or
 * characters HFS+ ignores), which it won't keep in a tree. A dot name, so never a page, or under one.
 */
function gitsOwn(name: string): boolean {
  // A dot name only: the loader serves a page under any other, so it must reach the tree's check.
  if (!name.startsWith(".")) return false;
  return name.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "").replace(/[. ]+$/, "").toLowerCase() === ".git";
}

interface DiskFile {
  path: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  dev: number;
  ino: number;
  exec: boolean;
}

/**
 * The files a snapshot keeps: every regular file under the knowledge root (attachments in dot
 * directories included), and the config. Links are left out, as the loader leaves them out, and so
 * is an attachment over the attachment limit (never read). A page (`.md`) is never left out,
 * whatever its size: its absence would hide from history what its audience was then.
 */
function walk(root: string, config: Config): { files: DiskFile[]; skipped: string[] } {
  const files: DiskFile[] = [];
  const skipped: string[] = [];
  const add = (path: string) => {
    const s = lstatSync(join(root, path));
    if (!s.isFile()) return;
    if (s.size > MAX_ATTACHMENT_BYTES && !path.endsWith(".md")) skipped.push(path);
    else files.push({ path, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, dev: s.dev, ino: s.ino, exec: (s.mode & 0o111) !== 0 });
  };
  const kr = config.knowledge_root;
  // Every segment a directory of the folder's own: a link anywhere on the way would walk, and keep,
  // another tree.
  const segments = kr.split("/");
  for (let i = 1; i <= segments.length; i++)
    if (!isRealDir(join(root, ...segments.slice(0, i)))) throw new StoreError(`the knowledge root \`${kr}\` isn't a directory of the folder's own, so its history isn't kept`);
  try {
    if (realpathSync(join(root, kr)) !== join(realpathSync(root), kr)) throw new Error("outside");
  } catch {
    throw new StoreError(`the knowledge root \`${kr}\` resolves outside the folder, so its history isn't kept`);
  }
  const realRoot = realpathSync(root);
  const down = (dir: string) => {
    const entries = readdirSync(join(root, dir), { withFileTypes: true });
    // A directory swapped for a link after its parent listed it would be read through: what was
    // listed must have been the folder's own.
    if (realpathSync(join(root, dir)) !== join(realRoot, dir)) throw new SnapshotFailed(`a directory changed while it was read (${dir})`);
    for (const e of entries) {
      if (gitsOwn(e.name)) continue;
      const path = posix.join(dir, e.name);
      if (e.isDirectory()) down(path);
      else if (e.isFile()) add(path);
    }
  };
  down(kr);
  if (existsSync(join(root, CONFIG_PATH))) add(CONFIG_PATH);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, skipped: skipped.sort() };
}

interface StatCache {
  v: 1;
  at: number;
  /** The commit this cache describes: with every file a hit and none added or gone, nothing changed. */
  head: string | null;
  files: Record<string, [size: number, mtimeMs: number, ctimeMs: number, ino: number, blob: string]>;
  skipped: string[];
}

/** The store's `main`: the commit its branch file names, or null before the first. */
async function mainOf(root: string): Promise<string | null> {
  // The file `update-ref` writes, never packed here; the boundary check has made sure it names its
  // commit directly, so no symbolic ref is followed. Not there: no commit yet.
  const text = readSmall(join(storeDir(root), "refs", "heads", "main"), 256);
  if (text === null) return null;
  const sha = text.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new StoreError("`.knowledge/git/refs/heads/main` isn't a commit Docsworth wrote: remove the store to start its history again");
  return sha;
}

function readCache(root: string): StatCache | null {
  try {
    const c = JSON.parse(readSmall(join(storeDir(root), STAT_CACHE), STAT_CACHE_MAX) ?? "") as StatCache;
    return c?.v === 1 && c.files ? c : null;
  } catch {
    return null;
  }
}

/** The blob the cache holds for `f`, when its stat still matches and it wasn't changed too close to the cache's time. */
function cached(cache: StatCache | null, f: DiskFile): string | null {
  const c = cache?.files[f.path];
  if (!c || !cache) return null;
  const [size, mtimeMs, ctimeMs, ino, blob] = c;
  if (size !== f.size || mtimeMs !== f.mtimeMs || ctimeMs !== f.ctimeMs || ino !== f.ino) return null;
  return f.mtimeMs < cache.at - RACY_MS ? blob : null;
}

/**
 * Each file under `dir` as the disk holds it now, by path, its blob computed here (the bytes as they
 * are, as `--no-filters` reads them): for `changedPaths`, which mustn't trust that a snapshot
 * happened. Writes nothing. Null when the disk can't be read.
 */
export async function diskBlobs(root: string, config: Config, dir: string): Promise<Map<string, string> | null> {
  try {
    const { files } = walk(root, config);
    const cache = readCache(root);
    const under = dir.replace(/\/+$/, "");
    const blobs = new Map<string, string>();
    for (const f of files) {
      if (under && f.path !== under && !f.path.startsWith(`${under}/`)) continue;
      const hit = cached(cache, f);
      if (hit) blobs.set(f.path, hit);
      else {
        const r = readRegular(join(root, f.path), { expect: f, cap: SNAPSHOT_PAGE_MAX });
        // A page too large to read can't be compared: nothing is said (null), so the side is withheld.
        if (r && !r.bytes) return null;
        if (r?.bytes) blobs.set(f.path, gitBlobSha(r.bytes));
      }
    }
    return blobs;
  } catch {
    return null;
  }
}

/**
 * One commit of the folder's files, if they differ from the last: plumbing only, so no filter,
 * attribute or index of the person's is involved. The caller holds the folder's lock. Null when
 * nothing changed.
 */
async function snapshotHeld(root: string, config: Config, author: string, now: Date, message = "snapshot"): Promise<string | null> {
  const why = await checkStore(root);
  if (why) throw new StoreError(why);
  const { files, skipped } = walk(root, config);
  const cache = readCache(root);
  const blobs = new Map<string, string>();
  const changed: DiskFile[] = [];
  for (const f of files) {
    const b = cached(cache, f);
    if (b) blobs.set(f.path, b);
    else changed.push(f);
  }
  const parent = await mainOf(root);
  // Every file as the cache has it, none added or gone, and the branch where the cache left it:
  // nothing to commit, and no git to run.
  if (!changed.length && cache && cache.head === parent && files.length === Object.keys(cache.files).length && skipped.join("\0") === (cache.skipped ?? []).join("\0")) return null;
  // Each changed file read once, refusing a link and a FIFO, and its blob written here: git reads
  // no file of the folder's. One swapped for a link, or gone, since the walk is left out, as the
  // walk would leave it.
  const kept: DiskFile[] = [];
  for (const f of files) {
    if (blobs.has(f.path)) {
      kept.push(f);
      continue;
    }
    let r: ReturnType<typeof readRegular>;
    try {
      // An attachment over the limit isn't read; nor is a page over SNAPSHOT_PAGE_MAX (below).
      r = readRegular(join(root, f.path), { expect: f, cap: f.path.endsWith(".md") ? SNAPSHOT_PAGE_MAX : MAX_ATTACHMENT_BYTES });
    } catch (err) {
      if (err instanceof SnapshotFailed) throw err;
      throw new SnapshotFailed(`reading ${f.path} failed: ${(err as Error).message}`);
    }
    if (!r) continue;
    if (!r.bytes) {
      // A page is never left out: without it, history can't say what its audience was then.
      if (f.path.endsWith(".md")) throw new SnapshotFailed(`${f.path} is over ${SNAPSHOT_PAGE_MAX / 1024 / 1024} MiB, which a snapshot doesn't read`);
      skipped.push(f.path);
      continue;
    }
    blobs.set(f.path, writeBlob(root, r.bytes));
    kept.push({ path: f.path, size: r.size, mtimeMs: r.mtimeMs, ctimeMs: r.ctimeMs, dev: r.dev, ino: r.ino, exec: r.exec });
  }
  const index = join(storeDir(root), SCRATCH_INDEX);
  if (existsSync(index)) unlinkSync(index);
  const env = { GIT_INDEX_FILE: index };
  const entries = kept.map((f) => `${f.exec ? "100755" : "100644"} ${blobs.get(f.path)}\t${f.path}\0`).join("");
  const add = await storeGit(root, ["update-index", "-z", "--add", "--index-info"], { input: Buffer.from(entries), env });
  if (add.status !== 0) throw failed("git update-index", add);
  const wrote = await storeGit(root, ["write-tree"], { env });
  if (wrote.status !== 0) throw failed("git write-tree", wrote);
  const tree = out(wrote);
  // update-index skips a path it won't keep (\`git~1/\`, say) with a warning and status 0: a page
  // missing from history would hide what its audience was then. The tree must hold every file.
  const listed = await storeGit(root, ["ls-tree", "-r", "-z", "--name-only", tree]);
  if (listed.status !== 0) throw failed("git ls-tree", listed);
  const names = new Set(listed.stdout.toString("utf8").split("\0").filter(Boolean));
  const lost = kept.filter((f) => !names.has(f.path));
  if (lost.length || names.size !== kept.length) throw new SnapshotFailed(`git left ${lost.length} file(s) out of the tree, such as ${lost[0]?.path}: a name it won't keep`);
  let commit: string | null = null;
  const parentTree = parent ? out(await storeGit(root, ["rev-parse", `${parent}^{tree}`])) : null;
  if (tree !== parentTree) {
    const date = `${Math.floor(now.getTime() / 1000)} +0000`;
    const made = await storeGit(root, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], {
      env: {
        GIT_AUTHOR_NAME: author,
        GIT_AUTHOR_EMAIL: "docsworth@history.example",
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: "Docsworth",
        GIT_COMMITTER_EMAIL: "docsworth@history.example",
        GIT_COMMITTER_DATE: date,
      },
    });
    if (made.status !== 0) throw failed("git commit-tree", made);
    commit = out(made);
    // Checked again just before the one write outside the store's own objects: the branch.
    const late = checkStoreFiles(root);
    if (late) throw new StoreError(late);
    const moved = await storeGit(root, ["update-ref", "--no-deref", "refs/heads/main", commit, parent ?? ZERO]);
    if (moved.status !== 0) throw failed("git update-ref", moved);
  }
  const next: StatCache = { v: 1, at: Date.now(), head: commit ?? parent, files: {}, skipped: skipped.sort() };
  for (const f of kept) next.files[f.path] = [f.size, f.mtimeMs, f.ctimeMs, f.ino, blobs.get(f.path)!];
  const file = join(storeDir(root), STAT_CACHE);
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(next), { flag: "wx" });
  renameSync(tmp, file);
  return commit;
}

/**
 * The files under `dir` (a page's `.assets/`) over the attachment limit, which the store doesn't
 * keep: from the disk now, never from a snapshot that may not have run, so they're the current
 * page's own. Names from `dir`; nothing read, links not followed.
 */
export function oversizedIn(root: string, dir: string): string[] {
  const found: string[] = [];
  const down = (rel: string) => {
    let entries;
    try {
      entries = readdirSync(join(root, dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const path = rel ? posix.join(rel, e.name) : e.name;
      if (e.isDirectory()) down(path);
      else if (e.isFile() && !e.name.endsWith(".md")) {
        try {
          if (lstatSync(join(root, dir, path)).size > MAX_ATTACHMENT_BYTES) found.push(path);
        } catch {
          /* gone meanwhile */
        }
      }
    }
  };
  if (isRealDir(join(root, dir))) down("");
  return found.sort();
}

/** The files the last snapshot left out (over the attachment limit), by path. */
export function skippedFiles(root: string): string[] {
  return readCache(root)?.skipped ?? [];
}

// The folder's lock. Created with O_EXCL (which doesn't follow a link), released only by the
// process holding it (by its token), and never taken over: a crash leaves it, and a person clears
// it with `docsworth unlock`, as with git's own lock files.

interface LockHolder {
  pid: number;
  host: string;
  at: string;
  token: string;
}

/**
 * The lock is held by something else. `kind`: a writer at work here (`busy`, the one worth waiting
 * for); one that's gone (`gone`); one on another computer (`foreign`); or a file that can't be read
 * as a lock (`unreadable`: a write cut short as it began). Only a person clears the last three.
 */
export type LockKind = "busy" | "gone" | "foreign" | "unreadable";
export class LockBusy extends UserError {
  constructor(
    readonly holder: LockHolder | null,
    readonly kind: LockKind,
    dir: string,
  ) {
    super(
      kind === "unreadable"
        ? `this folder's lock can't be read (a write cut short as it began, or another program's file): if nothing is writing to the folder, run \`docsworth unlock ${dir} --force\``
        : kind === "foreign"
          ? `this folder's lock is held from another computer (${holder!.host}, pid ${holder!.pid}); try again, or run \`docsworth unlock ${dir} --force\` if nothing there is writing`
          : kind === "gone"
            ? `a Docsworth write to this folder didn't finish (pid ${holder!.pid} is gone): check the folder's pages, then run \`docsworth unlock ${dir}\``
            : `another Docsworth write to this folder is in progress (pid ${holder!.pid}); try again`,
    );
  }

  /** The holder is gone: a person has to clear the lock. */
  get gone(): boolean {
    return this.kind === "gone";
  }
}

/** How long a lock that can't be read is taken for one being written (created, then written at once). */
const UNREADABLE_GRACE_MS = 1000;

/** Locks this process holds, by path: released on exit, which serve, `mcp` and the service reach on SIGINT and SIGTERM too. */
const held = new Map<string, string>();
let exitHook = false;

export function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Whether the process a lock names is still running. This process's own pid counts only with a
 * token it holds: otherwise the lock was left by an earlier process that had this pid, and this one
 * would wait on itself.
 */
function holderRunning(holder: LockHolder): boolean {
  if (holder.pid === process.pid) return [...held.values()].includes(holder.token);
  return processRunning(holder.pid);
}

/** A lock's holder, read as a page file is (a regular file only, not through a link, never waiting on a FIFO, a few KB at most); null when it can't be read as one. */
function readHolder(file: string): LockHolder | null {
  try {
    const r = readRegular(file, { cap: LOCK_MAX_BYTES });
    if (!r?.bytes) return null;
    const h = JSON.parse(r.bytes.toString("utf8")) as LockHolder;
    return typeof h?.pid === "number" && typeof h.token === "string" && typeof h.host === "string" ? h : null;
  } catch {
    return null;
  }
}

function releaseFile(file: string, token: string): void {
  if (held.get(file) === token) held.delete(file);
  if (readHolder(file)?.token === token) unlinkSync(file);
}

/** Try once to take `file`; true when taken. */
function tryLock(file: string, token: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o644);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString(), token } satisfies LockHolder));
  } catch (err) {
    // Made but not written (a full disk): it's this process's, and unreadable to anyone else.
    closeSync(fd);
    unlinkSync(file);
    throw err;
  }
  closeSync(fd);
  held.set(file, token);
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => {
      for (const [f, t] of held) {
        try {
          releaseFile(f, t);
        } catch {
          /* exiting: nothing more to do */
        }
      }
    });
  }
  return true;
}

/**
 * Run `fn` holding the folder's lock, waiting up to `waitMs` for it. A lock held past the wait
 * refuses (`LockBusy`), whoever holds it, and however old it is.
 */
export async function withLock<T>(root: string, fn: () => Promise<T>, opts: { waitMs?: number; dir?: string } = {}): Promise<T> {
  if (!isRealDir(join(root, ".knowledge"))) throw new StoreError("`.knowledge` isn't a directory of the folder's own");
  const file = join(root, LOCK);
  const token = randomBytes(8).toString("hex");
  const deadline = Date.now() + (opts.waitMs ?? 5000);
  let unreadableSince: number | null = null;
  while (!tryLock(file, token)) {
    // Released between the try and this look: try again at once.
    if (!existsSync(file) && !isLink(file)) continue;
    // Only a writer at work here is waited for. One that's gone, one on another computer, or a lock
    // that can't be read (past a moment's grace, for one being written) won't let go: said at once,
    // on every call until a person clears it.
    const holder = readHolder(file);
    const kind: LockKind = !holder
      ? "unreadable"
      : holder.host !== hostname()
        ? "foreign"
        : holderRunning(holder)
          ? "busy"
          : "gone";
    unreadableSince = kind === "unreadable" ? (unreadableSince ?? Date.now()) : null;
    const waitable = kind === "busy" || (kind === "unreadable" && Date.now() - unreadableSince! < UNREADABLE_GRACE_MS);
    if (!waitable || Date.now() >= deadline) throw new LockBusy(holder, kind, opts.dir ?? root);
    await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
  }
  try {
    return await fn();
  } finally {
    releaseFile(file, token);
  }
}

/**
 * `docsworth unlock`: remove a lock its holder left, under a guard that serializes unlocks and is
 * itself never taken over. Refuses a holder still running, and one on another host unless `force`.
 * Returns what it did.
 */
export function unlock(root: string, opts: { force?: boolean; dir?: string; /** Tests: between reading the lock and removing it. */ onRead?: () => void } = {}): string {
  const dir = opts.dir ?? root;
  if (!isRealDir(join(root, ".knowledge"))) throw new UserError(`${dir} has no \`.knowledge\` directory: is it a knowledge repo?`);
  const guard = join(root, UNLOCK_GUARD);
  const token = randomBytes(8).toString("hex");
  if (!tryLock(guard, token))
    throw new UserError(`another \`docsworth unlock\` is running here, or one stopped part-way: if none is running, remove ${guard} by hand`);
  try {
    const file = join(root, LOCK);
    if (!existsSync(file) && !isLink(file)) return "nothing to unlock: no write holds this folder's lock";
    const holder = readHolder(file);
    if (!holder) {
      if (!opts.force) throw new UserError(`${file} can't be read as Docsworth's lock; if nothing is writing to this folder, run \`docsworth unlock ${dir} --force\``);
    } else if (holder.host !== hostname()) {
      if (!opts.force) throw new UserError(`the lock is held from another computer (${holder.host}, pid ${holder.pid}); if nothing there is writing, run \`docsworth unlock ${dir} --force\``);
    } else if (holderRunning(holder) && !opts.force) {
      throw new UserError(`pid ${holder.pid} holds the lock and is still running: let it finish, or stop it first (if that pid is another program now, run \`docsworth unlock ${dir} --force\`)`);
    }
    opts.onRead?.();
    unlinkSync(file);
    return holder ? `removed the lock left by pid ${holder.pid} (${holder.at})` : "removed the lock";
  } finally {
    releaseFile(guard, token);
  }
}

// Which history a folder has, decided on every read.

const chains = new Map<string, Promise<unknown>>();
/** `fn` after this process's other snapshots of `root`, so one process doesn't wait on its own lock. */
function chained<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(root) ?? Promise.resolve()).then(fn, fn);
  chains.set(
    root,
    run.catch(() => {}),
  );
  return run;
}

/**
 * Once this process's snapshots of `root` have finished: a server waits for it before it stops, so
 * no git it started is left writing the store after it exits.
 */
export function settled(root: string): Promise<void> {
  return (chains.get(root) ?? Promise.resolve()).then(
    () => {},
    () => {},
  );
}

/** Snapshot the folder now, holding its lock, making the store if it isn't there: for a write. Null when nothing changed. */
export function snapshot(root: string, config: Config, author: string, opts: { now?: Date; waitMs?: number } = {}): Promise<string | null> {
  return chained(root, () =>
    withLock(
      root,
      async () => {
        await ensureStore(root);
        return snapshotHeld(root, config, author, opts.now ?? new Date());
      },
      { waitMs: opts.waitMs },
    ),
  );
}

/**
 * A write to the folder at `root` (local mode): `fn` runs holding the folder's lock, after this
 * process's other snapshots of it. When the folder keeps a store (in no repository, with git 2.32 or
 * later), what's on disk is snapshotted first, as an outside edit, so the page's state before the
 * write is in its history even on a first save; then the write, as `author`. In a checkout, or
 * without git, nothing is snapshotted: the write lands in the work tree and is never committed (R9).
 * `agent`: an agent wrote it, which the write's own snapshot says.
 *
 * A snapshot that fails is logged and never fails the write, and its words are never returned: they
 * can name a page's path. Returns the store's head after the write, or null without one.
 */
export async function folderWrite(root: string, config: Config, author: string, fn: () => Promise<void>, log: (msg: string) => void = logToStderr, agent = false): Promise<{ history: string | null }> {
  const keeps = !config.github.repo && !gitAbove(root) && (await storeGitUsable());
  const quietly = async <T>(what: string, step: () => Promise<T>): Promise<T | null> => {
    try {
      return await step();
    } catch (err) {
      log(`history snapshot ${what} skipped: ${(err as Error).message}`);
      return null;
    }
  };
  return chained(root, () =>
    withLock(root, async () => {
      if (keeps)
        await quietly("before the write", async () => {
          await ensureStore(root);
          await snapshotHeld(root, config, OUTSIDE, new Date());
        });
      await fn();
      const history = keeps ? await quietly("of the write", async () => (await snapshotHeld(root, config, author, new Date(), agent ? `snapshot\n\n${AGENT_TRAILER}` : undefined)) ?? (await mainOf(root))) : null;
      return { history };
    }),
  );
}

/**
 * A snapshot of outside edits, when the store already exists: at `docsworth mcp`'s start and after a
 * load serve's watcher triggered. It never creates the store (that's a write's or a history read's
 * to do), never waits on a busy lock, and only logs a failure.
 */
export function snapshotIfKept(root: string, config: Config, log: (msg: string) => void = logToStderr): Promise<void> {
  if (config.github.repo || !existsSync(storeDir(root))) return Promise.resolve();
  // The same choice as a read's: a folder that's become a checkout (or one refused) leaves its store
  // as it is.
  return storeGitUsable()
    .then(async (ok) => (ok && !gitAbove(root) ? snapshot(root, config, OUTSIDE, { waitMs: 0 }) : null))
    .then(
      () => {},
      (err: unknown) => {
        if (!(err instanceof LockBusy)) log(`history snapshot skipped: ${(err as Error).message}`);
      },
    );
}

/**
 * The runner history reads `root` with, decided now: a checkout's (or GitHub mode's) own git; the
 * hidden store, made if needed and snapshotted first so its head is the disk; or a runner that says
 * why there's none. A snapshot the lock keeps from running is skipped: the read goes on from the
 * last one, and `changedPaths` reads the disk itself.
 */
export async function historyGit(git: GitRunner, root: string, config: Config, log: (msg: string) => void = logToStderr): Promise<GitRunner> {
  if (config.github.repo) return git;
  // A `.git` above, in any state (read, refused, or with no commit yet): its own git, which says
  // why there's no history. The store is only for a folder in no repository at all: in one, it
  // would write the repository's working tree (its `.gitignore`), and a repository git refuses
  // reads like none.
  if (gitAbove(root)) return git;
  if (!(await storeGitUsable())) return noHistoryRunner(NEEDS_GIT);
  try {
    await chained(root, () =>
      withLock(root, async () => {
        await ensureStore(root);
        // Checks the store first: done here, it needn't be again below.
        await snapshotHeld(root, config, OUTSIDE, new Date());
      }),
    );
    return storeRunner(git, root, config);
  } catch (err) {
    // A store Docsworth won't use: no history, and why (its words name the store, never a page).
    if (err instanceof StoreError) return noHistoryRunner(err.message);
    // Otherwise the read goes on from the last snapshot, if there is one (`changedPaths` reads the
    // disk itself). A writer at work is momentary; one that's gone, and any other failure (a git
    // step, a read-only folder, a full disk), is said, the failure's detail only in the log.
    let note: string | undefined;
    if (err instanceof LockBusy) {
      if (err.kind !== "busy") {
        log(err.message);
        note = err.message;
      }
      if (!existsSync(storeDir(root))) return noHistoryRunner(err.message);
    } else {
      log(`history snapshot failed: ${(err as Error).message}`);
      if (!existsSync(storeDir(root))) return noHistoryRunner(STORE_NOT_STARTED);
      note = SNAPSHOT_FAILED;
    }
    const why = await checkStore(root);
    return why ? noHistoryRunner(why) : storeRunner(git, root, config, note);
  }
}
