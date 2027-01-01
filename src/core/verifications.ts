import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { formatDate, parseDate, utcToday } from "./duration.js";
import { gitAt, gitBytesAt, type GitVersion, honoursNoLazyFetch, isPartialClone, parseGitVersion, withoutGitRedirects } from "./git.js";
import { GITHUB_LOGIN } from "./identity.js";
import type { Page } from "./repo.js";
import { COMMIT_RE, ID_RE, MAX_SOURCES, SLUG_RE, SOURCE_REPO_RE, validPath } from "./schema.js";

// Verification records (docs/format-spec.md, "Verification records"). Verifying a canonical page
// writes one small file on a branch only Docsworth writes, never the default branch: who verified
// it, for which team, on which day, at which commit of the default branch, and the source pins it
// moved. A reader takes the newer of the page's `last_verified` and a record that counts. This
// file is the one place that decides whether a record counts (`applyRecords`); `loadRepo` applies
// it, so every reader of a loaded page reads the same date.

/** The branch records live on: never a default branch, and not a `DOCSWORTH_BRANCH` (a PR's). */
export const RECORDS_BRANCH = "docsworth/verifications";
/** A record file past this is no record. */
export const RECORD_MAX_BYTES = 64 * 1024;
export const RECORD_FORMAT = 1;

/** Where a page's record is on the branch. Ids are lowercase letters, digits and dashes. */
export const recordPath = (id: string) => `pages/${id}.json`;

const DAY = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => parseDate(s) !== null);
const COMMIT = z.string().regex(COMMIT_RE);

const PinSchema = z.strictObject({
  repo: z.string().regex(SOURCE_REPO_RE),
  path: z.string().refine(validPath),
  from: COMMIT,
  to: COMMIT,
});

const RecordSchema = z.strictObject({
  format: z.literal(RECORD_FORMAT),
  id: z.string().regex(ID_RE),
  path: z.string().refine(validPath),
  verified: DAY,
  by: z.string().regex(GITHUB_LOGIN),
  team: z.string().regex(SLUG_RE),
  commit: COMMIT,
  sources: z.array(PinSchema).max(MAX_SOURCES).optional(),
});

/** A source pin a record moved: from the commit the page's file names, to the one it was verified against. */
export type RecordPin = z.infer<typeof PinSchema>;
export type VerificationRecord = z.infer<typeof RecordSchema>;

/** What a page carries when a record counts for it. */
export interface Verification {
  verified: string;
  by: string;
  team: string;
  /** The default branch's head when it was verified, and the page's path there. */
  commit: string;
  path: string;
  /** The source pins it holds, as its file has them. */
  sources?: readonly RecordPin[];
}

/** A record file's bytes as a record, or null: too big, not JSON, or any field missing, extra or malformed. */
export function parseRecord(bytes: Buffer): VerificationRecord | null {
  if (bytes.length > RECORD_MAX_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  const r = RecordSchema.safeParse(raw);
  return r.success ? r.data : null;
}

/** A record as its file holds it. */
export function serializeRecord(r: VerificationRecord): string {
  return `${JSON.stringify(r, null, 2)}\n`;
}

/** The page fields that decide whether a record counts. */
export type RecordedPage = Pick<Page, "id" | "status" | "owner_team" | "last_verified">;

/**
 * Whether `record` counts for `page` on day `today` (YYYY-MM-DD), the frontmatter's date aside:
 * the same page, a canonical one, verified for the team that owns it as the page states it, on a
 * day that has come. A record can only renew the review date of a page its owners verified; it
 * never makes a page canonical. Who the verifier is isn't checked here: the writer checked their
 * team live, and the branch is trusted as far as push access to the repository is
 * (docs/security-model.md, "Verification records").
 */
export function recordCounts(page: RecordedPage, record: VerificationRecord, today: string): boolean {
  return record.id === page.id && page.status === "canonical" && record.team === page.owner_team && record.verified <= today;
}

/**
 * Apply each page's record, of the candidates given for its id (first preferred): the newest one
 * that counts, the first on a tie. It counts against the page only when it's no older than the
 * frontmatter's date; then the page's `last_verified` is the record's, `verification` says whose,
 * and each source whose repo, path and commit match one of its pins' `from` is pinned at that
 * pin's `to`. The file's own date and sources are kept beside them. `futureIgnored`: a record was
 * set aside only for being dated after today, so a later day may count it.
 */
export function applyRecords(pages: Page[], candidates: ReadonlyMap<string, readonly VerificationRecord[]>, now: Date): { futureIgnored: boolean } {
  const today = formatDate(utcToday(now));
  let futureIgnored = false;
  for (const page of pages) {
    let chosen: VerificationRecord | null = null;
    for (const r of candidates.get(page.id) ?? []) {
      if (!recordCounts(page, r, today)) {
        if (r.verified > today && recordCounts(page, r, r.verified)) futureIgnored = true;
        continue;
      }
      if (!chosen || r.verified > chosen.verified) chosen = r;
    }
    // A tie with the file keeps its date and applies the record's pins: a pin applies only where
    // the file still names the commit the record moved it from.
    if (!chosen || chosen.verified < page.last_verified) continue;
    page.frontmatter_verified = page.last_verified;
    page.last_verified = chosen.verified;
    page.verification = { verified: chosen.verified, by: chosen.by, team: chosen.team, commit: chosen.commit, path: chosen.path, ...(chosen.sources?.length ? { sources: chosen.sources } : {}) };
    if (page.sources?.length && chosen.sources?.length) {
      const moved = page.sources.map((s) => {
        const pin = chosen.sources!.find((p) => p.repo.toLowerCase() === s.repo.toLowerCase() && p.path === s.path && p.from === s.commit);
        return pin ? { ...s, commit: pin.to } : s;
      });
      if (moved.some((s, i) => s !== page.sources![i])) {
        page.frontmatter_sources = page.sources;
        page.sources = moved;
      }
    }
  }
  return { futureIgnored };
}

// ---- Reading records from the clone -----------------------------------------------------------
//
// Records are read from the clone, never the network: the remote-tracking ref
// `refs/remotes/<remote>/docsworth/verifications` of the remote whose URL names `github.repo`,
// resolved once per load to a commit, and every record read at that commit. A `git pull` or
// `git fetch` brings it (the default refspec fetches every branch). A clone without it (CI's
// single-branch checkout, say) reads none: the pages as their files say, never more citable.

/** Never fetch a missing object: a partial clone's missing record is no record. */
export const NO_FETCH = { GIT_NO_LAZY_FETCH: "1" };
const CONFIG_KEYS = "^(remote\\..*\\.(url|promisor|partialclonefilter)|extensions\\.partialclone)$";
/** A remote name git can't read as an option, and that stays inside refs/remotes/. */
const REMOTE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;

/** A partial clone whose git can't be kept from fetching what it lacks (as `freshness` refuses one). */
export function lazyFetchUnsafe(config: string, version: GitVersion | null): boolean {
  return isPartialClone(config) && !(version && honoursNoLazyFetch(version));
}

/** The `owner/name` a remote URL ends in, lowercased: https, ssh://, scp-like or an SSH alias; null for a local path. */
export function urlRepo(url: string): string | null {
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      path = decodeURIComponent(new URL(url).pathname);
    } catch {
      return null;
    }
  } else {
    const scp = /^(?:[^@/:]+@)?[^/:]+:(.+)$/.exec(url);
    if (!scp) return null;
    path = scp[1]!;
  }
  const segs = path.replace(/\/+$/, "").replace(/\.git$/i, "").split("/").filter(Boolean);
  return segs.length >= 2 ? `${segs.at(-2)}/${segs.at(-1)}`.toLowerCase() : null;
}

/** The remote whose URL names `githubRepo`, from `git config --get-regexp` lines: origin if it does, else the first by name. */
function pickRemote(config: string, githubRepo: string): string | null {
  const want = githubRepo.toLowerCase();
  const names = new Set<string>();
  for (const line of config.split("\n")) {
    const m = /^remote\.(.+)\.url (.*)$/.exec(line);
    if (m && REMOTE_NAME.test(m[1]!) && urlRepo(m[2]!.trim()) === want) names.add(m[1]!);
  }
  if (names.has("origin")) return "origin";
  return [...names].sort()[0] ?? null;
}

/** The clone's remote-tracking ref for `branch`. */
export const trackingRef = (remote: string, branch: string) => `refs/remotes/${remote}/${branch}`;
const recordsRefOf = (remote: string) => trackingRef(remote, RECORDS_BRANCH);

/**
 * The remote of the clone at `root` whose URL names `githubRepo`, and whether the clone's objects
 * can be read with nothing fetched; null where `root` isn't in a git repository, or its config
 * can't be read. For what else Docsworth keeps on a branch of its own (comments).
 */
export function cloneRemote(root: string, githubRepo: string, hooks: RecordsHooks = {}): { commonDir: string; remote: string | null; readable: boolean } | null {
  const dir = gitAt(root, ["rev-parse", "--git-common-dir"], NO_FETCH);
  if (dir.status !== 0 || !dir.stdout.trim()) return null;
  const cfg = gitAt(root, ["config", "--get-regexp", CONFIG_KEYS], NO_FETCH);
  if (cfg.status !== 0 && cfg.status !== 1) return null;
  return { commonDir: resolve(root, dir.stdout.replace(/\n$/, "")), remote: pickRemote(cfg.stdout, githubRepo), readable: readable(root, cfg.stdout, hooks) };
}

/** A file's identity: git renames a ref, packed-refs or a reftable list into place, so an update changes the inode. */
function statOf(abs: string): string {
  try {
    const s = statSync(abs, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch {
    return "-";
  }
}
const sharedStamp = (commonDir: string) => ["config", "packed-refs", "reftable/tables.list"].map((f) => statOf(join(commonDir, f))).join(",");
const looseStamp = (commonDir: string, remote: string | null, branch = RECORDS_BRANCH) => (remote ? statOf(join(commonDir, trackingRef(remote, branch))) : "-");

/**
 * What says the records ref may have moved: the files git writes when it moves a ref or changes
 * a remote, under the clone's common directory. Taken before the ref is read (`readRecords`), as
 * the pages' stamp is before they are. `branch`: another of Docsworth's own.
 */
export function recordsStamp(commonDir: string, remote: string | null, branch?: string): string {
  return `${sharedStamp(commonDir)}|${looseStamp(commonDir, remote, branch)}`;
}

export interface RecordsRead {
  /** The clone's common git directory. */
  commonDir: string;
  /** The remote whose URL names `github.repo`, or null. */
  remote: string | null;
  /** The commit every record was read at, or null: no such remote, no ref, or a partial clone that can't be read safely. */
  commit: string | null;
  records: Map<string, VerificationRecord>;
  /** `recordsStamp`, taken before the ref was resolved. */
  stamp: string;
}

export interface RecordsHooks {
  /** git's version, in place of asking it (tests: a git that would fetch what a partial clone lacks). */
  gitVersion?: GitVersion;
  /** Run once the stamp is taken, before the ref is resolved (tests). */
  afterStamp?: () => void;
  /** Run once the ref is resolved, before a record is read (tests). */
  afterResolve?: () => void;
}

/**
 * The remote and records commit as git says now: what the loader's sweep compares with a load, to
 * catch what no stamp covers (a remote changed in an included or worktree config file).
 */
export function recordsRef(root: string, githubRepo: string | undefined, hooks: RecordsHooks = {}): { remote: string | null; commit: string | null } | null {
  if (!githubRepo) return null;
  const cfg = gitAt(root, ["config", "--get-regexp", CONFIG_KEYS], NO_FETCH);
  if (cfg.status !== 0 && cfg.status !== 1) return null;
  const remote = pickRemote(cfg.stdout, githubRepo);
  // As readRecords decides, or every sweep would see a commit the load didn't take.
  return { remote, commit: remote && readable(root, cfg.stdout, hooks) ? resolveRef(root, remote) : null };
}

/** Whether records may be read here: not a partial clone whose git would fetch what it lacks. */
function readable(root: string, config: string, hooks: RecordsHooks): boolean {
  return !(isPartialClone(config) && lazyFetchUnsafe(config, hooks.gitVersion ?? parseGitVersion(gitAt(root, ["--version"], NO_FETCH).stdout)));
}

/** The commit the clone has `branch` of `remote` at, or null: it has no such ref. */
export function resolveBranch(root: string, remote: string, branch: string): string | null {
  const r = gitAt(root, ["rev-parse", "--verify", "--quiet", `${trackingRef(remote, branch)}^{commit}`], NO_FETCH);
  const sha = r.stdout.trim();
  return r.status === 0 && COMMIT_RE.test(sha) ? sha : null;
}
const resolveRef = (root: string, remote: string) => resolveBranch(root, remote, RECORDS_BRANCH);

/** The files directly under `dir` at `commit`, by name: each blob and its size (null where the clone lacks it, a partial one), nothing fetched; null when git couldn't list them. */
export function filesAt(root: string, commit: string, dir: string): Map<string, { sha: string; size: number | null }> | null {
  const r = gitBytesAt(root, ["ls-tree", "-l", "-z", commit, `${dir}/`], NO_FETCH);
  if (r.status !== 0) return null;
  const files = new Map<string, { sha: string; size: number | null }>();
  for (const line of r.stdout.toString("utf8").split("\0")) {
    const m = /^100(?:644|755) blob ([0-9a-f]+) +(\d+|BAD)\t(.+)$/.exec(line);
    if (m && m[3]!.startsWith(`${dir}/`)) files.set(m[3]!.slice(dir.length + 1), { sha: m[1]!, size: m[2] === "BAD" ? null : Number(m[2]) });
  }
  return files;
}

/**
 * The bytes of each of `shas`, blobs none larger than `max` (its caller asked their sizes), in one
 * git call with nothing fetched; null when git couldn't read them (in `timeout` ms, if it's given). One git
 * answers for otherwise than asked is left out.
 */
export function readBlobs(root: string, shas: readonly string[], max: number, timeout?: number): Map<string, Buffer> | null {
  const blobs = new Map<string, Buffer>();
  if (!shas.length) return blobs;
  // Never more than the blobs' own size, and their headers.
  const read = gitBytesAt(root, ["cat-file", "--batch"], NO_FETCH, Buffer.from(shas.map((sha) => `${sha}\n`).join(""), "utf8"), shas.length * (max + 128), timeout);
  if (read.status !== 0) return null;
  let at = 0;
  const out = read.stdout;
  for (const sha of shas) {
    const nl = out.indexOf(0x0a, at);
    if (nl < 0) break;
    const m = /^([0-9a-f]+) blob (\d+)$/.exec(out.subarray(at, nl).toString("utf8"));
    if (!m) break;
    const size = Number(m[2]);
    if (m[1] === sha) blobs.set(sha, out.subarray(nl + 1, nl + 1 + size));
    at = nl + 1 + size + 1;
  }
  return blobs;
}

/**
 * The records of `ids` on the records ref, or null where there's nothing to read (no
 * `github.repo`, not in a git repository). Reads, in order: the common directory; the stamp; the
 * remotes; the ref, once, to a commit; each id's `pages/<id>.json` at that commit, its size first
 * and its bytes only when it's within RECORD_MAX_BYTES. A record that doesn't parse, or names
 * another id, is no record. Nothing here fetches.
 */
export function readRecords(root: string, githubRepo: string | undefined, ids: Iterable<string>, hooks: RecordsHooks = {}): RecordsRead | null {
  if (!githubRepo) return null;
  const dir = gitAt(root, ["rev-parse", "--git-common-dir"], NO_FETCH);
  if (dir.status !== 0 || !dir.stdout.trim()) return null;
  const commonDir = resolve(root, dir.stdout.replace(/\n$/, ""));
  const shared = sharedStamp(commonDir);
  const cfg = gitAt(root, ["config", "--get-regexp", CONFIG_KEYS], NO_FETCH);
  const config = cfg.status === 0 ? cfg.stdout : "";
  const remote = pickRemote(config, githubRepo);
  const stamp = `${shared}|${looseStamp(commonDir, remote)}`;
  const none = { commonDir, remote, commit: null, records: new Map<string, VerificationRecord>(), stamp };
  if (!remote) return none;
  if (!readable(root, config, hooks)) return none;
  hooks.afterStamp?.();
  const commit = resolveRef(root, remote);
  hooks.afterResolve?.();
  if (!commit) return none;

  const wanted = [...new Set(ids)].filter((id) => ID_RE.test(id));
  if (!wanted.length) return { ...none, commit };
  const check = gitBytesAt(root, ["cat-file", "--batch-check"], NO_FETCH, Buffer.from(wanted.map((id) => `${commit}:${recordPath(id)}\n`).join(""), "utf8"));
  if (check.status !== 0) return { ...none, commit };
  const blobs: { id: string; sha: string }[] = [];
  check.stdout
    .toString("utf8")
    .split("\n")
    .slice(0, wanted.length)
    .forEach((line, i) => {
      const m = /^([0-9a-f]{40}|[0-9a-f]{64}) blob (\d+)$/.exec(line);
      if (m && Number(m[2]) <= RECORD_MAX_BYTES) blobs.push({ id: wanted[i]!, sha: m[1]! });
    });
  const records = new Map<string, VerificationRecord>();
  const read = readBlobs(root, blobs.map((b) => b.sha), RECORD_MAX_BYTES);
  for (const { id, sha } of blobs) {
    const body = read?.get(sha);
    const record = body ? parseRecord(body) : null;
    if (record && record.id === id) records.set(id, record);
  }
  return { commonDir, remote, commit, records, stamp };
}

/** Whether the records ref's commit `commit` contains `written` (one this server wrote), with nothing fetched. */
export function contains(root: string, written: string, commit: string): boolean {
  if (!COMMIT_RE.test(written) || !COMMIT_RE.test(commit)) return false;
  return gitAt(root, ["merge-base", "--is-ancestor", written, commit], NO_FETCH).status === 0;
}

/** A record this server wrote, and the records-branch commit its write made. */
export interface Remembered {
  record: VerificationRecord;
  written: string;
}

/**
 * The fetch's environment: ours without the variables that send git elsewhere, and nothing that can
 * ask the user anything. An empty GIT_ASKPASS stops git falling back to core.askPass and
 * SSH_ASKPASS; ssh, with no terminal (a new session) and no askpass, fails rather than asks.
 * Credential helpers still answer: they don't ask.
 */
export function fetchEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const { SSH_ASKPASS: _a, ...rest } = withoutGitRedirects(env);
  return { ...rest, GIT_ASKPASS: "", GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never" };
}

/**
 * Fetch the records branch into the clone's remote-tracking ref, in the background, after this
 * server wrote a record: other servers on this machine then count it too.
 */
export function fetchRecords(root: string, remote: string, timeoutMs = 60_000): Promise<boolean> {
  return fetchRef(root, remote, `+refs/heads/${RECORDS_BRANCH}:${recordsRefOf(remote)}`, { timeoutMs });
}

/**
 * Fetch one refspec from `remote`, in the background. The user's own git credentials, with nothing
 * of git's or ssh's that can ask (`fetchEnv`; a credential helper or an SSH agent may, as for any
 * git command), given up after `timeoutMs` while this process runs. `prune`: drop what the
 * refspec names here and the remote no longer has. Resolves whether it fetched; never rejects.
 */
export function fetchRef(root: string, remote: string, refspec: string, opts: { prune?: boolean; timeoutMs?: number } = {}): Promise<boolean> {
  const { prune = false, timeoutMs = 60_000 } = opts;
  if (!REMOTE_NAME.test(remote)) return Promise.resolve(false);
  return new Promise((done) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", ["-C", root, "fetch", "--quiet", "--no-tags", ...(prune ? ["--prune"] : []), remote, refspec], {
        env: fetchEnv(),
        stdio: "ignore",
        detached: true,
      });
    } catch {
      done(false);
      return;
    }
    // Not held for: a server that's done exits without waiting for it.
    child.unref();
    // The whole group: git, and the ssh or helper it started.
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    timer.unref();
    child.on("error", () => {
      clearTimeout(timer);
      done(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done(code === 0);
    });
  });
}
