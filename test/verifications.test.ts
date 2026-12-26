import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { computeCoverage } from "../src/core/coverage.js";
import { freshness } from "../src/core/freshness.js";
import { pageStatus } from "../src/core/gate.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { lintRepo } from "../src/core/lint.js";
import { isPage, loadRepo, type Page, parsePage } from "../src/core/repo.js";
import { KnowledgeService, RepoLoader, WATCH_SWEEP_MS } from "../src/core/service.js";
import { sessionContext, sessionContextAt } from "../src/core/session-context.js";
import { listStale } from "../src/core/stale.js";
import { applyRecords, fetchEnv, lazyFetchUnsafe, parseRecord, RECORD_MAX_BYTES, readRecords, recordPath, recordsRef, recordsStamp, serializeRecord, type VerificationRecord } from "../src/core/verifications.js";
import { SessionTable } from "../src/core/serve/sessions.js";
import { gitAt as gitFixture } from "./git-fixture.js";
import { acmeOnGitHub, copyAcme, fixedIdentity, NOW } from "./helpers.js";

// Verification records (verifying without a PR, the owner's decision of 2026-12-13): a page's
// review date is the newer of its frontmatter's and a record's that counts, and a record that
// doesn't count changes nothing.

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

function page(fields: Record<string, string> = {}, sources = ""): Page {
  const fm = { title: "Rotate keys", id: "rb-x", type: "runbook", status: "canonical", owner_team: "platform", last_verified: "2026-08-01", review_every: "30d", ...fields };
  const text = `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join("\n")}\n${sources}---\n# Rotate keys\n`;
  const p = parsePage("knowledge/runbooks/x.md", text);
  if (!isPage(p)) throw new Error(`fixture page doesn't parse: ${JSON.stringify(p)}`);
  return p;
}

const rec = (over: Partial<VerificationRecord> = {}): VerificationRecord => ({
  format: 1,
  id: "rb-x",
  path: "knowledge/runbooks/x.md",
  verified: "2026-11-01",
  by: "alice",
  team: "platform",
  commit: SHA_A,
  ...over,
});
const bytes = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8");
/** Apply one record (or several candidates, first preferred) to one page, at NOW. */
const apply = (p: Page, ...candidates: VerificationRecord[]) => applyRecords([p], new Map([[p.id, candidates]]), NOW);

describe("parseRecord", () => {
  it("reads a well-formed record", () => {
    expect(parseRecord(bytes(rec()))).toEqual(rec());
    const pins = [{ repo: "acme/api", path: "src/a.ts", from: SHA_A, to: SHA_B }];
    expect(parseRecord(bytes(rec({ sources: pins })))).toEqual(rec({ sources: pins }));
  });

  it.each([
    ["not JSON", Buffer.from("{", "utf8")],
    ["not an object", bytes(["x"])],
    ["another format", bytes({ ...rec(), format: 2 })],
    ["an unknown field", bytes({ ...rec(), status: "canonical" })],
    ["a missing field", bytes((({ team: _t, ...r }) => r)(rec()))],
    ["an id that isn't one", bytes(rec({ id: "RB X" }))],
    ["a date that isn't real", bytes(rec({ verified: "2026-02-30" }))],
    ["a date with a time", bytes(rec({ verified: "2026-11-01T00:00:00Z" }))],
    ["a login that isn't one", bytes(rec({ by: "-alice" }))],
    ["a team that isn't a slug", bytes(rec({ team: "@acme/platform" }))],
    ["a short commit", bytes(rec({ commit: "abc1234" }))],
    ["a path with a .. segment", bytes(rec({ path: "knowledge/../x.md" }))],
    ["a pin to a short commit", bytes(rec({ sources: [{ repo: "acme/api", path: "a", from: SHA_A, to: "b" }] }))],
    ["a pin with an extra key", bytes(rec({ sources: [{ repo: "acme/api", path: "a", from: SHA_A, to: SHA_B, x: 1 } as never] }))],
    ["a pin naming no repository", bytes(rec({ sources: [{ repo: "api", path: "a", from: SHA_A, to: SHA_B }] }))],
    ["too many pins", bytes(rec({ sources: Array.from({ length: 21 }, (_, i) => ({ repo: "acme/api", path: `f${i}`, from: SHA_A, to: SHA_B })) }))],
  ])("refuses %s", (_, b) => {
    expect(parseRecord(b)).toBeNull();
  });

  it(`refuses a file over ${RECORD_MAX_BYTES / 1024} KB, however well-formed`, () => {
    const padded = Buffer.concat([bytes(rec()), Buffer.alloc(RECORD_MAX_BYTES, " ")]);
    expect(parseRecord(padded)).toBeNull();
  });
});

describe("applyRecords: what counts (R8)", () => {
  it("a newer record by the owning team renews the date, and says whose it is", () => {
    const p = page();
    apply(p, rec());
    expect(p.last_verified).toBe("2026-11-01");
    expect(p.frontmatter_verified).toBe("2026-08-01");
    expect(p.verification).toEqual({ verified: "2026-11-01", by: "alice", team: "platform", commit: SHA_A, path: "knowledge/runbooks/x.md" });
  });

  it("a record from another team than the page's owner counts for nothing", () => {
    const p = page();
    apply(p, rec({ team: "security" }));
    expect(p.last_verified).toBe("2026-08-01");
    expect(p.verification).toBeUndefined();
  });

  it("a team whose name starts with the owner's is another team", () => {
    const p = page();
    apply(p, rec({ team: "platform-ops" }));
    expect(p.verification).toBeUndefined();
  });

  it("a record dated after today counts for nothing, and the load says one was set aside", () => {
    const p = page();
    expect(apply(p, rec({ verified: "2026-11-03" }))).toEqual({ futureIgnored: true });
    expect(p.last_verified).toBe("2026-08-01");
    // Today itself counts.
    const q = page();
    expect(apply(q, rec({ verified: "2026-11-02" }))).toEqual({ futureIgnored: false });
    expect(q.last_verified).toBe("2026-11-02");
  });

  it.each(["draft", "deprecated"])("a %s page ignores records: only a canonical page's date is renewed", (status) => {
    const p = page({ status });
    apply(p, rec());
    expect(p.last_verified).toBe("2026-08-01");
    expect(p.verification).toBeUndefined();
  });

  it("a record for another id counts for nothing", () => {
    const p = page();
    apply(p, rec({ id: "rb-y" }));
    expect(p.verification).toBeUndefined();
  });

  it("a record older than the frontmatter's date leaves the page as its file says", () => {
    const p = page({ last_verified: "2026-10-20" });
    apply(p, rec({ verified: "2026-10-01" }));
    expect(p.last_verified).toBe("2026-10-20");
    expect(p.verification).toBeUndefined();
  });

  it("a record on the frontmatter's own day counts: the date is the same, and its pins apply", () => {
    const p = page({ last_verified: "2026-11-01" }, `sources:\n  - repo: acme/api\n    path: src/a.ts\n    commit: "${SHA_A}"\n`);
    apply(p, rec({ sources: [{ repo: "acme/api", path: "src/a.ts", from: SHA_A, to: SHA_B }] }));
    expect(p.last_verified).toBe("2026-11-01");
    expect(p.sources?.[0]?.commit).toBe(SHA_B);
  });

  it("makes an overdue page citable through the gate, and a non-owner's record doesn't", () => {
    const acme = copyAcme();
    try {
      const config = loadConfig(acme.root);
      const scale = (records: VerificationRecord[]) => {
        const repo = loadRepo(acme.root, config, { now: NOW, records: new Map([["rb-scale-cluster", records]]) });
        return pageStatus(repo.byId.get("rb-scale-cluster")!, repo, NOW);
      };
      const own = rec({ id: "rb-scale-cluster", path: "knowledge/runbooks/scale-k8s-cluster.md" });
      expect(scale([])).toMatchObject({ citable: false, sla: { state: "overdue" } });
      expect(scale([own])).toMatchObject({ citable: true, sla: { state: "fresh", due: "2027-01-30" } });
      expect(scale([{ ...own, team: "security" }])).toMatchObject({ citable: false, sla: { state: "overdue" } });
    } finally {
      acme.cleanup();
    }
  });
});

describe("applyRecords: candidates", () => {
  it("takes the newest candidate that counts; on a tie, the first", () => {
    const later = page();
    apply(later, rec({ verified: "2026-10-01", by: "bob" }), rec({ verified: "2026-11-01", by: "carol" }));
    expect(later.verification?.by).toBe("carol");
    const tie = page();
    apply(tie, rec({ by: "bob" }), rec({ by: "carol" }));
    expect(tie.verification?.by).toBe("bob");
  });

  it("a candidate that doesn't count never displaces one that does", () => {
    const p = page();
    apply(p, rec({ by: "bob", verified: "2026-10-30" }), rec({ by: "mallory", team: "security", verified: "2026-11-01" }));
    expect(p.verification).toMatchObject({ by: "bob", verified: "2026-10-30" });
    const q = page();
    apply(q, rec({ by: "mallory", team: "security", verified: "2026-11-01" }), rec({ by: "bob", verified: "2026-10-30" }));
    expect(q.verification).toMatchObject({ by: "bob" });
  });
});

describe("applyRecords: source pins (R13)", () => {
  const sources = `sources:\n  - repo: Acme/API\n    path: src/a.ts\n    commit: "${SHA_A}"\n  - repo: acme/web\n    path: index.ts\n    commit: "${SHA_A}"\n`;

  it("moves a source whose repo, path and commit match a pin's from, and only that one", () => {
    const p = page({}, sources);
    const parsed = p.sources;
    apply(
      p,
      rec({
        sources: [
          { repo: "acme/api", path: "src/a.ts", from: SHA_A, to: SHA_B },
          // The file says another commit: someone changed the pin since. It stays.
          { repo: "acme/web", path: "index.ts", from: SHA_C, to: SHA_B },
          // No such source on the page: nothing to move.
          { repo: "acme/api", path: "src/b.ts", from: SHA_A, to: SHA_B },
        ],
      }),
    );
    expect(p.sources).toEqual([
      { repo: "Acme/API", path: "src/a.ts", commit: SHA_B },
      { repo: "acme/web", path: "index.ts", commit: SHA_A },
    ]);
    expect(p.frontmatter_sources).toEqual(parsed);
    expect(p.frontmatter_sources?.[0]?.commit).toBe(SHA_A);
  });

  it("a record that doesn't count moves no pin", () => {
    const p = page({}, sources);
    apply(p, rec({ team: "security", sources: [{ repo: "acme/api", path: "src/a.ts", from: SHA_A, to: SHA_B }] }));
    expect(p.sources?.[0]?.commit).toBe(SHA_A);
    expect(p.frontmatter_sources).toBeUndefined();
  });
});

describe("loadRepo applies records (R7: one resolver)", () => {
  let acme: ReturnType<typeof copyAcme>;
  beforeEach(() => {
    acme = copyAcme();
  });
  afterEach(() => acme.cleanup());

  it("every page loadRepo returns carries the effective date", () => {
    const record = rec({ id: "rb-scale-cluster", path: "knowledge/runbooks/scale-k8s-cluster.md" });
    const repo = loadRepo(acme.root, loadConfig(acme.root), { now: NOW, records: new Map([["rb-scale-cluster", [record]]]) });
    expect(repo.byId.get("rb-scale-cluster")?.last_verified).toBe("2026-11-01");
    expect(repo.pages.find((p) => p.id === "rb-scale-cluster")?.last_verified).toBe("2026-11-01");
  });
});

// ---- Reading records from the clone (R9–R12) -------------------------------------------------

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const run = (cwd: string, args: string[], opts: { input?: string | Buffer; env?: Record<string, string> } = {}) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", input: opts.input, env: { ...process.env, ...GIT_ENV, ...opts.env } }).trim();

const SCALE = { id: "rb-scale-cluster", path: "knowledge/runbooks/scale-k8s-cluster.md" };
const scaleRecord = (over: Partial<VerificationRecord> = {}) => serializeRecord(rec({ ...SCALE, ...over }));

/**
 * A commit holding `files` (path → bytes), on `parent` if given, at `ref`; as Docsworth's writer
 * leaves the branch, but built with git's plumbing. Returns the commit.
 */
function writeRecords(cwd: string, files: Record<string, string | Buffer>, ref = "refs/remotes/origin/docsworth/verifications", parent?: string): string {
  const index = join(mkdtempSync(join(tmpdir(), "docsworth-idx-")), "index");
  const env = { GIT_INDEX_FILE: index };
  if (parent) run(cwd, ["read-tree", parent], { env });
  for (const [path, content] of Object.entries(files)) {
    const blob = run(cwd, ["hash-object", "-w", "--stdin"], { input: content });
    run(cwd, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { env });
  }
  const tree = run(cwd, ["write-tree"], { env });
  const commit = run(cwd, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "verify"]);
  run(cwd, ["update-ref", ref, commit]);
  return commit;
}

/** acme in a git checkout whose `origin` names `url`, with `github.repo: acme/knowledge`. */
function clone(url = "https://github.com/acme/knowledge.git", onGitHub = true) {
  const acme = onGitHub ? acmeOnGitHub() : copyAcme();
  const fx = gitFixture(acme.root);
  fx.commit("2026-10-01", "seed");
  fx.git(["remote", "add", "origin", url]);
  return { ...acme, fx };
}

const load = (root: string, now = NOW) => loadRepo(root, loadConfig(root), { now });
const scaleIn = (root: string, now = NOW) => load(root, now).byId.get("rb-scale-cluster")!;

describe("readRecords: which ref", () => {
  let c: ReturnType<typeof clone>;
  afterEach(() => c?.cleanup());

  it("reads the record on the remote-tracking ref of the remote that names github.repo", () => {
    c = clone();
    const commit = writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() });
    const repo = load(c.root);
    expect(repo.byId.get("rb-scale-cluster")).toMatchObject({ last_verified: "2026-11-01", frontmatter_verified: "2026-08-01", verification: { by: "alice", team: "platform" } });
    expect(repo.records).toMatchObject({ remote: "origin", commit });
  });

  it.each([
    "git@github.com:acme/knowledge.git",
    "git@github-gin:Acme/Knowledge",
    "https://github.com/acme/knowledge/",
    "ssh://git@github.com/acme/knowledge.git",
    "https://ghe.example.com/acme/knowledge.git",
  ])("names it by owner and name, whatever the host: %s", (url) => {
    c = clone(url);
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() });
    expect(scaleIn(c.root).last_verified).toBe("2026-11-01");
  });

  it.each(["https://github.com/acme/other.git", "https://github.com/acme/knowledge-mirror.git", "/srv/git/acme/knowledge.git"])("reads nothing from a remote that names another repository: %s", (url) => {
    c = clone(url);
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() });
    const repo = load(c.root);
    expect(repo.byId.get("rb-scale-cluster")?.last_verified).toBe("2026-08-01");
    expect(repo.records?.remote).toBeNull();
  });

  it("reads nothing without github.repo: there's no repository to name", () => {
    c = clone(undefined, false);
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() });
    expect(scaleIn(c.root).last_verified).toBe("2026-08-01");
  });

  it("prefers origin among remotes that match, else the first by name", () => {
    c = clone();
    // `acme` sorts before `origin`: only a preference for origin picks origin.
    c.fx.git(["remote", "add", "acme", "git@github.com:acme/knowledge.git"]);
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ by: "bob" }) }, "refs/remotes/acme/docsworth/verifications");
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ by: "carol" }) });
    expect(scaleIn(c.root).verification?.by).toBe("carol");
    c.fx.git(["remote", "remove", "origin"]);
    c.fx.git(["remote", "add", "zeta", "git@github.com:acme/knowledge.git"]);
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ by: "dave" }) }, "refs/remotes/zeta/docsworth/verifications");
    expect(scaleIn(c.root).verification?.by).toBe("bob");
  });

  it("skips a remote whose name git could read as an option", () => {
    c = clone("https://github.com/acme/other.git");
    c.fx.git(["config", "remote.-x.url", "https://github.com/acme/knowledge.git"]);
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() }, "refs/remotes/-x/docsworth/verifications");
    expect(scaleIn(c.root).last_verified).toBe("2026-08-01");
  });

  it("never reads a local branch of that name: the remote's is what Docsworth wrote", () => {
    c = clone();
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() }, "refs/heads/docsworth/verifications");
    expect(scaleIn(c.root).last_verified).toBe("2026-08-01");
  });

  it("reads nothing, quickly, outside a git repository", () => {
    const acme = acmeOnGitHub();
    try {
      expect(load(acme.root).records).toMatchObject({ commonDir: null, remote: null, commit: null });
    } finally {
      acme.cleanup();
    }
  });
});

describe("readRecords: what it reads", () => {
  let c: ReturnType<typeof clone>;
  afterEach(() => c?.cleanup());

  it("reads every record at the one commit the ref named when it was resolved (R9)", () => {
    c = clone();
    const first = writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ by: "bob" }) });
    const repo = loadRepo(c.root, loadConfig(c.root), {
      now: NOW,
      afterResolve: () => writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ by: "carol" }) }, undefined, first),
    });
    expect(repo.byId.get("rb-scale-cluster")?.verification?.by).toBe("bob");
    expect(repo.records?.commit).toBe(first);
  });

  it(`skips a record file over ${RECORD_MAX_BYTES / 1024} KB without reading it, and reads the others`, () => {
    c = clone();
    // Far over what a read of records takes in, so reading it would lose them all.
    writeRecords(c.root, {
      [recordPath(SCALE.id)]: scaleRecord() + " ".repeat(RECORD_MAX_BYTES * 64),
      [recordPath("rb-deploy-prod")]: serializeRecord(rec({ id: "rb-deploy-prod", path: "knowledge/runbooks/deploy-production.md" })),
    });
    const repo = load(c.root);
    expect(repo.byId.get("rb-scale-cluster")?.verification).toBeUndefined();
    expect(repo.byId.get("rb-deploy-prod")?.verification?.by).toBe("alice");
  });

  it("reads a record only at its page's own file name", () => {
    c = clone();
    writeRecords(c.root, { "pages/rb-deploy-prod.json": scaleRecord(), [`${recordPath(SCALE.id)}.bak`]: scaleRecord() });
    const repo = load(c.root);
    expect(repo.byId.get("rb-scale-cluster")?.verification).toBeUndefined();
    // Scale's record in deploy's file renews neither.
    expect(repo.byId.get("rb-deploy-prod")?.verification).toBeUndefined();
  });

  it("never fetches a record a partial clone lacks: it reads as no record (R12)", () => {
    // The server: acme, with a record on its records branch.
    const server = clone();
    try {
      writeRecords(server.root, { [recordPath(SCALE.id)]: scaleRecord() }, "refs/heads/docsworth/verifications");
      run(server.root, ["config", "uploadpack.allowFilter", "true"]);
      // A blobless clone of it, whose origin reads as github.com but is fetched from the server.
      const dir = mkdtempSync(join(tmpdir(), "docsworth-partial-"));
      run(dir, ["clone", "-q", "--filter=blob:none", `file://${server.root}`, "k"]);
      const root = join(dir, "k");
      run(root, ["config", "remote.origin.url", "https://github.com/acme/knowledge.git"]);
      run(root, ["config", `url.file://${server.root}.insteadOf`, "https://github.com/acme/knowledge.git"]);
      run(root, ["fetch", "-q", "origin", "+refs/heads/docsworth/verifications:refs/remotes/origin/docsworth/verifications"]);
      const blob = run(root, ["rev-parse", `refs/remotes/origin/docsworth/verifications:${recordPath(SCALE.id)}`]);
      const present = () => spawnSync("git", ["-C", root, "cat-file", "-e", blob], { env: { ...process.env, ...GIT_ENV, GIT_NO_LAZY_FETCH: "1" } }).status === 0;
      expect(present()).toBe(false);
      try {
        expect(scaleIn(root).verification).toBeUndefined();
        expect(present()).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      server.cleanup();
    }
  });

  it("the sweep's look at the ref agrees with a load's in a partial clone whose git would fetch (self-review)", () => {
    c = clone();
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() });
    c.fx.git(["config", "remote.origin.promisor", "true"]);
    c.fx.git(["config", "remote.origin.partialclonefilter", "blob:none"]);
    const old = { gitVersion: { major: 2, minor: 44, patch: 0 } };
    const read = readRecords(c.root, "acme/knowledge", [SCALE.id], old)!;
    expect(read.commit).toBeNull();
    // Else every sweep would see a commit the load didn't take, and load again, for ever.
    expect(recordsRef(c.root, "acme/knowledge", old)).toEqual({ remote: "origin", commit: read.commit });
    const current = { gitVersion: { major: 2, minor: 46, patch: 0 } };
    expect(recordsRef(c.root, "acme/knowledge", current)).toEqual({ remote: "origin", commit: readRecords(c.root, "acme/knowledge", [SCALE.id], current)!.commit });
  });

  it("reads no records in a partial clone whose git would fetch what it lacks", () => {
    const partial = "remote.origin.promisor true\nremote.origin.partialclonefilter blob:none\n";
    expect(lazyFetchUnsafe(partial, { major: 2, minor: 44, patch: 0 })).toBe(true);
    expect(lazyFetchUnsafe(partial, { major: 2, minor: 46, patch: 0 })).toBe(false);
    expect(lazyFetchUnsafe("remote.origin.url x\n", { major: 2, minor: 30, patch: 0 })).toBe(false);
  });
});

describe("the background fetch", () => {
  it("can't prompt: no askpass of git's or ssh's, no terminal (self-review, round 2)", () => {
    const env = fetchEnv({ PATH: "/bin", GIT_ASKPASS: "/x/vscode-askpass", SSH_ASKPASS: "/x/ssh-askpass", GIT_DIR: "/elsewhere" });
    expect(env).toMatchObject({ PATH: "/bin", GIT_ASKPASS: "", GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never" });
    expect(env).not.toHaveProperty("SSH_ASKPASS");
    expect(env).not.toHaveProperty("GIT_DIR");
  });
});

describe("the clock records are judged by (Codex finding 2)", () => {
  let c: ReturnType<typeof clone>;
  afterEach(() => c?.cleanup());
  const lint = (root: string, ...asOf: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...asOf, "lint", root], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } }).stdout;
  const overdueLine = /scale-k8s-cluster\.md: warning \[overdue\]/;

  it("`--as-of` is the day a record must have come by, in the CLI", () => {
    c = clone();
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ verified: "2026-11-20" }) });
    expect(lint(c.root, "--as-of", "2026-11-02")).toMatch(overdueLine);
    // On a day after 2026-11-20, the same record counts.
    expect(lint(c.root, "--as-of", "2026-11-25")).not.toMatch(overdueLine);
  });

  it("the session hook judges records by its own clock", () => {
    c = clone();
    const env = { DOCSWORTH_NO_GH_CLI: "1", GITHUB_TOKEN: "gho_madeup" };
    const without = sessionContext(loadRepo(c.root, loadConfig(c.root), { now: NOW, records: new Map() }), NOW);
    const first = writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ verified: "2026-11-20" }) });
    expect(sessionContextAt(c.root, NOW, env)).toEqual({ text: without });
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() }, undefined, first);
    const counted = sessionContextAt(c.root, NOW, env);
    expect(counted).toHaveProperty("text");
    expect((counted as { text: string }).text).not.toBe(without);
  });

  it("serve's shared load judges records by the clock its sessions answer by (self-review)", () => {
    c = clone();
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ verified: "2026-11-20" }) });
    const table = new SessionTable({ root: c.root, identity: fixedIdentity(LOCAL_IDENTITY), who: LOCAL_IDENTITY, audit: null, includeQueries: false, now: () => NOW });
    const loader = (table as unknown as { loader: RepoLoader }).loader;
    expect(loader.current().repo.byId.get("rb-scale-cluster")?.last_verified).toBe("2026-08-01");
  });

  it("a record dated tomorrow counts once tomorrow comes, without another change", async () => {
    c = clone();
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ verified: "2026-11-03" }) });
    let now = new Date("2026-11-02T23:59:00Z");
    const s = new KnowledgeService(c.root, fixedIdentity(LOCAL_IDENTITY), () => now);
    expect(await s.read({ id: "rb-scale-cluster", include_stale: true })).toMatchObject({ citable: false, last_verified: "2026-08-01" });
    now = new Date("2026-11-03T00:01:00Z");
    expect(await s.read({ id: "rb-scale-cluster" })).toMatchObject({ citable: true, last_verified: "2026-11-03" });
  });
});

describe("a server sees the ref move (R10)", () => {
  let c: ReturnType<typeof clone>;
  afterEach(() => c?.cleanup());

  it("counts a ref that first appears after it loaded", async () => {
    c = clone();
    const s = new KnowledgeService(c.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    expect(await s.read({ id: "rb-scale-cluster", include_stale: true })).toMatchObject({ citable: false });
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() });
    expect(await s.read({ id: "rb-scale-cluster" })).toMatchObject({ citable: true, last_verified: "2026-11-01" });
  });

  it("counts a move made between the stamp and the read, on the next answer", async () => {
    c = clone();
    const first = writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ by: "bob", verified: "2026-10-31" }) });
    const loader = new RepoLoader(c.root, { now: () => NOW });
    let moved = false;
    loader.afterRecordsStamp = () => {
      if (moved) return;
      moved = true;
      writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ by: "carol" }) }, undefined, first);
    };
    expect(loader.current().repo.byId.get("rb-scale-cluster")?.verification?.by).toBe("carol");
    // The stamp was taken before the move, so the move reloads it: the second look is the same, and stays.
    expect(loader.current().repo.byId.get("rb-scale-cluster")?.verification?.by).toBe("carol");
    expect(loader.loads).toBe(2);
    expect(loader.current().repo.byId.get("rb-scale-cluster")?.verification?.by).toBe("carol");
    expect(loader.loads).toBe(2);
  });

  it("a ref updated in place by git changes the stamp (each update renames a new file in)", () => {
    c = clone();
    const commonDir = join(c.root, ".git");
    const first = writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() });
    const before = recordsStamp(commonDir, "origin");
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ by: "carol" }) }, undefined, first);
    expect(recordsStamp(commonDir, "origin")).not.toBe(before);
    const packed = recordsStamp(commonDir, "origin");
    run(c.root, ["pack-refs", "--all"]);
    expect(recordsStamp(commonDir, "origin")).not.toBe(packed);
  });
});

describe("every reader counts a record (R7)", () => {
  let c: ReturnType<typeof clone>;
  beforeEach(() => {
    c = clone();
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() });
  });
  afterEach(() => c.cleanup());

  it("stale, lint and coverage", () => {
    const repo = load(c.root);
    const without = loadRepo(c.root, loadConfig(c.root), { now: NOW, records: new Map() });
    expect(listStale(without.pages, without, NOW).map((e) => e.id)).toContain("rb-scale-cluster");
    expect(listStale(repo.pages, repo, NOW).map((e) => e.id)).not.toContain("rb-scale-cluster");
    const overdue = (r: typeof repo) => lintRepo(r, NOW).diagnostics.filter((d) => d.rule === "overdue").map((d) => d.path);
    expect(overdue(without)).toContain(SCALE.path);
    expect(overdue(repo)).not.toContain(SCALE.path);
    const platform = (r: typeof repo) => computeCoverage(r, NOW).teams.find((row) => row.team === "platform")!;
    expect(platform(repo).within_sla).toBe(platform(without).within_sla + 1);
  });

  it("the snapshot an answer names says which records commit it read", () => {
    const s = new KnowledgeService(c.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    expect(s.snapshot().records).toBe(run(c.root, ["rev-parse", "refs/remotes/origin/docsworth/verifications"]));
    const none = new KnowledgeService(c.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    run(c.root, ["update-ref", "-d", "refs/remotes/origin/docsworth/verifications"]);
    expect(none.snapshot().records).toBeNull();
  });

  it("a hidden page's record shows nothing to a caller who can't see the page (R14)", async () => {
    // rb-rotate-db-creds is security's; a reader on no team can't see it.
    const hidden = "rb-rotate-db-creds";
    const page = load(c.root).byId.get(hidden)!;
    expect(page.acl).toBe("security");
    const reader = () => new KnowledgeService(c.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    const seen = async () => {
      const s = reader();
      return JSON.stringify([await s.list({}), await s.stale({}), await s.search({ query: "rotate database credentials" }), await s.read({ id: hidden }).catch((e: { code: string; message: string }) => [e.code, e.message])]);
    };
    const before = await seen();
    const tip = run(c.root, ["rev-parse", "refs/remotes/origin/docsworth/verifications"]);
    writeRecords(c.root, { [recordPath(hidden)]: serializeRecord(rec({ id: hidden, path: page.path, team: page.owner_team })) }, undefined, tip);
    expect(load(c.root).byId.get(hidden)?.verification).toBeDefined();
    expect(await seen()).toBe(before);
  });

  it("ui_history shows each version's own last_verified, not the record's", async () => {
    const s = new KnowledgeService(c.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    const seed = run(c.root, ["rev-parse", "HEAD"]);
    const change = (await s.uiHistory({ id: "rb-scale-cluster", commit: seed })) as unknown as { after: { fields: { last_verified: string } } };
    expect(change.after.fields.last_verified).toBe("2026-08-01");
    expect(await s.read({ id: "rb-scale-cluster" })).toMatchObject({ last_verified: "2026-11-01" });
  });

  it("the server's list and read", async () => {
    const s = new KnowledgeService(c.root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
    const listed = (await s.list({ type: "runbook" })).pages.find((p) => p.id === "rb-scale-cluster");
    expect(listed).toMatchObject({ last_verified: "2026-11-01", sla_state: "fresh", citable: true, due: "2027-01-30" });
    expect(await s.read({ id: "rb-scale-cluster" })).toMatchObject({ citable: true, last_verified: "2026-11-01" });
  });

  it("freshness's count of pages past due", () => {
    const run = (root: string) => freshness(root, { now: NOW }).report.review_dates.docsworth;
    const withRecord = run(c.root);
    rmSync(join(c.root, ".git/refs/remotes/origin/docsworth"), { recursive: true });
    expect(withRecord!.past_due).toBe(run(c.root)!.past_due - 1);
  });
});

describe("records this server wrote (Codex round 2, finding 1)", () => {
  let c: ReturnType<typeof clone>;
  afterEach(() => c?.cleanup());
  const remembered = (loader: RepoLoader) => (loader as unknown as { remembered: Map<string, unknown> }).remembered.size;
  const pinned = (to: string) => `sources:\n  - repo: acme/infra\n    path: docs/scale.md\n    commit: "${to}"\n`;

  it("a second verify on the same day is counted at once, though the clone holds the first's, until the ref contains it", () => {
    c = clone();
    // The page names a source, so which record is in effect shows in its pin too.
    const file = join(c.root, SCALE.path);
    writeFileSync(file, readFileSync(file, "utf8").replace("review_every:", `${pinned(SHA_A)}review_every:`));
    c.fx.commit("2026-10-02", "sources");
    const pin = (to: string) => [{ repo: "acme/infra", path: "docs/scale.md", from: SHA_A, to }];
    const first = writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ by: "bob", sources: pin(SHA_B) }) });
    // The second write, as GitHub made it, on the first; the clone's ref hasn't caught up.
    const second = rec({ ...SCALE, by: "carol", sources: pin(SHA_C) });
    const written = writeRecords(c.root, { [recordPath(SCALE.id)]: serializeRecord(second) }, "refs/scratch/second", first);
    const loader = new RepoLoader(c.root, { now: () => NOW });
    loader.remember(second, written);
    const scale = () => loader.current().repo.byId.get("rb-scale-cluster")!;
    expect(scale().verification?.by).toBe("carol");
    expect(scale().sources?.[0]?.commit).toBe(SHA_C);
    expect(remembered(loader)).toBe(1);
    // The fetch lands: the ref contains the write, so the clone's record stands, and the memory goes.
    run(c.root, ["update-ref", "refs/remotes/origin/docsworth/verifications", written]);
    expect(scale().verification?.by).toBe("carol");
    expect(remembered(loader)).toBe(0);
  });

  it("a record on the ref that doesn't count never displaces a remembered one that does", () => {
    c = clone();
    const forged = writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord({ by: "mallory", team: "security", verified: "2026-11-02" }) });
    const mine = rec({ ...SCALE, by: "carol", verified: "2026-11-01" });
    const written = writeRecords(c.root, { [recordPath(SCALE.id)]: serializeRecord(mine) }, "refs/scratch/mine");
    const loader = new RepoLoader(c.root, { now: () => NOW });
    loader.remember(mine, written);
    expect(loader.current().repo.byId.get("rb-scale-cluster")?.verification?.by).toBe("carol");
    expect(forged).toMatch(/^[0-9a-f]{40}$/);
  });

  it("of two writes it remembers for one page on one day, the later counts: it was built after the first", () => {
    c = clone();
    const loader = new RepoLoader(c.root, { now: () => NOW });
    loader.remember(rec({ ...SCALE, by: "bob" }), SHA_A);
    loader.remember(rec({ ...SCALE, by: "carol" }), SHA_B);
    expect(loader.current().repo.byId.get("rb-scale-cluster")?.verification?.by).toBe("carol");
    expect(remembered(loader)).toBe(1);
  });

  it("a remembered record is judged as any other: one for another team counts for nothing", () => {
    c = clone();
    const loader = new RepoLoader(c.root, { now: () => NOW });
    loader.remember(rec({ ...SCALE, team: "security" }), SHA_A);
    expect(loader.current().repo.byId.get("rb-scale-cluster")?.verification).toBeUndefined();
  });
});

describe("the loader's sweep (Codex round 2, finding 3)", () => {
  let c: ReturnType<typeof clone>;
  afterEach(() => {
    vi.useRealTimers();
    c?.cleanup();
  });

  it("counts records once a remote changed where no stamp shows it names github.repo, at the next sweep", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    c = clone("https://github.com/acme/other.git");
    c.fx.git(["remote", "remove", "origin"]);
    // The remote lives in an included file, outside the clone's config.
    const extra = join(mkdtempSync(join(tmpdir(), "docsworth-include-")), "remotes.cfg");
    writeFileSync(extra, '[remote "origin"]\n\turl = https://github.com/acme/other.git\n');
    c.fx.git(["config", "include.path", extra]);
    writeRecords(c.root, { [recordPath(SCALE.id)]: scaleRecord() });
    const loader = new RepoLoader(c.root, { now: () => NOW });
    try {
      loader.watch();
      expect(loader.current().repo.byId.get("rb-scale-cluster")?.verification).toBeUndefined();
      writeFileSync(extra, '[remote "origin"]\n\turl = https://github.com/acme/knowledge.git\n');
      vi.advanceTimersByTime(WATCH_SWEEP_MS - 1);
      expect(loader.current().repo.byId.get("rb-scale-cluster")?.verification, "before the sweep").toBeUndefined();
      vi.advanceTimersByTime(1);
      expect(loader.current().repo.byId.get("rb-scale-cluster")?.verification?.by).toBe("alice");
    } finally {
      loader.close();
    }
  });
});
