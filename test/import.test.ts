import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ImportError, importNotion } from "../src/core/import.js";
import { pageStatus } from "../src/core/gate.js";
import { lintRepo } from "../src/core/lint.js";
import { loadRepo } from "../src/core/repo.js";
import { DEFAULT_CONFIG, INDEX, NOW } from "./helpers.js";
import { png, pngChunk } from "./image-fixtures.js";
import { repoFixtures } from "./repo-fixture.js";

// `docsworth import`: a Notion export on disk, into a repo on disk.

const { tempDir, writeAll, fixture, snapshot } = repoFixtures();

const A = "1a2b3c4d5e6f47089a0b1c2d3e4f5061";
const B = "2a2b3c4d5e6f47089a0b1c2d3e4f5062";
const C = "3a2b3c4d5e6f47089a0b1c2d3e4f5063";
/** An id YAML would read as a number, unquoted. */
const NUMERIC = "12345678901234567890123456789012";

const EXPORT: Record<string, string> = {
  [`Eng Wiki ${A}.md`]: `# Eng Wiki\n\n[Runbooks](Eng%20Wiki/Runbooks%20${B}.csv)\n\n![Map](Eng%20Wiki/map.png)\n`,
  [`Eng Wiki/Runbooks ${B}.csv`]: "\ufeffName,Status,Tags\nRollback,Live,ops\n",
  [`Eng Wiki/Runbooks/Rollback ${NUMERIC}.md`]: `# Rollback\n\nStatus: Live\nTags: ops\n\n<aside>\n💡 See [the wiki](../../Eng%20Wiki%20${A}.md).\n\n</aside>\n`,
};
const exported = (files: Record<string, string> = EXPORT) => {
  const dir = tempDir();
  writeAll(dir, files);
  if (files === EXPORT) writeAll(dir, { "Eng Wiki/map.png": png() as unknown as string });
  return dir;
};
const run = (from: string, root: string, opts: Partial<Parameters<typeof importNotion>[2]> = {}) => importNotion(from, root, { now: NOW, ...opts });

describe("docsworth import", () => {
  it("makes a database a collection: its rows' values on their pages, declared in the config, linting clean", () => {
    const config = `# Ours\n${DEFAULT_CONFIG}`;
    const { root, read } = fixture(INDEX, { config });
    const r = run(exported(), root);
    expect(r).toMatchObject({ flat: [], hints: [], linksLeft: [], tables: [{ path: "knowledge/notion/eng-wiki/runbooks", fields: [{ name: "status", type: "select", options: ["Live"] }, { name: "tags", type: "list" }] }] });
    expect(read(".knowledge/config.yaml")).toBe(
      `${config}collections:\n  - folder: notion/eng-wiki/runbooks\n    fields:\n      status:\n        type: select\n        options:\n          - Live\n      tags:\n        type: list\nfrontmatter:\n  extra_fields:\n    - notion_id\n`,
    );
    expect(read("knowledge/notion/eng-wiki/runbooks/rollback.md")).toBe(
      `---\ntitle: Rollback\nid: rollback\ntype: runbook\nstatus: draft\nowner_team: platform\nlast_verified: 2026-11-02\nreview_every: 90d\napplies_to:\n  - ops\nnotion_id: "${NUMERIC}"\nfields:\n  status: Live\n  tags: [ops]\n---\n# Rollback\n\n> \u{1F4A1} See [the wiki](../../eng-wiki.md).\n`,
    );
    expect(read("knowledge/notion/eng-wiki/runbooks/index.md")).toContain("\nid: runbooks\n");
    expect(read("knowledge/notion/eng-wiki.md")).toContain("[Runbooks](eng-wiki/runbooks/index.md)");
    const repo = loadRepo(root);
    expect(lintRepo(repo, NOW).diagnostics.filter((d) => d.path.includes("notion") || d.severity === "error" || d.path.includes("config"))).toEqual([]);
    expect(repo.config.collections.map((c) => c.folder)).toEqual(["notion/eng-wiki/runbooks"]);
  });

  it("adds to the collections a config has, and a second run to neither", () => {
    const { root, read } = fixture(INDEX, { config: `${DEFAULT_CONFIG}collections:\n  # by hand\n  - folder: incidents\n    fields:\n      severity: { type: text }\n` });
    run(exported(), root);
    expect(read(".knowledge/config.yaml")).toContain("  # by hand\n  - folder: incidents\n    fields:\n      severity: { type: text }\n  - folder: notion/eng-wiki/runbooks\n");
    const after = snapshot(root);
    expect(run(exported(), root)).toMatchObject({ imported: [], tables: [], flat: [] });
    expect(snapshot(root)).toEqual(after);
  });

  it("adds to a config by what its own reading says: an option written as a number is its text", () => {
    const { root } = fixture(INDEX, { config: `${DEFAULT_CONFIG}collections:\n  - folder: services\n    fields:\n      tier:\n        type: select\n        options:\n          - 1\n          - 2\n` });
    expect(run(exported(), root)).toMatchObject({ hints: [], tables: [{ path: "knowledge/notion/eng-wiki/runbooks" }] });
    expect(loadRepo(root).config.collections.map((c) => c.folder)).toEqual(["services", "notion/eng-wiki/runbooks"]);
  });

  it("refuses --into in another case than the folder has, where the disk takes the two for one", () => {
    const { root } = fixture({ ...INDEX, "knowledge/notion/a.md": INDEX["knowledge/index.md"]!.replace("id: index", "id: a") });
    // A dry run: on a disk that tells them apart, pages imported here would be known to the next import, which would add none.
    const into = () => run(exported(), root, { into: "Notion", dryRun: true });
    if (existsSync(join(root, "knowledge/NOTION"))) expect(into).toThrow(new ImportError("--into `Notion` is `notion` on this disk: write it so, or the config's collections would name a folder that isn't there"));
    else expect(into().tables.map((t) => t.path)).toEqual(["knowledge/Notion/eng-wiki/runbooks"]);
    // One that's new in it, too.
    const nested = () => run(exported(), root, { into: "Notion/team" });
    if (existsSync(join(root, "knowledge/NOTION"))) expect(nested).toThrow("--into `Notion/team` is `notion/team` on this disk: write it so");
    else expect(nested().imported.map((p) => p.path)).toEqual(["eng-wiki", "eng-wiki/runbooks/index", "eng-wiki/runbooks/rollback"].map((p) => `knowledge/Notion/team/${p}.md`));
    expect(run(exported({ [`Ops ${C}.md`]: "# Ops\n" }), root, { into: "notion/team" }).imported.map((p) => p.path)).toEqual(["knowledge/notion/team/ops.md"]);
  });

  it("makes no more collections than a config can have", () => {
    const many = Array.from({ length: 50 }, (_, i) => `  - { folder: f${i}, fields: { a: { type: text } } }\n`).join("");
    const { root } = fixture(INDEX, { config: `${DEFAULT_CONFIG}collections:\n${many}` });
    expect(run(exported(), root)).toMatchObject({ tables: [], hints: [], flat: [{ path: "knowledge/notion/eng-wiki/runbooks.md", why: "the config has as many collections as it can" }] });
  });

  it("keeps each table on its page where the config can't take a collection, and says so", () => {
    // Fields in a collection nobody declared would show nowhere. A flow mapping can't be added to byte for byte.
    const { root, read } = fixture(INDEX, { config: `{ format: 1,   knowledge_root: knowledge, github: { org: acme } }\n` });
    const before = read(".knowledge/config.yaml");
    const r = run(exported(), root);
    expect(r).toMatchObject({ tables: [], flat: [] });
    expect(r.hints).toEqual([expect.stringMatching(/^each database keeps its table on its page: `collections` couldn't be added/), expect.stringContaining("add `notion_id` to frontmatter.extra_fields")]);
    expect(read(".knowledge/config.yaml")).toBe(before);
    expect(read("knowledge/notion/eng-wiki/runbooks.md")).toContain("| [Rollback](runbooks/rollback.md) | Live | ops |");
    expect(read("knowledge/notion/eng-wiki/runbooks/rollback.md")).not.toContain("fields:");
  });

  it("writes drafts that lint clean, linked to each other, and cited by no agent yet", () => {
    const { root, read } = fixture(INDEX);
    const r = run(exported(), root, { tables: false });
    expect(r.imported.map((p) => p.path)).toEqual(["knowledge/notion/eng-wiki.md", "knowledge/notion/eng-wiki/runbooks.md", "knowledge/notion/eng-wiki/runbooks/rollback.md"]);
    expect(r).toMatchObject({ attachments: 1, skipped: [], left: [], linksLeft: [], notionLinks: [], hints: [], extraFields: ["notion_id"] });
    expect(read("knowledge/notion/eng-wiki/runbooks/rollback.md")).toBe(
      `---\ntitle: Rollback\nid: rollback\ntype: runbook\nstatus: draft\nowner_team: platform\nlast_verified: 2026-11-02\nreview_every: 90d\napplies_to:\n  - ops\nnotion_id: "${NUMERIC}"\n---\n# Rollback\n\n- **Status:** Live\n- **Tags:** ops\n\n> 💡 See [the wiki](../../eng-wiki.md).\n`,
    );
    expect(readFileSync(join(root, "knowledge/notion/eng-wiki.assets/map.png")).equals(png())).toBe(true);
    const repo = loadRepo(root);
    const lint = lintRepo(repo, NOW);
    expect(lint.diagnostics.filter((d) => d.path.includes("notion") || d.severity === "error")).toEqual([]);
    expect(repo.pages.filter((p) => p.path.includes("/notion/")).map((p) => pageStatus(p, repo, NOW).citable)).toEqual([false, false, false]);
  });

  it("changes no page that's there, and a second run writes nothing", () => {
    const { root } = fixture({ ...INDEX, "knowledge/rollback.md": INDEX["knowledge/index.md"]!.replace("id: index", "id: rollback") });
    const before = snapshot(root);
    const from = exported();
    const first = run(from, root);
    expect(first.imported.map((p) => p.path)).toContain("knowledge/notion/eng-wiki/runbooks/rollback-2.md");
    const after = snapshot(root);
    for (const [path, bytes] of Object.entries(before)) if (path !== ".knowledge/config.yaml") expect(after[path]).toBe(bytes);
    const again = run(from, root);
    expect(again.imported).toEqual([]);
    expect(again.skipped.map((s) => s.path)).toEqual(first.imported.map((p) => p.path));
    expect(snapshot(root)).toEqual(after);
  });

  it("links a later section's pages to those already in", () => {
    const { root, read } = fixture(INDEX);
    run(exported(), root);
    const r = run(exported({ [`Ops ${C}.md`]: `# Ops\n\n[Wiki](https://www.notion.so/Eng-Wiki-${A})\n` }), root, { into: "ops" });
    expect(r.notionLinks).toEqual([]);
    expect(read("knowledge/ops/ops.md")).toContain("[Wiki](../notion/eng-wiki.md)");
  });

  it("restricts every page with --acl, and takes --team and --review-every", () => {
    const { root } = fixture(INDEX, { codeowners: "/other/ @acme/platform\n" });
    const r = run(exported(), root, { acl: "hr", team: "people", reviewEvery: "30d" });
    const pages = loadRepo(root).pages.filter((p) => p.path.includes("/notion/"));
    expect(pages.map((p) => [p.acl, p.owner_team, p.review_every])).toEqual([["hr", "people", "30d"], ["hr", "people", "30d"], ["hr", "people", "30d"]]);
    expect(r.hints).toEqual([expect.stringContaining("/knowledge/notion/ @acme/people")]);
  });

  it("writes nothing on a dry run, and reports the same", () => {
    const { root } = fixture(INDEX);
    const before = snapshot(root);
    const from = exported();
    const dry = run(from, root, { dryRun: true });
    expect(snapshot(root)).toEqual(before);
    expect({ ...run(from, root), dryRun: true }).toEqual(dry);
  });

  it("lists the lines that look like they hold a secret, by each page's file, and brings the pages in as they are", () => {
    const { root, read } = fixture(INDEX);
    const from = exported({
      [`Wiki ${A}.md`]: `# Wiki\n\nSetup first.\n\nDB\\_PASSWORD: Tr0ub4dor&3\n\n[Logins](Wiki/Logins%20${B}.csv)\n`,
      // A database's column is a field of its pages: the secret is in their frontmatter.
      [`Wiki/Logins ${B}.csv`]: "Name,Password\nStaging,winter2019!\nLive,ask ops\n",
      [`Wiki/Logins/Staging ${C}.md`]: "# Staging\n\nPassword: winter2019!\n",
      [`Wiki/Logins/Live ${NUMERIC}.md`]: "# Live\n\nPassword: ask ops\n",
    });
    const dry = run(from, root, { dryRun: true });
    const r = run(from, root);
    expect(r.secrets).toEqual(dry.secrets);
    expect(r.secrets.map(({ path, line, what }) => [path, what, read(path).split("\n")[line - 1]])).toEqual([
      ["knowledge/notion/wiki.md", "a password", "DB\\_PASSWORD: Tr0ub4dor&3"],
      ["knowledge/notion/wiki/logins/staging.md", "a password", "  password: winter2019!"],
    ]);
    expect(r.imported).toHaveLength(4);
    // Where, and never what: nothing of it is in what import says.
    expect(JSON.stringify(r)).not.toMatch(/Tr0ub4dor|winter2019/);
  });

  it("reads no symbolic link in the export, and names it", () => {
    const { root } = fixture(INDEX);
    const from = exported({ [`Wiki ${A}.md`]: "# Wiki\n\n[s](secret.pdf)\n" });
    const outside = tempDir();
    writeAll(outside, { "secret.pdf": "%PDF-1.4 secret", "Page.md": "# Page\n" });
    symlinkSync(join(outside, "secret.pdf"), join(from, "secret.pdf"));
    symlinkSync(outside, join(from, "linked"));
    const r = run(from, root);
    expect(r.imported.map((p) => p.path)).toEqual(["knowledge/notion/wiki.md"]);
    expect(r.left).toEqual([
      { from: "linked", reason: "a symbolic link, which import doesn't follow" },
      { from: "secret.pdf", reason: "a symbolic link, which import doesn't follow" },
    ]);
    expect(existsSync(join(root, "knowledge/notion/wiki.assets"))).toBe(false);
  });
});

describe("the command", () => {
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "--conditions=docsworth-source", "src/cli.ts", "import", ...args], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    return r.stdout;
  };

  it("says which databases are tables now, which aren't and why, and who has to be on what first", { timeout: 60_000 }, () => {
    const { root } = fixture(INDEX);
    const more = { [`List ${C}.csv`]: "Name,Status\nNo page,Live\n" };
    const from = exported({ ...EXPORT, ...more, "Eng Wiki/map.png": png() as unknown as string });
    const out = cli(from, root, "--dry-run");
    expect(out).toContain("table      knowledge/notion/eng-wiki/runbooks/: status, tags\n");
    expect(out).toContain("on page    knowledge/notion/list.md keeps its table: not every row came in now as a page of its own\n");
    expect(out).toContain("1 database is a table of its pages' fields, in the config's `collections`: a Docsworth before 0.10.1 refuses");
    expect(out.trimEnd().endsWith("Dry run: nothing written.")).toBe(true);
    const flat = cli(from, root, "--no-tables");
    expect(flat).not.toMatch(/^table |^on page |collections/m);
    expect(readFileSync(join(root, "knowledge/notion/eng-wiki/runbooks.md"), "utf8")).toContain("| Name | Status | Tags |");
  });
});

describe("docsworth import refuses, with nothing written", () => {
  const refuses = (from: string, root: string, opts: Partial<Parameters<typeof importNotion>[2]>, message: string | RegExp) => {
    const before = snapshot(root);
    expect(() => run(from, root, opts)).toThrow(ImportError);
    expect(() => run(from, root, opts)).toThrow(message);
    expect(snapshot(root)).toEqual(before);
  };

  it("a zip, a folder of zips, an HTML export, an empty folder, and no folder", () => {
    const { root } = fixture(INDEX);
    const dir = tempDir();
    writeAll(dir, { "Export.zip": "PK", "zips/Part-1.zip": "PK", "html/Page.html": "<p>", "empty/.DS_Store": "" });
    refuses(join(dir, "Export.zip"), root, {}, "is a zip file: unzip it");
    refuses(join(dir, "zips"), root, {}, "holds zip files (Part-1.zip): unzip them");
    refuses(join(dir, "html"), root, {}, "an HTML export: export it again as Markdown & CSV");
    refuses(join(dir, "empty"), root, {}, "holds no .md or .csv file");
    refuses(join(dir, "nowhere"), root, {}, "no directory at");
  });

  it("a directory that isn't one under the knowledge root, or is a link out of it", () => {
    const { root } = fixture(INDEX);
    for (const into of ["../out", "/abs", ".hidden", "a//b", "", "."]) refuses(exported(), root, { into }, "--into");
    symlinkSync(tempDir(), join(root, "knowledge/notion"));
    refuses(exported(), root, {}, "knowledge/notion is a symbolic link");
  });

  it("an export inside the knowledge root", () => {
    const { root } = fixture({ ...INDEX, [`knowledge/export/Wiki ${A}.md`]: "# Wiki\n" });
    refuses(join(root, "knowledge/export"), root, {}, "is inside the knowledge root");
  });

  it("a file where one of its own would go", () => {
    const { root } = fixture({ ...INDEX, "knowledge/notion/eng-wiki.assets/map.png": "mine" });
    refuses(exported(), root, {}, "knowledge/notion/eng-wiki.assets/map.png is there already");
  });

  it("half an import: a write that fails takes back the files and folders before it", () => {
    const { root } = fixture(INDEX);
    const locked = join(root, "knowledge/notion/eng-wiki");
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0o555);
    try {
      refuses(exported(), root, {}, /^nothing imported: EACCES/);
      expect(existsSync(join(root, "knowledge/notion/eng-wiki.assets"))).toBe(false);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  // A real short write: the shell caps how large a file may grow, and what's past it fails (EFBIG).
  const capped = (root: string, from: string) =>
    spawnSync("bash", ["-c", 'trap "" XFSZ; ulimit -f 1; exec "$0" --import tsx --conditions=docsworth-source src/cli.ts import "$1" "$2"', process.execPath, from, root], {
      encoding: "utf8",
      env: { ...process.env, TSX_DISABLE_CACHE: "1" },
    });

  it("a file only partly written, and leaves nothing of it", { timeout: 120_000 }, () => {
    const { root } = fixture(INDEX, { config: `${DEFAULT_CONFIG}  repo: acme/kb\n` });
    const from = exported({ [`Wiki ${A}.md`]: "# Wiki\n\n![m](m.png)\n" });
    writeFileSync(join(from, "m.png"), png(pngChunk("prVt", Buffer.alloc(9000))));
    const before = snapshot(root);
    const r = capped(root, from);
    expect(r.stderr).toContain("nothing imported: EFBIG");
    expect(r.status).not.toBe(0);
    expect(snapshot(root)).toEqual(before);
  });

  it("a config only partly written, and keeps the one that was there", { timeout: 120_000 }, () => {
    const { root } = fixture(INDEX, { config: `${DEFAULT_CONFIG}  repo: acme/kb\n${"# a long comment\n".repeat(200)}` });
    const before = snapshot(root);
    const r = capped(root, exported({ [`Wiki ${A}.md`]: "# Wiki\n" }));
    expect(r.stderr).toContain("nothing imported: EFBIG");
    expect(snapshot(root)).toEqual(before);
  });

  it("an export with a file it can't read, by name", () => {
    const { root } = fixture(INDEX);
    const from = exported();
    chmodSync(join(from, `Eng Wiki ${A}.md`), 0o000);
    refuses(from, root, {}, `couldn't read Eng Wiki ${A}.md in the export: EACCES`);
  });

  it("pages no team owns, and options that aren't valid", () => {
    const { root } = fixture(INDEX, { codeowners: "/other/ @acme/platform\n" });
    refuses(exported(), root, {}, "no owning team");
    refuses(exported(), root, { team: "@acme/x" }, "--team");
    refuses(exported(), root, { team: "x", acl: "A B" }, "--acl");
    refuses(exported(), root, { team: "x", reviewEvery: "soon" }, "--review-every");
  });
});

describe("docsworth import, the command", () => {
  const cli = (...args: string[]) => execFileSync(process.execPath, ["--import", "tsx", "--conditions=docsworth-source", "src/cli.ts", "--as-of", "2026-11-02", ...args], { encoding: "utf8" });

  it("imports from the command line, says what's left to do, and gives JSON", { timeout: 120_000 }, () => {
    const { root } = fixture(INDEX, { config: DEFAULT_CONFIG });
    const from = exported({ ...EXPORT, "stray.docx": "PK" });
    const dry = JSON.parse(cli("import", from, root, "--dry-run", "--json")) as { dryRun: boolean; imported: unknown[] };
    expect([dry.dryRun, dry.imported.length]).toEqual([true, 3]);
    const out = cli("import", from, root);
    expect(out).toContain("left       stray.docx: no page links it");
    expect(out).toContain("Imported 3 pages and 0 files");
    expect(out).toContain("imported pages are drafts");
    expect(out).toContain("Everyone who can read the knowledge repo can read these pages: Notion's permissions aren't in an export.");
    expect(cli("lint", root)).toContain("0 errors");
  });

  it("says which lines look like they hold a secret, and what to do, never the secret", { timeout: 120_000 }, () => {
    const { root } = fixture(INDEX, { config: DEFAULT_CONFIG });
    const from = exported({ [`Setup ${A}.md`]: "# Setup\n\nPassword: Tr0ub4dor&3\n", [`Deploy ${B}.md`]: "# Deploy\n\n`password: winter2019!`\n\nPassword: winter2019!\n" });
    for (const args of [["--dry-run"], []]) {
      const out = cli("import", from, root, ...args);
      expect(out).toMatch(/^secret\?    knowledge\/notion\/setup\.md:13 looks like it holds a password$/m);
      expect(out.match(/^secret\?/gm)).toHaveLength(3);
      expect(out).toContain(`2 pages look like they hold a password or a key (\`secret?\` above${args.length ? ", by the lines of the files it would write" : ""}). Take the passwords and keys out before you commit or share them, and change any that still works. There can be others: import can't tell them all, and reads no image or PDF.`);
      expect(out).not.toMatch(/Tr0ub4dor|winter2019/);
    }
    // And nothing of it where no line does.
    expect(cli("import", exported({ [`Other ${C}.md`]: "# Other\n\nPassword: ask ops\n" }), root)).not.toMatch(/secret\?|password/);
  });

  it("says that guests can read the pages too, where the repository takes them", { timeout: 120_000 }, () => {
    const { root } = fixture(INDEX, { config: `${DEFAULT_CONFIG}policy:\n  guests: internal\n` });
    expect(cli("import", exported(), root)).toContain("Everyone who can read the knowledge repo, and every guest of its team server, can read these pages: Notion's permissions aren't in an export.");
  });
});
