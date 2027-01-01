import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HtmlRenderer } from "commonmark";
import { afterAll, describe, expect, it } from "vitest";
import { type Affected, affected, type AffectedOptions, formatAffected, markdownAffected } from "../src/core/affected.js";
import { Parser } from "../src/core/commonmark.js";
import { gitAt, type GitFixture } from "./git-fixture.js";
import { NOW, page } from "./helpers.js";

// `docsworth affected` on real git checkouts: a main branch with pages and the files they describe, and a
// branch that changes some of them. What it may say of pages not everyone sees is affected.property.test.ts.

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const CONFIG = "format: 1\nknowledge_root: docs\ngithub:\n  org: acme\n  repo: acme/shop\n";
/** One that names no repository, as a folder's that isn't told of GitHub. */
const LOCAL = CONFIG.replace("  repo: acme/shop\n", "");
const SCRIPT = `#!/bin/sh\nset -e\n${Array.from({ length: 20 }, (_, i) => `echo step ${i}`).join("\n")}\n`;
const source = (path: string, repo = "acme/shop") => ({ sources: [{ repo, path, commit: "a".repeat(40) }] });
const fresh = () => {
  const root = mkdtempSync(join(tmpdir(), "docsworth-affected-"));
  roots.push(root);
  return gitAt(root);
};

/** A checkout on `change`, a branch of a main holding `files` and a deploy script. */
function shop(files: Record<string, string>, { config = CONFIG as string | null } = {}): GitFixture {
  const g = fresh();
  g.write({ ...(config === null ? {} : { ".knowledge/config.yaml": config }), CODEOWNERS: "/docs/ @acme/platform\n", "scripts/deploy.sh": SCRIPT, "scripts/other.sh": `${SCRIPT}echo other\n`, ...files });
  g.commit("2026-10-15");
  g.git(["checkout", "-q", "-b", "change"]);
  return g;
}
const run = (g: GitFixture, opts: Partial<AffectedOptions> = {}, dir = g.root) => affected(dir, { base: "main", now: NOW, ...opts });
/** Each page by path, and each file it names: ` ~` by its text, and ` *` after a page the change edits. */
const brief = (r: Affected) =>
  Object.fromEntries(r.pages.map((p) => [p.path + (p.updated ? " *" : ""), p.files.map((f) => `${f.path} ${f.change === "moved" ? `-> ${f.to}` : f.change}${f.named_in === "text" ? " ~" : ""}`)]));
const deploy = (body: string, fm: Record<string, unknown> = {}) => ({ "docs/deploy.md": page({ id: "deploy", title: "Deploy the shop", ...fm }, body) });
const edit = (g: GitFixture, path = "scripts/deploy.sh", text = `${SCRIPT}echo done\n`) => {
  g.write({ [path]: text });
  g.commit("2026-10-20");
};

describe("which pages a change affects", () => {
  it("names a page that names a changed file in `sources`, in any case of the repository's name, and one whose text does", async () => {
    const g = shop({
      ...deploy("# Deploy\n", source("scripts/deploy.sh", "Acme/Shop")),
      "docs/on-call.md": page({ id: "on-call", title: "On call", last_verified: "2026-09-01" }, "Run `scripts/deploy.sh`.\n"),
      "docs/elsewhere.md": page({ id: "elsewhere" }, "# E\n"),
      "docs/theirs.md": page({ id: "theirs", ...source("scripts/deploy.sh", "acme/other") }, "# T\n"),
    });
    edit(g);
    const r = await run(g);
    expect(r).toEqual({
      base: g.git(["rev-parse", "main"]).trim(),
      head: g.git(["rev-parse", "HEAD"]).trim(),
      pages: [
        { id: "deploy", title: "Deploy the shop", path: "docs/deploy.md", owner_team: "platform", status: "canonical", last_verified: "2026-10-15", updated: false, files: [{ path: "scripts/deploy.sh", change: "changed", named_in: "sources" }] },
        { id: "on-call", title: "On call", path: "docs/on-call.md", owner_team: "platform", status: "canonical", last_verified: "2026-09-01", updated: false, files: [{ path: "scripts/deploy.sh", change: "changed", named_in: "text" }] },
      ],
      others: 0,
    });
    expect(brief(await run(g, { sourcesOnly: true }))).toEqual({ "docs/deploy.md": ["scripts/deploy.sh changed"] });
    // The name `sources` use is --repo's where it's given.
    expect(brief(await run(g, { repo: "acme/other", sourcesOnly: true }))).toEqual({ "docs/theirs.md": ["scripts/deploy.sh changed"] });
  });

  it("where the config names no repository, goes by the one the checkout's `origin` names, as `describes` does", async () => {
    const g = shop({ ...deploy("# Deploy\n", source("scripts/deploy.sh")), "docs/theirs.md": page({ id: "theirs", ...source("scripts/deploy.sh", "acme/other") }, "# T\n") }, { config: LOCAL });
    edit(g);
    expect(brief(await run(g))).toEqual({});
    const deployed = { "docs/deploy.md": ["scripts/deploy.sh changed"] };
    for (const [origin, names] of [["git@github.com:Acme/Shop.git", deployed], ["https://github.com/acme/other", { "docs/theirs.md": deployed["docs/deploy.md"] }], ["https://gitlab.com/acme/shop.git", {}]] as const) {
      g.git(["config", "remote.origin.url", origin]);
      expect(brief(await run(g)), origin).toEqual(names);
    }
    // Not over what it's told.
    expect(brief(await run(g, { repo: "acme/shop" }))).toEqual(deployed);
  });

  it("where only `origin` names it, says nothing of a page that `sources` name, or of their folder: the loader can't tell that it's one", async () => {
    const secret = page({ id: "sec-keys", acl: "security" }, "# S\n");
    const g = shop(
      { "docs/sec/keys.md": secret, "docs/open.md": page({ id: "open" }, "# O\n"), "docs/a.md": page({ id: "a", ...source("docs/sec/keys.md") }, "# A\n"), "docs/b.md": page({ id: "b", ...source("docs/sec") }, "# B\n"), "docs/c.md": page({ id: "c", ...source("docs/open.md") }, "# C\n"), ...deploy("# D\n", source("scripts/deploy.sh")) },
      { config: LOCAL },
    );
    g.git(["remote", "add", "origin", "https://github.com/acme/shop.git"]);
    g.write({ "docs/sec/keys.md": `${secret}\nMore.\n`, "docs/open.md": page({ id: "open" }, "# O\n\nMore.\n") });
    edit(g);
    for (const opts of [{}, { repo: "acme/shop" }]) expect(await run(g, opts)).toMatchObject({ pages: [{ id: "deploy", files: [{ path: "scripts/deploy.sh" }] }], others: 0 });
  });

  it("reads a file's name in a link, a code span and a command, and nowhere else", async () => {
    const bodies = {
      link: "See [the script](../scripts/deploy.sh#L3).",
      span: "Run `scripts/deploy.sh`.",
      line: "See `scripts/deploy.sh:12`.",
      args: "Run `sh ./scripts/deploy.sh --prod`.",
      fence: "```sh\ncd /srv && FILE=scripts/deploy.sh; sh \"$FILE\"\n```",
      comment: "```sh\n# as scripts/deploy.sh.\n```",
      indented: "Then:\n\n    sh scripts/deploy.sh\n",
      upwards: "```sh\nsh ../scripts/deploy.sh\n```",
      ending: "Run `ops/scripts/restart.sh` first.",
      prose: "Then scripts/deploy.sh runs.",
      url: "```sh\ncurl https://example.com/scripts/deploy.sh\n```",
      absolute: "```sh\nsh /scripts/deploy.sh\n```",
      folder: "All in `scripts/`, and [there](../scripts).",
      bare: "Run `deploy.sh`.",
    };
    const g = shop({ "infra/ops/scripts/restart.sh": SCRIPT, ...Object.fromEntries(Object.entries(bodies).map(([id, body]) => [`docs/${id}.md`, page({ id, title: id }, `${body}\n`)])) });
    g.write({ "infra/ops/scripts/restart.sh": `${SCRIPT}echo again\n` });
    edit(g);
    expect(Object.keys(brief(await run(g))).map((p) => p.slice(5, -3))).toEqual(["args", "comment", "ending", "fence", "indented", "line", "link", "span", "upwards"]);
  });

  it("reads a name alone as the file beside the page, and one with no extension only in full", async () => {
    const g = shop({
      "docs/runbooks/beside.md": page({ id: "beside" }, "Run `restart.sh`.\n"),
      "docs/up.md": page({ id: "up" }, "Run `restart.sh`, then `package.json`.\n"),
      "docs/image.md": page({ id: "image" }, "Built from `services/api/Dockerfile`.\n"),
      "docs/half.md": page({ id: "half" }, "Built from `api/Dockerfile`.\n"),
      "docs/runbooks/restart.sh": SCRIPT,
      "services/api/Dockerfile": "FROM node\n",
      "package.json": "{}\n",
    });
    g.write({ "docs/runbooks/restart.sh": `${SCRIPT}echo more\n`, "services/api/Dockerfile": "FROM node:22\n", "package.json": '{ "name": "shop" }\n' });
    g.commit("2026-10-20");
    expect(brief(await run(g))).toEqual({ "docs/image.md": ["services/api/Dockerfile changed ~"], "docs/runbooks/beside.md": ["docs/runbooks/restart.sh changed ~"] });
  });

  it("marks a page the change edits, but not one it only moves, and leaves out one it adds", async () => {
    const g = shop({
      ...deploy("Run `scripts/deploy.sh`.\n"),
      "docs/a.md": page({ id: "a" }, `Run \`scripts/deploy.sh\`.\n${"More.\n".repeat(9)}`),
      "docs/b.md": page({ id: "b" }, `Run \`scripts/deploy.sh\`.\n${"Again.\n".repeat(9)}`),
      "docs/old.md": page({ id: "old", ...source("scripts/deploy.sh") }, "Old.\n".repeat(20)),
    });
    g.write({ ...deploy("Run `scripts/deploy.sh`, and wait.\n"), "docs/new.md": page({ id: "new" }, "It runs `scripts/deploy.sh`.\n"), "docs/a.md": page({ id: "a" }, `Run \`scripts/deploy.sh\`.\r\n${"More.\r\n".repeat(9)}`) });
    g.git(["mv", "docs/b.md", "docs/c.md"]);
    g.git(["mv", "docs/old.md", "docs/older.md"]);
    g.write({ "docs/older.md": page({ id: "old", ...source("scripts/deploy.sh") }, `${"Old.\n".repeat(20)}And new.\n`) });
    edit(g);
    const r = await run(g);
    // The page that names the file in `sources` first.
    expect(r.pages.map((p) => p.path)).toEqual(["docs/older.md", "docs/a.md", "docs/c.md", "docs/deploy.md"]);
    // a's line endings alone changed: that isn't an edit.
    expect(brief(r)).toEqual({
      "docs/older.md *": ["scripts/deploy.sh changed"],
      "docs/a.md": ["scripts/deploy.sh changed ~"],
      "docs/c.md": ["scripts/deploy.sh changed ~"],
      "docs/deploy.md *": ["scripts/deploy.sh changed ~"],
    });
    // None that needn't be named is counted instead.
    expect(r.others).toBe(0);
  });

  it("says nothing of a change that only adds pages, whatever they name", async () => {
    const g = shop(deploy("# Deploy\n"));
    g.write({ "docs/shots/screen.png": "png", "docs/new.md": page({ id: "new", ...source("scripts/new.sh") }, "![The screen](shots/screen.png)\n"), "docs/mine.md": page({ id: "mine", acl: "platform" }, "See `docs/shots/screen.png`.\n"), "scripts/new.sh": SCRIPT });
    g.commit("2026-10-20");
    expect(await run(g)).toMatchObject({ pages: [], others: 0 });
    // Its own page, already there, is named as ever.
    g.write(deploy("![The screen](shots/screen.png)\n"));
    g.commit("2026-10-21");
    expect(brief(await run(g))).toEqual({ "docs/deploy.md *": ["docs/shots/screen.png added ~"] });
  });

  it("says where a file moved, or that it's gone, under the name the page has for it", async () => {
    const g = shop({
      ...deploy("Then `scripts/other.sh`.\n", source("scripts/deploy.sh")),
      "docs/ahead.md": page({ id: "ahead" }, "Run `ops/deploy.sh`.\n"),
      "docs/wrote-ahead.md": page({ id: "wrote-ahead" }, "Run `scripts/new.sh`.\n"),
      "docs/by-ending.md": page({ id: "by-ending" }, "See `kit/tool.py`.\n"),
      "old/kit/tool.py": "x = 1\n".repeat(20),
    });
    g.git(["rm", "-q", "scripts/other.sh"]);
    g.git(["mv", "scripts/deploy.sh", "scripts/ship.sh"]);
    g.git(["mv", "old", "tools"]);
    g.write({ "scripts/new.sh": "echo new\n" });
    g.commit("2026-10-20");
    expect(brief(await run(g))).toEqual({
      "docs/deploy.md": ["scripts/deploy.sh -> scripts/ship.sh", "scripts/other.sh removed ~"],
      // by-ending's name still finds its file, where it is now.
      "docs/wrote-ahead.md": ["scripts/new.sh added ~"],
    });
  });

  it("doesn't take a new file for the one a page means by an ending", async () => {
    const g = shop({ "docs/config.md": page({ id: "config" }, "Each service has a `config/app.yaml`.\n") });
    g.write({ "services/cart/config/app.yaml": "a: 1\n" });
    g.commit("2026-10-20");
    expect((await run(g)).pages).toEqual([]);
  });

  it("reads a moved file that changed as well as changed, for a page that has its new name", async () => {
    const g = shop({ "docs/ahead.md": page({ id: "ahead" }, "Run `scripts/ship.sh`.\n") });
    g.git(["mv", "scripts/deploy.sh", "scripts/ship.sh"]);
    edit(g, "scripts/ship.sh");
    expect(brief(await run(g))).toEqual({ "docs/ahead.md": ["scripts/ship.sh changed ~"] });
  });

  it("counts no change of mode or of line endings alone, and counts a changed link, and bytes that aren't text", async () => {
    const g = shop({
      "docs/mode.md": page({ id: "mode" }, "`scripts/deploy.sh`\n"),
      "docs/crlf.md": page({ id: "crlf", ...source("scripts/other.sh") }, "`scripts/other.sh`\n"),
      "docs/link.md": page({ id: "link" }, "`scripts/current.sh`\n"),
      "docs/bytes.md": page({ id: "bytes" }, "`scripts/data.bin` and `scripts/tool.bin`\n"),
    });
    const tool = join(g.root, "scripts/tool.bin");
    writeFileSync(tool, Buffer.from([0x61, 0x80]));
    const put = (last: number) => writeFileSync(join(g.root, "scripts/data.bin"), Buffer.from([0x61, last]));
    g.git(["checkout", "-q", "main"]);
    symlinkSync("deploy.sh", join(g.root, "scripts/current.sh"));
    put(0x80);
    g.commit("2026-10-16");
    g.git(["checkout", "-q", "-B", "change"]);
    rmSync(join(g.root, "scripts/current.sh"));
    symlinkSync("other.sh", join(g.root, "scripts/current.sh"));
    chmodSync(join(g.root, "scripts/deploy.sh"), 0o755);
    chmodSync(tool, 0o755);
    g.write({ "scripts/other.sh": `${SCRIPT}echo other\n`.replaceAll("\n", "\r\n") });
    put(0x81);
    g.commit("2026-10-20");
    expect(g.git(["diff", "--name-only", "main"]).trim().split("\n")).toEqual(["scripts/current.sh", "scripts/data.bin", "scripts/deploy.sh", "scripts/other.sh", "scripts/tool.bin"]);
    expect(brief(await run(g))).toEqual({ "docs/bytes.md": ["scripts/data.bin changed ~"], "docs/link.md": ["scripts/current.sh changed ~"] });
  });

  it("leaves out deprecated pages and marks drafts, and a page about one time counts by its `sources` alone", async () => {
    const says = "It's `scripts/deploy.sh`.\n";
    const g = shop({
      "docs/gone.md": page({ id: "gone", status: "deprecated", ...source("scripts/deploy.sh") }, says),
      "docs/draft.md": page({ id: "draft", status: "draft" }, says),
      "docs/adr.md": page({ id: "adr", type: "adr" }, says),
      "docs/plans/next.md": page({ id: "next" }, says),
      "docs/postmortems/cart.md": page({ id: "cart" }, says),
      "docs/2026-10-02-outage.md": page({ id: "outage" }, says),
      "docs/queue-decision.md": page({ id: "queue-decision" }, says),
      "docs/plans/kept.md": page({ id: "kept", ...source("scripts/deploy.sh") }, says),
    });
    edit(g);
    const r = await run(g);
    expect(brief(r)).toEqual({ "docs/plans/kept.md": ["scripts/deploy.sh changed"], "docs/draft.md": ["scripts/deploy.sh changed ~"] });
    expect(formatAffected(r)).toContain("docs/draft.md: A page (platform, a draft)");
  });

  it("leaves out a new screenshot, and says when one is gone", async () => {
    const g = shop({ "docs/a.md": page({ id: "a" }, "![The cart](cart.png)\n"), "docs/b.md": page({ id: "b" }, "![The till](till.png)\n"), "docs/cart.png": "1", "docs/till.png": "2" });
    g.write({ "docs/cart.png": "3" });
    g.remove("docs/till.png");
    g.commit("2026-10-20");
    expect(brief(await run(g))).toEqual({ "docs/b.md": ["docs/till.png removed ~"] });
  });

  it("leaves out a file that every few changes touch, unless `sources` name it or it's gone", async () => {
    const says = "See `scripts/deploy.sh` and `scripts/other.sh`.\n";
    const g = shop({ "docs/says.md": page({ id: "says" }, says), "docs/names.md": page({ id: "names", ...source("scripts/deploy.sh") }, says) });
    g.git(["checkout", "-q", "main"]);
    // 29 more on main: deploy.sh in 5 of them and other.sh in 4, and in the first, so 6 and 5 of 30.
    for (let i = 0; i < 29; i++) {
      g.write({ "log.txt": `${i}\n`, ...(i < 5 ? { "scripts/deploy.sh": `${SCRIPT}echo ${i}\n` } : {}), ...(i < 4 ? { "scripts/other.sh": `${SCRIPT}echo o${i}\n` } : {}) });
      g.commit("2026-10-16");
    }
    const from = (n: number) => g.git(["checkout", "-qf", "-B", "change", `main~${n}`]);
    const both = () => {
      g.write({ "scripts/deploy.sh": SCRIPT.toUpperCase(), "scripts/other.sh": `${SCRIPT.toUpperCase()}ECHO\n` });
      g.commit("2026-10-20");
    };
    from(0);
    both();
    expect(brief(await run(g))).toEqual({ "docs/names.md": ["scripts/deploy.sh changed", "scripts/other.sh changed ~"], "docs/says.md": ["scripts/other.sh changed ~"] });
    g.git(["rm", "-q", "scripts/deploy.sh"]);
    g.commit("2026-10-21");
    expect(brief(await run(g))["docs/says.md"]).toEqual(["scripts/deploy.sh removed ~", "scripts/other.sh changed ~"]);
    // With 29 changes before it there's too little to go by: everything in a new repository is touched often.
    from(1);
    both();
    expect(brief(await run(g))["docs/says.md"]).toEqual(["scripts/deploy.sh changed ~", "scripts/other.sh changed ~"]);
  });

  it("compares with where the change left the base, not with the base's own later changes", async () => {
    const g = shop({ ...deploy("`scripts/deploy.sh`\n"), "docs/other.md": page({ id: "other" }, "`scripts/other.sh`\n") });
    edit(g);
    g.git(["checkout", "-q", "main"]);
    edit(g, "scripts/other.sh", "echo theirs\n");
    g.git(["checkout", "-q", "change"]);
    expect(brief(await run(g))).toEqual({ "docs/deploy.md": ["scripts/deploy.sh changed ~"] });
  });

  it("reads pages in a folder of a larger repository, and names every path from its top", async () => {
    const g = fresh();
    const at = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([path, text]) => [`shop/${path}`, text]));
    g.write({ ...at({ ".knowledge/config.yaml": CONFIG, CODEOWNERS: "/docs/ @acme/platform\n", ...deploy("[It](../run.sh), then `scripts/deploy.sh`.\n"), "run.sh": SCRIPT, "docs/sec.md": page({ id: "sec-deploy", acl: "security" }, "`scripts/deploy.sh`\n") }), "scripts/deploy.sh": `${SCRIPT}echo top\n` });
    g.commit("2026-10-15");
    g.git(["checkout", "-q", "-b", "change"]);
    // Opened by the change itself: as it was before is read in the folder too.
    g.write({ "shop/run.sh": `${SCRIPT}echo a\n`, "scripts/deploy.sh": `${SCRIPT}echo b\n`, "shop/docs/sec.md": page({ id: "sec-deploy" }, "`scripts/deploy.sh`\n") });
    g.commit("2026-10-20");
    const r = await run(g, {}, join(g.root, "shop"));
    expect(brief(r)).toEqual({ "shop/docs/deploy.md": ["shop/run.sh changed ~", "scripts/deploy.sh changed ~"] });
    expect(r.others).toBe(0);
  });

  it("reads a change in another repository for the pages that name its files in `sources`, never in their text", async () => {
    const pages = shop({ ...deploy("`scripts/other.sh`\n", source("scripts/deploy.sh", "acme/cart")), "docs/text.md": page({ id: "text" }, "`scripts/deploy.sh`\n") });
    const code = shop({ "docs/deploy.md": "Not that page.\n" }, { config: null });
    code.write({ "docs/deploy.md": "Still not.\n", "scripts/other.sh": "echo\n" });
    edit(code);
    expect(brief(await run(pages, { code: code.root, repo: "acme/cart" }))).toEqual({ "docs/deploy.md": ["scripts/deploy.sh changed"] });
    // The pages needn't be in git at all.
    rmSync(join(pages.root, ".git"), { recursive: true });
    expect(brief(await run(pages, { code: code.root, repo: "acme/cart" }))).toEqual({ "docs/deploy.md": ["scripts/deploy.sh changed"] });
    await expect(run(pages, { code: code.root })).rejects.toThrow("--code needs --repo <owner/name>: what the pages' `sources` call that repository");
    await expect(run(pages, { code: code.root, repo: "cart" })).rejects.toThrow("--repo is a repository on GitHub, as `owner/name`");
  });
});

describe("pages not everyone can see", () => {
  const SAYS = "Run `scripts/deploy.sh`.\n";
  it("counts a restricted page and one that can't be read, unless the change edits it", async () => {
    const g = shop({
      "docs/sec.md": page({ id: "sec-rotate", title: "Rotate the keys", acl: "security" }, SAYS),
      "docs/bad.md": page({ id: "bad-page", title: "Bad", type: "nope", ...source("scripts/deploy.sh") }, "# B\n"),
      "docs/bare.md": SAYS,
      "docs/bad-gone.md": page({ id: "bad-gone", type: "nope", status: "deprecated" }, SAYS),
      "docs/sec-edited.md": page({ id: "sec-edited", acl: "security" }, SAYS),
    });
    g.write({ "docs/sec-edited.md": page({ id: "sec-edited", acl: "security" }, `${SAYS}And wait.\n`) });
    edit(g);
    const r = await run(g);
    expect(r).toMatchObject({ pages: [], others: 3 });
    expect(formatAffected(r)).toBe("3 more pages aren't named here: not everyone can see them, or `docsworth lint` can't read them.");
  });

  it("names a page the change opens to everyone no sooner than it's merged: edited, moved, or written again elsewhere", async () => {
    const sec = (id: string, fm = {}) => page({ id, title: `About ${id}`, ...fm }, `${SAYS}${"Then wait.\n".repeat(30)}`);
    const closed = { acl: "security" };
    const g = shop({ "docs/one.md": sec("sec-one", closed), "docs/two.md": sec("sec-two", closed), "docs/three.md": sec("sec-three", closed), "docs/open.md": page({ id: "open", title: "Not docs/two.md, but sec-one" }, SAYS) });
    g.remove("docs/two.md", "docs/three.md");
    g.write({ "docs/one.md": sec("sec-one"), "docs/moved/two.md": sec("sec-two-b"), "docs/three-b.md": page({ id: "sec-three", title: "Written again" }, SAYS) });
    edit(g);
    const r = await run(g);
    expect(r.pages.map((p) => [p.path, p.title])).toEqual([["docs/open.md", "[restricted page]"]]);
    expect(r.others).toBe(0);
  });

  it("hides the names of a page the change takes out of the pages' folder by moving that folder's name alone", async () => {
    const g = shop({ "docs/sec.md": page({ id: "sec-rotate", acl: "security" }, "# S\n"), "kb/open.md": page({ id: "open", title: "Not docs/sec.md, but sec-rotate" }, SAYS) }, { config: CONFIG });
    g.write({ ".knowledge/config.yaml": CONFIG.replace("docs", "kb"), CODEOWNERS: "* @acme/platform\n" });
    edit(g);
    const r = await run(g);
    expect(r.pages.map((p) => [p.path, p.title])).toEqual([["kb/open.md", "[restricted page]"]]);
    for (const text of [JSON.stringify(r), formatAffected(r), markdownAffected(r)]) expect(text).not.toMatch(/sec-rotate|docs\/sec/);
  });

  it("hides what a link named on the docs site there was before the change, as well as on the one there is", async () => {
    const at = (host: string) => `[Rotate](https://${host}/keys/rotate)`;
    const pages = {
      "docs/sec.md": page({ id: "sec-rotate", acl: "security", slug: "/keys/rotate" }, "# S\n"),
      "docs/old.md": page({ id: "old", title: `Before ${at("old.example.com")}` }, SAYS),
      "docs/new.md": page({ id: "new", title: `After ${at("new.example.com")}` }, SAYS),
    };
    const g = shop(pages, { config: `${CONFIG}site_url: https://old.example.com/\n` });
    g.write({ ".knowledge/config.yaml": `${CONFIG}site_url: https://new.example.com/\n` });
    edit(g);
    const r = await run(g);
    expect(r.pages.map((p) => p.title)).toEqual(["After [restricted page]", "Before [restricted page]"]);
  });

  it("takes the pages as they were from the folder they were in", async () => {
    const g = shop({ "docs/sec.md": page({ id: "sec-one", acl: "security" }, `${SAYS}${"One.\n".repeat(12)}`) });
    g.git(["mv", "docs", "kb"]);
    g.write({ ".knowledge/config.yaml": CONFIG.replace("docs", "kb"), "kb/sec.md": page({ id: "opened" }, `${SAYS}${"One.\n".repeat(12)}`) });
    edit(g);
    expect(await run(g)).toMatchObject({ pages: [], others: 0 });
  });

  it("with no knowledge base before the change, goes by the pages as they are", async () => {
    const g = shop({ "docs/deploy.md": SAYS }, { config: null });
    g.write({ ".knowledge/config.yaml": CONFIG, ...deploy(SAYS) });
    edit(g);
    expect(brief(await run(g))).toEqual({ "docs/deploy.md *": ["scripts/deploy.sh changed ~"] });
  });

  it("reads what a page names from the text everyone is shown, and counts it where that names nothing", async () => {
    const g = shop({ "docs/sec.md": page({ id: "sec-rotate", acl: "security" }, "# S\n"), "docs/a.md": page({ id: "a" }, "Run `scripts/deploy.sh`, as [the keys](sec.md) say, and docs/sec.md too.\n") });
    edit(g);
    expect(await run(g)).toMatchObject({ pages: [], others: 1 });
  });

  it("names no file by a path that holds a hidden page's id", async () => {
    const g = shop({ "docs/sec.md": page({ id: "sec-rotate", acl: "security" }, "# S\n"), "docs/a.md": page({ id: "a", ...source("scripts/sec-rotate.sh") }), "docs/b.md": page({ id: "b", ...source("scripts/keys.sh") }), "scripts/sec-rotate.sh": `${SCRIPT}1\n`, "scripts/keys.sh": "x\n".repeat(30) });
    g.write({ "scripts/sec-rotate.sh": SCRIPT });
    g.git(["mv", "scripts/keys.sh", "scripts/sec-rotate-keys.sh"]);
    g.git(["mv", "scripts/other.sh", "scripts/x.sh"]);
    g.commit("2026-10-20");
    const r = await run(g);
    expect(r.pages.map((p) => p.files)).toEqual([[{ path: "[restricted page]", change: "changed", named_in: "sources" }], [{ path: "scripts/keys.sh", change: "moved", to: "scripts/sec-rotate-keys.sh", named_in: "sources" }]]);
  });

  it("names neither page where one id has two, and one is restricted or can't be read", async () => {
    const g = shop({ "docs/a.md": page({ id: "vault" }, SAYS), "docs/b.md": page({ id: "vault", acl: "security" }, SAYS), "docs/c.md": page({ id: "keys" }, SAYS), "docs/d.md": page({ id: "keys", type: "nope" }, SAYS) });
    edit(g);
    expect(await run(g)).toMatchObject({ pages: [], others: 4 });
  });
});

describe("where it can't tell", () => {
  it("says so for a base that isn't here, histories with nothing in common, and no checkout", async () => {
    const g = shop(deploy("# D\n"));
    await expect(run(g, { base: "origin/main" })).rejects.toThrow("no commit here is called `origin/main`: fetch it first (in GitHub Actions, give actions/checkout `fetch-depth: 0`)");
    // Not options, whatever they're called.
    for (const base of ["--git-dir", "--all", "-h", ""]) await expect(run(g, { base }), base).rejects.toThrow(`no commit here is called \`${base}\``);
    g.git(["checkout", "-q", "--orphan", "alone"]);
    g.commit("2026-10-21");
    await expect(run(g)).rejects.toThrow("the checked-out commit and `main` share no history");
    rmSync(join(g.root, ".git"), { recursive: true });
    await expect(run(g)).rejects.toThrow(`${g.root} isn't a git checkout with commits, so there's no change to read`);
  });

  it("reads a branch named like an option, and a shallow clone that goes back far enough", async () => {
    const g = shop(deploy("`scripts/deploy.sh`\n"));
    edit(g);
    g.git(["update-ref", "refs/heads/--upload-pack=x", "main"]);
    expect(Object.keys(brief(await run(g, { base: "--upload-pack=x" })))).toEqual(["docs/deploy.md"]);
    const shallow = (depth: number) => {
      const to = fresh();
      to.git(["fetch", "-q", `--depth=${depth}`, `file://${g.root}`, "+refs/heads/main:refs/remotes/origin/main", "+refs/heads/change:refs/heads/change"]);
      to.git(["checkout", "-q", "change"]);
      expect(to.git(["rev-parse", "--is-shallow-repository"]).trim()).toBe("true");
      return to;
    };
    // One more on main, so a depth of 1 leaves out where the change left it.
    g.git(["checkout", "-q", "main"]);
    g.write({ "log.txt": "1\n" });
    g.commit("2026-10-21");
    await expect(run(shallow(1), { base: "origin/main" })).rejects.toThrow("this is a shallow clone, without the commit where the change left `origin/main`: fetch its whole history (in GitHub Actions, give actions/checkout `fetch-depth: 0`)");
  });
});

describe("where the pages here may not be the commit's", () => {
  const SECRET = { "docs/plan.md": page({ id: "plan", title: "Zanzibar", acl: "security", ...source("scripts/deploy.sh") }, "# P\n") };
  const opened = { "docs/plan.md": page({ id: "plan", title: "Zanzibar", ...source("scripts/deploy.sh") }, "# P\n") };
  const UNCOMMITTED = "pages here, or their config, have changes that aren't committed, and this reads what the branch commits: commit them first, or put them aside";

  it("reads none with a change that isn't committed: who sees a page could be one", async () => {
    const g = shop({ ...SECRET, ...deploy("Run `scripts/deploy.sh`.\n") });
    edit(g);
    expect(await run(g)).toMatchObject({ pages: [{ id: "deploy" }], others: 1 });
    g.write(opened);
    await expect(run(g)).rejects.toThrow(UNCOMMITTED);
    g.git(["checkout", "-q", "--", "docs"]);
    g.write({ ".knowledge/config.yaml": `${CONFIG}site_url: https://docs.example.com\n` });
    await expect(run(g)).rejects.toThrow(UNCOMMITTED);
    g.git(["checkout", "-q", "--", ".knowledge"]);
    // Anything else can be left as it is, and a page git doesn't have yet isn't read.
    g.write({ "scripts/other.sh": "echo\n", "docs/new.md": page({ id: "new" }, "Run `scripts/deploy.sh`.\n") });
    expect((await run(g)).pages.map((p) => p.id)).toEqual(["deploy"]);
    g.commit("2026-10-21");
    // Once a commit has it, the next change is told of it.
    const base = g.git(["rev-parse", "HEAD"]).trim();
    edit(g, "scripts/deploy.sh", `${SCRIPT}echo again\n`);
    expect((await run(g, { base })).pages.map((p) => p.id)).toEqual(["deploy", "new"]);
  });

  it("reads none in a folder that's a symbolic link, now or before the change: git has its pages under another name", async () => {
    const LINK = "the folder `docs`, where the pages are, is a symbolic link or a submodule here, or was one before the change, so who could see them then can't be told: give a folder of this repository as `knowledge_root`";
    const linked = (over: Record<string, string>) => {
      const g = fresh();
      g.write({ ".knowledge/config.yaml": CONFIG, CODEOWNERS: "* @acme/platform\n", "scripts/deploy.sh": SCRIPT, ...Object.fromEntries(Object.entries(over).map(([path, text]) => [path.replace("docs/", "handbook/"), text])) });
      symlinkSync("handbook", join(g.root, "docs"));
      g.commit("2026-10-15");
      g.git(["checkout", "-q", "-b", "change"]);
      return g;
    };
    const g = linked(SECRET);
    g.write({ "handbook/plan.md": opened["docs/plan.md"] });
    edit(g);
    await expect(run(g)).rejects.toThrow(LINK);
    // The change makes it a folder.
    rmSync(join(g.root, "docs"));
    g.git(["mv", "handbook", "docs"]);
    g.commit("2026-10-21");
    await expect(run(g)).rejects.toThrow(LINK);
    // The change makes the link, and takes it for the pages' folder: the page has another path there, and here another id.
    const to = shop({ "handbook/plan.md": SECRET["docs/plan.md"] }, { config: CONFIG.replace("docs", "handbook") });
    symlinkSync("handbook", join(to.root, "docs"));
    to.write({ ".knowledge/config.yaml": CONFIG, "handbook/plan.md": opened["docs/plan.md"].replace("id: plan", "id: other") });
    edit(to);
    await expect(run(to)).rejects.toThrow(LINK);
  });

  it("reads none in such a folder where there was no knowledge base before the change either: it can lead out of the repository", async () => {
    const outside = fresh();
    outside.write({ "plan.md": opened["docs/plan.md"] });
    const g = shop({}, { config: null });
    symlinkSync(outside.root, join(g.root, "docs"));
    g.write({ ".knowledge/config.yaml": CONFIG });
    edit(g);
    await expect(run(g)).rejects.toThrow("the folder `docs`, where the pages are, is a symbolic link or a submodule here");
  });

  it("says it can't tell where git has no config from before the change to read, which isn't the same as there being none", async () => {
    const g = shop(SECRET);
    const blob = g.git(["rev-parse", "main:.knowledge/config.yaml"]).trim();
    g.write({ ...opened, ".knowledge/config.yaml": `${CONFIG}site_url: https://docs.example.com\n` });
    edit(g);
    /** Takes an object out of the repository, as a partial clone lacks it. */
    const lose = (from: GitFixture, id: string) => rmSync(join(from.root, ".git/objects", id.slice(0, 2), id.slice(2)));
    lose(g, blob);
    await expect(run(g)).rejects.toThrow("couldn't read the config as it was before the change");
    // Nor a page: its text can be in another file now, which only its id then would say.
    const h = shop(SECRET);
    const was = h.git(["rev-parse", "main:docs/plan.md"]).trim();
    h.write({ "docs/plan.md": page({ id: "empty" }, "# Moved\n"), "docs/new.md": opened["docs/plan.md"] });
    edit(h);
    lose(h, was);
    await expect(run(h)).rejects.toThrow("couldn't read the pages as they were before the change");
    // Nor a whole folder.
    const k = shop(SECRET);
    const tree = k.git(["rev-parse", "main:.knowledge"]).trim();
    k.write({ ...opened, ".knowledge/config.yaml": `${CONFIG}site_url: https://docs.example.com\n` });
    edit(k);
    lose(k, tree);
    await expect(run(k)).rejects.toThrow("couldn't read the change");
    // Nor a config that isn't valid.
    const m = shop(SECRET, { config: "format: [\n" });
    m.write({ ...opened, ".knowledge/config.yaml": CONFIG });
    edit(m);
    await expect(run(m)).rejects.toThrow("couldn't read the config as it was before the change");
  });

  it("reads none where the pages were in a submodule before the change, whose history isn't this one's", async () => {
    for (const [at, root] of [["docs", "docs"], ["docs/theirs", "docs"], ["shared", "shared/docs"]] as const) {
      const g = shop({}, { config: CONFIG.replace("docs", root) });
      g.git(["checkout", "-q", "main"]);
      g.git(["update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},${at}`]);
      g.git(["-c", "user.name=t", "commit", "-q", "-m", "a submodule"]);
      g.git(["checkout", "-q", "-B", "change"]);
      g.git(["rm", "-q", "--cached", at]);
      g.write({ [`${at.length > root.length ? at : root}/plan.md`]: opened["docs/plan.md"] });
      edit(g);
      await expect(run(g), at).rejects.toThrow("is a symbolic link or a submodule here, or was one before the change");
    }
  });

  it("names no team by a hidden page's id", async () => {
    const g = shop({ "docs/plan.md": page({ id: "rb-plan", acl: "security" }, "# P\n"), ...deploy("Run `scripts/deploy.sh`.\n", { owner_team: "rb-plan" }) });
    edit(g);
    const r = await run(g);
    expect(r.pages).toMatchObject([{ id: "deploy", owner_team: "[restricted page]" }]);
    for (const text of [formatAffected(r), markdownAffected(r)]) expect(text).not.toContain("rb-plan");
  });
});

describe("the report", () => {
  it("says each page, whose it is, when it was verified, and what happened to each file", async () => {
    const g = shop({
      ...deploy("Then `scripts/other.sh`.\n", source("scripts/deploy.sh")),
      "docs/on-call.md": page({ id: "on-call", title: "On call" }, "Run `scripts/deploy.sh`.\n"),
      "docs/edited.md": page({ id: "edited", title: "Edited" }, "`scripts/deploy.sh`\n"),
      "docs/sec.md": page({ id: "sec-one", acl: "security" }, "`scripts/deploy.sh`\n"),
    });
    g.git(["mv", "scripts/deploy.sh", "scripts/ship.sh"]);
    g.remove("scripts/other.sh");
    g.write({ "docs/edited.md": page({ id: "edited", title: "Edited" }, "Was `scripts/deploy.sh`\n") });
    g.commit("2026-10-20");
    const r = await run(g);
    expect(formatAffected(r)).toBe(
      [
        "2 pages describe what this change touches. Check each is still right:",
        "",
        "docs/deploy.md: Deploy the shop (platform, verified 2026-10-15)",
        "  scripts/deploy.sh: moved to scripts/ship.sh, named in its sources",
        "  scripts/other.sh: removed, mentioned in its text",
        "",
        "docs/on-call.md: On call (platform, verified 2026-10-15)",
        "  scripts/deploy.sh: moved to scripts/ship.sh, mentioned in its text",
        "",
        "Updated in this change:",
        "  docs/edited.md: Edited",
        "",
        "1 more page isn't named here: not everyone can see it, or `docsworth lint` can't read it.",
      ].join("\n"),
    );
    expect(markdownAffected(r)).toBe(
      [
        "### Pages that describe what this change touches",
        "Check each is still right:",
        "- `Deploy the shop`, `docs/deploy.md` (`platform`, verified 2026-10-15)\n  - `scripts/deploy.sh`: moved to `scripts/ship.sh`, named in its sources\n  - `scripts/other.sh`: removed, mentioned in its text\n- `On call`, `docs/on-call.md` (`platform`, verified 2026-10-15)\n  - `scripts/deploy.sh`: moved to `scripts/ship.sh`, mentioned in its text",
        "Updated in this change:",
        "- `Edited`, `docs/edited.md`",
        "1 more page isn't named here: not everyone can see it, or `docsworth lint` can't read it.",
      ].join("\n\n"),
    );
  });

  const none: Affected = { base: "", head: "", pages: [], others: 0 };
  const one = (fm: Partial<Affected["pages"][number]> = {}): Affected["pages"][number] => ({ id: "a", title: "A", path: "docs/a.md", owner_team: "platform", status: "canonical", last_verified: "2026-10-15", updated: false, files: [{ path: "x.sh", change: "changed", named_in: "text" }], ...fm });

  it("is one line where no page is affected, and nothing at all in a summary", () => {
    expect(formatAffected(none)).toBe("No page describes what this change touches.");
    expect(markdownAffected(none)).toBe("");
    expect(formatAffected({ ...none, pages: [one({ updated: true })] })).toBe("Every page that describes what this change touches is updated in it.\n\nUpdated in this change:\n  docs/a.md: A");
  });

  it("shows ten of a page's files, and a hundred pages in a summary", () => {
    const files = Array.from({ length: 12 }, (_, i) => ({ path: `f${i}.sh`, change: "changed" as const, named_in: "text" as const }));
    const r = { ...none, pages: Array.from({ length: 101 }, (_, i) => one({ path: `docs/p${i}.md`, files })) };
    expect(formatAffected(r).match(/^ {2}and 2 more files$/gm)).toHaveLength(101);
    expect(formatAffected(r).match(/^ {2}f\d+\.sh: /gm)).toHaveLength(1010);
    expect(markdownAffected(r)).toContain("\n- and 1 more page: run `docsworth affected` to see them all");
    expect(markdownAffected(r).match(/^- `/gm)).toHaveLength(100);
  });

  it("gives what a pull request writes as text alone: no markup, link, mention or line of its own", () => {
    const hostile = ["<img src=x onerror=1>", "@acme/platform", "[x](https://evil.example)", "`` ` @acme", "`", "a\n\n# Heading", "https://evil.example", "\u001b[2J\u202egpj.exe", "a|b", "#1", " ", "\\`<b>"];
    const r = { ...none, pages: hostile.map((text) => one({ title: text, path: text, files: [{ path: text, change: "moved", to: text, named_in: "text" }] })) };
    const html = new HtmlRenderer().render(new Parser().parse(markdownAffected(r)));
    // Outside code, what's left is the report's own words.
    const outside = html.replace(/<code>[^<]*<\/code>/g, "·");
    expect(outside).toBe(
      `<h3>Pages that describe what this change touches</h3>\n<p>Check each is still right:</p>\n<ul>\n${"<li>·, · (·, verified 2026-10-15)\n<ul>\n<li>·: moved to ·, mentioned in its text</li>\n</ul>\n</li>\n".repeat(hostile.length)}</ul>\n`,
    );
    const inside = [...html.matchAll(/<code>([^<]*)<\/code>/g)].map((m) => m[1]!.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
    expect(inside.filter((_, i) => i % 5 === 0)).toEqual(hostile.map((t) => t.replaceAll("\n", "\\x0a").replace("\u001b", "\\x1b").replace("\u202e", "\\u202e")));
    expect(formatAffected(r).split("\n")).toHaveLength(1 + 3 * hostile.length);
    // eslint-disable-next-line no-control-regex
    expect(formatAffected(r)).not.toMatch(/[\u001b\u202e]/);
  });
});

describe("the command", () => {
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "affected", ...args], { encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  it("exits 0 whatever it finds, 1 with --fail where a page names a changed file in `sources`, and 2 where it can't tell", () => {
    const g = shop({ ...deploy("# D\n", source("scripts/deploy.sh")), "docs/text.md": page({ id: "text" }, "`scripts/other.sh`\n"), "docs/sec.md": page({ id: "sec-one", acl: "security", ...source("scripts/other.sh") }) });
    edit(g, "scripts/other.sh");
    // Only mentioned, and in a page not everyone can see: neither fails.
    const mentioned = cli(g.root, "--base", "main", "--fail");
    expect(mentioned).toMatchObject({ code: 0, err: "" });
    expect(mentioned.out).toMatch(/^1 page describes what this change touches\. Check it's still right:\n\ndocs\/text\.md: /);
    edit(g);
    expect(cli(g.root, "--base", "main").code).toBe(0);
    const failing = cli(g.root, "--base", "main", "--fail", "--json");
    expect(failing).toMatchObject({ code: 1, err: "docsworth: --fail: 1 page this change doesn't edit: docs/deploy.md\n" }); // the one of two
    expect(JSON.parse(failing.out)).toMatchObject({ others: 1, pages: [{ id: "deploy" }, { id: "text" }] });
    g.write(deploy("# Deploy\n", source("scripts/deploy.sh")));
    g.commit("2026-10-21");
    expect(cli(g.root, "--base", "main", "--fail").code).toBe(0);

    expect(cli(g.root)).toEqual({ code: 2, out: "", err: "docsworth: affected needs --base <ref>: the branch the change goes into, such as origin/main\n" });
    expect(cli(g.root, "--base", "no\u001bpe")).toMatchObject({ code: 2, out: "", err: expect.stringMatching(/^docsworth: no commit here is called `no\\x1bpe`: fetch it first/) });
    expect(cli(join(g.root, "scripts"), "--base", "main")).toMatchObject({ code: 2, err: expect.stringContaining("(run `docsworth init`)") });
  }, 120_000);

  it("says nothing on stderr of a hidden page's YAML, which a parser's warning would quote", () => {
    // `!x` is a tag YAML doesn't know: the page loads, and the parser warns with the line. Read now, before the change, and in a verified copy.
    const odd = (fm: Record<string, unknown>) => page({ id: "sec-one", acl: "security", ...fm }, "`scripts/deploy.sh`\n").replace("title: ", "title: !x The vault, ");
    const g = shop({ "docs/sec.md": odd({ status: "draft" }), ".knowledge/verified/sec-one.md": odd({}) }, { config: CONFIG.replace("  repo: acme/shop\n", "") });
    g.write({ "docs/sec.md": odd({ status: "draft", description: "More" }) });
    edit(g);
    expect(cli(g.root, "--base", "main")).toEqual({ code: 0, out: "No page describes what this change touches.\n", err: "" });
  }, 60_000);

  it("prints nothing in a summary where there's nothing to say", () => {
    const g = shop(deploy("# D\n"));
    edit(g);
    expect(cli(g.root, "--base", "main", "--markdown", "--fail")).toEqual({ code: 0, out: "", err: "" });
  }, 60_000);
});
