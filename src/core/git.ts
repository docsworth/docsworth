import { constants } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";

/** Variables that would send git to another repo or change how it reads pathspecs: never passed to it. */
const GIT_REDIRECTS = /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|LITERAL_PATHSPECS|GLOB_PATHSPECS|NOGLOB_PATHSPECS|ICASE_PATHSPECS)$/;

/** `env` without the variables that would send git to another repo (a hook's GIT_DIR, say). */
export function withoutGitRedirects(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !GIT_REDIRECTS.test(k)));
}

/** The environment git runs in: ours without the redirects, plus `extra`. */
function gitEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return { ...withoutGitRedirects(process.env), ...extra };
}

/** git, run in `cwd` and nowhere else. */
export function gitAt(cwd: string, args: string[], env?: Record<string, string>) {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv(env), maxBuffer: 1 << 28 });
}

/** The most gitBytesAt reads: the longest string V8 makes, so its output always decodes. */
export const GIT_OUTPUT_MAX = constants.MAX_STRING_LENGTH;

/**
 * gitAt, its output as bytes: for file names, which git writes as they are, UTF-8 or not.
 * `input` goes to git's stdin, and must be bytes: with a buffer encoding, Node refuses a string.
 * Past `timeout` (ms), git is stopped and has no status; without one it's waited for.
 */
export function gitBytesAt(cwd: string, args: string[], env?: Record<string, string>, input?: Buffer, maxBuffer = GIT_OUTPUT_MAX, timeout?: number) {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "buffer", env: gitEnv(env), maxBuffer, input, timeout });
}

/**
 * What every async read of git passes: no lock on the index (a person's commit beside it
 * mustn't fail), pathspecs read literally, no signature check (a signed commit can't run the
 * repository's gpg.program), no rename following and no quoted names whatever the user's
 * config, and no fetch of a missing object.
 */
export const READ_ONLY = ["--no-optional-locks", "--literal-pathspecs", "-c", "log.showSignature=false", "-c", "log.follow=false", "-c", "core.quotePath=false"];
const NO_FETCH = { GIT_NO_LAZY_FETCH: "1" };

export interface GitResult {
  status: number | null;
  stdout: Buffer;
  stderr: string;
}

/**
 * Reads of git that don't hold the event loop: `docsworth serve` answers every tab from one
 * process. A service holds one, so a test can pause it mid-call.
 */
export interface GitRunner {
  /**
   * All of stdout, as bytes; past `max` bytes it fails (status null). `magic`: the pathspecs carry
   * their own magic (`:(literal)`, `:(glob)`), so they aren't all read literally. `env` is added
   * to git's environment after the redirects are taken out.
   */
  run(cwd: string, args: string[], opts?: { input?: Buffer; max?: number; magic?: boolean; env?: Record<string, string>; timeoutMs?: number }): Promise<GitResult>;
  /**
   * stdout record by record (UTF-8; `sep` ends each, a line end unless given), until `onLine`
   * returns false, when git is stopped. Resolves with git's status, or null when stopped.
   */
  lines(cwd: string, args: string[], onLine: (line: string) => boolean, sep?: string, env?: Record<string, string>, timeoutMs?: number): Promise<number | null>;
  /**
   * Set on the runner of a folder's hidden history (`store.ts`), which has no index: history
   * reads its trees, and asks it what the disk holds now.
   */
  store?: { disk(dir: string): Promise<Map<string, string> | null> };
  /** Set on a runner that can't read any history, with why (`store.ts`). */
  why?: string;
  /** Set on the hidden store's runner when its history is as of an earlier snapshot, with why. */
  note?: string;
}

function spawnRead(cwd: string, args: string[], magic = false, env: Record<string, string> = {}) {
  const flags = magic ? READ_ONLY.filter((f) => f !== "--literal-pathspecs") : READ_ONLY;
  return spawn("git", ["-C", cwd, ...flags, ...args], { env: gitEnv({ ...NO_FETCH, ...env }), stdio: ["pipe", "pipe", "pipe"] });
}

export const GIT: GitRunner = {
  run(cwd, args, opts = {}) {
    const max = opts.max ?? 1 << 28;
    return new Promise((done) => {
      const child = spawnRead(cwd, args, opts.magic, opts.env);
      const out: Buffer[] = [];
      let size = 0;
      let err = "";
      let over = false;
      // A git that doesn't finish in time is stopped, and fails (status null), as one past `max` does.
      const timer = opts.timeoutMs === undefined ? null : setTimeout(() => ((over = true), child.kill("SIGKILL")), opts.timeoutMs);
      child.stdout.on("data", (d: Buffer) => {
        size += d.length;
        if (size > max) {
          over = true;
          child.kill();
          return;
        }
        out.push(d);
      });
      child.stderr.on("data", (d: Buffer) => {
        if (err.length < 4096) err += d.toString("utf8");
      });
      child.on("error", (e) => {
        if (timer) clearTimeout(timer);
        done({ status: null, stdout: Buffer.alloc(0), stderr: e.message });
      });
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        done({ status: over ? null : code, stdout: Buffer.concat(out), stderr: err });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input);
    });
  },
  lines(cwd, args, onLine, sep = "\n", env, timeoutMs) {
    return new Promise((done) => {
      const child = spawnRead(cwd, args, false, env);
      let rest = "";
      let stopped = false;
      let late = false;
      const timer = timeoutMs === undefined ? null : setTimeout(() => ((late = true), child.kill("SIGKILL")), timeoutMs);
      const feed = (text: string) => {
        if (stopped) return;
        const parts = (rest + text).split(sep);
        rest = parts.pop()!;
        for (const line of parts) {
          if (onLine(line)) continue;
          stopped = true;
          child.kill();
          return;
        }
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", feed);
      child.stderr.resume();
      child.on("error", () => {
        if (timer) clearTimeout(timer);
        done(null);
      });
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        if (late) return done(null);
        if (!stopped && rest) feed(sep);
        done(stopped ? null : code);
      });
      child.stdin.end();
    });
  },
};

/**
 * True only when `dir` is in a git repository with no remote: a change there lands as a
 * commit, since there's nowhere to open a pull request. Anything git can't answer is false.
 */
/** Whether `dir` is in a git work tree: outside one, what a command changed has nothing to be committed to. */
export function inWorkTree(dir: string): boolean {
  const inside = gitAt(dir, ["rev-parse", "--is-inside-work-tree"]);
  return inside.status === 0 && inside.stdout.trim() === "true";
}

export function localOnlyRepo(dir: string): boolean {
  if (!inWorkTree(dir)) return false;
  const remotes = gitAt(dir, ["remote"]);
  return remotes.status === 0 && remotes.stdout.trim() === "";
}

/**
 * `remote`'s default branch as the clone at `repo` was told of it (`refs/remotes/<remote>/HEAD`), and the commit it was at when
 * last fetched; or why that isn't known, to follow what the clone is called.
 */
export function defaultBranch(repo: string, remote: string): { branch: string; tip: string } | { why: string } {
  const head = `refs/remotes/${remote}/HEAD`;
  const prefix = `refs/remotes/${remote}/`;
  const fix = `run \`git remote set-head ${remote} --auto\` in it`;
  const sym = gitAt(repo, ["symbolic-ref", "--quiet", head], NO_FETCH);
  const ref = sym.status === 0 ? sym.stdout.trim() : "";
  if (!ref) return { why: `doesn't know ${remote}'s default branch (${head}): ${fix}` };
  if (!ref.startsWith(prefix) || ref === prefix || ref === head) return { why: `its ${head} points outside ${prefix}: ${fix}` };
  const tip = gitAt(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], NO_FETCH).stdout.trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip)) return { why: `its ${head} names no commit: ${fix}` };
  return { branch: ref.slice(prefix.length), tip };
}

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
}

/** `git --version`'s output as numbers, or null: `git version 2.39.5 (Apple Git-154)` is 2.39.5. */
export function parseGitVersion(out: string): GitVersion | null {
  const m = /^git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(out.trim());
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] ?? 0) } : null;
}

/** Whether `v` is at least `major.minor.patch`. */
export const gitAtLeast = (v: GitVersion, major: number, minor: number, patch = 0) =>
  v.major !== major ? v.major > major : v.minor !== minor ? v.minor > minor : v.patch >= patch;

/**
 * Whether git honours GIT_NO_LAZY_FETCH where it fetches a missing object (promisor-remote.c's
 * fetch_objects): 2.44.1 and 2.45.1 check it, 2.44.0 and 2.45.0 don't. The May 2024 backports
 * to older lines (2.43.4 and others) check it too, but aren't accepted: the gate errs on the
 * side of refusing.
 */
export function honoursNoLazyFetch(v: GitVersion): boolean {
  if (gitAtLeast(v, 2, 46)) return true;
  return v.major === 2 && (v.minor === 44 || v.minor === 45) && v.patch >= 1;
}

/**
 * Whether a repository is a partial clone, from `git config --get-regexp` lines: git treats a
 * remote as a promisor for `extensions.partialClone`, for `remote.<name>.promisor`, and for
 * `remote.<name>.partialclonefilter`. A `tree:0` clone sets only the last two.
 */
export function isPartialClone(config: string): boolean {
  for (const line of config.split("\n")) {
    const space = line.indexOf(" ");
    const key = (space < 0 ? line : line.slice(0, space)).toLowerCase();
    const value = space < 0 ? "" : line.slice(space + 1).trim();
    if (key === "extensions.partialclone" && value) return true;
    if (/^remote\..+\.partialclonefilter$/.test(key)) return true;
    // As git reads a boolean: no value is true, and so is any number but 0. Only a plain no isn't.
    if (/^remote\..+\.promisor$/.test(key) && !/^(false|no|off|0+)$/i.test(value)) return true;
  }
  return false;
}
