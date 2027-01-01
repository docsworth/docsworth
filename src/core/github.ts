// Minimal GitHub REST client over fetch. Deliberately small: every call the server makes
// is listed here, which keeps the write path reviewable and lets tests inject a fake.

import { insecureUrl, urlForError } from "./url.js";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class GitHubError extends Error {
  /** GitHub's rate limits: a 429, or a 403 that says so (primary or secondary limit). */
  readonly rateLimited: boolean;
  /** Seconds GitHub asked to wait (`retry-after`, or until `x-ratelimit-reset`), if it said. */
  readonly retryAfter: number | null;

  constructor(
    /** The HTTP status; 0 when GitHub didn't answer (a network error or a timeout). */
    readonly status: number,
    readonly method: string,
    readonly path: string,
    message: string,
    /** Response headers, e.g. `x-github-sso` on a 403 from an SSO-enforcing org. */
    readonly headers: Headers | null = null,
    now: number = Date.now(),
  ) {
    const limited =
      status === 429 ||
      // GitHub's secondary limits come as a 403 (or 429) with `retry-after`, its primary
      // limit with `x-ratelimit-remaining: 0`; the message says so too.
      (status === 403 && (headers?.get("x-ratelimit-remaining") === "0" || Boolean(headers?.has("retry-after")) || /rate limit/i.test(message)));
    const after = Number(headers?.get("retry-after"));
    const reset = Number(headers?.get("x-ratelimit-reset"));
    const wait = Number.isFinite(after) && headers?.has("retry-after") ? after : limited && Number.isFinite(reset) && reset > 0 ? Math.max(0, Math.ceil(reset - now / 1000)) : null;
    super(`GitHub ${method} ${path} → ${status || "no answer"}: ${message}${limited ? ` (rate limited${wait !== null ? `; retry in ${wait} s` : ""})` : ""}`);
    this.rateLimited = limited;
    this.retryAfter = wait;
  }
}

// Reads are retried on what passes (no answer, a 5xx, a rate limit GitHub says lifts
// within a few seconds); writes never are, since a retried POST could open a second PR.
const ATTEMPTS = 3;
const BACKOFF_MS = [500, 1500];
const MAX_WAIT_S = 10;
const TIMEOUT_MS = 30_000;
/** How long a refusal's reason is waited for, once its status has come: the status is the answer. */
const REASON_WAIT_MS = 2000;

/** An entry of a tree to make: a path set to a blob, or to text sent with it, or removed (`sha: null`). */
export type TreeEntry = { path: string; mode?: "100644" | "100755" } & ({ sha: string | null } | { content: string });

export interface RepoInfo {
  /** Stays the same through a rename, which the slug doesn't. */
  id: number;
  html_url: string;
  full_name: string;
  default_branch: string;
  private: boolean;
  permissions?: { admin?: boolean; push?: boolean; pull?: boolean };
  owner?: { login: string; id: number };
}
/** An entry of a git tree: `mode` 100644 or 100755 is a regular file, 120000 a symbolic link, 160000 a submodule, 040000 a directory. */
export interface GitTreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}
export interface TeamInfo {
  slug: string;
  organization: { login: string };
}
export interface ContentFile {
  sha: string;
  content: string;
  encoding: string;
  path: string;
}
export interface PullInfo {
  number: number;
  html_url: string;
  head: { ref: string };
  base: { ref: string };
}
/** A PR as `check_pr` reads it. `head.repo` is null when the fork it came from was deleted. */
export interface PullDetail {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged_at: string | null;
  closed_at: string | null;
  updated_at: string;
  draft?: boolean;
  changed_files: number;
  head: { ref: string; sha: string; repo: { id: number } | null };
  base: { ref: string; repo: { id: number } };
  /** Who opened it; null for a deleted account. */
  user: { login: string } | null;
}
/** An open PR as the list of them gives it. `user` is null for a deleted account. */
export interface PullListed {
  number: number;
  html_url: string;
  draft?: boolean;
  created_at: string;
  user: { login: string } | null;
  head: { ref: string; sha: string; repo: { id: number } | null };
  /** `sha`: the base branch's tip. */
  base: { ref: string; sha: string; repo: { id: number } };
}
export interface PullFile {
  filename: string;
  /** added, removed, modified, renamed, copied, changed or unchanged. */
  status: string;
  /** The blob at the head; for a submodule (gitlink), a commit instead. */
  sha: string;
  previous_filename?: string;
}
export interface PullReview {
  /** null for a deleted account. */
  user: { id: number; login: string } | null;
  state: string;
}

/** A response body larger than the caller allowed; never retried. */
export class BlobTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`the response is larger than ${maxBytes} bytes`);
  }
}

/**
 * Read a body, refusing it past `max` decoded bytes. fetch decompresses, so a declared
 * `content-length` (the encoded size) only refuses early when the body isn't encoded.
 */
async function readCapped(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (!res.headers.has("content-encoding") && Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw new BlobTooLargeError(max);
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new BlobTooLargeError(max);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** An answer that says no, or that the request is wrong: not a 5xx, which says nothing of either. */
const refused = (res: Response) => !res.ok && res.status < 500;
const NO_REASON = "its reason didn't arrive";

/** A refusal's body, or null where it hasn't ended in REASON_WAIT_MS: whoever asked must hear the refusal, not wait on its words. */
async function reasonOf(body: Promise<string>): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((done) => void (timer = setTimeout(done, REASON_WAIT_MS, null)));
  return Promise.race([body, late]).finally(() => clearTimeout(timer));
}

export class GitHubClient {
  private readonly fetch: FetchLike;
  private readonly baseUrl: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  /** When this client gives up on GitHub, whatever is left to try, and the time it was given; null for no such end (`within`). */
  private readonly end: { at: number; ms: number } | null;

  constructor(
    private readonly token: string,
    opts: { fetch?: FetchLike; baseUrl?: string; sleep?: (ms: number) => Promise<void>; now?: () => number; timeoutMs?: number; end?: { at: number; ms: number } | null } = {},
  ) {
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.baseUrl = (opts.baseUrl ?? "https://api.github.com").replace(/\/$/, "");
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
    this.end = opts.end ?? null;
    // Also reached from DOCSWORTH_GITHUB_API_URL, which no config schema sees.
    const why = insecureUrl(this.baseUrl);
    if (why) throw new Error(`the GitHub API URL (${urlForError(this.baseUrl)}) ${why}`);
  }

  /**
   * One API call. `raw` returns the body as text instead of parsing it as JSON; `maxBytes`
   * caps the body read (BlobTooLargeError past it, which isn't retried).
   */
  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    accept = "application/vnd.github+json",
    opts: { raw?: boolean; maxBytes?: number } = {},
  ): Promise<{ data: T; headers: Headers }> {
    const read = method === "GET" || method === "HEAD";
    // Serialized once, outside the retry: a body that can't be (a fault here) throws as is.
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const left = () => (this.end ? Math.max(0, this.end.at - this.now()) : Infinity);
    for (let attempt = 1; ; attempt++) {
      const lastFor = Math.min(this.timeoutMs, left());
      let res: Response | undefined;
      /** Null for a refusal whose reason didn't come. */
      let text: string | null;
      try {
        res = await this.fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${this.token}`,
            accept,
            "x-github-api-version": "2022-11-28",
            "user-agent": "docsworth",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: payload,
          signal: AbortSignal.timeout(lastFor),
        });
        const answer = opts.maxBytes === undefined ? res.text() : readCapped(res, opts.maxBytes);
        text = refused(res) ? await reasonOf(answer) : await answer;
      } catch (cause) {
        // No answer: the connection failed (fetch's TypeError, or undici's "terminated" when
        // it drops while the body is read), or nothing came within the timeout. Anything
        // else is a fault here, not GitHub's, and isn't retried.
        const timedOut = cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
        if (!timedOut && !(cause instanceof TypeError)) throw cause;
        // However its body ends: read as no answer, a 404 would look like an outage, in which internal
        // pages may be answered (`policy.github_unreachable`).
        if (res && refused(res)) throw new GitHubError(res.status, method, path, NO_REASON, res.headers, this.now());
        const err = new GitHubError(0, method, path, timedOut ? `no answer within ${(this.end && lastFor < this.timeoutMs ? this.end.ms : this.timeoutMs) / 1000} s` : `network error (${(cause as Error).message})`, null, this.now());
        if (read && attempt < ATTEMPTS && BACKOFF_MS[attempt - 1]! < left()) {
          await this.sleep(BACKOFF_MS[attempt - 1]!);
          continue;
        }
        throw err;
      }
      if (!res.ok) {
        let message = text?.slice(0, 300) ?? NO_REASON;
        try {
          message = (JSON.parse(text ?? "") as { message?: string }).message ?? message;
        } catch {
          /* non-JSON error body */
        }
        const err = new GitHubError(res.status, method, path, message, res.headers, this.now());
        // A 5xx is retried on the backoff. A rate limit only when GitHub says it lifts
        // within 10 s: without a time, retrying soon prolongs it (GitHub asks for a minute).
        const wait = err.rateLimited ? (err.retryAfter !== null && err.retryAfter <= MAX_WAIT_S ? err.retryAfter * 1000 : null) : res.status >= 500 ? BACKOFF_MS[attempt - 1]! : null;
        if (read && wait !== null && attempt < ATTEMPTS && wait < left()) {
          await this.sleep(wait);
          continue;
        }
        throw err;
      }
      return { data: (opts.raw ? text : text ? JSON.parse(text) : null) as T, headers: res.headers };
    }
  }

  /**
   * The same client, with each HTTP attempt, a retry included, going through `wrap` first:
   * the sources check counts them against its budget.
   */
  wrapped(wrap: (fetch: FetchLike) => FetchLike): GitHubClient {
    return new GitHubClient(this.token, { fetch: wrap(this.fetch), baseUrl: this.baseUrl, sleep: this.sleep, now: this.now, timeoutMs: this.timeoutMs, end: this.end });
  }

  /** The same client, giving up on GitHub `ms` from now, over all it's asked and every retry. */
  within(ms: number): GitHubClient {
    return new GitHubClient(this.token, { fetch: this.fetch, baseUrl: this.baseUrl, sleep: this.sleep, now: this.now, timeoutMs: this.timeoutMs, end: { at: this.now() + ms, ms } });
  }

  private async get<T>(path: string): Promise<T> {
    return (await this.request<T>("GET", path)).data;
  }

  /** Follow `Link: rel="next"` pagination; `onHeaders` sees every page's headers. */
  async paginate<T>(path: string, onHeaders?: (h: Headers) => void): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = `${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    while (next) {
      const { data, headers } = await this.request<T[]>("GET", next);
      onHeaders?.(headers);
      out.push(...data);
      const link = /<([^>]+)>;\s*rel="next"/.exec(headers.get("link") ?? "");
      next = link ? link[1]!.replace(this.baseUrl, "") : null;
    }
    return out;
  }

  getUser(): Promise<{ login: string; id: number }> {
    return this.get("/user");
  }
  /** Any account by its login, with its numeric id; `type` is User or Organization. */
  getUserByLogin(login: string): Promise<{ login: string; id: number; type: string }> {
    return this.get(`/users/${encodeURIComponent(login)}`);
  }
  /** An account by its numeric id, which a rename keeps: its current login. */
  getUserById(id: number): Promise<{ login: string; id: number; type: string }> {
    return this.get(`/user/${id}`);
  }
  getRepo(repo: string): Promise<RepoInfo> {
    return this.get(`/repos/${repo}`);
  }
  /**
   * The caller's teams, and the ids of orgs GitHub left out because the token isn't
   * authorized for their SAML SSO (`x-github-sso: partial-results; organizations=…`).
   */
  async listMyTeams(): Promise<{ teams: TeamInfo[]; ssoWithheldOrgIds: string[] }> {
    const withheld = new Set<string>();
    const teams = await this.paginate<TeamInfo>("/user/teams", (h) => {
      for (const id of parseSsoHeader(h.get("x-github-sso")).organizations) withheld.add(id);
    });
    return { teams, ssoWithheldOrgIds: [...withheld] };
  }
  /** Logins of a team's members (needs read:org, or members:read on a fine-grained token). */
  async listTeamMembers(org: string, team: string): Promise<string[]> {
    return (await this.paginate<{ login: string }>(`/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(team)}/members`)).map((m) => m.login);
  }
  /** A team's members by numeric user id, which a rename keeps and a login's next holder doesn't get. */
  async listTeamMemberIds(org: string, team: string): Promise<number[]> {
    return (await this.paginate<{ id: number }>(`/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(team)}/members`)).map((m) => m.id);
  }
  /** The org's teams this token can see, with their ids (needs read:org, or members:read on a fine-grained token). */
  async listOrgTeams(org: string): Promise<{ id: number; slug: string }[]> {
    return (await this.paginate<{ id: number; slug: string }>(`/orgs/${encodeURIComponent(org)}/teams`)).map((t) => ({ id: t.id, slug: t.slug }));
  }
  /** A user's membership of an org: `role` is admin for an owner, else member. */
  getOrgMembership(org: string, login: string): Promise<{ state: string; role: string }> {
    return this.get(`/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`);
  }
  /**
   * Does a team have write access to a repo? GitHub ignores a CODEOWNERS team without it.
   * true/false when GitHub shows the permission; null on a 404, which GitHub gives both
   * for "no access" and for a team this caller can't see, so it proves nothing.
   */
  async teamCanPush(org: string, team: string, repo: string): Promise<boolean | null> {
    try {
      const { data } = await this.request<{ permissions?: { push?: boolean } }>(
        "GET",
        `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(team)}/repos/${repo}`,
        undefined,
        "application/vnd.github.v3.repository+json",
      );
      return Boolean(data?.permissions?.push);
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return null;
      throw err;
    }
  }
  /** A user's permission on a repo: admin, write, read or none. A maintainer's is write, triage's read. */
  async getUserPermission(repo: string, login: string): Promise<string> {
    return (await this.get<{ permission: string }>(`/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`)).permission;
  }
  /**
   * A user's permission on a repo, with the id of the user GitHub answered for and the role
   * they hold: maintain, triage or a custom role's name, which `permission` doesn't tell
   * (each null where GitHub names none).
   */
  async getUserPermissionFor(repo: string, login: string): Promise<{ permission: string; role: string | null; userId: number | null }> {
    const r = await this.get<{ permission: string; role_name?: string | null; user?: { id?: number } | null }>(`/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`);
    return { permission: r.permission, role: r.role_name || null, userId: typeof r.user?.id === "number" ? r.user.id : null };
  }
  /** Ruleset rules that apply to a branch (readable with read access). */
  getBranchRules(repo: string, branch: string): Promise<{ type: string; parameters?: Record<string, unknown>; ruleset_id?: number }[]> {
    return this.get(`/repos/${repo}/rules/branches/${encodePath(branch)}`);
  }
  /** A ruleset, with `bypass_actors` when this token may see them (admins). */
  getRuleset(repo: string, id: number): Promise<{ bypass_actors?: { actor_type: string; actor_id?: number | null; bypass_mode?: string }[] }> {
    return this.get(`/repos/${repo}/rulesets/${id}`);
  }
  /** Classic branch protection (GitHub answers 403/404 to callers without admin). */
  getBranchProtection(repo: string, branch: string): Promise<{
    required_pull_request_reviews?: {
      require_code_owner_reviews?: boolean;
      bypass_pull_request_allowances?: { users?: { login?: string }[]; teams?: { slug?: string }[]; apps?: unknown[] };
    };
    enforce_admins?: { enabled?: boolean };
  }> {
    return this.get(`/repos/${repo}/branches/${encodePath(branch)}/protection`);
  }
  getFile(repo: string, path: string, ref: string): Promise<ContentFile> {
    return this.get(`/repos/${repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`);
  }
  /** A commit object: its root tree, its message and when it was committed. */
  getCommit(repo: string, sha: string): Promise<{ sha: string; tree: { sha: string }; message: string; committer?: { date?: string } }> {
    return this.get(`/repos/${repo}/git/commits/${encodeURIComponent(sha)}`);
  }
  /**
   * The pushes, merges and other moves of `branch` in the last year, the newest first, by GitHub's own clock: a page of
   * them, or the one `next` names.
   */
  async listMoves(repo: string, branch: string, next: string | null = null): Promise<{ moves: { before: string; after: string; timestamp: string }[]; next: string | null }> {
    const { data, headers } = await this.request<{ before: string; after: string; timestamp: string }[]>("GET", next ?? `/repos/${repo}/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&time_period=year&per_page=100`);
    const link = /<([^>]+)>;\s*rel="next"/.exec(headers.get("link") ?? "");
    return { moves: data, next: link ? link[1]!.replace(this.baseUrl, "") : null };
  }
  /** Whether `commit` is in `tip`'s history. The second page, of one commit: the first has every file that differs. */
  async isIn(repo: string, commit: string, tip: string): Promise<boolean> {
    const { status } = await this.get<{ status: string }>(`/repos/${repo}/compare/${encodeURIComponent(commit)}...${encodeURIComponent(tip)}?per_page=1&page=2`);
    return status === "ahead" || status === "identical";
  }
  /**
   * What each of `commits` has at `path`, a file or a folder: null where it has nothing there, undefined for a commit GitHub no longer
   * has. One request for them all, by GraphQL, which a read of each commit's trees would take hundreds for. It only reads.
   */
  async entriesAt(repo: string, commits: readonly string[], path: string): Promise<(Omit<GitTreeEntry, "path"> | null | undefined)[]> {
    if (!commits.every((c) => /^[0-9a-f]{40,64}$/.test(c))) throw new Error("entriesAt takes full commit ids");
    const [owner, name] = repo.split("/");
    // On GitHub Enterprise Server the REST API is at /api/v3, and this beside it.
    const at = this.baseUrl.endsWith("/v3") ? "/../graphql" : "/graphql";
    const query = `query($owner:String!,$name:String!,$path:String!){repository(owner:$owner,name:$name){${commits.map((c, i) => `c${i}:object(oid:"${c}"){...on Commit{file(path:$path){oid mode type}}}`).join(" ")}}}`;
    interface Answer {
      data?: { repository?: Record<string, { file?: { oid: string; mode: number; type: string } | null } | null> | null };
      errors?: { type?: string; path?: (string | number)[]; message?: string }[];
    }
    const { data: answer, headers } = await this.request<Answer>("POST", at, { query, variables: { owner, name, path } });
    // A path that isn't there is an error of its own, beside the rest of the answer.
    const wrong = answer.errors?.find((e) => e.type !== "NOT_FOUND" || e.path?.at(-1) !== "file");
    const found = answer.data?.repository;
    if (wrong || !found) throw new GitHubError(wrong?.type === "RATE_LIMITED" ? 429 : 404, "POST", at, wrong?.message ?? "no such repository", headers, this.now());
    return commits.map((_, i) => {
      const commit = found[`c${i}`];
      if (!commit) return undefined;
      return commit.file ? { sha: commit.file.oid, type: commit.file.type, mode: commit.file.mode.toString(8).padStart(6, "0") } : null;
    });
  }
  /**
   * One tree: one level, or every level with `recursive` (GitHub recurses when the parameter is
   * present at all, so it's sent only then). `truncated` says GitHub left entries out.
   */
  getTree(repo: string, sha: string, opts: { recursive?: boolean } = {}): Promise<{ sha: string; tree: GitTreeEntry[]; truncated: boolean }> {
    return this.get(`/repos/${repo}/git/trees/${encodeURIComponent(sha)}${opts.recursive ? "?recursive=1" : ""}`);
  }
  // The Git Data API's writes: objects only, which no ref reaches until one is created or moved
  // to the commit (`createBranch`, `updateRef`). A blob carries bytes, so binary survives.
  /** A blob of `bytes`; returns its sha. */
  async createBlob(repo: string, bytes: Buffer): Promise<string> {
    return (await this.request<{ sha: string }>("POST", `/repos/${repo}/git/blobs`, { content: bytes.toString("base64"), encoding: "base64" })).data.sha;
  }
  /**
   * A tree on `baseTree`: each entry sets a path to a blob (a plain file unless `mode` says
   * executable), or removes it (`sha: null`); `content` instead sends the file's text with the tree,
   * and GitHub makes its blob. With no base, a tree of the entries alone.
   */
  async createTree(repo: string, baseTree: string | null, entries: readonly TreeEntry[]): Promise<string> {
    const tree = entries.map((e) => ({ path: e.path, mode: e.mode ?? "100644", type: "blob", ...("content" in e ? { content: e.content } : { sha: e.sha }) }));
    return (await this.request<{ sha: string }>("POST", `/repos/${repo}/git/trees`, { ...(baseTree === null ? {} : { base_tree: baseTree }), tree })).data.sha;
  }
  /** A commit of `tree` with one parent, or none (a root commit, which shares no history with any branch). */
  async createCommit(repo: string, message: string, tree: string, parent: string | null): Promise<string> {
    return (await this.request<{ sha: string }>("POST", `/repos/${repo}/git/commits`, { message, tree, parents: parent === null ? [] : [parent] })).data.sha;
  }
  /**
   * Move branch `branch` to commit `sha`, fast-forward only: `force: false` is always sent, so
   * GitHub refuses (422) a commit that doesn't descend from the branch's head. It takes no
   * expected head, so a branch rewound to an ancestor in the meantime is fast-forwarded past.
   */
  async updateRef(repo: string, branch: string, sha: string): Promise<void> {
    await this.request("PATCH", `/repos/${repo}/git/refs/heads/${encodePath(branch)}`, { sha, force: false });
  }
  async getBranchSha(repo: string, branch: string): Promise<string> {
    return (await this.get<{ object: { sha: string } }>(`/repos/${repo}/git/ref/heads/${encodePath(branch)}`)).object.sha;
  }
  async createBranch(repo: string, branch: string, sha: string): Promise<void> {
    await this.request("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha });
  }
  async deleteBranch(repo: string, branch: string): Promise<void> {
    await this.request("DELETE", `/repos/${repo}/git/refs/heads/${encodePath(branch)}`);
  }
  /** Always pass `branch`: omitting it makes GitHub write to the default branch. */
  async putFile(repo: string, path: string, args: { message: string; content: string; sha: string | undefined; branch: string }): Promise<void> {
    await this.request("PUT", `/repos/${repo}/contents/${encodePath(path)}`, {
      message: args.message,
      content: Buffer.from(args.content, "utf8").toString("base64"),
      sha: args.sha,
      branch: args.branch,
    });
  }
  /** An open PR from `branch` into `base` in the same repo, if one exists. */
  async findPull(repo: string, branch: string, base: string): Promise<PullInfo | null> {
    const owner = repo.split("/")[0]!;
    const q = `head=${encodeURIComponent(`${owner}:${branch}`)}&base=${encodeURIComponent(base)}&state=open`;
    return (await this.get<PullInfo[]>(`/repos/${repo}/pulls?${q}`))[0] ?? null;
  }
  async createPull(repo: string, args: { title: string; head: string; base: string; body: string; draft?: boolean }): Promise<PullInfo> {
    return (await this.request<PullInfo>("POST", `/repos/${repo}/pulls`, args)).data;
  }
  /** One page of the open PRs into `base`, newest first, and whether GitHub has more. */
  async listOpenPulls(repo: string, base: string, perPage: number): Promise<{ pulls: PullListed[]; more: boolean }> {
    const q = `state=open&base=${encodeURIComponent(base)}&sort=created&direction=desc&per_page=${perPage}`;
    const { data, headers } = await this.request<PullListed[]>("GET", `/repos/${repo}/pulls?${q}`);
    return { pulls: data, more: /rel="next"/.test(headers.get("link") ?? "") };
  }
  /** Every open PR against `base`, all pages of them (draft_page's claims). */
  listAllOpenPulls(repo: string, base: string): Promise<PullListed[]> {
    return this.paginate<PullListed>(`/repos/${repo}/pulls?state=open&base=${encodeURIComponent(base)}`);
  }
  getPull(repo: string, n: number): Promise<PullDetail> {
    return this.get(`/repos/${repo}/pulls/${n}`);
  }
  /** One page of a PR's files (`per_page` at most), and whether GitHub has more. */
  async listPullFiles(repo: string, n: number, perPage: number): Promise<{ files: PullFile[]; more: boolean }> {
    const { data, headers } = await this.request<PullFile[]>("GET", `/repos/${repo}/pulls/${n}/files?per_page=${perPage}`);
    return { files: data, more: /rel="next"/.test(headers.get("link") ?? "") };
  }
  listPullReviews(repo: string, n: number): Promise<PullReview[]> {
    return this.paginate(`/repos/${repo}/pulls/${n}/reviews`);
  }
  /**
   * A blob's bytes, by sha, through its base64 JSON form (the raw form is read as text, which a
   * binary file doesn't survive). BlobTooLargeError past `maxBytes` of the response.
   */
  async getBlobBytes(repo: string, sha: string, maxBytes: number): Promise<Buffer> {
    const { data } = await this.request<{ content?: unknown; encoding?: unknown }>("GET", `/repos/${repo}/git/blobs/${encodeURIComponent(sha)}`, undefined, "application/vnd.github+json", { maxBytes });
    if (data.encoding !== "base64" || typeof data.content !== "string") throw new Error(`blob ${sha} came as ${String(data.encoding)}, not base64`);
    return Buffer.from(data.content, "base64");
  }
  /** A blob's own bytes as text, by sha: no path lookup, and nothing past `maxBytes` is read. */
  async getBlob(repo: string, sha: string, maxBytes: number): Promise<string> {
    return (await this.request<string>("GET", `/repos/${repo}/git/blobs/${encodeURIComponent(sha)}`, undefined, "application/vnd.github.raw+json", { raw: true, maxBytes })).data;
  }
}

/** `required; url=https://…` or `partial-results; organizations=1,2`. */
export function parseSsoHeader(value: string | null): { required: boolean; url: string | null; organizations: string[] } {
  if (!value) return { required: false, url: null, organizations: [] };
  const parts = value.split(";").map((p) => p.trim());
  const field = (k: string) => parts.find((p) => p.startsWith(`${k}=`))?.slice(k.length + 1) ?? null;
  return {
    required: parts[0] === "required",
    url: field("url"),
    organizations: (field("organizations") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  };
}

function encodePath(p: string): string {
  return p.split("/").map(encodeURIComponent).join("/");
}

export function decodeContent(file: ContentFile): string {
  return Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8").toString("utf8");
}
