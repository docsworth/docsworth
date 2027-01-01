import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { offlinePins } from "../src/core/clone-source.js";
import { loadConfig } from "../src/core/config.js";
import { splitFrontmatter } from "../src/core/frontmatter.js";
import { GitHubClient } from "../src/core/github.js";
import { lintRepo } from "../src/core/lint.js";
import { loadRepo } from "../src/core/repo.js";
import { sourcesToPin, type ToPin } from "../src/core/schema.js";
import { type Pin, pinResolver } from "../src/core/sources.js";
import { rewriteFrontmatter, sourcesOf, verifyPages } from "../src/core/verify-pages.js";
import { FakeSourceRepos } from "./fake-source-repos.js";
import { NOW } from "./helpers.js";
import { repoFixtures } from "./repo-fixture.js";

// A source written by hand with no commit: `docsworth verify` gives it its first, from GitHub or, for a file of
// the knowledge repository itself, from the clone, with no token (docs/format-spec.md, "Sources").

const { tempDir, writeAll, fixture } = repoFixtures();
const C1 = "a".repeat(40);
const C2 = "b".repeat(40);
const FM = (sources: string) => `---\ntitle: T\nid: t\ntype: guide\nstatus: draft\nowner_team: platform\nlast_verified: 2026-01-01\nreview_every: 90d\n${sources}---\n# T\n`;
const NAMES = (path: string, repo = "acme/kb") => `sources:\n  - repo: ${repo}\n    path: ${path}\n`;
const CONFIG = (more = "", root = "knowledge") => `format: 1\nknowledge_root: ${root}\n${more}github:\n  org: acme\n  repo: acme/kb\n`;
const NO_TOKEN = "set GITHUB_TOKEN or run `gh auth login`";
const AMONG = "it's in the knowledge repository's pages folder, or in its .knowledge: a page can name only that repository's other files";

/** A clone of acme/kb: what `files` holds is on origin/main, and then `local` is committed on top, not pushed. */
function clone(files: Record<string, string>, opts: { config?: string; url?: string; head?: boolean; local?: Record<string, string>; before?: (root: string) => void } = {}) {
  const { root, read } = fixture({ "knowledge/t.md": FM(NAMES("scripts/deploy.sh")), ...files }, { config: opts.config ?? CONFIG() });
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();
  const commit = (then: Record<string, string> = {}) => {
    writeAll(root, then);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  opts.before?.(root);
  /** What's at HEAD, fetched as origin's default branch. */
  const publish = () => git("update-ref", "refs/remotes/origin/main", "HEAD");
  const first = commit();
  git("remote", "add", "origin", opts.url ?? "git@github.com:acme/kb.git");
  publish();
  if (opts.head !== false) git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  if (opts.local) commit(opts.local);
  const pins = (...sources: ToPin[]) => offlinePins(root, loadConfig(root), NO_TOKEN)(sources);
  return { root, read, git, commit, publish, first, pins };
}
const own = (path: string, commit?: string): ToPin => ({ repo: "Acme/KB", path, ...(commit ? { commit } : {}) });
const reasons = async (r: Promise<{ pins: Pin[]; left: { reason: string }[] }>) => {
  const { pins, left } = await r;
  expect(pins).toEqual([]);
  return left.map((l) => l.reason);
};

describe("with no token: the knowledge repository's own files, from the clone", () => {
  it("the command writes the commit origin's default branch had when last fetched, not the checkout's, and lint then takes it", () => {
    const c = clone({ "scripts/deploy.sh": "v1\n" }, { local: { "scripts/deploy.sh": "v2\n" } });
    const bin = tempDir();
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "gh"), 0o755);
    const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, GITHUB_TOKEN: "", GH_TOKEN: "", XDG_STATE_HOME: bin, XDG_CONFIG_HOME: bin };
    const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "verify", "--dir", c.root, ...args, join(c.root, "knowledge")], { env, encoding: "utf8" });
    const faults = () => lintRepo(loadRepo(c.root), NOW).diagnostics.filter((d) => d.rule === "sources").map((d) => d.message);
    expect(faults()).toEqual([expect.stringMatching(/^`sources\[0\]\.commit` must be a full commit id/)]); // until it's verified
    const r = cli();
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain(`pin   knowledge/t.md: acme/kb/scripts/deploy.sh at ${c.first.slice(0, 7)} (it had no commit)\n`);
    expect(r.status).toBe(0);
    expect(splitFrontmatter(c.read("knowledge/t.md")).data).toMatchObject({ status: "canonical", last_verified: "2026-11-02", sources: [{ repo: "acme/kb", path: "scripts/deploy.sh", commit: c.first }] });
    expect(faults()).toEqual([]);

    // Any other fault in the field: the page is verified, and the report says what's wrong with it.
    writeAll(c.root, { "knowledge/t.md": FM("sources:\n  - path: scripts/deploy.sh\n") });
    const bad = cli("--dry-run").stdout;
    expect(bad).toContain("left sources (knowledge/t.md): not read: `sources[0].repo` must be a repository as `owner/name`\n");
    expect(bad).toContain("Would verify 1 page (0 already verified today, 0 left).");
  });

  it("moves a commit on, saying whether the file changed, and never back past what was last fetched", async () => {
    const c = clone({ "scripts/deploy.sh": "v1\n", "scripts/same.sh": "s\n" });
    const next = c.commit({ "scripts/deploy.sh": "v2\n" });
    expect(await reasons(c.pins(own("scripts/deploy.sh", next)))).toEqual(["the commit it names isn't on origin/main as this clone last fetched it: run `git fetch` and verify again, or give Docsworth a GitHub token"]);
    c.publish();
    expect(await c.pins(own("scripts/deploy.sh", c.first), own("scripts/same.sh", c.first))).toEqual({
      pins: [
        { ...own("scripts/deploy.sh"), from: c.first, to: next, change: { state: "changed", compare_url: `https://github.com/acme/kb/compare/${c.first}..${next}` } },
        { ...own("scripts/same.sh"), from: c.first, to: next, change: { state: "unchanged" } },
      ],
      left: [],
    });
  });

  it("leaves a file that isn't on the default branch, or isn't a regular one, and one in another repository", async () => {
    const c = clone(
      { "scripts/gone.sh": "g\n", "scripts/deploy.sh": "v1\n" },
      { before: (root) => symlinkSync("deploy.sh", join(root, "scripts/link.sh")), local: { "scripts/new.sh": "n\n" } },
    );
    const then = c.first;
    c.git("checkout", "-q", "--detach", then);
    rmSync(join(c.root, "scripts/gone.sh"));
    c.commit();
    c.publish();
    const at = "(origin/main, as this clone last fetched it)";
    expect(await reasons(c.pins(own("scripts/new.sh"), own("scripts/link.sh"), own("scripts/gone.sh", then), { repo: "acme/infra", path: "a.sh" }))).toEqual([
      `not read: ${NO_TOKEN}`,
      `there's no such file on the repository's default branch ${at}`,
      `it isn't a regular file or a folder on the repository's default branch (a symbolic link or submodule) ${at}`,
      `the file is gone from the default branch: remove or replace this source ${at}`,
    ]);
  });

  it("never names a page: by where they are here, and by where they are on the default branch, through a link too", async () => {
    const here = clone({ "scripts/deploy.sh": "v1\n" });
    expect(await reasons(here.pins(own("knowledge/t.md"), own(".knowledge/config.yaml"), own("KNOWLEDGE/t.md")))).toEqual([AMONG, AMONG, AMONG]);

    // The checkout is ahead: its pages are in a folder that on the default branch is plain files.
    const ahead = clone({ "handbook/secret.md": "s\n" });
    writeAll(ahead.root, { ".knowledge/config.yaml": CONFIG("", "handbook") });
    expect(await reasons(ahead.pins(own("handbook/secret.md")))).toEqual([AMONG]);

    // The checkout is behind: on the default branch the pages are in `handbook`, reached through a link.
    const moved = clone(
      { "handbook/secret.md": "s\n", "scripts/deploy.sh": "v1\n" },
      { config: CONFIG("", "pages"), before: (root) => (rmSync(join(root, "knowledge"), { recursive: true }), symlinkSync("handbook", join(root, "pages"))) },
    );
    rmSync(join(moved.root, "pages"));
    writeAll(moved.root, { "knowledge/t.md": FM(""), ".knowledge/config.yaml": CONFIG() });
    expect(await reasons(moved.pins(own("handbook/secret.md")))).toEqual([AMONG]);
    expect((await moved.pins(own("scripts/deploy.sh"))).pins).toHaveLength(1);
  });

  it("reads nothing of a clone that can't say: of which repository, which branch, or without fetching, or where the pages are in a folder of it", async () => {
    const files = { "scripts/deploy.sh": "v1\n" };
    const as = [`not read: ${NO_TOKEN}`];
    expect(await reasons(clone(files, { url: "git@github.com:acme/fork.git" }).pins(own("scripts/deploy.sh")))).toEqual(as);
    expect(await reasons(clone(files, { head: false }).pins(own("scripts/deploy.sh"), { repo: "acme/infra", path: "a.sh" }))).toEqual([
      `not read: ${NO_TOKEN}, or run \`git remote set-head origin --auto\`, which tells this clone the default branch`,
      ...as,
    ]);
    const partial = clone(files);
    partial.git("config", "remote.origin.promisor", "true");
    const old = offlinePins(partial.root, loadConfig(partial.root), NO_TOKEN, { gitVersion: { major: 2, minor: 40, patch: 0 } });
    expect(await reasons(old([own("scripts/deploy.sh")]))).toEqual(as);
    expect((await partial.pins(own("scripts/deploy.sh"))).pins).toHaveLength(1); // a git that fetches nothing

    const outer = clone(files);
    mkdirSync(join(outer.root, "sub"));
    fixture({ "knowledge/t.md": FM("") }, { root: join(outer.root, "sub"), config: CONFIG() });
    expect(await reasons(offlinePins(join(outer.root, "sub"), loadConfig(join(outer.root, "sub")), NO_TOKEN)([own("scripts/deploy.sh")]))).toEqual(as);
  });
});

describe("with a token", () => {
  it("gives a source with no commit its repository's head, and says of one that isn't there that it isn't, not that it's gone", async () => {
    const fake = new FakeSourceRepos();
    fake.add("acme/kb", { id: 10 });
    fake.add("acme/infra", { id: 11 });
    const head = fake.commit("acme/infra", { "a.sh": "A", "link.sh": { symlink: "a.sh" } });
    const gh = new GitHubClient("t", { fetch: fake.fetch, sleep: async () => {} });
    const at = (path: string) => ({ repo: "acme/infra", path });
    expect(await pinResolver(gh, { knowledgeRepo: "acme/kb" })([at("a.sh"), at("no.sh"), at("link.sh")])).toEqual({
      pins: [{ ...at("a.sh"), from: null, to: head }],
      left: [
        { ...at("no.sh"), from: null, reason: "there's no such file on the repository's default branch", confirmed: true },
        { ...at("link.sh"), from: null, reason: "it isn't a regular file or a folder on the repository's default branch (a symbolic link or submodule)", confirmed: true },
      ],
    });
  });
});

describe("the page's text", () => {
  const first = (path: string, to = C2): Pin => ({ repo: "acme/kb", path, from: null, to });

  it("a first commit goes on a line of its own under the entry's keys, past a comment, whatever the indent and line ends", () => {
    const list = `sources:\n- repo: acme/kb\n  path: a.sh   # the script\n# and\n- path: "b.sh"\n  repo: acme/kb\n- repo: acme/kb\n  path: c.sh\n  commit: ${C1}\n`;
    const want = list.replace("# the script\n", `# the script\n  commit: ${C2}\n`).replace('"b.sh"\n  repo: acme/kb\n', `"b.sh"\n  repo: acme/kb\n  commit: "${"1".repeat(40)}"\n`);
    for (const nl of ["\n", "\r\n"]) {
      const as = (text: string) => text.replaceAll("\n", nl);
      expect(rewriteFrontmatter(as(FM(list)), {}, [first("a.sh"), first("b.sh", "1".repeat(40))]), JSON.stringify(nl)).toMatchObject({ text: as(FM(want)), left: [] });
    }
  });

  it("isn't written over one that's there by now, or in a list on one line", () => {
    expect(rewriteFrontmatter(FM(`${NAMES("a.sh")}    commit: ${C1}\n`), {}, [first("a.sh")])).toMatchObject({ moved: [], left: [{ reason: "the source changed since it was read: verify again" }] });
    const flow = FM("sources: [{ repo: acme/kb, path: a.sh }]\n");
    expect(rewriteFrontmatter(flow, {}, [first("a.sh")])).toEqual({
      text: flow,
      moved: [],
      left: [{ pin: first("a.sh"), reason: "verify can't write its commit in place: put its `repo` and `path` on lines of their own and verify again" }],
    });
  });

  it("only a commit that isn't there is one to write: an empty one, or a short one, is a fault, and the page is verified as before", () => {
    expect(sourcesToPin([own("a.sh"), own("b.sh", C1)])).toEqual({ sources: [own("a.sh"), own("b.sh", C1)] });
    const problem = "`sources[0].commit` must be a full commit id: 40 or 64 lowercase hex characters (quoted, where YAML would read it as a number)";
    for (const commit of ["", " abc1234"]) {
      const { root, read } = fixture({ "knowledge/t.md": FM(`${NAMES("a.sh")}    commit:${commit}\n`) });
      const [named] = sourcesOf(root, [join(root, "knowledge")]);
      expect(named).toEqual({ path: "knowledge/t.md", sources: [], problem });
      const r = verifyPages(root, [join(root, "knowledge")], { now: NOW, pins: new Map([["knowledge/t.md", { pins: [], left: [], problem }]]) });
      expect(r).toMatchObject({ verified: ["knowledge/t.md"], sources: { moved: [], left: [], unread: [{ page: "knowledge/t.md", reason: problem }] } });
      expect(read("knowledge/t.md")).toContain("status: canonical\nowner_team: platform\nlast_verified: 2026-11-02\n");
    }
  });
});
