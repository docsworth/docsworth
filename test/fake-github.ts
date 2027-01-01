import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, relative, sep } from "node:path";
import { COMMENTS_BRANCH } from "../src/core/comments.js";
import { RECORDS_BRANCH } from "../src/core/verifications.js";
import type { FakeSourceRepos } from "./fake-source-repos.js";

/** The branches Docsworth writes to with no PR (REVIEW.md's write rule): any other is a violation. */
const OWN_BRANCHES: ReadonlySet<string> = new Set([RECORDS_BRANCH, COMMENTS_BRANCH]);

export interface FakeUser {
  login: string;
  /** Team slugs in the repo's org. */
  teams: string[];
  push: boolean;
  /** false → GET /repos/:repo answers 404, as GitHub does for repos you cannot see. */
  access?: boolean;
  /** true → GET /user/teams answers 403 (token without read:org). */
  noReadOrg?: boolean;
  /**
   * SAML SSO not authorized for this token. `required`: repo calls answer 403 with
   * `x-github-sso: required; url=…`. `partial`: /user/teams omits the org's teams and
   * says so in `x-github-sso: partial-results; organizations=<org id>`.
   */
  sso?: "required" | "partial" | "teams-required";
  /** true → the PR endpoints answer 403 (a fine-grained token without Pull requests: read). */
  noPulls?: boolean;
  /** true → contents and blobs answer 403 (a fine-grained token without Contents: read). */
  noContents?: boolean;
  /** The repo permission GitHub reports instead of write or read. A maintainer's is write, as GitHub's: give the `role`. */
  permission?: "admin";
  /** GitHub's `role_name`: maintain, triage or a custom role's name (else the permission's); null leaves it out. */
  role?: string | null;
  /** true → an owner of the org (GET /orgs/:org/memberships/:login says role admin). */
  orgOwner?: boolean;
  /** GitHub's numeric user id, which a rename keeps (else one from the user's place in `users`). */
  id?: number;
}

/** The fake org's numeric id, as in `x-github-sso: partial-results; organizations=…`. */
export const FAKE_ORG_ID = 4242;
/** The fake repo's numeric id: a PR's base repo, and its head repo unless it's a fork. */
export const FAKE_REPO_ID = 777;

interface FileRec {
  content: string;
  sha: string;
  /** The bytes when they aren't `content`'s UTF-8 (a binary attachment). */
  bytes?: Buffer;
  /** Git's mode: 100644 unless a test says otherwise (120000 a symbolic link, 160000 a submodule). */
  mode?: string;
}

const bytesOf = (r: FileRec) => r.bytes ?? Buffer.from(r.content, "utf8");

/** A commit: the whole tree as files, its one parent (null for the first), and its message. */
interface CommitRec {
  files: Map<string, FileRec>;
  parent: string | null;
  /** A merge commit's second parent (mergePush). */
  merged?: string;
  message: string;
  /** When it was made, by GitHub's clock (`now`). */
  at: string;
}

/** A fault to inject into the next matching request (R16). */
export interface Fault {
  method: string;
  path: RegExp;
  /** `before`: answer without applying. `after`: apply, then lose the answer. `late`: lose the answer, apply after the next request. */
  when: "before" | "after" | "late";
  /** The status to answer, or 0 for no answer at all (a network error). */
  status: number;
}

/** A file in a PR's diff, as GET …/pulls/:n/files lists it. */
export interface FakePullFile {
  filename: string;
  status: string;
  sha: string;
  previous_filename?: string;
}

export interface FakePull {
  number: number;
  title: string;
  head: string;
  base: string;
  body: string;
  draft?: boolean;
  state: "open" | "closed";
  merged_at: string | null;
  closed_at: string | null;
  /** The default branch when the PR was opened: its merge base, what the head is diffed against. */
  baseFiles: Map<string, FileRec>;
  /** The head's files, kept when it merges, since its branch may then be deleted. */
  headFiles?: Map<string, FileRec>;
  /** null: the fork it came from was deleted. */
  headRepoId: number | null;
  /** Set by rawPull: the diff as given, not computed. */
  files?: FakePullFile[];
  /** Set by rawPull: `changed_files` as given. */
  changedFiles?: number;
  /** Set by rawPull: the files list says there's a next page, however long it is. */
  moreFiles?: boolean;
  /** The head's sha when its branch went (merged or deleted). */
  lastHead?: string;
  reviews: { user: { id: number; login: string } | null; state: string }[];
  /** Who opened it: the token's user for a PR this flow opened; null for a deleted account. */
  user?: string | null;
}

/** A rawPull file: its content (stored as a blob), or a bare sha (a gitlink, say). */
export type RawPullFile = { filename: string; status: string; previous_filename?: string } & ({ content: string } | { sha: string });

const sha = (s: string | Buffer) => createHash("sha1").update(s).digest("hex");
/** A blob's id as git computes it, so a caller can tell the same bytes by their sha, as on GitHub. */
const blobSha = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/**
 * An in-memory GitHub REST API covering exactly the endpoints Docsworth calls. It is
 * also the R13 enforcement point in tests: any mutation that does not carry an
 * explicit, non-default branch, or that targets a branch this session did not create,
 * is recorded in `violations` (and, like real GitHub, a branch-less PUT lands on main).
 */
export class FakeGitHub {
  readonly defaultBranch: string;
  readonly branches = new Map<string, Map<string, FileRec>>();
  readonly createdBranches = new Set<string>();
  readonly pulls: FakePull[] = [];
  /** Every file content ever stored, by blob sha, as GET …/git/blobs/:sha serves them. */
  readonly blobs = new Map<string, string>();
  /** Blob bytes that aren't their text's UTF-8 (binary), by sha. */
  readonly blobBytes = new Map<string, Buffer>();
  /** Every commit, by sha; each branch's head is in `heads`. */
  readonly commits = new Map<string, CommitRec>();
  readonly heads = new Map<string, string>();
  /** Trees built by POST …/git/trees or read from a commit, by sha: the whole tree as files. */
  private readonly trees = new Map<string, Map<string, FileRec>>();
  /** Faults for the next matching requests, each used once. */
  readonly faults: Fault[] = [];
  /** Run after the request being handled has answered (a `late` fault's write). */
  private deferred: (() => void)[] = [];
  private commitCount = 0;
  /** GitHub's clock: when what's pushed next is pushed. */
  now = "2026-01-05T09:00:00Z";
  /** The default branch's pushes and merges, oldest first, as GET …/activity gives them. */
  private readonly moves: { before: string; after: string; timestamp: string }[] = [];
  /** When set, GET …/git/blobs/:sha answers this instead (a rate limit, a 5xx). */
  blobError: { status: number; json: unknown; headers?: Record<string, string> } | null = null;
  /** PR number → how many more GET …/pulls/:n answer with the head before its branch's last move, as GitHub does for a moment. */
  readonly pullLag = new Map<number, number>();
  /**
   * A name GitHub leaves out of any tree listing that holds it, saying that listing is truncated:
   * a tree too big to list whole (its API's own limit), whose missing entries prove nothing.
   */
  hideFromTrees: string | null = null;
  /** What the tree endpoint stores in place of the text it was sent: as sent, unless a test says otherwise. */
  garble: ((path: string, content: string) => string) | null = null;
  /** When set, GET …/pulls/:n answers this instead. */
  pullError: { status: number; json: unknown; headers?: Record<string, string> } | null = null;
  /** When set, GET …/pulls (the list) answers this instead. */
  listError: { status: number; json: unknown; headers?: Record<string, string> } | null = null;
  readonly violations: string[] = [];
  readonly requests: { method: string; path: string; body?: unknown }[] = [];
  /** Ruleset rules returned for the default branch, or the error GitHub gives instead. */
  branchRules: { type: string; parameters?: Record<string, unknown>; ruleset_id?: number }[] = [];
  /** Rulesets by id, as GET /repos/:repo/rulesets/:id returns them. */
  readonly rulesets = new Map<number, Record<string, unknown>>();
  rulesError: { status: number; json: unknown } | null = null;
  /** Classic protection: a body (admin view), or the status GitHub gives non-admins. */
  protection: { status: number; json: unknown } = { status: 404, json: { message: "Branch not protected" } };
  /** Teams whose member list answers 404 (e.g. a secret team the token can't see). */
  readonly hiddenTeams = new Set<string>();
  /** Team → its child teams: as GitHub documents it, a team's member list includes its child teams' members. */
  readonly childTeams = new Map<string, string[]>();
  /** When set, GET …/collaborators/:login/permission answers 403 (token can't see it). */
  permissionsHidden = false;
  /** Team slug → id, as GET /orgs/:org/teams lists them; a team gets one when first seen. */
  readonly teamIds = new Map<string, number>();
  /** Team → write access on the repo (default true); "hidden" answers 403. */
  readonly teamWrite = new Map<string, boolean | "hidden" | "notfound">();
  /** Other repositories, which a page's `sources` name: requests for them go here. */
  sources: FakeSourceRepos | null = null;
  private server: Server | null = null;

  /** `defaultBranch`: what GitHub calls the default branch (main unless a test says otherwise). */
  constructor(
    readonly repo: string,
    readonly org: string,
    public users: Record<string, FakeUser>,
    seedDir?: string,
    opts: { defaultBranch?: string } = {},
  ) {
    this.defaultBranch = opts.defaultBranch ?? "main";
    const main = new Map<string, FileRec>();
    if (seedDir) for (const [path, content] of walk(seedDir)) main.set(path, this.rec(content));
    this.branches.set(this.defaultBranch, main);
    this.heads.set(this.defaultBranch, this.newCommit(main, null, "seed"));
  }

  /** A team's id, given on first sight, as GitHub's are fixed. */
  teamId(slug: string): number {
    if (!this.teamIds.has(slug)) this.teamIds.set(slug, 1000 + this.teamIds.size);
    return this.teamIds.get(slug)!;
  }

  /** A commit of `files` on `parent`; returns its sha. */
  /** A user's numeric id: theirs, else 10000 and their place among the users. */
  userId(token: string): number {
    return this.users[token]?.id ?? 10_000 + Object.keys(this.users).indexOf(token);
  }

  private newCommit(files: Map<string, FileRec>, parent: string | null, message: string): string {
    const c = sha(`commit ${++this.commitCount}\n${parent ?? ""}\n${message}`);
    this.commits.set(c, { files: new Map(files), parent, message, at: this.now });
    return c;
  }

  /** Record a branch's files as a new commit on its head (a PUT, a push, a merge). */
  private advance(branch: string, message: string): void {
    const before = this.heads.get(branch) ?? null;
    const after = this.newCommit(this.branches.get(branch)!, before, message);
    this.heads.set(branch, after);
    if (branch === this.defaultBranch) this.moves.push({ before: before ?? "0".repeat(40), after, timestamp: this.now });
  }

  /**
   * The files at commit `c`: a branch's own, live, when `c` is its head (a test may set a file on
   * a branch directly), else the commit's.
   */
  private filesAt(c: string): Map<string, FileRec> | undefined {
    for (const [branch, head] of this.heads) if (head === c) return this.branches.get(branch);
    return this.commits.get(c)?.files;
  }

  /** Is `ancestor` `descendant` or one of its parents' line? */
  private descends(descendant: string, ancestor: string): boolean {
    for (let c: string | null = descendant; c; c = this.commits.get(c)?.parent ?? null) if (c === ancestor) return true;
    return false;
  }

  /** The tree sha of `files`, registered so GET …/git/trees/:sha can answer it. */
  private treeOf(files: Map<string, FileRec>): string {
    // Git's own id: from each entry's mode, name and id, a directory's from what's in it.
    const under = new Map<string, Map<string, FileRec>>();
    const items: { key: string; entry: Buffer }[] = [];
    const add = (key: string, mode: string, name: string, id: string) => items.push({ key, entry: Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]) });
    for (const [path, r] of files) {
      const i = path.indexOf("/");
      if (i < 0) add(path, r.mode ?? "100644", path, r.sha);
      else under.set(path.slice(0, i), (under.get(path.slice(0, i)) ?? new Map<string, FileRec>()).set(path.slice(i + 1), r));
    }
    for (const [name, inside] of under) add(`${name}/`, "40000", name, this.treeOf(inside));
    const body = Buffer.concat(items.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key))).map((i) => i.entry));
    const t = createHash("sha1").update(`tree ${body.length}\0`).update(body).digest("hex");
    this.trees.set(t, new Map(files));
    return t;
  }

  /** While a PR lags (pullLag), its head's parent: the commit before the branch's last move. */
  private lagged(pr: FakePull): string | undefined {
    const left = this.pullLag.get(pr.number);
    if (!left) return undefined;
    this.pullLag.set(pr.number, left - 1);
    const head = this.heads.get(pr.head);
    return head ? (this.commits.get(head)?.parent ?? undefined) : undefined;
  }

  /** The PR whose head is `branch`, open, opened by `login`. */
  private ownOpenPull(branch: string, login: string): FakePull | undefined {
    return this.pulls.find((p) => p.state === "open" && p.head === branch && p.user === login);
  }

  file(path: string, branch = this.defaultBranch): string | undefined {
    return this.branches.get(branch)?.get(path)?.content;
  }

  /** A file record, its content stored as a blob. */
  private rec(content: string | Buffer, mode?: string): FileRec {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const text = bytes.toString("utf8");
    const s = blobSha(bytes);
    this.blobs.set(s, text);
    const binary = !Buffer.from(text, "utf8").equals(bytes);
    if (binary) this.blobBytes.set(s, bytes);
    return { content: text, sha: s, ...(binary ? { bytes } : {}), ...(mode ? { mode } : {}) };
  }

  /** A file's bytes on a branch. */
  fileBytes(path: string, branch = this.defaultBranch): Buffer | undefined {
    const r = this.branches.get(branch)?.get(path);
    return r && bytesOf(r);
  }

  /** Set a file on a branch directly, as a person pushing would (not through Docsworth): a new commit on its head. */
  push(branch: string, path: string, content: string | Buffer | null, mode?: string): void {
    const files = this.branches.get(branch);
    if (!files) throw new Error(`fake: no branch ${branch}`);
    if (content === null) files.delete(path);
    else files.set(path, this.rec(content, mode));
    this.advance(branch, `push ${path}`);
  }

  /**
   * A merge commit on `branch`, as GitHub's "Update branch" or a person's `git merge` makes one: its
   * parents are `parents` (the first is what `descends` follows), its files the branch's with
   * `path` set to `content`. The branch's head moves to it.
   */
  mergePush(branch: string, parents: [string, string], path: string, content: string): string {
    const files = this.branches.get(branch);
    if (!files) throw new Error(`fake: no branch ${branch}`);
    for (const p of parents) if (!this.commits.has(p)) throw new Error(`fake: no commit ${p}`);
    files.set(path, this.rec(content));
    const c = this.newCommit(files, parents[0], `merge ${parents[1]} into ${branch}`);
    this.commits.get(c)!.merged = parents[1];
    this.heads.set(branch, c);
    return c;
  }

  /** A branch's head commit. */
  head(branch: string): string {
    const h = this.heads.get(branch);
    if (!h) throw new Error(`fake: no branch ${branch}`);
    return h;
  }

  /** Point a branch at one of its ancestors, as a person force-pushing would. */
  rewind(branch: string, to: string): void {
    const c = this.commits.get(to);
    if (!c) throw new Error(`fake: no commit ${to}`);
    this.branches.set(branch, new Map(c.files));
    this.heads.set(branch, to);
  }

  /** Merge a PR: its diff lands on the default branch, and its branch is deleted. */
  merge(n: number, at = "2026-11-02T12:00:00Z"): void {
    const pr = this.pull(n);
    const head = this.headFilesOf(pr);
    const main = this.branches.get(this.defaultBranch)!;
    for (const f of this.diff(pr)) {
      if (f.status === "removed") main.delete(f.filename);
      else {
        if (f.status === "renamed") main.delete(f.previous_filename!);
        main.set(f.filename, head.get(f.filename)!);
      }
    }
    pr.headFiles = head;
    pr.lastHead = this.heads.get(pr.head) ?? pr.lastHead;
    this.advance(this.defaultBranch, `merge #${n}`);
    this.branches.delete(pr.head);
    this.heads.delete(pr.head);
    Object.assign(pr, { state: "closed", merged_at: at, closed_at: at });
  }

  closePull(n: number, at = "2026-11-02T12:00:00Z"): void {
    Object.assign(this.pull(n), { state: "closed", closed_at: at });
  }

  review(n: number, user: { id: number; login: string } | null, state: string): void {
    this.pull(n).reviews.push({ user, state });
  }

  /**
   * A PR built by hand, as anyone with push (or a fork) could open one: its branch, diff,
   * head repo and `changed_files` are as given, not as Docsworth would make them.
   */
  rawPull(args: { head: string; base?: string; files: RawPullFile[]; headRepoId?: number | null; changedFiles?: number; moreFiles?: boolean; draft?: boolean; user?: string | null }): number {
    const number = this.pulls.length + 1;
    const files = args.files.map((f) => ({
      filename: f.filename,
      status: f.status,
      sha: "content" in f ? this.rec(f.content).sha : f.sha,
      ...(f.previous_filename ? { previous_filename: f.previous_filename } : {}),
    }));
    this.pulls.push({
      number,
      title: `Raw ${number}`,
      head: args.head,
      base: args.base ?? this.defaultBranch,
      body: "",
      draft: args.draft,
      state: "open",
      merged_at: null,
      closed_at: null,
      baseFiles: new Map(this.branches.get(this.defaultBranch)),
      headRepoId: args.headRepoId === undefined ? FAKE_REPO_ID : args.headRepoId,
      files,
      changedFiles: args.changedFiles ?? files.length,
      moreFiles: args.moreFiles,
      reviews: [],
      user: args.user === undefined ? "someone" : args.user,
    });
    return number;
  }

  private pull(n: number): FakePull {
    const pr = this.pulls.find((p) => p.number === n);
    if (!pr) throw new Error(`fake: no PR #${n}`);
    return pr;
  }

  private headFilesOf(pr: FakePull): Map<string, FileRec> {
    return this.branches.get(pr.head) ?? pr.headFiles ?? new Map();
  }

  /**
   * A PR's head commit: its branch's real head (or the last one, once the branch went); for a
   * rawPull with no branch, one that moves when its diff does, as a push moves it.
   */
  private headSha(pr: FakePull): string {
    return this.heads.get(pr.head) ?? pr.lastHead ?? sha(`head:${pr.number}:${JSON.stringify(this.diff(pr))}`);
  }

  /** A PR's diff: as given (rawPull), or its head against the merge base. */
  private diff(pr: FakePull): FakePullFile[] {
    if (pr.files) return pr.files;
    const head = this.headFilesOf(pr);
    const out: FakePullFile[] = [];
    for (const [filename, rec] of head) {
      const before = pr.baseFiles.get(filename);
      if (!before) out.push({ filename, status: "added", sha: rec.sha });
      else if (before.sha !== rec.sha) out.push({ filename, status: "modified", sha: rec.sha });
    }
    for (const [filename, rec] of pr.baseFiles) if (!head.has(filename)) out.push({ filename, status: "removed", sha: rec.sha });
    // GitHub shows a file removed and one added with the same content as one renamed.
    for (const removed of out.filter((f) => f.status === "removed")) {
      const added = out.find((f) => f.status === "added" && f.sha === removed.sha);
      if (!added) continue;
      Object.assign(added, { status: "renamed", previous_filename: removed.filename });
      out.splice(out.indexOf(removed), 1);
    }
    return out.sort((a, b) => a.filename.localeCompare(b.filename));
  }

  /** fetch-compatible entry point. */
  readonly fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(url);
    const h = new Headers(init.headers);
    const auth = h.get("authorization") ?? "";
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    const method = (init.method ?? "GET").toUpperCase();
    const run = () => this.handle(method, u.pathname, u.searchParams, auth.replace(/^Bearer /, ""), body, h.get("accept") ?? "");
    const settle = () => {
      const later = this.deferred.splice(0);
      for (const f of later) f();
    };
    const fault = this.faults.find((f) => f.method === method && f.path.test(u.pathname));
    if (fault) {
      this.faults.splice(this.faults.indexOf(fault), 1);
      if (fault.when === "before") this.requests.push({ method, path: u.pathname, body });
      if (fault.when === "after") run();
      if (fault.when === "late") this.deferredAfterNext(run);
      settle();
      if (fault.status === 0) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ message: "fake: injected fault" }), { status: fault.status, headers: { "content-type": "application/json" } });
    }
    const { status, json, raw, headers } = run();
    settle();
    // A copy as a plain Uint8Array: the DOM lib (packages/web typechecks this file) takes no Buffer.
    if (raw !== undefined) return new Response(typeof raw === "string" ? raw : Uint8Array.from(raw), { status, headers: { "content-type": "application/vnd.github.raw", ...headers } });
    // A 204 has no body at all: the Response constructor refuses even an empty one.
    return new Response(json === undefined ? null : JSON.stringify(json), { status, headers: { "content-type": "application/json", ...headers } });
  };

  /** Run `f` once the next request has been answered (a write that lands after a read of it). */
  private deferredAfterNext(f: () => void): void {
    let armed = false;
    this.deferred.push(() => {
      // The first settle is this request's own; the write lands after the next one.
      if (!armed) {
        armed = true;
        this.deferred.push(f);
      }
    });
  }

  private handle(
    method: string,
    path: string,
    q: URLSearchParams,
    token: string,
    body?: Record<string, unknown>,
    accept = "",
  ): { status: number; json?: unknown; raw?: string | Buffer; headers?: Record<string, string> } {
    this.requests.push({ method, path, body });
    const user = this.users[token];
    if (!user) return { status: 401, json: { message: "Bad credentials" } };
    const repoPrefix = `/repos/${this.repo}`;

    if (method === "GET" && path === "/user") return { status: 200, json: { login: user.login, id: this.userId(token) } };
    const byLogin = /^\/users\/([^/]+)$/.exec(path);
    if (method === "GET" && byLogin) {
      const login = decodeURIComponent(byLogin[1]!).toLowerCase();
      if (login === this.org.toLowerCase()) return { status: 200, json: { login: this.org, id: FAKE_ORG_ID, type: "Organization" } };
      const token = Object.keys(this.users).find((t) => this.users[t]!.login.toLowerCase() === login);
      return token ? { status: 200, json: { login: this.users[token]!.login, id: this.userId(token), type: "User" } } : { status: 404, json: { message: "Not Found" } };
    }
    const byId = /^\/user\/(\d+)$/.exec(path);
    if (method === "GET" && byId) {
      const token = Object.keys(this.users).find((t) => this.userId(t) === Number(byId[1]));
      return token ? { status: 200, json: { login: this.users[token]!.login, id: this.userId(token), type: "User" } } : { status: 404, json: { message: "Not Found" } };
    }
    if (method === "GET" && path === "/user/teams") {
      if (user.noReadOrg) return { status: 403, json: { message: "Resource not accessible by integration" } };
      if (user.sso === "partial") return { status: 200, json: [], headers: { "x-github-sso": `partial-results; organizations=${FAKE_ORG_ID}` } };
      if (user.sso === "teams-required")
        return { status: 403, json: { message: "Resource protected by organization SAML enforcement." }, headers: { "x-github-sso": `required; url=https://github.com/orgs/${this.org}/sso?authorization_request=TEAMS456` } };
      return { status: 200, json: user.teams.map((slug) => ({ slug, organization: { login: this.org } })) };
    }
    const teamRepo = new RegExp(`^/orgs/${this.org}/teams/([^/]+)/repos/${this.repo}$`).exec(path);
    if (method === "GET" && teamRepo) {
      const w = this.teamWrite.get(decodeURIComponent(teamRepo[1]!)) ?? true;
      if (w === "hidden") return { status: 403, json: { message: "Must have admin rights" } };
      if (w === "notfound") return { status: 404, json: { message: "Not Found" } };
      return { status: 200, json: { full_name: this.repo, permissions: { pull: true, push: w } } };
    }
    if (method === "GET" && path === `/orgs/${this.org}/teams`) {
      if (user.noReadOrg) return { status: 403, json: { message: "Resource not accessible by integration" } };
      for (const u of Object.values(this.users)) for (const t of u.teams) this.teamId(t);
      return { status: 200, json: [...this.teamIds].map(([slug, id]) => ({ id, slug })) };
    }
    const membership = new RegExp(`^/orgs/${this.org}/memberships/([^/]+)$`).exec(path);
    if (method === "GET" && membership) {
      const who = Object.values(this.users).find((u) => u.login === decodeURIComponent(membership[1]!));
      if (!who || (!who.orgOwner && !who.teams.length)) return { status: 404, json: { message: "Not Found" } };
      return { status: 200, json: { state: "active", role: who.orgOwner ? "admin" : "member" } };
    }
    const members = new RegExp(`^/orgs/${this.org}/teams/([^/]+)/members$`).exec(path);
    if (method === "GET" && members) {
      const slug = decodeURIComponent(members[1]!);
      if (this.hiddenTeams.has(slug)) return { status: 404, json: { message: "Not Found" } };
      const within = (t: string): string[] => [t, ...(this.childTeams.get(t) ?? []).flatMap(within)];
      const teams = within(slug);
      return {
        status: 200,
        json: Object.keys(this.users)
          .filter((k) => this.users[k]!.teams.some((t) => teams.includes(t)))
          .map((k) => ({ login: this.users[k]!.login, id: this.userId(k) })),
      };
    }
    if (user.sso === "required" && path.startsWith(`/repos/${this.repo}`))
      return {
        status: 403,
        json: { message: "Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization." },
        headers: { "x-github-sso": `required; url=https://github.com/orgs/${this.org}/sso?authorization_request=FAKE123` },
      };
    if (this.sources) this.sources.idOf = (login) => {
      const token = Object.keys(this.users).find((k) => this.users[k]!.login.toLowerCase() === login.toLowerCase());
      return token ? this.userId(token) : undefined;
    };
    const source = this.sources?.graphql(path, JSON.stringify(body ?? null)) ?? this.sources?.handle(method, path, q.size ? `?${q}` : "");
    if (source) return source;
    if (!path.startsWith(repoPrefix) || user.access === false) return { status: 404, json: { message: "Not Found" } };
    const rest = decodeURIComponent(path.slice(repoPrefix.length));

    if (method === "GET" && rest === "")
      return { status: 200, json: { id: FAKE_REPO_ID, full_name: this.repo, html_url: `https://github.com/${this.repo}`, default_branch: this.defaultBranch, private: true, permissions: { pull: true, push: user.push }, owner: { login: this.org, id: FAKE_ORG_ID } } };

    const perm = /^\/collaborators\/([^/]+)\/permission$/.exec(rest);
    if (method === "GET" && perm) {
      if (this.permissionsHidden) return { status: 403, json: { message: "Must have push access to view repository collaborators." } };
      const token = Object.keys(this.users).find((k) => this.users[k]!.login === perm[1]);
      const who = token ? this.users[token] : undefined;
      // GitHub names the user it answered for.
      const permission = who?.access === false ? "none" : (who?.permission ?? (who?.push ? "write" : "read"));
      return { status: 200, json: { permission, ...(who?.role === null ? {} : { role_name: who?.role ?? permission }), ...(token ? { user: { login: who!.login, id: this.userId(token) } } : {}) } };
    }
    if (method === "GET" && rest === `/rules/branches/${this.defaultBranch}`) return this.rulesError ?? { status: 200, json: this.branchRules };
    if (method === "GET" && rest === `/branches/${this.defaultBranch}/protection`) return this.protection;
    const ruleset = /^\/rulesets\/(\d+)$/.exec(rest);
    if (method === "GET" && ruleset) {
      const r = this.rulesets.get(Number(ruleset[1]));
      return r ? { status: 200, json: r } : { status: 404, json: { message: "Not Found" } };
    }

    if (user.noContents && (rest.startsWith("/contents/") || rest.startsWith("/git/blobs/")))
      return { status: 403, json: { message: "Resource not accessible by personal access token" } };
    if (user.noPulls && rest.startsWith("/pulls")) return { status: 403, json: { message: "Resource not accessible by personal access token" } };

    const blob = /^\/git\/blobs\/([^/]+)$/.exec(rest);
    if (method === "GET" && blob) {
      if (this.blobError) return this.blobError;
      const content = this.blobs.get(blob[1]!);
      // GitHub refuses a sha that isn't a blob (a gitlink's commit, say).
      if (content === undefined) return { status: 404, json: { message: "Not Found" } };
      const bytes = this.blobBytes.get(blob[1]!) ?? Buffer.from(content, "utf8");
      if (accept.includes("raw")) return { status: 200, raw: this.blobBytes.has(blob[1]!) ? bytes : content };
      // As GitHub writes it: base64 in lines of 60, every one ended by a newline, the last too (JSON escapes it).
      return { status: 200, json: { sha: blob[1], size: bytes.length, encoding: "base64", content: bytes.toString("base64").replace(/.{1,60}/g, "$&\n") } };
    }

    const pullRoute = /^\/pulls\/(\d+)(\/files|\/reviews)?$/.exec(rest);
    if (method === "GET" && pullRoute) {
      if (!pullRoute[2] && this.pullError) return this.pullError;
      const pr = this.pulls.find((p) => p.number === Number(pullRoute[1]));
      if (!pr) return { status: 404, json: { message: "Not Found" } };
      if (pullRoute[2] === "/files") {
        const files = this.diff(pr);
        const per = Number(q.get("per_page") ?? 30);
        const more = files.length > per || Boolean(pr.moreFiles);
        return {
          status: 200,
          json: files.slice(0, per),
          headers: more ? { link: `<https://api.github.com${path}?per_page=${per}&page=2>; rel="next"` } : {},
        };
      }
      if (pullRoute[2] === "/reviews") return { status: 200, json: pr.reviews };
      return {
        status: 200,
        json: {
          number: pr.number,
          html_url: `https://github.com/${this.repo}/pull/${pr.number}`,
          title: pr.title,
          state: pr.state,
          merged_at: pr.merged_at,
          closed_at: pr.closed_at,
          updated_at: pr.closed_at ?? "2026-11-02T09:00:00Z",
          draft: Boolean(pr.draft),
          changed_files: pr.changedFiles ?? this.diff(pr).length,
          head: { ref: pr.head, sha: this.lagged(pr) ?? this.headSha(pr), repo: pr.headRepoId === null ? null : { id: pr.headRepoId } },
          user: pr.user === null ? null : { login: pr.user ?? "someone" },
          base: { ref: pr.base, repo: { id: FAKE_REPO_ID } },
        },
      };
    }

    if (rest.startsWith("/contents/")) {
      const filePath = rest.slice("/contents/".length);
      if (method === "GET") {
        // A ref is a branch's name or a commit's sha, as on GitHub.
        const ref = q.get("ref") ?? this.defaultBranch;
        const rec = (this.branches.get(ref) ?? (/^[0-9a-f]{40}$/.test(ref) ? this.filesAt(ref) : undefined))?.get(filePath);
        if (!rec) return { status: 404, json: { message: "Not Found" } };
        return { status: 200, json: { path: filePath, sha: rec.sha, encoding: "base64", content: bytesOf(rec).toString("base64") } };
      }
      if (method === "PUT") {
        if (!user.push) return { status: 403, json: { message: "Must have push access" } };
        const branch = typeof body?.branch === "string" ? body.branch : this.defaultBranch;
        if (body?.branch === undefined) this.violations.push(`PUT ${filePath} without an explicit branch (GitHub writes to ${this.defaultBranch})`);
        if (branch === this.defaultBranch) this.violations.push(`PUT ${filePath} targets the default branch`);
        else if (!this.createdBranches.has(branch)) this.violations.push(`PUT ${filePath} targets ${branch}, which this flow did not create`);
        const files = this.branches.get(branch);
        if (!files) return { status: 404, json: { message: "Branch not found" } };
        const current = files.get(filePath);
        if (current && current.sha !== body?.sha) return { status: 409, json: { message: "sha does not match" } };
        files.set(filePath, this.rec(Buffer.from(String(body?.content), "base64")));
        this.advance(branch, String(body?.message ?? "put"));
        return { status: 200, json: { content: { path: filePath } } };
      }
    }

    if (method === "GET" && rest.startsWith("/git/ref/heads/")) {
      const branch = rest.slice("/git/ref/heads/".length);
      if (!this.branches.has(branch)) return { status: 404, json: { message: "Not Found" } };
      return { status: 200, json: { object: { sha: this.heads.get(branch) } } };
    }
    const commitGet = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest);
    if (method === "GET" && commitGet) {
      const c = this.commits.get(commitGet[1]!);
      if (!c) return { status: 404, json: { message: "Not Found" } };
      const parents = [c.parent, c.merged].filter((p): p is string => Boolean(p)).map((p) => ({ sha: p }));
      return { status: 200, json: { sha: commitGet[1], message: c.message, tree: { sha: this.treeOf(this.filesAt(commitGet[1]!)!) }, parents, committer: { date: c.at } } };
    }
    if (method === "GET" && rest === "/activity" && q.get("ref") === `refs/heads/${this.defaultBranch}`) return { status: 200, json: [...this.moves].reverse() };
    const treeGet = /^\/git\/trees\/([0-9a-f]{40})$/.exec(rest);
    if (method === "GET" && treeGet) {
      const files = this.trees.get(treeGet[1]!);
      if (!files) return { status: 404, json: { message: "Not Found" } };
      const tree = this.treeEntries(files, q.has("recursive"));
      const shown = this.hideFromTrees === null ? tree : tree.filter((e) => e.path.split("/").pop() !== this.hideFromTrees);
      return { status: 200, json: { sha: treeGet[1], tree: shown, truncated: shown.length < tree.length } };
    }
    if (method === "POST" && rest === "/git/blobs") {
      if (!user.push) return { status: 403, json: { message: "Must have push access" } };
      if (body?.encoding !== "base64" || typeof body.content !== "string") return { status: 422, json: { message: "fake: blobs are sent as base64" } };
      return { status: 201, json: { sha: this.rec(Buffer.from(body.content, "base64")).sha } };
    }
    if (method === "POST" && rest === "/git/trees") {
      if (!user.push) return { status: 403, json: { message: "Must have push access" } };
      // No base_tree: a tree of the entries alone, as for a branch's first commit.
      const base = body?.base_tree === undefined ? new Map<string, FileRec>() : this.trees.get(String(body.base_tree));
      if (!base) return { status: 422, json: { message: "fake: base_tree is not a tree" } };
      const files = new Map(base);
      for (const e of (body?.tree ?? []) as { path: string; mode: string; type: string; sha?: string | null; content?: string }[]) {
        if (typeof e.path !== "string" || e.path.startsWith("/") || e.path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return { status: 422, json: { message: "fake: bad tree path" } };
        if ((e.mode !== "100644" && e.mode !== "100755") || e.type !== "blob") this.violations.push(`POST tree entry ${e.path} with mode ${e.mode} ${e.type}`);
        if (e.sha === null) files.delete(e.path);
        else if (typeof e.sha === "string") {
          const text = this.blobs.get(e.sha);
          if (text === undefined) return { status: 422, json: { message: "fake: no such blob" } };
          files.set(e.path, this.rec(this.blobBytes.get(e.sha) ?? Buffer.from(text, "utf8"), e.mode === "100755" ? e.mode : undefined));
        } else if (typeof e.content === "string") files.set(e.path, this.rec(this.garble ? this.garble(e.path, e.content) : e.content, e.mode === "100755" ? e.mode : undefined));
      }
      return { status: 201, json: { sha: this.treeOf(files) } };
    }
    if (method === "POST" && rest === "/git/commits") {
      if (!user.push) return { status: 403, json: { message: "Must have push access" } };
      const files = this.trees.get(String(body?.tree));
      const parents = (body?.parents ?? []) as string[];
      // One known parent, or none: a root commit (the records branch's first).
      if (!files || parents.length > 1 || (parents.length === 1 && !this.commits.has(parents[0]!))) return { status: 422, json: { message: "fake: a commit needs a known tree and at most one known parent" } };
      return { status: 201, json: { sha: this.newCommit(files, parents[0] ?? null, String(body?.message)) } };
    }
    if (method === "PATCH" && rest.startsWith("/git/refs/heads/")) {
      if (!user.push) return { status: 403, json: { message: "Must have push access" } };
      const branch = rest.slice("/git/refs/heads/".length);
      if (branch === this.defaultBranch) this.violations.push("PATCH of the default branch");
      if (body?.force !== false) this.violations.push(`PATCH ${branch} without force: false`);
      // Docsworth moves a ref only to update the caller's own open PR, or one of its own two
      // branches (REVIEW.md's write rule), fast-forward only either way.
      if (!OWN_BRANCHES.has(branch) && (!/^docsworth\/(propose|draft)\//.test(branch) || !this.ownOpenPull(branch, user.login)))
        this.violations.push(`PATCH ${branch}, the head of no open Docsworth PR of ${user.login}`);
      const head = this.heads.get(branch);
      if (!head || !this.branches.has(branch)) return { status: 422, json: { message: "Reference does not exist" } };
      const target = this.commits.get(String(body?.sha));
      if (!target) return { status: 422, json: { message: "Object does not exist" } };
      if (body?.force !== true && !this.descends(String(body?.sha), head)) return { status: 422, json: { message: "Update is not a fast forward" } };
      this.branches.set(branch, new Map(target.files));
      this.heads.set(branch, String(body?.sha));
      return { status: 200, json: { ref: `refs/heads/${branch}`, object: { sha: body?.sha } } };
    }
    if (method === "POST" && rest === "/git/refs") {
      if (!user.push) return { status: 403, json: { message: "Must have push access" } };
      const ref = String(body?.ref ?? "");
      const branch = ref.replace(/^refs\/heads\//, "");
      if (branch === this.defaultBranch) this.violations.push("POST refs re-creates the default branch");
      if (this.branches.has(branch)) return { status: 422, json: { message: "Reference already exists" } };
      // Docsworth's own branches share no history with the default branch: each starts at a root commit.
      if (OWN_BRANCHES.has(branch) && this.commits.get(String(body?.sha))?.parent) this.violations.push(`POST refs creates ${branch} at a commit with a parent`);
      // Every other branch Docsworth makes builds on the default branch's history.
      if (!OWN_BRANCHES.has(branch) && this.commits.get(String(body?.sha))?.parent === null && String(body?.sha) !== [...this.commits.keys()][0])
        this.violations.push(`POST refs creates ${branch} at a root commit`);
      const at = this.filesAt(String(body?.sha));
      if (!at) return { status: 422, json: { message: "Object does not exist" } };
      this.branches.set(branch, new Map(at));
      this.heads.set(branch, String(body?.sha));
      this.createdBranches.add(branch);
      return { status: 201, json: { ref } };
    }
    if (method === "DELETE" && rest.startsWith("/git/refs/heads/")) {
      const branch = rest.slice("/git/refs/heads/".length);
      if (branch === this.defaultBranch) this.violations.push("DELETE of the default branch");
      for (const pr of this.pulls) if (pr.head === branch) pr.lastHead = this.heads.get(branch) ?? pr.lastHead;
      this.branches.delete(branch);
      this.heads.delete(branch);
      return { status: 204 };
    }
    if (method === "GET" && rest === "/pulls" && !q.has("head")) {
      // The open PRs, newest first, one page of them, as ui_page_prs lists them.
      if (this.listError) return this.listError;
      const per = Number(q.get("per_page") ?? 30);
      const page = Math.max(1, Number(q.get("page") ?? 1));
      const state = q.get("state") ?? "open";
      const open = this.pulls.filter((p) => (state === "all" || p.state === state) && (!q.get("base") || p.base === q.get("base"))).reverse();
      // As GitHub pages: `page` past the first, and a `next` link that keeps the query.
      const next = new URLSearchParams(q);
      next.set("page", String(page + 1));
      return {
        status: 200,
        json: open.slice((page - 1) * per, page * per).map((p) => ({
          number: p.number,
          html_url: `https://github.com/${this.repo}/pull/${p.number}`,
          draft: Boolean(p.draft),
          created_at: `2026-11-01T09:${String(p.number % 60).padStart(2, "0")}:00Z`,
          user: p.user === null ? null : { login: p.user ?? "someone" },
          head: { ref: p.head, sha: this.headSha(p), repo: p.headRepoId === null ? null : { id: p.headRepoId } },
          // The base branch's tip, which moves with every push to it.
          base: { ref: p.base, sha: sha(`base:${p.base}:${JSON.stringify([...(this.branches.get(p.base) ?? new Map())].map(([f, r]) => [f, r.sha]))}`), repo: { id: FAKE_REPO_ID } },
        })),
        headers: open.length > page * per ? { link: `<https://api.github.com${path}?${next}>; rel="next"` } : {},
      };
    }
    if (method === "GET" && rest === "/pulls") {
      const head = (q.get("head") ?? "").split(":")[1];
      return { status: 200, json: this.pulls.filter((p) => p.head === head && p.base === q.get("base")).map((p) => ({ number: p.number, html_url: `https://github.com/${this.repo}/pull/${p.number}`, head: { ref: p.head }, base: { ref: p.base } })) };
    }
    if (method === "POST" && rest === "/pulls") {
      const head = String(body?.head);
      if (!this.createdBranches.has(head)) this.violations.push(`PR head ${head} was not created by this flow`);
      if (body?.base !== this.defaultBranch) this.violations.push(`PR base is ${String(body?.base)}`);
      const number = this.pulls.length + 1;
      this.pulls.push({
        number,
        title: String(body?.title),
        head,
        base: String(body?.base),
        body: String(body?.body),
        draft: body?.draft as boolean | undefined,
        state: "open",
        merged_at: null,
        closed_at: null,
        baseFiles: new Map(this.branches.get(this.defaultBranch)),
        headRepoId: FAKE_REPO_ID,
        reviews: [],
        user: user?.login ?? null,
      });
      return { status: 201, json: { number, html_url: `https://github.com/${this.repo}/pull/${number}`, head: { ref: head }, base: { ref: body?.base } } };
    }
    return { status: 404, json: { message: `fake: no route for ${method} ${path}` } };
  }

  /** A tree's entries as GitHub lists them: its files and directories, every level when `recursive`. */
  private treeEntries(files: Map<string, FileRec>, recursive: boolean): { path: string; mode: string; type: string; sha: string }[] {
    const out = new Map<string, { path: string; mode: string; type: string; sha: string }>();
    for (const [path, rec] of files) {
      const segs = path.split("/");
      for (let i = 1; i < segs.length; i++) {
        const dir = segs.slice(0, i).join("/");
        if ((recursive || i === 1) && !out.has(dir)) {
          const under = new Map([...files].filter(([p]) => p.startsWith(`${dir}/`)).map(([p, r]) => [p.slice(dir.length + 1), r] as const));
          out.set(dir, { path: dir, mode: "040000", type: "tree", sha: this.treeOf(under) });
        }
      }
      const mode = rec.mode ?? "100644";
      if (recursive || segs.length === 1) out.set(path, { path, mode, type: mode === "160000" ? "commit" : "blob", sha: rec.sha });
    }
    return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Serve over HTTP for tests that spawn a real `docsworth mcp` process. */
  async listen(): Promise<string> {
    this.server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", async () => {
        const r = await this.fetch(`http://fake${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: raw || undefined });
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(await r.text());
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const addr = this.server.address();
    return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  }

  close(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

function* walk(root: string, dir = root): Generator<[string, string]> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    if (e.isDirectory()) yield* walk(root, abs);
    else yield [relative(root, abs).split(sep).join("/"), readFileSync(abs, "utf8")];
  }
}
