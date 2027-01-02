import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { adoptRepo } from "../src/core/adopt.js";
import type { FetchLike } from "../src/core/github.js";
import { checkGithubOrg, githubApiFor, githubRemote, InitError, initRepo, missingOrgMessage } from "../src/core/init.js";
import { lintRepo } from "../src/core/lint.js";
import { localIdentity } from "../src/core/local-identity.js";
import { loadRepo } from "../src/core/repo.js";
import { NOW } from "./helpers.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), "docsworth-init-"));
  dirs.push(d);
  return d;
};

describe("docsworth init: R23", () => {
  it("scaffolds a repo that lints clean", () => {
    const root = fresh();
    // --ci needs a published package (test/package-name.test.ts); here, a stand-in name.
    const r = initRepo(root, { org: "Acme", team: "platform", ci: true, package: "@example/docsworth@^0.2", now: NOW });
    expect(r.created).toEqual([".knowledge/config.yaml", ".knowledge/.gitignore", "CODEOWNERS", "knowledge/index.md", "knowledge/glossary.md", "knowledge/guides/writing-pages.md", ".github/workflows/knowledge.yml", ".github/workflows/affected.yml"]);
    const result = lintRepo(loadRepo(root), NOW);
    expect(result).toMatchObject({ errors: 0, warnings: 0, pages: 3 });
    expect(loadRepo(root).config.github).toMatchObject({ org: "acme" });
  });

  it("never overwrites, and hints when an existing CODEOWNERS ignores knowledge/", () => {
    const root = fresh();
    writeFileSync(join(root, "CODEOWNERS"), "* @acme/everyone\n");
    const r = initRepo(root, { org: "acme", team: "platform", now: NOW });
    expect(r.skipped).toContain("CODEOWNERS");
    expect(readFileSync(join(root, "CODEOWNERS"), "utf8")).toBe("* @acme/everyone\n");
    expect(r.hints.join()).toMatch(/\/knowledge\/ @acme\/platform/);
    expect(initRepo(root, { org: "acme", team: "platform", now: NOW }).created).toEqual([]);
    // A team is one name in any case, as GitHub reads it.
    const cased = fresh();
    writeFileSync(join(cased, "CODEOWNERS"), "* @acme/platform\n");
    expect(initRepo(cased, { org: "acme", team: "Platform", now: NOW }).hints).toEqual([]);
  });

  it("writes github.repo only when given", () => {
    const root = fresh();
    initRepo(root, { org: "acme", team: "platform", repo: "acme/kb", now: NOW });
    expect(loadRepo(root).config.github.repo).toBe("acme/kb");
  });

  it("ships a CI workflow that parses, lints, and runs no pro command", () => {
    // CI runs the published CLI through npx, which has no pro: `compile` there exited 2 on
    // every push and PR. test/package.test.ts runs each step against the packed CLI.
    const wf = parseYaml(readFileSync("templates/github/knowledge.yml", "utf8")) as { permissions: unknown; jobs: Record<string, { if?: string; steps: { run?: string }[] }> };
    expect(Object.keys(wf.jobs)).toEqual(["lint"]);
    expect(wf.jobs.lint!.if).toBeUndefined();
    expect(wf.jobs.lint!.steps.map((s) => s.run).filter(Boolean)).toEqual(['npx -y "__DOCSWORTH_PACKAGE__" lint .']);
    expect(wf.permissions).toEqual({ contents: "read" });
  });

  it("ships a workflow that lists the pages a pull request affects and notes them on its files, and can't fail it, write to it or run what a branch is called", () => {
    const wf = parseYaml(readFileSync("templates/github/affected.yml", "utf8")) as { on: unknown; permissions: unknown; jobs: Record<string, { steps: Record<string, unknown>[] }> };
    expect(wf.on).toEqual({ pull_request: null });
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(Object.keys(wf.jobs)).toEqual(["affected"]);
    const [checkout, , summary, notes, ...more] = wf.jobs.affected!.steps;
    expect(checkout!.with).toEqual({ "fetch-depth": 0, "persist-credentials": false });
    const step = (run: string) => ({ run, "continue-on-error": true, env: { BASE: "${{ github.base_ref }}" } });
    expect(summary).toEqual(step('npx -y "__DOCSWORTH_PACKAGE__" affected . --base "origin/$BASE" --markdown >> "$GITHUB_STEP_SUMMARY"'));
    expect(notes).toEqual(step('npx -y "__DOCSWORTH_PACKAGE__" affected . --base "origin/$BASE" --annotations'));
    expect(more).toEqual([]);
  });

  it("pins every action by commit SHA, in customers' workflow and in each of this repo's workflows", () => {
    // Customers' CI runs the template with a token that can push; the release workflow
    // publishes to npm.
    const ours = readdirSync(".github/workflows").filter((f) => /\.ya?ml$/.test(f)).map((f) => `.github/workflows/${f}`);
    expect(ours).toContain(".github/workflows/release.yml");
    for (const file of ["templates/github/knowledge.yml", "templates/github/affected.yml", ...ours]) {
      const wf = parseYaml(readFileSync(file, "utf8")) as { jobs: Record<string, { steps: { uses?: string }[] }> };
      const uses = Object.values(wf.jobs).flatMap((j) => j.steps.map((st) => st.uses).filter((u): u is string => Boolean(u)));
      expect(uses.length, file).toBeGreaterThan(0);
      for (const u of uses) expect(u, `${file}: ${u}`).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    }
  });
});

// A first run on a team's own docs (the GTM trial on an MkDocs site, 2026-11-26, and the
// dogfood findings 7 and 10).
describe("docsworth init: on a repo that already has docs", () => {
  const mkdocsSite = (root: string, docsDir = "docs") => {
    writeFileSync(join(root, "mkdocs.yml"), `site_name: Runbooks\n${docsDir === "docs" ? "" : `docs_dir: ${docsDir}\n`}markdown_extensions:\n  - pymdownx.superfences:\n      custom_fences:\n        - name: mermaid\n          format: !!python/name:pymdownx.superfences.fence_code_format\n`);
    mkdirSync(join(root, docsDir, "meetup"), { recursive: true });
    writeFileSync(join(root, docsDir, "index.md"), "# Runbooks\n");
    writeFileSync(join(root, docsDir, "meetup/host.md"), "# Meetup host\n");
  };

  it("makes an existing docs folder the knowledge root, owned by the team, and writes no page into it", () => {
    const root = fresh();
    mkdocsSite(root);
    const r = initRepo(root, { org: "pytexas", team: "organizers", knowledgeRoot: "docs/", now: NOW });
    expect(r).toMatchObject({ created: [".knowledge/config.yaml", ".knowledge/.gitignore", "CODEOWNERS"], firstRun: true, existingPages: 2 });
    expect(loadRepo(root).config.knowledge_root).toBe("docs");
    expect(readFileSync(join(root, "CODEOWNERS"), "utf8")).toMatch(/^\/docs\/ @pytexas\/organizers$/m);
    expect(readFileSync(join(root, "docs/index.md"), "utf8")).toBe("# Runbooks\n");
    expect(r.hints.join("\n")).toMatch(/docs\/ already holds 2 pages.*docsworth adopt/);
    // adopt then makes them pages that lint clean.
    adoptRepo(root, { now: NOW });
    expect(lintRepo(loadRepo(root), NOW)).toMatchObject({ errors: 0, pages: 2 });
  });

  // An on-call team's first run (2026-12-30): told to add a line their `*` rule made needless.
  // Then told to add one for the whole folder where one path had two owners: added last, as anyone would, it took every page
  // from its team. So where pages have rules, those without one team are named, with the line that decides each.
  const POOL = "every knowledge page needs exactly one owning team, and 1 of 2 has none: docs/runbooks/db/pool.md";
  const BOTH = "every knowledge page needs exactly one owning team, and 2 of 2 have none: docs/runbooks/db/pool.md, docs/runbooks/deploy.md";
  const INITS = "add `/handbook/ @acme/platform` to .github/CODEOWNERS; every knowledge page needs exactly one owning team, and the pages init writes are platform's";
  it.each<[string, string, "docs/runbooks" | "handbook", string | null]>([
    ["a rule gives its pages one team", "* @acme/payments\n/deploy/ @acme/platform\n", "docs/runbooks", null],
    ["rules give its folders a team each", "/docs/ @acme/payments\n/docs/runbooks/db/ @acme/data\n", "docs/runbooks", null],
    ["a page in it has two owners", "* @acme/payments\n/docs/runbooks/db/ @acme/data @acme/payments\n", "docs/runbooks", `${POOL} (CODEOWNERS line 2 names 2 owners; knowledge paths need exactly one team)`],
    ["a person owns it", "* @sam\n", "docs/runbooks", `${BOTH} (CODEOWNERS line 1 assigns individual owner @sam; use a team (@acme/<team>))`],
    ["another org's team owns it", "* @other/payments\n", "docs/runbooks", `${BOTH} (CODEOWNERS line 1 assigns @other/payments, which is not a team in org \`acme\`)`],
    ["a later rule takes it away", "* @acme/payments\n/docs/runbooks/db/\n", "docs/runbooks", `${POOL} (CODEOWNERS line 2 (\`/docs/runbooks/db/\`) leaves this path unowned)`],
    ["a rule covers only some of it", "/docs/runbooks/deploy.md @acme/payments\n", "docs/runbooks", `${POOL} (no CODEOWNERS rule matches this path)`],
    [
      "nothing covers it",
      "/src/ @acme/payments\n",
      "docs/runbooks",
      "add `/docs/runbooks/ @acme/platform` to .github/CODEOWNERS as its first line; every knowledge page needs exactly one owning team, and the last line that matches a page decides which",
    ],
    // Pages init writes say the team it was given: CODEOWNERS has to say the same.
    ["a rule gives the pages init writes to their team", "* @acme/platform\n", "handbook", null],
    ["a rule gives the pages init writes to another", "* @acme/payments\n", "handbook", INITS],
    ["a rule gives one of the pages init writes to another", "* @acme/platform\n/handbook/guides/ @acme/payments\n", "handbook", INITS],
  ])("says what CODEOWNERS needs only when it needs something: %s", (_, codeowners, knowledgeRoot, hint) => {
    const root = fresh();
    mkdirSync(join(root, ".github"));
    writeFileSync(join(root, ".github/CODEOWNERS"), codeowners);
    mkdirSync(join(root, "docs/runbooks/db"), { recursive: true });
    writeFileSync(join(root, "docs/runbooks/deploy.md"), "# Deploying\n");
    writeFileSync(join(root, "docs/runbooks/db/pool.md"), "# The pool\n");
    const { hints } = initRepo(root, { org: "Acme", team: "platform", knowledgeRoot, now: NOW });
    expect(hints.filter((h) => h.includes("CODEOWNERS"))).toEqual(hint ? [hint] : []);
    // It says so exactly where lint would.
    adoptRepo(root, { now: NOW, team: "platform" });
    expect(lintRepo(loadRepo(root), NOW).diagnostics.some((d) => d.rule === "ownership")).toBe(hint !== null);
  });

  it("names three pages with no one team at most, by the line that decides each, and following the hint takes no page from its team", () => {
    const root = fresh();
    const rules = "* @acme/payments\n/docs/policies/ @acme/payments @acme/compliance\n/docs/hr/ @sam\n";
    writeFileSync(join(root, "CODEOWNERS"), rules);
    for (const p of ["docs/a.md", "docs/hr/leave.md", "docs/policies/a.md", "docs/policies/b.md", "docs/policies/c.md"]) {
      mkdirSync(join(root, p, ".."), { recursive: true });
      writeFileSync(join(root, p), "# T\n");
    }
    expect(initRepo(root, { org: "acme", team: "docs", knowledgeRoot: "docs", now: NOW }).hints[0]).toBe(
      "every knowledge page needs exactly one owning team, and 4 of 5 have none: docs/hr/leave.md (CODEOWNERS line 3 assigns individual owner @sam; use a team (@acme/<team>)), " +
        "docs/policies/a.md, docs/policies/b.md (CODEOWNERS line 2 names 2 owners; knowledge paths need exactly one team), and 1 more",
    );
  });

  it("writes a lint workflow that runs on every change: one outside the pages can break a page", () => {
    // A `paths` filter on the pages let a pull request delete a script a page links, unlinted (2026-12-30).
    const root = fresh();
    mkdocsSite(root);
    writeFileSync(join(root, "deploy.sh"), "echo\n");
    writeFileSync(join(root, "docs/index.md"), "# Runbooks\n\nRun [it](../deploy.sh).\n");
    initRepo(root, { org: "pytexas", team: "organizers", knowledgeRoot: "docs", ci: true, package: "@example/docsworth@^0.2", now: NOW });
    adoptRepo(root, { now: NOW });
    expect(lintRepo(loadRepo(root), NOW).errors).toBe(0);
    rmSync(join(root, "deploy.sh"));
    expect(lintRepo(loadRepo(root), NOW).diagnostics.filter((d) => d.severity === "error")).toMatchObject([{ path: "docs/index.md", rule: "broken-link" }]);
    const wf = parseYaml(readFileSync(join(root, ".github/workflows/knowledge.yml"), "utf8")) as { on: unknown };
    expect(wf.on).toEqual({ pull_request: null, push: { branches: ["main"] } });

    // No filter to read `[1]` as a pattern, so a folder called that is one --ci takes.
    const bracketed = fresh();
    mkdirSync(join(bracketed, "docs[1]"));
    expect(initRepo(bracketed, { org: "acme", team: "platform", knowledgeRoot: "docs[1]", ci: true, package: "@example/docsworth@^0.2", now: NOW }).created).toContain(".github/workflows/knowledge.yml");
  });

  // Its pushes were `main`'s everywhere, so in a repository on `master` lint never ran on one (2026-12-30).
  describe("the branch whose pushes the lint workflow runs on", () => {
    const git = (root: string) => (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
    /** A repository with these branches checked out from one commit, the last still checked out, and origin's default where it's known. */
    const repo = (branches: string[], originHead?: string) => {
      const root = fresh();
      git(root)("init", "-q", "-b", branches[0] ?? "main");
      if (branches.length) git(root)("commit", "-q", "--allow-empty", "-m", "c");
      for (const b of branches.slice(1)) git(root)("checkout", "-q", "-b", b);
      if (originHead) {
        git(root)("update-ref", `refs/remotes/origin/${originHead}`, "HEAD");
        git(root)("symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${originHead}`);
      }
      return root;
    };
    const ci = (root: string) => {
      const { hints } = initRepo(root, { org: "acme", team: "platform", ci: true, package: "@example/docsworth@^0.2", now: NOW });
      const wf = parseYaml(readFileSync(join(root, ".github/workflows/knowledge.yml"), "utf8")) as { on: { push: { branches: unknown } } };
      return { branches: wf.on.push.branches, asks: hints.filter((h) => h.includes("knowledge.yml")) };
    };
    const unborn = (branch: string) => {
      const root = fresh();
      git(root)("init", "-q", "-b", branch);
      return root;
    };
    it.each<[string, () => string, string, boolean]>([
      ["origin's default, whatever is checked out", () => repo(["main", "fix"], "trunk"), "trunk", false],
      ["a name YAML would read as a number", () => repo(["main"], "1.0"), "1.0", false],
      ["the only branch there is", () => repo(["master"]), "master", false],
      ["the one a repository with no commit starts on", () => unborn("master"), "master", false],
      ["main, where there are several and one is main", () => repo(["main", "fix"]), "main", false],
      ["main, and says so, where there are several and none is main", () => repo(["master", "fix"]), "main", true],
      ["main, and says so, where the one branch may not be all the remote has", () => (([root]) => (git(root!)("remote", "add", "origin", "git@github.com:acme/kb.git"), root!))([repo(["dev"])]), "main", true],
      ["main, and says so, where the name would be read as a pattern", () => repo(["main"], "a+b"), "main", true],
      ["main, outside git", fresh, "main", false],
    ])("%s", (_, make, branch, asks) => {
      expect(ci(make())).toEqual({
        branches: [branch],
        asks: asks ? ["git doesn't say which branch is the default, so .github/workflows/knowledge.yml lints pushes to `main`: change it there if that's not yours"] : [],
      });
    });
  });

  it("scaffolds the pages into a new knowledge root, and the writing guide names it", () => {
    const root = fresh();
    const r = initRepo(root, { org: "acme", team: "platform", knowledgeRoot: "handbook", now: NOW });
    expect(r.created).toEqual([".knowledge/config.yaml", ".knowledge/.gitignore", "CODEOWNERS", "handbook/index.md", "handbook/glossary.md", "handbook/guides/writing-pages.md"]);
    expect(readFileSync(join(root, "handbook/guides/writing-pages.md"), "utf8")).toMatch(/under `handbook\/`.*\n.*`handbook\/runbooks\/`/);
    expect(lintRepo(loadRepo(root), NOW)).toMatchObject({ errors: 0, warnings: 0, pages: 3 });
  });

  it("refuses, writing nothing, when a docs site's pages are there and no knowledge root is named", () => {
    for (const docsDir of ["docs", "site-src"]) {
      const root = fresh();
      mkdocsSite(root, docsDir);
      expect(() => initRepo(root, { org: "pytexas", team: "organizers", now: NOW })).toThrow(
        new InitError(`mkdocs.yml builds a site from the pages in ${docsDir}/: pass --knowledge-root ${docsDir} to make them the knowledge base, or --knowledge-root knowledge to start one beside them`),
      );
      expect(existsSync(join(root, ".knowledge"))).toBe(false);
      expect(existsSync(join(root, "CODEOWNERS"))).toBe(false);
    }
    const docusaurus = fresh();
    writeFileSync(join(docusaurus, "docusaurus.config.ts"), "export default {};\n");
    mkdirSync(join(docusaurus, "docs"));
    writeFileSync(join(docusaurus, "docs/intro.md"), "# Intro\n");
    expect(() => initRepo(docusaurus, { org: "acme", team: "platform", now: NOW })).toThrow(/^docusaurus\.config\.ts builds a site from the pages in docs\/: pass --knowledge-root docs/);
  });

  it("keeps the knowledge root a config already names, and refuses another", () => {
    const root = fresh();
    mkdocsSite(root);
    initRepo(root, { org: "pytexas", team: "organizers", knowledgeRoot: "docs", now: NOW });
    // A second run, say to add --ci, neither refuses nor scaffolds a knowledge/ beside docs/,
    // and doesn't say again what the first run said.
    expect(initRepo(root, { org: "pytexas", team: "organizers", now: NOW })).toMatchObject({ created: [], hints: [], firstRun: false });
    expect(existsSync(join(root, "knowledge"))).toBe(false);
    expect(() => initRepo(root, { org: "pytexas", team: "organizers", knowledgeRoot: "knowledge", now: NOW })).toThrow(
      new InitError("--knowledge-root is knowledge, but .knowledge/config.yaml already says knowledge_root: docs; init changes no file it didn't write: edit the config by hand"),
    );
  });

  it("refuses a knowledge root outside the repo, or the repo itself", () => {
    for (const bad of ["..", "../docs", ".", "/abs", ".knowledge", "my docs", "docs#old", "a\\b"])
      expect(() => initRepo(fresh(), { org: "acme", team: "platform", knowledgeRoot: bad, now: NOW }), bad).toThrow(/^--knowledge-root `[^`]*` isn't usable: /);
  });

  it("writes the org in one case, in the config and in CODEOWNERS and its hint (finding 7)", () => {
    const root = fresh();
    initRepo(root, { org: "TheRaLabs", team: "logos", now: NOW });
    expect(readFileSync(join(root, ".knowledge/config.yaml"), "utf8")).toMatch(/^ {2}org: theralabs$/m);
    expect(readFileSync(join(root, "CODEOWNERS"), "utf8")).toMatch(/^\/knowledge\/ @theralabs\/logos$/m);
    const other = fresh();
    writeFileSync(join(other, "CODEOWNERS"), "* @theralabs/everyone\n");
    expect(initRepo(other, { org: "TheRaLabs", team: "logos", now: NOW }).hints.join()).toMatch(/`\/knowledge\/ @theralabs\/logos`/);
  });
});

describe("docsworth init: the GitHub org and repo from the origin remote", () => {
  // The machine's own git config (an insteadOf of its own, say) stays out of these repos.
  beforeEach(() => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  });
  afterEach(() => void vi.unstubAllEnvs());
  const withOrigin = (url: string, ...config: string[][]) => {
    const root = fresh();
    execFileSync("git", ["init", "-q", root]);
    execFileSync("git", ["-C", root, "remote", "add", "origin", url]);
    for (const kv of config) execFileSync("git", ["-C", root, "config", ...kv]);
    return root;
  };

  it("reads github.com remotes in each form git takes", () => {
    for (const url of ["https://github.com/Acme/kb.git", "https://github.com/Acme/kb", "git@github.com:Acme/kb.git", "ssh://git@github.com/Acme/kb.git", "ssh://git@ssh.github.com:443/Acme/kb.git", "git+ssh://git@github.com/Acme/kb.git", "ssh+git://git@github.com/Acme/kb.git"])
      expect(githubRemote(withOrigin(url)), url).toEqual({ owner: "Acme", name: "kb" });
    expect(githubRemote(withOrigin("https://gitlab.com/acme/kb.git"))).toBeNull();
    expect(githubRemote(fresh())).toBeNull();
  });

  it("reads the remote as configured, before git's insteadOf rewrites it to an SSH alias (the GTM trial)", () => {
    const root = withOrigin("https://github.com/pytexas/runbooks.git", ["url.git@github-work:.insteadOf", "https://github.com/"]);
    expect(execFileSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" }).trim()).toBe("git@github-work:pytexas/runbooks.git");
    expect(githubRemote(root, { sshConfig: "/dev/null" })).toEqual({ owner: "pytexas", name: "runbooks" });
  });

  it("asks ssh only about a host named as a host is", () => {
    // Every alias goes to github.com here: only the check on the name keeps these out. OpenSSH
    // before 9.6 expanded %h into a `Match exec` command without refusing shell characters.
    const sshConfig = join(fresh(), "ssh_config");
    writeFileSync(sshConfig, "Host *\n  HostName github.com\n");
    expect(githubRemote(withOrigin("git@github-work:acme/kb.git"), { sshConfig })).toEqual({ owner: "acme", name: "kb" });
    // OpenSSH 9.6 and later refuse the first four itself; the rest it still takes (`%` is its
    // own token character), so they prove the check here on any version.
    for (const host of ["evil;touch", "a$(id)", "a`id`", "-oProxyCommand=x", "a%h", "a!b", "a*b", "a=b"]) expect(githubRemote(withOrigin(`git@${host}:acme/kb.git`), { sshConfig }), host).toBeNull();
  });

  it("reads a shorthand remote that insteadOf expands to github.com, as 0.5.0 did", () => {
    // `gh:acme/kb` reads as an scp-like host `gh`, which no ssh config sends to github.com;
    // only git's rewrite says where it goes.
    const root = withOrigin("gh:acme/kb", ["url.git@github.com:.insteadOf", "gh:"]);
    expect(githubRemote(root, { sshConfig: "/dev/null" })).toEqual({ owner: "acme", name: "kb" });
    expect(githubRemote(withOrigin("gh:acme/kb"), { sshConfig: "/dev/null" })).toBeNull();
  });

  it("knows which GitHub holds the repo only from the remote, the API URL or the config", () => {
    const none = fresh();
    expect(githubApiFor(none, { fromRemote: true, env: {} })).toBe("https://api.github.com");
    expect(githubApiFor(none, { fromRemote: false, env: { DOCSWORTH_GITHUB_API_URL: "https://ghe.example.com/api/v3" } })).toBe("https://ghe.example.com/api/v3");
    // --repo alone, no github.com remote: it could be GitHub Enterprise, so it can't tell.
    expect(githubApiFor(none, { fromRemote: false, env: {} })).toBeNull();
    const configured = fresh();
    mkdirSync(join(configured, ".knowledge"));
    writeFileSync(join(configured, ".knowledge/config.yaml"), "format: 1\ngithub:\n  org: corp\n  api_url: https://ghe.corp.example/api/v3\n");
    // Another API named only by the config isn't asked: a checked-out branch's config doesn't
    // choose where the token goes. The environment's is.
    expect(githubApiFor(configured, { fromRemote: true, env: {} })).toBeNull();
    expect(githubApiFor(configured, { fromRemote: false, env: { DOCSWORTH_GITHUB_API_URL: "https://ghe.corp.example/api/v3" } })).toBe("https://ghe.corp.example/api/v3");
    writeFileSync(join(configured, ".knowledge/config.yaml"), "format: 1\ngithub:\n  org: corp\n  api_url: https://api.github.com/\n");
    expect(githubApiFor(configured, { fromRemote: false, env: {} })).toBe("https://api.github.com");
  });

  it("quotes a remote it can't read when asking for --org, without the credentials in it", () => {
    const root = withOrigin("https://ci-bot:s3cret-token@gitlab.example.com/acme/kb.git");
    expect(githubRemote(root)).toBeNull();
    expect(missingOrgMessage(root)).toBe(
      "the origin remote (https://gitlab.example.com/acme/kb.git) isn't a GitHub repo, or an SSH alias for one, that init can read; pass --org <org>, and --repo <owner/name> for GitHub mode, or --local, where a team is a label Docsworth keeps itself",
    );
    expect(missingOrgMessage(fresh())).toBe(
      "no GitHub remote found; pass --org <org>, and --repo <owner/name> for GitHub mode, or --local, where a team is a label Docsworth keeps itself",
    );
  });

  it("starts a folder with no remote in local mode, with no org to name: the quickstart from `git init`", () => {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GITHUB_TOKEN: "", GH_TOKEN: "", DOCSWORTH_GITHUB_API_URL: "" };
    const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { env, encoding: "utf8" });
    const root = fresh();
    execFileSync("git", ["init", "-q", root]);
    // Without --local, init still asks which org, and now says --local is the other way in.
    const github = cli("init", root, "--team", "platform");
    expect(github.status).toBe(2);
    expect(github.stderr).toBe(`docsworth: ${missingOrgMessage(root)}\n`);
    expect(existsSync(join(root, ".knowledge"))).toBe(false);
    // With it, the org is a label, `local`, as a team is: nothing on GitHub is named.
    const local = cli("init", root, "--team", "platform", "--local");
    expect([local.status, local.stderr]).toEqual([0, ""]);
    expect(parseYaml(readFileSync(join(root, ".knowledge/config.yaml"), "utf8")).github).toEqual({ org: "local" });
    expect(readFileSync(join(root, "CODEOWNERS"), "utf8")).toContain("\n/knowledge/ @local/platform\n");
    const lint = cli("lint", root);
    expect([lint.status, lint.stdout.trim()]).toEqual([0, "3 pages, 0 errors, 0 warnings"]);
    // --org still names the label when given, and a remote's owner still does without it.
    const named = fresh();
    execFileSync("git", ["init", "-q", named]);
    expect(cli("init", named, "--team", "platform", "--local", "--org", "acme").status).toBe(0);
    expect(parseYaml(readFileSync(join(named, ".knowledge/config.yaml"), "utf8")).github).toEqual({ org: "acme" });
  });

  it("--local over a config that names a GitHub repository says that it's GitHub mode's, and what to take out, not local mode's next steps", () => {
    const env = { ...process.env, XDG_CONFIG_HOME: fresh(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GITHUB_TOKEN: "", GH_TOKEN: "", DOCSWORTH_GITHUB_API_URL: "" };
    const root = fresh();
    const local = () => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "init", root, "--local", "--org", "acme", "--team", "platform"], { env, encoding: "utf8" });
    initRepo(root, { org: "acme", team: "platform", repo: "acme/kb", now: NOW });
    const file = join(root, ".knowledge/config.yaml");
    const before = readFileSync(file, "utf8");
    const r = local();
    expect([r.status, r.stderr]).toEqual([0, ""]);
    expect(r.stdout).toContain("hint     .knowledge/config.yaml was here already and is GitHub mode's, so this folder isn't in local mode: for that, take `repo: acme/kb` out from under `github:` there, and run this again\n");
    expect(r.stdout).not.toContain("local.yaml");
    expect(readFileSync(file, "utf8")).toBe(before);
    // What it says to do is enough.
    writeFileSync(file, before.replace("  repo: acme/kb\n", ""));
    expect(local().stdout).not.toContain("GitHub mode");
    expect(local().stdout).toContain("In local mode your teams come from your own local.yaml");
  });

  it("in local mode, prints the local.yaml lines that put you on the team, which the web app's verify needs", () => {
    // Teams come only from the person's own local.yaml, so a first edit in the web app made the page
    // a draft that its author then couldn't verify, with nothing saying what to write where.
    const config = fresh();
    const env = { ...process.env, XDG_CONFIG_HOME: config, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GITHUB_TOKEN: "", GH_TOKEN: "", DOCSWORTH_GITHUB_API_URL: "" };
    const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { env, encoding: "utf8" });
    const root = fresh();
    const file = join(config, "docsworth", "local.yaml");
    const lines = `repos:\n  - path: ${realpathSync(root)}\n    teams:\n      - platform\n`;
    const hint =
      `\nTo verify its pages in the web app, you need to be on platform here. In local mode your teams come from your own local.yaml, never from the folder: add this to ${file} ` +
      "(if it lists repos already, add the entry to them), or verify from a terminal with `docsworth verify`.\n\n" +
      lines;
    const first = cli("init", root, "--team", "platform", "--local");
    expect([first.status, first.stderr]).toEqual([0, ""]);
    expect(first.stdout.endsWith(`then install the Claude Code plugin (see README).\n${hint}`)).toBe(true);
    // The lines are what the reader takes: written as printed, they put the person on the team.
    mkdirSync(join(config, "docsworth"));
    writeFileSync(file, lines);
    expect([...localIdentity(root, env).teams]).toEqual(["platform"]);
    const again = cli("init", root, "--team", "platform", "--local");
    expect([again.status, again.stdout.includes("local.yaml")]).toEqual([0, false]);
    // Another team here still gets the lines for the one init names.
    const other = fresh();
    writeFileSync(file, `repos:\n  - path: ${other}\n    teams: [platform]\n  - path: ${root}\n    teams: [payments]\n`);
    expect(cli("init", root, "--team", "platform", "--local").stdout.endsWith(hint)).toBe(true);
    // A file that doesn't read is serve's to name; init still finishes, and says what to add.
    writeFileSync(file, "name: Luke\nname: Twice\n");
    const broken = cli("init", root, "--team", "platform", "--local");
    expect([broken.status, broken.stdout.endsWith(hint)]).toEqual([0, true]);
    // GitHub mode's teams are GitHub's: no lines.
    const github = fresh();
    const githubRun = cli("init", github, "--team", "platform", "--org", "acme", "--repo", "acme/kb");
    expect([githubRun.status, parseYaml(readFileSync(join(github, ".knowledge/config.yaml"), "utf8")).github]).toEqual([0, { org: "acme", repo: "acme/kb" }]);
    expect(githubRun.stdout).not.toContain("local.yaml");
  });

  it("follows an SSH alias to github.com, as ssh's own config resolves it", () => {
    const sshConfig = join(fresh(), "ssh_config");
    writeFileSync(sshConfig, "Host github-work\n  HostName github.com\n  IdentityFile ~/.ssh/work\nHost gitlab-work\n  HostName gitlab.com\n");
    expect(githubRemote(withOrigin("git@github-work:pytexas/runbooks.git"), { sshConfig })).toEqual({ owner: "pytexas", name: "runbooks" });
    expect(githubRemote(withOrigin("ssh://git@github-work/pytexas/runbooks"), { sshConfig })).toEqual({ owner: "pytexas", name: "runbooks" });
    expect(githubRemote(withOrigin("git@gitlab-work:pytexas/runbooks.git"), { sshConfig })).toBeNull();
    expect(githubRemote(withOrigin("git@unknown-alias:pytexas/runbooks.git"), { sshConfig })).toBeNull();
  });
});

describe("docsworth init: GitHub mode needs an organization (finding 10)", () => {
  const answering = (status: number, body: unknown) => {
    const calls: { url: string; auth: string | null }[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify(body), { status });
    };
    return { calls, fetch };
  };

  it("passes an organization, asking GitHub once, with the token when there is one", async () => {
    const { calls, fetch } = answering(200, { login: "Ra-Labs-Eng", type: "Organization" });
    await expect(checkGithubOrg("Ra-Labs-Eng", { token: "t0k", fetch })).resolves.toEqual([]);
    expect(calls).toEqual([{ url: "https://api.github.com/users/Ra-Labs-Eng", auth: "Bearer t0k" }]);
    const anonymous = answering(200, { type: "Organization" });
    await checkGithubOrg("acme", { token: null, fetch: anonymous.fetch, apiUrl: "https://ghe.example.com/api/v3/" });
    expect(anonymous.calls).toEqual([{ url: "https://ghe.example.com/api/v3/users/acme", auth: null }]);
  });

  it("refuses a user account, and an account GitHub doesn't have, saying to use local mode", async () => {
    await expect(checkGithubOrg("TheRaLabs", { token: null, fetch: answering(200, { login: "TheRaLabs", type: "User" }).fetch })).rejects.toThrow(
      new InitError("TheRaLabs is a GitHub user account, not an organization: it has no teams, so GitHub can't hold the teams CODEOWNERS names. Rerun with --local, where a team is a label Docsworth keeps itself, or --org and --repo for a repo an organization owns"),
    );
    await expect(checkGithubOrg("no-such-org", { token: null, fetch: answering(404, { message: "Not Found" }).fetch })).rejects.toThrow(
      new InitError("GitHub has no account named no-such-org, so it can't hold the teams CODEOWNERS names. Rerun with --local, where a team is a label Docsworth keeps itself, or --org and --repo for a repo an organization owns"),
    );
  });

  it("names the API it asked when that isn't github.com's: a wrong URL answers 404 too", async () => {
    await expect(checkGithubOrg("corp", { token: null, fetch: answering(404, { message: "Not Found" }).fetch, apiUrl: "https://ghe.corp.example/" })).rejects.toThrow(
      new InitError("GitHub at https://ghe.corp.example has no account named corp (if that isn't its API, set DOCSWORTH_GITHUB_API_URL to the one ending /api/v3), so it can't hold the teams CODEOWNERS names. Rerun with --local, where a team is a label Docsworth keeps itself, or --org and --repo for a repo an organization owns"),
    );
  });

  it("sends a token only over https, or to loopback", async () => {
    const { calls, fetch } = answering(200, { type: "Organization" });
    await expect(checkGithubOrg("acme", { token: "t0k", fetch, apiUrl: "http://ghe.example.com/api/v3" })).rejects.toThrow(
      new InitError("the GitHub API URL (http://ghe.example.com) must use https:// (plain http is allowed only on loopback), since the token is sent to it"),
    );
    expect(calls).toEqual([]);
  });

  it("is what the real init command asks, in GitHub mode only, before writing anything", async () => {
    // A stand-in for GitHub's API, on loopback: the CLI reads DOCSWORTH_GITHUB_API_URL.
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(req.url!);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ login: "TheRaLabs", type: "User" }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GITHUB_TOKEN: "test-token", DOCSWORTH_GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
      const run = async (...args: string[]) => {
        const root = fresh();
        execFileSync("git", ["init", "-q", root]);
        execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/TheRaLabs/logos-knowledge.git"]);
        const r = await new Promise<{ status: number | null; stderr: string }>((done) => {
          const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "init", root, ...args], { env, stdio: ["ignore", "ignore", "pipe"] });
          let stderr = "";
          child.stderr.on("data", (d) => (stderr += d));
          child.on("close", (status) => done({ status, stderr }));
        });
        return { ...r, written: existsSync(join(root, ".knowledge")) };
      };
      const github = await run();
      expect(github).toMatchObject({ status: 2, written: false });
      expect(github.stderr).toMatch(/^docsworth: TheRaLabs is a GitHub user account, not an organization: .* Rerun with --local/);
      expect(asked).toEqual(["/users/TheRaLabs"]);
      expect(await run("--local")).toMatchObject({ status: 0, written: true });
      expect(asked).toHaveLength(1);
      // --repo alone, in a repo with no remote, and no API URL: the repo could be on GitHub
      // Enterprise, so github.com isn't asked about the org, and init says so.
      const ghe = fresh();
      const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "init", ghe, "--org", "corp", "--repo", "corp/kb"], { env: { ...env, DOCSWORTH_GITHUB_API_URL: "" }, encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("hint     couldn't tell which GitHub holds corp, so init didn't ask whether it's an organization");
      expect(existsSync(join(ghe, ".knowledge/config.yaml"))).toBe(true);
      expect(asked).toHaveLength(1);
    } finally {
      server.close();
    }
  });

  it("goes on, saying what it couldn't check, when GitHub doesn't answer", async () => {
    const down: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(checkGithubOrg("acme", { token: null, fetch: down })).resolves.toEqual([
      "couldn't ask GitHub whether acme is an organization (fetch failed); GitHub mode needs one, since a user account has no teams",
    ]);
    const limited = answering(403, { message: "API rate limit exceeded" });
    await expect(checkGithubOrg("acme", { token: null, fetch: limited.fetch })).resolves.toEqual([
      "couldn't ask GitHub whether acme is an organization (GitHub said 403: API rate limit exceeded); GitHub mode needs one, since a user account has no teams",
    ]);
  });
});
