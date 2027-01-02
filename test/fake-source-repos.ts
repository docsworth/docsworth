import { createHash } from "node:crypto";

// Code repositories a page's `sources` name, as GitHub's REST API shows them to the check:
// the repo, a branch's head, commit objects, trees and blobs. Trees are built from files the way git
// builds them (a blob per file, a tree per directory, modes 100644, 100755, 120000, 160000),
// so an entry's type and mode are what the check must read, not a guess.

/** `bytes`: a file that isn't UTF-8. */
export type FakeFile = string | { bytes: Buffer } | { executable: string } | { symlink: string } | { gitlink: string };

interface TreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
}

interface RepoRec {
  slug: string;
  id: number;
  defaultBranch: string;
  /** Anyone may read it (GitHub's `private: false`). */
  public: boolean;
  /**
   * Who GitHub gives read on it, for …/collaborators/:login/permission: logins, or user ids (an
   * account's, whatever its login becomes). Unset, that route answers 404.
   */
  readers?: ReadonlySet<string | number>;
  heads: Map<string, string>;
  commits: Map<string, { tree: string; at: string; parents: string[] }>; // by commit sha; `at`: its own date
  /** Each branch's moves, oldest first, by GitHub's clock. */
  moves: Map<string, { before: string; after: string; timestamp: string }[]>;
}

export interface FakeAnswer {
  status: number;
  json?: unknown;
  /** The body as it is, for a blob asked for raw. */
  raw?: string | Buffer;
  headers?: Record<string, string>;
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
export const blobSha = (content: string | Buffer) => createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest("hex");

export class FakeSourceRepos {
  private readonly repos = new Map<string, RepoRec>();
  private readonly trees = new Map<string, TreeEntry[]>();
  /** Every file's content, by blob sha. */
  private readonly blobs = new Map<string, string | Buffer>();
  /** A renamed repository's old slug, lowercased, to its record: GitHub redirects, and fetch follows. */
  private readonly aliases = new Map<string, RepoRec>();
  /** Trees GitHub would answer `truncated: true` for. */
  readonly truncated = new Set<string>();
  /** Every request, as `METHOD path?query`. */
  readonly requests: string[] = [];
  /** A login's user id, as the fake GitHub in front of these repos knows it: permission answers name it. */
  idOf: ((login: string) => number | undefined) | null = null;
  /** Answers this instead of the route when it returns one: a 404, a 5xx, a rate limit. */
  fail: ((method: string, path: string) => FakeAnswer | null) | null = null;
  private counter = 0;

  add(slug: string, opts: { id: number; defaultBranch?: string; public?: boolean; readers?: (string | number)[] }): void {
    this.repos.set(slug.toLowerCase(), {
      slug,
      id: opts.id,
      defaultBranch: opts.defaultBranch ?? "main",
      public: opts.public ?? false,
      ...(opts.readers ? { readers: new Set(opts.readers.map((r) => (typeof r === "string" ? r.toLowerCase() : r))) } : {}),
      heads: new Map(),
      commits: new Map(),
      moves: new Map(),
    });
  }

  /** `old` now redirects to `to`'s repository (a rename). */
  rename(old: string, to: string): void {
    this.aliases.set(old.toLowerCase(), this.rec(to));
  }

  /**
   * A commit holding exactly these files, made the head of `branch` (the default branch unless named).
   * `at`: when it was pushed, long ago unless given; `dated`: its own date, where that's another; `from`: its parents, the branch's
   * head unless given. Returns its sha.
   */
  commit(slug: string, files: Record<string, FakeFile>, branch?: string, { at, dated, from }: { at?: string; dated?: string; from?: string[] } = {}): string {
    const repo = this.rec(slug);
    const tree = this.build(files);
    const sha = sha1(`commit ${tree} ${++this.counter}`);
    const timestamp = at ?? new Date(Date.UTC(2025, 0, 1) + this.counter * 60_000).toISOString().replace(".000", "");
    const head = repo.heads.get(branch ?? repo.defaultBranch);
    repo.commits.set(sha, { tree, at: dated ?? timestamp, parents: from ?? (head ? [head] : []) });
    this.move(slug, sha, branch, timestamp);
    return sha;
  }

  /** `branch` moved to `sha`, whatever it was at: a push, a merge, or a push over what was there. */
  move(slug: string, sha: string, branch: string | undefined, timestamp: string): void {
    const repo = this.rec(slug);
    const on = branch ?? repo.defaultBranch;
    repo.moves.set(on, [...(repo.moves.get(on) ?? []), { before: repo.heads.get(on) ?? "0".repeat(40), after: sha, timestamp }]);
    repo.heads.set(on, sha);
  }

  /** Forgets a commit, as GitHub does one no branch reaches. */
  drop(slug: string, sha: string): void {
    this.rec(slug).commits.delete(sha);
  }

  private rec(slug: string): RepoRec {
    const r = this.repos.get(slug.toLowerCase());
    if (!r) throw new Error(`fake: no repo ${slug}`);
    return r;
  }

  private historyOf(repo: RepoRec, tip: string): Set<string> {
    const all = new Set([tip]);
    for (const sha of all) for (const p of repo.commits.get(sha)?.parents ?? []) all.add(p);
    return all;
  }

  private blob(content: string | Buffer): string {
    const sha = blobSha(content);
    this.blobs.set(sha, content);
    return sha;
  }

  private build(files: Record<string, FakeFile>): string {
    const dirs = new Map<string, Record<string, FakeFile>>();
    const here: TreeEntry[] = [];
    for (const [path, file] of Object.entries(files)) {
      const [first, ...rest] = path.split("/");
      if (rest.length) {
        const sub = dirs.get(first!) ?? {};
        sub[rest.join("/")] = file;
        dirs.set(first!, sub);
      } else if (typeof file === "string") here.push({ path: first!, mode: "100644", type: "blob", sha: this.blob(file) });
      else if ("bytes" in file) here.push({ path: first!, mode: "100644", type: "blob", sha: this.blob(file.bytes) });
      else if ("executable" in file) here.push({ path: first!, mode: "100755", type: "blob", sha: this.blob(file.executable) });
      else if ("symlink" in file) here.push({ path: first!, mode: "120000", type: "blob", sha: this.blob(file.symlink) });
      else here.push({ path: first!, mode: "160000", type: "commit", sha: file.gitlink });
    }
    for (const [name, sub] of dirs) here.push({ path: name, mode: "040000", type: "tree", sha: this.build(sub) });
    here.sort((a, b) => a.path.localeCompare(b.path));
    const sha = sha1(`tree ${JSON.stringify(here)}`);
    this.trees.set(sha, here);
    return sha;
  }

  /** The tree sha of a directory at a commit, for `truncated`. */
  treeAt(slug: string, commit: string, dir = ""): string {
    let { tree } = this.rec(slug).commits.get(commit)!;
    for (const seg of dir.split("/").filter(Boolean)) tree = this.trees.get(tree)!.find((e) => e.path === seg)!.sha;
    return tree;
  }

  readonly fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(url);
    const a = this.graphql(u.pathname, String(init.body)) ?? this.handle((init.method ?? "GET").toUpperCase(), u.pathname, u.search) ?? { status: 404, json: { message: "Not Found" } };
    return new Response(typeof a.raw === "object" ? new Uint8Array(a.raw) : (a.raw ?? JSON.stringify(a.json)), { status: a.status, headers: { "content-type": "application/json", ...a.headers } });
  };

  /**
   * GraphQL's answer to the one query that's asked (`GitHubClient.entriesAt`), as GitHub gives it (tried 2026-12-31): a commit it
   * hasn't is null, and a path a commit hasn't is null with an error of its own. Null for any other path.
   */
  graphql(path: string, body: string): FakeAnswer | null {
    if (!path.endsWith("/graphql")) return null;
    const { query, variables: v } = JSON.parse(body) as { query: string; variables: { owner: string; name: string; path: string } };
    this.requests.push(`POST ${path}`);
    const failed = this.fail?.("POST", path);
    if (failed) return failed;
    const slug = `${v.owner}/${v.name}`.toLowerCase();
    const repo = this.repos.get(slug) ?? this.aliases.get(slug);
    if (!repo) return { status: 200, json: { data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository." }] } };
    const errors: unknown[] = [];
    const repository: Record<string, unknown> = {};
    for (const [, name, sha] of query.matchAll(/(c\d+):object\(oid:"([0-9a-f]{40})"\)\{\.\.\.on Commit\{file\(path:\$path\)\{oid mode type\}\}\}/g)) {
      const commit = repo.commits.get(sha!);
      let e: TreeEntry | undefined;
      let tree = commit?.tree;
      for (const seg of v.path.split("/")) (e = tree === undefined ? undefined : this.trees.get(tree)?.find((x) => x.path === seg)), (tree = e?.sha);
      repository[name!] = commit ? { file: e ? { oid: e.sha, mode: parseInt(e.mode, 8), type: e.type } : null } : null;
      if (commit && !e) errors.push({ type: "NOT_FOUND", path: ["repository", name, "file"], message: `Could not resolve file for path '${v.path}'.` });
    }
    return { status: 200, json: { data: { repository }, ...(errors.length ? { errors } : {}) } };
  }

  /** The answer for a path under one of these repos; null for any other path. */
  handle(method: string, path: string, search = ""): FakeAnswer | null {
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    if (!m) return null;
    const slug = decodeURIComponent(m[1]!).toLowerCase();
    const repo = this.repos.get(slug) ?? this.aliases.get(slug);
    if (!repo) return null;
    this.requests.push(`${method} ${path}${search}`);
    const failed = this.fail?.(method, path);
    if (failed) return failed;
    const rest = m[2] ?? "";
    if (method !== "GET") return { status: 404, json: { message: "Not Found" } };
    if (rest === "")
      return { status: 200, json: { id: repo.id, full_name: repo.slug, default_branch: repo.defaultBranch, html_url: `https://github.com/${repo.slug}`, private: !repo.public } };
    const perm = /^\/collaborators\/([^/]+)\/permission$/.exec(rest);
    if (perm) {
      if (!repo.readers) return { status: 404, json: { message: "Not Found" } };
      const login = decodeURIComponent(perm[1]!);
      const id = this.idOf?.(login);
      const reads = repo.readers.has(login.toLowerCase()) || (id !== undefined && repo.readers.has(id));
      return { status: 200, json: { permission: reads ? "read" : "none", ...(id !== undefined ? { user: { login, id } } : {}) } };
    }
    const ref = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
    if (ref) {
      const head = repo.heads.get(decodeURIComponent(ref[1]!));
      return head ? { status: 200, json: { ref: `refs/heads/${ref[1]}`, object: { sha: head, type: "commit" } } } : { status: 404, json: { message: "Not Found" } };
    }
    const commit = /^\/git\/commits\/([0-9a-f]+)$/.exec(rest);
    if (commit) {
      const c = repo.commits.get(commit[1]!);
      return c ? { status: 200, json: { sha: commit[1], tree: { sha: c.tree }, committer: { date: c.at } } } : { status: 404, json: { message: "Not Found" } };
    }
    // A branch's moves in the last year, the newest first, with a link to the next page (tried on GitHub, 2026-12-30).
    if (rest === "/activity") {
      const q = new URLSearchParams(search);
      if (q.get("time_period") !== "year") return { status: 400, json: { message: "fake: only the year is asked for" } };
      const all = (repo.moves.get((q.get("ref") ?? "").replace("refs/heads/", "")) ?? []).filter((m) => Date.now() - Date.parse(m.timestamp) < 365 * 86_400_000).reverse();
      const [from, size] = [Number(q.get("after") ?? 0), Number(q.get("per_page") ?? 30)];
      const next: Record<string, string> = from + size < all.length ? { link: `<https://api.github.com${path}?${new URLSearchParams([...q].filter(([k]) => k !== "after").concat([["after", String(from + size)]]))}>; rel="next"` } : {};
      return { status: 200, json: all.slice(from, from + size), headers: next };
    }
    // Whether one commit is in another's history (tried on GitHub, 2026-12-31).
    const compare = /^\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(rest);
    if (compare) {
      const [, base, tip] = compare as unknown as [string, string, string];
      if (!repo.commits.has(base) || !repo.commits.has(tip)) return { status: 404, json: { message: "Not Found" } };
      return { status: 200, json: { status: base === tip ? "identical" : this.historyOf(repo, tip).has(base) ? "ahead" : this.historyOf(repo, base).has(tip) ? "behind" : "diverged" } };
    }
    // Only ever asked for raw (GitHubClient.getBlob).
    const blob = /^\/git\/blobs\/([0-9a-f]+)$/.exec(rest);
    if (blob) {
      const raw = this.blobs.get(blob[1]!);
      return raw === undefined ? { status: 404, json: { message: "Not Found" } } : { status: 200, raw };
    }
    const tree = /^\/git\/trees\/([0-9a-f]+)$/.exec(rest);
    if (tree) {
      // GitHub recurses when `recursive` is present at all, whatever its value.
      if (new URLSearchParams(search).has("recursive")) return { status: 400, json: { message: "fake: the check must never ask for a recursive tree" } };
      const entries = this.trees.get(tree[1]!);
      return entries ? { status: 200, json: { sha: tree[1], tree: entries, truncated: this.truncated.has(tree[1]!) } } : { status: 404, json: { message: "Not Found" } };
    }
    return { status: 404, json: { message: "Not Found" } };
  }
}
