import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError } from "../src/core/config.js";
import { type FetchLike, GitHubClient } from "../src/core/github.js";
import { formatDiagnostics, lintRepo, lintTeams, withDiagnostics } from "../src/core/lint.js";
import { loadRepo } from "../src/core/repo.js";
import { REQUIRED_FIELDS } from "../src/core/schema.js";
import { ACME, bestInTurns, DEFAULT_CONFIG, INDEX, makeRepo, NOW, page } from "./helpers.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

function lint(files: Record<string, string>, opts?: Parameters<typeof makeRepo>[1]) {
  const repo = makeRepo({ ...INDEX, ...files }, opts);
  cleanups.push(repo.cleanup);
  return lintRepo(repo, NOW);
}
const rules = (r: ReturnType<typeof lintRepo>, severity = "error") =>
  r.diagnostics.filter((d) => d.severity === severity).map((d) => d.rule);

describe("lint: the acme example", () => {
  it("is clean (0 errors), and the CLI exits 0", () => {
    const out = execFileSync("npx", ["tsx", "src/cli.ts", "--as-of", "2026-11-02", "lint", ACME], { encoding: "utf8" });
    expect(out).toMatch(/24 pages, 0 errors, 3 warnings/);
  });
});

describe("lint: R1 required fields", () => {
  it.each(REQUIRED_FIELDS.map((f) => [f]))("fails when `%s` is missing", (field) => {
    const r = lint({ "knowledge/x.md": page({ id: "x", [field]: null }) });
    expect(r.errors).toBeGreaterThan(0);
    expect(r.diagnostics.some((d) => d.rule === "frontmatter" && d.message.includes(`\`${field}\``))).toBe(true);
  });

  it.each([
    ["type", "wiki"],
    ["status", "published"],
    ["last_verified", "2026-02-30"],
    ["review_every", "quarterly"],
    ["owner_team", "@acme/platform"],
    ["id", "Has Spaces"],
  ])("fails on invalid `%s: %s`", (field, value) => {
    expect(rules(lint({ "knowledge/x.md": page({ id: "x", [field]: value }) }))).toContain("frontmatter");
  });

  it("fails when the frontmatter block is missing", () => {
    expect(rules(lint({ "knowledge/x.md": "# no frontmatter\n" }))).toContain("frontmatter");
  });

  it("accepts pages without the optional fields", () => {
    expect(lint({ "knowledge/x.md": page({ id: "x" }) }).errors).toBe(0);
  });

  it("warns, never fails, on unknown fields", () => {
    const r = lint({ "knowledge/x.md": page({ id: "x", colour: "blue" }) });
    expect(r.errors).toBe(0);
    expect(rules(r, "warning")).toContain("unknown-field");
  });

  it("doesn't warn on the keys the config lists as a site generator's (frontmatter.extra_fields)", () => {
    const files = { "knowledge/x.md": page({ id: "x", sidebar_position: 3, colour: "blue" }) };
    const warned = (config?: string) => lint(files, config ? { config } : undefined).diagnostics.filter((d) => d.rule === "unknown-field").map((d) => d.message);
    expect(warned()).toEqual(["unknown frontmatter field `sidebar_position`", "unknown frontmatter field `colour`"]);
    expect(warned(`${DEFAULT_CONFIG}frontmatter:\n  extra_fields: [sidebar_position]\n`)).toEqual(["unknown frontmatter field `colour`"]);
    // A typo in the key is a config error, not a silently empty list.
    expect(() => lint(files, { config: `${DEFAULT_CONFIG}frontmatter:\n  extra_field: [sidebar_position]\n` })).toThrow(/extra_field/);
  });
});

describe("lint: R2 ownership against CODEOWNERS", () => {
  it("fails when owner_team differs from the CODEOWNERS team", () => {
    const r = lint({ "knowledge/x.md": page({ id: "x", owner_team: "payments" }) });
    expect(r.diagnostics.find((d) => d.rule === "ownership")?.message).toMatch(/assigns @acme\/platform/);
  });

  it.each([
    ["/knowledge/ @alice\n", /individual owner/],
    ["/knowledge/ @acme/a @acme/b\n", /exactly one team/],
    ["/knowledge/ @other/platform\n", /not a team in org/],
    ["/knowledge/\n", /unowned/],
    ["/src/ @acme/platform\n", /no CODEOWNERS rule/],
  ])("fails for CODEOWNERS %j", (codeowners, message) => {
    const r = lint({ "knowledge/x.md": page({ id: "x" }) }, { codeowners });
    expect(r.diagnostics.find((d) => d.rule === "ownership" && d.path === "knowledge/x.md")?.message).toMatch(message);
  });

  it("fails when there is no CODEOWNERS file at all", () => {
    expect(rules(lint({}, { codeowners: null }))).toContain("codeowners-missing");
  });

  it("fails on CODEOWNERS syntax GitHub would silently ignore", () => {
    expect(rules(lint({}, { codeowners: "/knowledge/ @acme/platform\n!secret @acme/x\n" }))).toContain("codeowners-syntax");
  });
});

describe("lint: R3 links", () => {
  it("fails on a broken relative link", () => {
    const r = lint({ "knowledge/x.md": page({ id: "x" }, "See [gone](runbooks/missing.md).\n") });
    expect(r.diagnostics.find((d) => d.rule === "broken-link")?.message).toMatch(/runbooks\/missing\.md/);
  });

  it("fails on a link escaping the repo", () => {
    expect(rules(lint({ "knowledge/x.md": page({ id: "x" }, "[up](../../../etc/passwd)\n") }))).toContain("broken-link");
  });

  it("reads links as CommonMark does: none in code or HTML, and through the definitions links use (R8)", () => {
    const codeOnly = [
      "```",
      "[fenced](missing.md)",
      "```",
      "",
      "    [indented](missing.md)",
      "",
      "A span `[x](missing.md)` and one across",
      "lines `` [y](\nmissing.md) `` here, and <a title=\"[z](missing.md)\">html</a>.",
      "",
      "[unused]: missing.md",
    ].join("\n");
    expect(lint({ "knowledge/x.md": page({ id: "x" }, codeOnly) }).errors).toBe(0);
    expect(rules(lint({ "knowledge/x.md": page({ id: "x" }, "[used][d]\n\n[d]: missing.md\n") }))).toContain("broken-link");
    expect(rules(lint({ "knowledge/x.md": page({ id: "x" }, "[deep](a_(b_(c)).md)\n"), "knowledge/a_(b_(c)).md": page({ id: "deep" }) })).filter((r) => r === "broken-link")).toEqual([]);
  });

  it("fails on a link to a directory or an extensionless file under the knowledge root: it names no page (R8b)", () => {
    const dir = lint({ "knowledge/x.md": page({ id: "x" }, "[guides](guides) and [also](guides/)\n"), "knowledge/guides/a.md": page({ id: "a" }) });
    expect(dir.diagnostics.filter((d) => d.rule === "broken-link").map((d) => d.message)).toEqual([
      "link to `guides` names a directory, not a page; link a page in it (`guides/….md`), or give it a `README.md` or an `index.md` and link that",
      "link to `guides/` names a directory, not a page; link a page in it (`guides/….md`), or give it a `README.md` or an `index.md` and link that",
    ]);
    // One that has either is named, whatever its case and whether or not it's a valid page yet; its index.md first, as the web app opens it.
    const indexed = lint({
      "knowledge/x.md": page({ id: "x" }, "[a](a/) [b](./b) [up](.)\n"),
      "knowledge/a/ReadMe.md": "# No frontmatter\n",
      "knowledge/a/c/README.md": page({ id: "c" }),
      "knowledge/b/README.md": page({ id: "b" }),
      "knowledge/b/index.md": page({ id: "b-index" }),
    });
    expect(indexed.diagnostics.filter((d) => d.rule === "broken-link").map((d) => d.message)).toEqual([
      "link to `a/` names a directory, not a page; link its index (`a/ReadMe.md`)",
      "link to `./b` names a directory, not a page; link its index (`./b/index.md`)",
      "link to `.` names a directory, not a page; link its index (`./index.md`)",
    ]);
    const bare = lint({ "knowledge/x.md": page({ id: "x" }, "[notes](notes)\n"), "knowledge/notes": "plain text\n" });
    expect(bare.diagnostics.find((d) => d.rule === "broken-link")?.message).toBe("link to `notes` names a file with no extension, not a page; link a page (`.md`) or an attachment");
    // An attachment, and a directory outside the knowledge root, are fine as before.
    expect(lint({ "knowledge/x.md": page({ id: "x" }, "![d](d.png) [src](../src)\n"), "knowledge/d.png": "png", "src/a.ts": "x" }).errors).toBe(0);
  });

  it("looks a folder up once, however many links there are to one", { timeout: 120_000 }, () => {
    // The same pages with a link to a file with no extension, whose message asks for no other page.
    const linking = (to: string) => {
      const pages = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`knowledge/p${i}.md`, page({ id: `p${i}`, title: `P ${i}` }, `See [it](${to}).\n`)]));
      const repo = makeRepo({ ...INDEX, ...pages, "knowledge/guides/one.md": page({ id: "one", title: "One" }), "knowledge/notes": "n\n" });
      cleanups.push(repo.cleanup);
      expect(rules(lintRepo(repo, NOW)).filter((r) => r === "broken-link")).toHaveLength(2_000);
      return repo;
    };
    const repos = { folder: linking("guides/"), file: linking("notes") };
    const [folder, file] = bestInTurns((which: string) => lintRepo(repos[which as keyof typeof repos], NOW), ["folder", "file"]);
    expect(folder).toBeLessThan(Math.max(250, 3 * file));
  });

  it("fails on a link to a file whose name ends in a bare dot: it has no extension (R8b)", () => {
    const r = lint({ "knowledge/x.md": page({ id: "x" }, "[n](notes.)\n"), "knowledge/notes.": "plain text\n" });
    expect(r.diagnostics.find((d) => d.rule === "broken-link")?.message).toBe("link to `notes.` names a file with no extension, not a page; link a page (`.md`) or an attachment");
  });

  it("decodes a link's path once, as a browser does: %2520 names a file called %20", () => {
    const r = lint({ "knowledge/x.md": page({ id: "x" }, "[p](a%2520b.md)\n"), "knowledge/a%20b.md": page({ id: "ab" }) });
    expect(r.diagnostics.filter((d) => d.rule === "broken-link")).toEqual([]);
  });

  it("fails on a root-relative link that names a directory outside the knowledge root and, read from the root, a page too", () => {
    const r = lint({
      "knowledge/x.md": page({ id: "x" }, "[d](/docs) [t](/tools) [s](/src)\n"),
      "knowledge/docs.md": page({ id: "docs" }),
      "knowledge/tools/index.md": page({ id: "tools" }),
      "docs/notes.txt": "repo dir\n",
      "tools/run.sh": "repo dir\n",
      "src/main.ts": "repo dir, no page\n",
    });
    expect(r.diagnostics.filter((d) => d.rule === "broken-link").map((d) => d.message)).toEqual([
      // Without its `docs/`, `/docs` is the knowledge root's own index (a site under /docs/).
      "link to `/docs` names docs, outside the knowledge root, and on a docs site the page knowledge/docs.md or knowledge/index.md: link the one you mean, with its extension",
      "link to `/tools` names tools, outside the knowledge root, and on a docs site the page knowledge/tools/index.md: link the one you mean, with its extension",
    ]);
  });

  it("fails on such a route when its page is a number-prefixed category index or under a number-prefixed directory", () => {
    const r = lint({
      "knowledge/x.md": page({ id: "x" }, "[g](/guides) [o](/ops)\n"),
      // A category index by its name as written (a real Docusaurus build, 2026-11-13: not
      // `guides/01-index.md`, which it serves at `guides/index`).
      "knowledge/01-guides/01-guides.md": page({ id: "guides" }),
      "knowledge/02-ops/index.md": page({ id: "ops" }),
      "guides/notes.txt": "repo dir\n",
      "ops/run.sh": "repo dir\n",
    });
    expect(r.diagnostics.filter((d) => d.rule === "broken-link").map((d) => d.message)).toEqual([
      "link to `/guides` names guides, outside the knowledge root, and on a docs site the page knowledge/01-guides/01-guides.md: link the one you mean, with its extension",
      "link to `/ops` names ops, outside the knowledge root, and on a docs site the page knowledge/02-ops/index.md: link the one you mean, with its extension",
    ]);
  });

  it("fails on such a route when a page answers to it by its slug or id", () => {
    const r = lint({
      "knowledge/x.md": page({ id: "x" }, "[key ceremony](/vault) [guide](/handbook)\n"),
      "knowledge/sec/hsm.md": page({ id: "hsm", acl: "security", slug: "/vault" }),
      "knowledge/install.md": page({ id: "handbook" }),
      "vault/notes.txt": "repo dir\n",
      "handbook/notes.txt": "repo dir\n",
    });
    expect(r.diagnostics.filter((d) => d.rule === "broken-link").map((d) => d.message)).toEqual([
      "link to `/vault` names vault, outside the knowledge root, and on a docs site the page knowledge/sec/hsm.md: link the one you mean, with its extension",
      "link to `/handbook` names handbook, outside the knowledge root, and on a docs site the page knowledge/install.md: link the one you mean, with its extension",
    ]);
  });

  it("reads a root-relative attachment from the static directories the config lists, as a docs site serves them", () => {
    const files = {
      "knowledge/x.md": page({ id: "x" }, "![shot](/img/shot.png) [gone](/img/gone.png) [page](/guide.md)\n"),
      "website/static/img/shot.png": "png",
      "website/static/guide.md": "a page outside the knowledge root\n",
    };
    const broken = (config?: string) =>
      lint(files, config ? { config } : undefined).diagnostics.filter((d) => d.rule === "broken-link").map((d) => d.message);
    expect(broken()).toEqual([
      "link to `/img/shot.png` does not resolve (img/shot.png)",
      "link to `/img/gone.png` does not resolve (img/gone.png)",
      "link to `/guide.md` does not resolve (guide.md)",
    ]);
    // Listed, the image resolves there; a missing file, and a page, still don't.
    expect(broken(`${DEFAULT_CONFIG}static_dirs: [website/static/]\n`)).toEqual([
      "link to `/img/gone.png` does not resolve (img/gone.png)",
      "link to `/guide.md` does not resolve (guide.md)",
    ]);
    expect(() => lint(files, { config: `${DEFAULT_CONFIG}static_dirs: [../static]\n` })).toThrow(/static_dirs\.0: .*a directory in the repo, named relative to it/);
    // A path that climbs out of the static directory names nothing the site serves, written
    // plainly or percent-encoded; nor does a link inside it that leads out.
    const escape: Record<string, string> = { "knowledge/x.md": page({ id: "x" }, "[a](/../../package.json) [b](/%2e%2e/%2e%2e/package.json) [c](/out.txt)\n"), "package.json": "{}", "website/static/.keep": "" };
    const outside = mkdtempSync(join(tmpdir(), "docsworth-outside-"));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, "out.txt"), "outside");
    const repo = makeRepo({ ...INDEX, ...escape }, { config: `${DEFAULT_CONFIG}static_dirs: [website/static]\n` });
    cleanups.push(repo.cleanup);
    symlinkSync(join(outside, "out.txt"), join(repo.root, "website/static/out.txt"));
    // And a static directory that is itself a link out of the repo serves nothing.
    writeFileSync(join(outside, "secret.txt"), "outside");
    symlinkSync(outside, join(repo.root, "linked-static"));
    writeFileSync(join(repo.root, ".knowledge/config.yaml"), `${DEFAULT_CONFIG}static_dirs: [website/static, linked-static]\n`);
    // A path that leaves the static directory and comes back in names a file the site doesn't
    // serve there: a browser makes /../website/static/x.png /website/static/x.png.
    writeFileSync(join(repo.root, "website/static/back.png"), "png");
    writeFileSync(join(repo.root, "knowledge/x.md"), page({ id: "x" }, "[a](/../../package.json) [b](/%2e%2e/%2e%2e/package.json) [c](/out.txt) [d](/secret.txt) [e](/../static/back.png) [f](/%2e%2e/static/back.png)\n"));
    const r = lintRepo(loadRepo(repo.root), NOW);
    expect(r.diagnostics.filter((d) => d.rule === "broken-link").map((d) => d.message.slice(0, 40))).toEqual([
      "link to `/../../package.json` does not r",
      "link to `/../../package.json` does not r",
      "link to `/out.txt` does not resolve (out",
      "link to `/secret.txt` does not resolve (",
      "link to `/../static/back.png` does not r",
      "link to `/../static/back.png` does not r",
    ]);
  });

  it("fails on a link to a directory whose name ends in .md (R8b)", () => {
    const r = lint({ "knowledge/x.md": page({ id: "x" }, "[g](guide.md)\n"), "knowledge/guide.md/a.md": page({ id: "a" }) });
    expect(r.diagnostics.filter((d) => d.rule === "broken-link").map((d) => d.message)).toEqual([
      "link to `guide.md` names a directory, not a page; link a page in it (`guide.md/….md`), or give it a `README.md` or an `index.md` and link that",
    ]);
  });

  it("escapes line and paragraph separators, and escapes in --json too", () => {
    const r = lint({ "knowledge/x.md": page({ id: "x" }, "[a](%E2%80%A8gone.md) [b](%E2%80%A9gone.md)" + "\n") });
    const out = formatDiagnostics(r);
    expect(out).toContain("link to `\\u2028gone.md` does not resolve");
    expect(out).toContain("link to `\\u2029gone.md` does not resolve");
    const repo = makeRepo({ ...INDEX, "knowledge/x.md": page({ id: "x" }, "[c](%E2%80%AEgone.md)" + "\n") });
    cleanups.push(repo.cleanup);
    const json = spawnSync("npx", ["tsx", "src/cli.ts", "--as-of", "2026-11-02", "lint", repo.root, "--json"], { encoding: "utf8" }).stdout;
    expect([...json].some((c) => c.codePointAt(0) === 0x202e)).toBe(false);
    expect(JSON.parse(json).diagnostics.some((d: { message: string }) => [...d.message].some((c) => c.codePointAt(0) === 0x202e))).toBe(true);
  });

  it("prints no control or bidirectional character a page holds: its report escapes them", () => {
    const r = lint({ "knowledge/x.md": page({ id: "x" }, "[a](%1B%5B2Jgone.md) [b](%E2%80%AEgone.md) [c](%E2%80%8Fgone.md)\n") });
    const out = formatDiagnostics(r);
    expect(out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    expect(out).toContain("link to `\\u200fgone.md` does not resolve");
    expect(out).toContain("link to `\\x1b[2Jgone.md` does not resolve");
    expect(out).toContain("link to `\\u202egone.md` does not resolve");
  });

  it("accepts working links, anchors and external URLs", () => {
    const r = lint({
      "knowledge/x.md": page({ id: "x" }, "[y](y.md#part) [web](https://example.com) [top](#top)\n"),
      "knowledge/y.md": page({ id: "y" }),
    });
    expect(r.errors).toBe(0);
  });
});

describe("lint: R4 duplicate ids and structure", () => {
  it("fails on duplicate ids, including on otherwise-invalid pages", () => {
    const r = lint({
      "knowledge/a.md": page({ id: "same" }),
      "knowledge/b.md": page({ id: "same", status: "bogus" }),
    });
    expect(rules(r)).toContain("duplicate-id");
  });

  it("fails when the root index.md is missing", () => {
    const repo = makeRepo({ "knowledge/x.md": page({ id: "x" }) });
    cleanups.push(repo.cleanup);
    expect(rules(lintRepo(repo, NOW))).toContain("index-missing");
  });

  it("takes a README.md there as the root map, valid or not, and none from a folder below", () => {
    const at = (files: Record<string, string>) => {
      const repo = makeRepo({ "knowledge/x.md": page({ id: "x" }), ...files });
      cleanups.push(repo.cleanup);
      return lintRepo(repo, NOW).diagnostics.filter((d) => d.severity === "error").map((d) => [d.path, d.rule]);
    };
    expect(at({ "knowledge/README.md": page({ id: "index" }) })).toEqual([]);
    expect(at({ "knowledge/readme.md": page({ id: "index" }) })).toEqual([]);
    expect(at({ "knowledge/README.md": "# Not a page yet\n" })).toEqual([["knowledge/README.md", "frontmatter"]]);
    expect(at({ "knowledge/ops/README.md": page({ id: "ops" }), "README.md": "# The repo's\n" })).toEqual([["knowledge/index.md", "index-missing"]]);
  });

  it("skips directories inside the knowledge root whose names start with a dot, as the format spec says", () => {
    const repo = makeRepo({
      ...INDEX,
      "knowledge/x.md": page({ id: "x" }),
      "knowledge/.dotted.md": page({ id: "dotted" }), // a dot-file is a page like any other
      "knowledge/.obsidian/workspace.md": "editor state, no frontmatter\n",
      "knowledge/.drafts/later.md": page({ id: "later" }),
      "knowledge/guides/.cache/deep.md": page({ id: "deep" }), // at any depth
    });
    cleanups.push(repo.cleanup);
    expect(repo.pages.map((p) => p.id).sort()).toEqual(["dotted", "index", "x"]);
    expect(repo.invalid).toEqual([]);
    const r = lintRepo(repo, NOW);
    expect(r.errors).toBe(0);
    expect(r.pages).toBe(3);
  });

  it.each([["knowledge/"], ["./knowledge"], ["knowledge//"]])("reads knowledge_root %j as `knowledge`: its index, its directories", (root) => {
    const r = lint({ "knowledge/runbooks/x.md": page({ id: "x", type: "guide" }) }, { config: `format: 1\nknowledge_root: ${root}\ngithub:\n  org: acme\n` });
    expect(r.errors).toBe(0);
    expect(r.diagnostics.map((d) => `${d.rule} ${d.path}`)).toContain("type-dir knowledge/runbooks/x.md");
  });

  it.each([["."], ["./"], [""], ["a/.."], ["/"], ["//"], ["/."], ["/knowledge"], [".."], ["../x"], ["C:/kb"], [".\\"], ["kb\\docs"]])(
    "refuses knowledge_root %j: it's the repo itself, above it, or not named relative to it",
    (root) => {
      expect(() => lint({}, { config: `format: 1\nknowledge_root: ${JSON.stringify(root)}\ngithub:\n  org: acme\n` })).toThrow(
        "invalid .knowledge/config.yaml: knowledge_root: the knowledge root is a directory in the repo, named relative to it: not the repo itself (.), not above it (..), not absolute; such as `knowledge`",
      );
    },
  );
  it.each([[".git"], ["docs/.git/x"], [".GIT"], [".knowledge"], [".knowledge/mirror"]])("refuses knowledge_root %j: git's own directory, or Docsworth's", (root) => {
    expect(() => lint({}, { config: `format: 1\nknowledge_root: ${JSON.stringify(root)}\ngithub:\n  org: acme\n` })).toThrow(
      "invalid .knowledge/config.yaml: knowledge_root: the knowledge root can't be in git's own directory (.git) or Docsworth's (.knowledge)",
    );
  });

  it.each([
    ["format: [\n", "Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1"],
    ["format: 1\nformat: 1\n", "Map keys must be unique at line 2, column 1"],
    ["\tformat: 1\n", "Tabs are not allowed as indentation at line 1, column 1"],
  ])("says where a config that isn't valid YAML goes wrong, as any invalid config, not as a crash: %j", (config, why) => {
    const message = `invalid .knowledge/config.yaml: isn't valid YAML: ${why}`;
    expect(() => lint({}, { config })).toThrow(message);
    expect(() => lint({}, { config })).toThrow(ConfigError);
    const root = mkdtempSync(join(tmpdir(), "docsworth-yaml-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, ".knowledge"));
    writeFileSync(join(root, ".knowledge", "config.yaml"), config);
    const r = spawnSync("npx", ["tsx", "src/cli.ts", "lint", root], { encoding: "utf8" });
    expect({ code: r.status, out: r.stdout, err: r.stderr }).toEqual({ code: 2, out: "", err: `docsworth: ${message}\n` });
  });

  it("reads a knowledge root whose own name starts with a dot", () => {
    const repo = makeRepo(
      { ".kb/index.md": page({ id: "index", title: "Index" }), ".kb/x.md": page({ id: "x" }) },
      { config: "format: 1\nknowledge_root: .kb\ngithub:\n  org: acme\n", codeowners: "/.kb/ @acme/platform\n" },
    );
    cleanups.push(repo.cleanup);
    expect(repo.pages.map((p) => p.id).sort()).toEqual(["index", "x"]);
    expect(lintRepo(repo, NOW).errors).toBe(0);
  });

  it("only warns about overdue canonical pages", () => {
    const r = lint({ "knowledge/x.md": page({ id: "x", last_verified: "2025-01-01" }) });
    expect(r.errors).toBe(0);
    expect(rules(r, "warning")).toContain("overdue");
  });
});

describe("lint: session_pages", () => {
  const codeowners = "/knowledge/ @acme/platform\n/knowledge/mobile/ @acme/mobile\n/knowledge/secret/ @acme/nightjar\n";
  const files = {
    "knowledge/glossary.md": page({ id: "glossary", title: "Glossary" }),
    "knowledge/runbooks/rollback.md": page({ id: "rollback", title: "Roll back", type: "runbook" }),
    "knowledge/runbooks/old.md": page({ id: "old", title: "Old", type: "runbook", last_verified: "2025-01-01" }),
    "knowledge/mobile/release.md": page({ id: "release", title: "Release", type: "runbook", status: "draft", owner_team: "mobile" }),
    "knowledge/retired.md": page({ id: "retired", title: "Retired", status: "deprecated" }),
    "knowledge/secret/breach.md": page({ id: "breach", title: "Breach", owner_team: "nightjar", acl: "nightjar" }),
  };
  const config = (list: string) => `${DEFAULT_CONFIG}session_pages: ${list}\n`;
  const warned = (ids: string[]) => lint(files, { codeowners, config: config(`[${ids.join(", ")}]`) }).diagnostics.filter((d) => d.rule === "session-pages");
  const warning = (message: string) => ({ severity: "warning", path: ".knowledge/config.yaml", rule: "session-pages", message });

  it("says nothing of a listed page the session pointer names", () => {
    expect(warned(["rollback", "index", "glossary"])).toEqual([]);
  });

  it("warns once for each listed page the session pointer leaves out, and says why", () => {
    expect(warned(["nope", "breach", "release", "retired", "old", "rollback"])).toEqual([
      warning("session_pages lists `nope`, which the session pointer leaves out: no page has that id"),
      warning("session_pages lists `breach`, which the session pointer leaves out: only team `nightjar` may read it (its acl)"),
      warning("session_pages lists `release`, which the session pointer leaves out: it's a draft"),
      warning("session_pages lists `retired`, which the session pointer leaves out: it's deprecated"),
      warning("session_pages lists `old`, which the session pointer leaves out: it isn't citable now (past review date (due 2025-04-01), owned by platform)"),
    ]);
  });

  it.each([
    ["an id that isn't one", "[Roll Back]", "session_pages.0: lowercase letters, digits and dashes"],
    ["an id over 64 characters", `[${"a".repeat(65)}]`, "session_pages.0: at most 64 characters"],
    ["more than 50 pages", `[${Array.from({ length: 51 }, (_, i) => `p${i}`).join(", ")}]`, "session_pages: at most 50 pages"],
    ["a page listed twice", "[rollback, index, rollback]", "session_pages.2: `rollback` is listed twice"],
  ])("refuses a config with %s, naming session_pages", (_, list, why) => {
    expect(() => lint(files, { codeowners, config: config(list) })).toThrow(ConfigError);
    expect(() => lint(files, { codeowners, config: config(list) })).toThrow(`invalid .knowledge/config.yaml: ${why}`);
  });

  it("takes a 64-character id and 50 pages", () => {
    const many = [`${"a".repeat(64)}`, ...Array.from({ length: 49 }, (_, i) => `p${i}`)];
    expect(warned(many)).toHaveLength(50);
  });
});

// GitHub mode: GitHub assigns no code owner from a team that doesn't exist, isn't visible, or
// can't write to the repo (dogfood finding 11, 2026-11-24). Answers as GitHub gave them on
// 2026-11-26: an org member lists the org's visible teams (a non-member gets 403), and a
// team with no access to the repo is a 404 on the team's repo permission.
describe("lint: CODEOWNERS teams on GitHub (finding 11)", () => {
  const GITHUB_MODE = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/kb\n";
  // As people write them: GitHub reads an org and a team in any case.
  const CODEOWNERS = "/knowledge/ @Acme/Platform\n/knowledge/runbooks/ @acme/sre\n/knowledge/ops/ @acme/ops\n/knowledge/hidden/ @acme/hush\n/knowledge/vendor/ @other/team\n";
  type Route = { status: number; body: unknown };
  const github = (routes: Record<string, Route>) => {
    const asked: string[] = [];
    const fetch: FetchLike = async (url) => {
      const path = new URL(url).pathname;
      asked.push(path);
      const r = routes[path] ?? { status: 404, body: { message: "Not Found" } };
      return new Response(JSON.stringify(r.body), { status: r.status });
    };
    return { asked, client: new GitHubClient("t0k", { fetch, sleep: async () => {} }) };
  };
  const ok = (body: unknown): Route => ({ status: 200, body });
  const canPush = (push: boolean) => ok({ permissions: { pull: true, push } });
  const visible = ok([{ slug: "Platform", privacy: "closed" }, { slug: "sre", privacy: "closed" }, { slug: "ops", privacy: "closed" }, { slug: "hush", privacy: "secret" }]);
  // A page under each rule's path: lint asks about the teams that own pages.
  const PAGES = Object.fromEntries(["runbooks/r", "ops/o", "hidden/h", "vendor/v", "a/x", "b/y"].map((p) => [`knowledge/${p}.md`, page({ id: p.replace("/", "-") })]));
  const repoWith = (codeowners = CODEOWNERS, config = GITHUB_MODE) => {
    const repo = makeRepo({ ...INDEX, ...PAGES }, { config, codeowners });
    cleanups.push(repo.cleanup);
    return repo;
  };

  it("errs on each team GitHub would ignore, by its CODEOWNERS line, and on nothing else", async () => {
    const { asked, client } = github({
      "/orgs/acme/teams": visible,
      "/repos/acme/kb": ok({ full_name: "acme/kb" }),
      "/orgs/acme/teams/platform/repos/acme/kb": canPush(true),
      "/orgs/acme/teams/sre/repos/acme/kb": canPush(false),
      // ops: no access, a 404
    });
    const found = await lintTeams(repoWith(), client);
    expect(found).toEqual([
      { severity: "error", path: "CODEOWNERS", rule: "team-no-write", message: "line 2: @acme/sre can read acme/kb but not write to it, so GitHub assigns no code owner from it; give it write access" },
      { severity: "error", path: "CODEOWNERS", rule: "team-no-write", message: "line 3: @acme/ops has no access to acme/kb, so GitHub assigns no code owner from it; give it write access" },
      { severity: "error", path: "CODEOWNERS", rule: "team-secret", message: "line 4: @acme/hush is a secret team, and GitHub assigns code owners only from visible ones; make it visible" },
    ]);
    // Another org's team is lint's own business (foreign org), not GitHub's here.
    expect(asked.filter((p) => p.includes("/other/"))).toEqual([]);
  });

  it("errs on a team that isn't in the org, once per team, at its first line", async () => {
    const { client } = github({ "/orgs/acme/teams": ok([{ slug: "platform", privacy: "closed" }]), "/repos/acme/kb": ok({}), "/orgs/acme/teams/platform/repos/acme/kb": canPush(true) });
    const found = await lintTeams(repoWith("/knowledge/ @acme/platform\n/knowledge/a/ @acme/plaform\n/knowledge/b/ @acme/plaform\n"), client);
    expect(found).toEqual([
      { severity: "error", path: "CODEOWNERS", rule: "team-missing", message: "line 2: @acme/plaform isn't a team in acme that GitHub shows (no such team, or a secret one), so GitHub assigns no code owner from it; create it, fix the name, or make it visible" },
    ]);
  });

  it("asks only about the teams whose rules own a page, as GitHub applies them (last match wins)", async () => {
    // A code repo with its docs as the knowledge root: the code's teams are another team's business.
    const { asked, client } = github({ "/orgs/acme/teams": ok([{ slug: "platform", privacy: "closed" }]), "/repos/acme/kb": ok({}), "/orgs/acme/teams/platform/repos/acme/kb": canPush(true) });
    const codeowners = "/knowledge/ @acme/shadowed\n/knowledge/ @acme/platform\n/src/ @acme/payments\n/knowledge/nothing-here/ @acme/ghost\n";
    expect(await lintTeams(repoWith(codeowners), client)).toEqual([]);
    expect(asked.filter((p) => /shadowed|payments|ghost/.test(p))).toEqual([]);
  });

  it("warns, rather than failing every team, when GitHub lists no teams at all", async () => {
    const { client } = github({ "/orgs/acme/teams": ok([]), "/repos/acme/kb": ok({}) });
    expect(await lintTeams(repoWith(), client)).toEqual([
      { severity: "warning", path: "CODEOWNERS", rule: "teams-unchecked", message: "couldn't ask GitHub about the CODEOWNERS teams (GitHub listed no teams in acme: a token that can't see them, or an org with none); `lint --offline` skips this" },
    ]);
  });

  it("errs once, on the config, when the org is a user account or no account (finding 10, set by hand)", async () => {
    const user = github({ "/orgs/acme/teams": { status: 404, body: { message: "Not Found" } }, "/users/acme": ok({ login: "acme", type: "User" }) });
    expect(await lintTeams(repoWith(), user.client)).toEqual([
      { severity: "error", path: ".knowledge/config.yaml", rule: "github-org", message: "github.org acme is a GitHub user account, which has no teams, so GitHub assigns no CODEOWNERS team of it; use local mode (no github.repo), or a repo an organization owns" },
    ]);
    const none = github({});
    expect((await lintTeams(repoWith(), none.client))[0]).toMatchObject({ rule: "github-org", message: expect.stringMatching(/^GitHub has no account named acme, /) });
  });

  it("warns once, and passes, when GitHub can't be asked", async () => {
    const unchecked = (why: string) => [{ severity: "warning", path: "CODEOWNERS", rule: "teams-unchecked", message: `couldn't ask GitHub about the CODEOWNERS teams (${why}); \`lint --offline\` skips this` }];
    expect(await lintTeams(repoWith(), null)).toEqual(unchecked("no GitHub token: set GITHUB_TOKEN or GH_TOKEN, or run `gh auth login`"));
    // Not a member, or a token without read:org: 403 on the list, and the org is an org.
    const outsider = github({ "/orgs/acme/teams": { status: 403, body: { message: "Must be an organization member" } }, "/users/acme": ok({ type: "Organization" }) });
    expect(await lintTeams(repoWith(), outsider.client)).toEqual(unchecked("GitHub said 403 listing acme's teams: Must be an organization member; a token of a member of acme with read:org can"));
    // A repo the token can't see makes every team's 404 meaningless.
    const noRepo = github({ "/orgs/acme/teams": visible });
    expect(await lintTeams(repoWith(), noRepo.client)).toEqual(unchecked("no access to acme/kb with this token: GitHub said 404"));
    const down: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await lintTeams(repoWith(), new GitHubClient("t0k", { fetch: down, sleep: async () => {} }))).toEqual(unchecked("GitHub GET /orgs/acme/teams?per_page=100 → no answer: network error (fetch failed)"));
  });

  it("asks nothing in local mode, or when CODEOWNERS names no team of the org", async () => {
    const { asked, client } = github({});
    expect(await lintTeams(repoWith(CODEOWNERS, DEFAULT_CONFIG), client)).toEqual([]);
    expect(await lintTeams(repoWith("/knowledge/ @other/team\n"), client)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("adds what GitHub found to a lint result, counted", () => {
    const base = lintRepo(repoWith(), NOW);
    const merged = withDiagnostics(base, [{ severity: "error", path: "CODEOWNERS", rule: "team-missing", message: "m" }, { severity: "warning", path: "CODEOWNERS", rule: "teams-unchecked", message: "w" }]);
    expect(merged).toMatchObject({ errors: base.errors + 1, warnings: base.warnings + 1, pages: base.pages });
    expect(merged.diagnostics.slice(-2).map((d) => d.rule)).toEqual(["team-missing", "teams-unchecked"]);
  });

  it("is what the real lint command asks in GitHub mode, and --offline skips it", async () => {
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(req.url!);
      res.setHeader("content-type", "application/json");
      if (req.url!.startsWith("/orgs/acme/teams?")) return res.end(JSON.stringify([{ slug: "platform", privacy: "closed" }]));
      if (req.url === "/repos/acme/kb") return res.end(JSON.stringify({ full_name: "acme/kb" }));
      res.statusCode = 404;
      res.end(JSON.stringify({ message: "Not Found" }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const repo = repoWith("/knowledge/ @acme/platform\n");
      const env = { ...process.env, GITHUB_TOKEN: "test-token", DOCSWORTH_GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
      const run = (...args: string[]) =>
        new Promise<{ status: number | null; stdout: string }>((done) => {
          const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "lint", repo.root, ...args], { env, stdio: ["ignore", "pipe", "ignore"] });
          let stdout = "";
          child.stdout.on("data", (d) => (stdout += d));
          child.on("close", (status) => done({ status, stdout }));
        });
      const online = await run();
      expect(online.status).toBe(1);
      expect(online.stdout).toContain("CODEOWNERS: error [team-no-write] line 1: @acme/platform has no access to acme/kb");
      expect(asked).toEqual(["/orgs/acme/teams?per_page=100", "/repos/acme/kb", "/orgs/acme/teams/platform/repos/acme/kb"]);
      const offline = await run("--offline");
      expect(offline).toMatchObject({ status: 0 });
      expect(offline.stdout).not.toContain("team-");
      expect(asked).toHaveLength(3);
    } finally {
      server.close();
    }
  });

  it("sends no token to an API only the config names: lint runs on branches under review", async () => {
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(`${req.url} ${req.headers.authorization ?? ""}`);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify([]));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      // A pull request can point the config's api_url anywhere https (or loopback, here).
      const repo = repoWith("/knowledge/ @acme/platform\n", `${GITHUB_MODE}  api_url: ${api}\n`);
      const run = (env: NodeJS.ProcessEnv) =>
        new Promise<{ status: number | null; stdout: string }>((done) => {
          const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "lint", repo.root], { env: { ...process.env, GITHUB_TOKEN: "test-token", ...env }, stdio: ["ignore", "pipe", "ignore"] });
          let stdout = "";
          child.stdout.on("data", (d) => (stdout += d));
          child.on("close", (status) => done({ status, stdout }));
        });
      const r = await run({ DOCSWORTH_GITHUB_API_URL: "" });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(
        `CODEOWNERS: warning [teams-unchecked] couldn't ask GitHub about the CODEOWNERS teams (the config's github.api_url, ${api}, isn't github.com's API, and lint sends a token only there or to DOCSWORTH_GITHUB_API_URL: set DOCSWORTH_GITHUB_API_URL to the config's github.api_url to check the teams there); \`lint --offline\` skips this`,
      );
      expect(asked).toEqual([]);
      // Named by the environment, the same API is asked.
      await run({ DOCSWORTH_GITHUB_API_URL: api });
      expect(asked[0]).toBe("/orgs/acme/teams?per_page=100 Bearer test-token");
    } finally {
      server.close();
    }
  });
});
