import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { splitFrontmatter } from "../src/core/frontmatter.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { memoryDirFor, offerNotes, readMemoryNotes } from "../src/core/memory-notes.js";
import { isPage, parsePage } from "../src/core/repo.js";
import { KnowledgeService } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, NOW } from "./helpers.js";

const dirs: string[] = [];
afterAll(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const fresh = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-memory-")));
  dirs.push(d);
  return d;
};

/** A note as Claude Code writes one. */
const note = (fm: Record<string, string>, body: string, meta: Record<string, string> = {}) =>
  `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${v}\n`).join("")}metadata:\n  node_type: memory\n${Object.entries(meta).map(([k, v]) => `  ${k}: ${v}\n`).join("")}  originSessionId: 2d8d7a3a-227a-4a1d-bce3-268a8e53d87d\n---\n\n${body}`;
// Token shapes, built in pieces: no token is written whole in this file.
const TOKEN = ["gh", "p_", "R4nd0mLook1ngT0kenValue000000000000AbCd"].join("");
const BACKSLASH = String.fromCodePoint(0x5c);
const PEM = (edge: string) => ["-----", edge, " OPENSSH PRIVATE", " KEY-----"].join("");
const RUNBOOK = "On 2026-11-11 a skipped commit stayed skipped after CI turned green.\n\n1. Find the deployment.\n2. Deploy it by hand.\n";

function memoryDir(files: Record<string, string>): string {
  const dir = fresh();
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  return dir;
}

describe("offering memory notes as draft pages", () => {
  const dir = memoryDir({
    "MEMORY.md": "- [Railway skipped deploy](railway-skipped-deploy.md) — hook\n",
    "railway-skipped-deploy.md": note({ name: "railway-skipped-deploy", description: '"Railway skips a commit whose CI failed; deploy it by hand"', type: "ignored-top-level" }, RUNBOOK, { type: "reference", modified: "2026-11-28T03:54:19.076Z" }),
    "plan.md": note({ name: "q4 launch plan", description: "The plan" }, "Ship it.\n", { type: "project" }),
    "older.md": `---\nname: older-note\ntype: project\n---\nA note from before metadata.\n`,
    "feedback.md": note({ name: "no-unsolicited-prs" }, "Don't open PRs unasked.\n", { type: "feedback" }),
    "user.md": note({ name: "who" }, "A senior engineer.\n", { type: "user" }),
    "plain.md": "No frontmatter at all.\n",
    "token.md": note({ name: "token-note" }, `Set it:\n\nexport GITHUB_TOKEN=${TOKEN}\n`, { type: "reference" }),
    // A token as the name itself, and as a date: held by its line, and the value shown nowhere.
    "named.md": note({ name: TOKEN }, "Body.\n", { type: "project" }),
    "dated.md": note({ name: "dated" }, "Body.\n", { type: "project", modified: `"gh${BACKSLASH}u0070_${"x".repeat(5)}"` }),
    "odd-type.md": note({ name: "odd" }, "Body.\n", { type: TOKEN }),
    "broken.md": "---\nname: broken\ndescription: Deploy: use railway up\nmetadata:\n  type: project\n---\nBody.\n",
    // A file name shown in every list: one that looks like a token is withheld.
    [`${TOKEN}.md`]: note({ name: "named-file" }, "Body.\n", { type: "project" }),
    // The raw line names no token; YAML decodes it into one.
    "escaped.md": note({ name: `"gh${BACKSLASH}u0070_x"` }, "Body.\n", { type: "project" }),
    "key.md": note({ name: "deploy-key" }, `${PEM("BEGIN")}\nAAAA\n${PEM("END")}\n`, { type: "reference" }),
    "empty.md": note({ name: "empty" }, "\n\n", { type: "project" }),
    "title-200.md": note({ name: "t".repeat(200) }, "Body.\n", { type: "project" }),
    "title-201.md": note({ name: "t".repeat(201) }, "Body.\n", { type: "project" }),
  });
  const report = offerNotes(dir, readMemoryNotes(dir));
  const offered = (file: string) => report.offered.find((n) => n.file === file);
  const held = (file: string) => report.held.find((n) => n.file === file)?.why;

  it("offers project and reference notes, with a draft whose audience is the person's to choose", () => {
    expect(report.offered.map((n) => n.file)).toEqual(["dated.md", "older.md", "plan.md", "railway-skipped-deploy.md", "title-200.md"]);
    // A modified that isn't a date isn't shown.
    expect(offered("dated.md")!.modified).toBeNull();
    expect(offered("railway-skipped-deploy.md")).toEqual({
      file: "railway-skipped-deploy.md",
      name: "railway-skipped-deploy",
      type: "reference",
      modified: "2026-11-28T03:54:19.076Z",
      draft: {
        title: "Railway skipped deploy",
        description: "Railway skips a commit whose CI failed; deploy it by hand",
        body: RUNBOOK.trim(),
        reason: "Drafted from a Claude Code memory note, `railway-skipped-deploy.md` (last changed 2026-11-28), so its owners can review it and it reaches more than one machine.",
        acl: null,
      },
    });
    // A name with spaces is kept; the session the note came from is never copied.
    expect(offered("plan.md")!.draft.title).toBe("Q4 launch plan");
    expect(JSON.stringify(report)).not.toContain("2d8d7a3a");
  });

  it("skips notes about the person, and notes with no type", () => {
    expect(report.skipped).toEqual([
      { file: "broken.md", type: null, why: "its frontmatter doesn't parse as YAML" },
      { file: "feedback.md", type: "feedback" },
      { file: "odd-type.md", type: "other" },
      { file: "plain.md", type: null },
      { file: "user.md", type: "user" },
    ]);
  });

  it("holds back a note that looks like it holds a secret, by line or field, never showing it", () => {
    expect(held("token.md")).toBe("line 11 looks like a secret (a token, key or password); remove it from the note to offer it");
    expect(held("key.md")).toBe("line 9 looks like a secret (a token, key or password); remove it from the note to offer it");
    expect(held("escaped.md")).toBe("its name, as YAML reads it, looks like a secret; remove it from the note to offer it");
    expect(held("named.md")).toBe("line 2 looks like a secret (a token, key or password); remove it from the note to offer it");
    expect(held("(a file whose name looks like a secret)")).toBe("its file name looks like a secret; rename the file to offer it");
    // Held by file and reason only: no value from a note, decoded or raw, is in the report.
    expect(report.held.map((n) => Object.keys(n))).toEqual(report.held.map(() => ["file", "type", "why"]));
    const all = JSON.stringify(report);
    for (const value of [TOKEN, ["gh", "p_x"].join(""), ["gh", "p_xxxxx"].join("")]) expect(all).not.toContain(value);
  });

  it("holds back what draft_page would refuse, instead of offering it", () => {
    expect(held("empty.md")).toBe("it has no text after its frontmatter");
    expect(held("title-201.md")).toBe("its name doesn't make a title of one line of 1 to 200 characters");
    expect(offered("title-200.md")!.draft.title).toHaveLength(200);
  });
});

describe("a note's description", () => {
  const described = (yaml: string) => {
    const dir = memoryDir({ "n.md": `---\nname: n\ndescription: ${yaml}\nmetadata:\n  type: project\n---\nBody.\n` });
    return offerNotes(dir, readMemoryNotes(dir)).offered[0]!.draft.description;
  };

  it("becomes one line of at most 280 characters, cut at a word, or is left out", () => {
    expect(described('"a' + BACKSLASH + "nb" + BACKSLASH + 'tc"')).toBe("a b c");
    expect(described("|\n  first line\n  second line")).toBe("first line second line");
    const long = described(`"${"word ".repeat(80)}"`)!;
    expect(long.length).toBeLessThanOrEqual(280);
    expect(long).toMatch(/^(word ){55}word…$/);
    expect(described(`"${"x".repeat(300)}"`)).toBe(`${"x".repeat(279)}…`);
    expect(described('""')).toBeUndefined();
    expect(described('"' + BACKSLASH + 'x01"')).toBeUndefined();
    // The boundary: 280 is kept whole, 281 is cut.
    const words = (n: number) => `${"word ".repeat(Math.ceil(n / 5))}`.slice(0, n).replace(/ $/, "x");
    expect(described(`"${words(280)}"`)).toBe(words(280));
    // 281: the first 280 end in a space, so all 56 whole words stay.
    expect(described(`"${words(281)}"`)).toBe(`${words(279)}…`);
    // With no space, a character written as two units isn't split: 139 emoji are 278 units.
    const emoji = String.fromCodePoint(0x1f680);
    expect(described(`"${emoji.repeat(150)}"`)).toBe(`${emoji.repeat(139)}…`);
  });
});

describe("reading notes", () => {
  it("keeps the YAML parser's warnings, which quote the line, off stderr", () => {
    const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const text = `---\nname: !weird ${TOKEN}\nmetadata:\n  type: project\n---\nBody.\n`;
      // The control: read as pages are, the same text warns.
      splitFrontmatter(text);
      expect(warned).toHaveBeenCalledTimes(1);
      warned.mockClear();
      const dir = memoryDir({ "tagged.md": text });
      offerNotes(dir, readMemoryNotes(dir));
      expect(warned).not.toHaveBeenCalled();
    } finally {
      warned.mockRestore();
    }
  });
});

describe("where the notes are", () => {
  it("under the config directory, named for the repository's main checkout, from a worktree too", () => {
    const repo = join(fresh(), "my.repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
    git("worktree", "add", "-q", join(repo, ".claude", "worktrees", "wt"));
    const env = { CLAUDE_CONFIG_DIR: "/c" };
    const expected = join("/c", "projects", repo.replace(/[^A-Za-z0-9]/g, "-"), "memory");
    expect(memoryDirFor(repo, env)).toBe(expected);
    expect(memoryDirFor(join(repo, ".claude", "worktrees", "wt"), env)).toBe(expected);
    const plain = fresh();
    expect(memoryDirFor(plain, env)).toBe(join("/c", "projects", plain.replace(/[^A-Za-z0-9]/g, "-"), "memory"));
  });
});

describe("the hand-off to draft_page", () => {
  const acme = acmeOnGitHub();
  const gh = new FakeGitHub("acme/knowledge", "acme", { alice: { login: "alice", teams: ["platform"], push: true } }, acme.root);
  afterAll(acme.cleanup);
  afterEach(() => expect(gh.violations).toEqual([]));

  it("a suggested draft, with the type, team and audience the person chose, opens a draft PR as it stands", async () => {
    const dir = memoryDir({ "railway-skipped-deploy.md": note({ name: "railway-skipped-deploy", description: "Deploy a skipped commit by hand" }, RUNBOOK, { type: "reference" }) });
    const { draft } = offerNotes(dir, readMemoryNotes(dir)).offered[0]!;
    const service = new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient("alice", { fetch: gh.fetch })), () => NOW);
    const r = await service.draftPage({ title: draft.title, description: draft.description, body: draft.body, reason: draft.reason, type: "runbook", owner_team: "platform", acl: "internal" });
    const page = parsePage(r.path, gh.file(r.path, r.branch)!);
    expect(isPage(page) && page).toMatchObject({ title: "Railway skipped deploy", description: "Deploy a skipped commit by hand", status: "draft", owner_team: "platform", acl: "internal" });
    expect(isPage(page) && page.body).toContain("2. Deploy it by hand.");
  });
});
