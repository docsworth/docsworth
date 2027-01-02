import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { GIT, type GitRunner } from "../src/core/git.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { KnowledgeService, type ToolError } from "../src/core/service.js";
import { parseConfig } from "../src/core/config.js";
import { OUTSIDE, snapshot } from "../src/core/store.js";
import { gitAt } from "./git-fixture.js";
import { DEFAULT_CODEOWNERS, DEFAULT_CONFIG, fixedIdentity, NOW, page } from "./helpers.js";

// ui_history: a page's commits without their subjects, and a change's two sides, each redacted
// against the pages as they were at its commit as well as today, withheld where it isn't this
// page or the reader couldn't see it, and tainting with what it shows.

const SAM: Identity = { mode: "github", login: "sam", teams: new Set(["security"]), repoAccess: true, canWrite: true };
const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** What a test builds history with: commits of a checkout, or snapshots of a folder outside git. */
interface Fixture {
  root: string;
  write(files: Record<string, string>): void;
  remove(...paths: string[]): void;
  commit(date: string, subject?: string, author?: string): string | Promise<string>;
}
type Mode = "checkout" | "store";
const MODES: Mode[] = ["checkout", "store"];
let mode: Mode = "checkout";

function gitKb() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-ui-history-")));
  made.push(root);
  const g = gitAt(root);
  g.write({ ".knowledge/config.yaml": DEFAULT_CONFIG, CODEOWNERS: DEFAULT_CODEOWNERS, "knowledge/index.md": page({ id: "index", title: "Index" }) });
  return g;
}

/**
 * The same files and dates, kept by the folder's hidden store instead (local mode outside git): each
 * commit is a snapshot by that author at that date. The suites below run against both, and must
 * answer alike.
 */
function storeKb(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-ui-history-store-")));
  made.push(root);
  const fx: Fixture = {
    root,
    write(files) {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      }
    },
    remove(...paths) {
      for (const p of paths) rmSync(join(root, p), { recursive: true, force: true });
    },
    async commit(date, _subject, author = "Tess Tester") {
      // The default config's knowledge root, whatever the folder's config says now (a case writes
      // one that doesn't parse): all of `knowledge/`, as `git add -A` takes it in the checkout.
      await snapshot(root, parseConfig(DEFAULT_CONFIG), author, { now: new Date(`${date}T12:00:00Z`) });
      return readFileSync(join(root, ".knowledge", "git", "refs", "heads", "main"), "utf8").trim();
    },
  };
  fx.write({ ".knowledge/config.yaml": DEFAULT_CONFIG, CODEOWNERS: DEFAULT_CODEOWNERS, "knowledge/index.md": page({ id: "index", title: "Index" }) });
  return fx;
}

const kb = (): Fixture => (mode === "store" ? storeKb() : gitKb());
const local = (root: string) => new KnowledgeService(root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
const sam = (root: string) => new KnowledgeService(root, fixedIdentity(SAM), () => NOW);
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);
const deploy = (body: string, fm: Record<string, unknown> = {}) => page({ id: "deploy", title: "Deploy", ...fm }, `# Deploy\n\n${body}\n`);
type Side = { title?: string; body?: string; withheld?: true; absent?: true; fields?: Record<string, unknown> };
const sides = async (s: KnowledgeService, commit: string) => (await s.uiHistory({ id: "deploy", commit })) as unknown as { before: Side; after: Side };

describe.each(MODES)("ui_history: the list (%s)", (m) => {
  beforeEach(() => void (mode = m));

  it("names each change by date, author and sha, never its subject, newest first, with a limit", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("v1"), "knowledge/keys.md": page({ id: "keys", title: "Payments key rotation", acl: "security" }) });
    const c1 = await g.commit("2026-08-01", "Add Payments key rotation", "Ana");
    g.write({ "knowledge/deploy.md": deploy("v2") });
    const c2 = await g.commit("2026-09-01", "Link deploy to Payments key rotation", "Bo");
    const h = await local(g.root).uiHistory({ id: "deploy" });
    expect(h).toEqual({ checked: true, commits: [{ sha: c2, date: "2026-09-01", author: "Bo" }, { sha: c1, date: "2026-08-01", author: "Ana" }], more: false });
    expect(JSON.stringify(h)).not.toMatch(/Payments key rotation|Link deploy/);
    expect(await local(g.root).uiHistory({ id: "deploy", limit: 1 })).toEqual({ checked: true, commits: [{ sha: c2, date: "2026-09-01", author: "Bo" }], more: true });
  });

  it("stops where the path held another page, or one the reader can't see", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": page({ id: "old-secret", title: "Old secret", acl: "security" }) });
    const c1 = await g.commit("2026-07-01");
    g.write({ "knowledge/deploy.md": page({ id: "something-else", title: "Else" }) });
    const c2 = await g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("v1") });
    const c3 = await g.commit("2026-09-01");
    expect((await local(g.root).uiHistory({ id: "deploy" })).commits).toEqual([{ sha: c3, date: "2026-09-01", author: "Tess Tester" }]);
    // A change the list cut off can't be opened: it was another page's.
    for (const c of [c1, c2]) expect(await rejection(local(g.root).uiHistory({ id: "deploy", commit: c }))).toMatchObject({ code: "not_found", message: `no change \`${c}\` to \`deploy\`` });
  });

  it("reads a page's versions only as far as the answer needs", async () => {
    const g = kb();
    for (let i = 0; i < 30; i++) {
      g.write({ "knowledge/deploy.md": deploy(`v${i}`) });
      await g.commit(`2026-0${1 + Math.floor(i / 10)}-${String(1 + (i % 10)).padStart(2, "0")}`);
    }
    const read: number[] = [];
    const counting: GitRunner = {
      run: (cwd, args, opts) => {
        if (args[0] === "cat-file" && args[1] === "--batch-check") read.push(String(opts?.input ?? "").split("\n").filter(Boolean).length);
        return GIT.run(cwd, args, opts);
      },
      lines: GIT.lines,
    };
    const s = local(g.root);
    (s as unknown as { git: GitRunner }).git = counting;
    const h = (await s.uiHistory({ id: "deploy", limit: 5 })) as { commits: unknown[]; more: boolean };
    expect(h.commits).toHaveLength(5);
    expect(h.more).toBe(true);
    // One batch of eight: enough to show five and know there are more.
    expect(read).toEqual([8]);
  });

  it("stops where the page had another audience, so its commits taint nothing they don't show", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("secret v1", { acl: "security" }) });
    await g.commit("2026-07-01");
    g.write({ "knowledge/deploy.md": deploy("public v2") });
    const c2 = await g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("public v3") });
    const c3 = await g.commit("2026-09-01");
    const s = sam(g.root);
    expect((await s.uiHistory({ id: "deploy" })).commits?.map((c) => c.sha)).toEqual([c3, c2]);
    expect(taintOf(s)).toEqual([]);
  });

  it("refuses a commit outside the page's list, from another file or unknown, alike", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("v1") });
    await g.commit("2026-08-01");
    g.write({ "knowledge/other.md": page({ id: "other", title: "Other" }) });
    const other = await g.commit("2026-09-01");
    const fromOther = await rejection(local(g.root).uiHistory({ id: "deploy", commit: other }));
    expect(fromOther).toMatchObject({ code: "not_found", message: `no change \`${other}\` to \`deploy\`` });
    for (const commit of ["b".repeat(40), "c".repeat(64), "abc", "B".repeat(40)])
      expect(await rejection(local(g.root).uiHistory({ id: "deploy", commit }))).toMatchObject({ code: "not_found", message: `no change \`${commit}\` to \`deploy\`` });
  });
});

describe.each(MODES)("ui_history: a change's sides (%s)", (m) => {
  beforeEach(() => void (mode = m));

  it("shows an add's before as absent, and a delete's after; the body and fields of each side shown", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("v1", { applies_to: ["service:payments"] }) });
    const add = await g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("v2", { status: "draft" }) });
    const edit = await g.commit("2026-09-01");
    const a = await sides(local(g.root), add);
    expect(a.before).toEqual({ absent: true });
    expect(a.after.body).toContain("v1");
    const e = await sides(local(g.root), edit);
    expect(e.before.body).toContain("v1");
    expect(e.after.body).toContain("v2");
    expect(e.after.fields).toEqual({ type: "guide", status: "draft", owner_team: "platform", acl: "internal", review_every: "90d", last_verified: "2026-10-15", applies_to: [], description: null, supersedes: [], sources: 0, source_of_truth: null });
    expect(e.before.fields).toMatchObject({ status: "canonical", applies_to: ["service:payments"] });
  });

  it("redacts both sides' links to a page the reader can't see now", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }), "knowledge/deploy.md": deploy("See [Payments key rotation](keys.md).") });
    await g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("See [Payments key rotation](keys.md) first.") });
    const c = await g.commit("2026-09-01");
    const s = await sides(local(g.root), c);
    for (const side of [s.before, s.after]) {
      expect(side.body).toContain("[restricted page]");
      expect(side.body).not.toContain("Payments key rotation");
    }
    expect((await sides(sam(g.root), c)).before.body).toContain("Payments key rotation");
  });

  it("redacts a link to a path that held a hidden page then, though a visible page holds it now", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }), "knowledge/deploy.md": deploy("See [Payments key rotation](keys.md).") });
    const c = await g.commit("2026-08-01");
    g.write({ "knowledge/keys.md": page({ id: "keys-public", title: "Public keys" }), "knowledge/deploy.md": deploy("See the keys page.") });
    await g.commit("2026-09-01");
    const s = await sides(local(g.root), c);
    expect(s.after.body).toContain("[restricted page]");
    expect(s.after.body).not.toContain("Payments key rotation");
  });

  it("redacts a link to a page visible then and hidden now, at its path or moved under another", async () => {
    const laters: Record<string, string>[] = [
      { "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }) },
      { "knowledge/security/keys.md": page({ id: "keys", title: "Keys", acl: "security" }) },
    ];
    for (const later of laters) {
      const g = kb();
      g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys" }), "knowledge/deploy.md": deploy("See [Payments key rotation](keys.md).") });
      const c = await g.commit("2026-08-01");
      g.remove("knowledge/keys.md");
      g.write({ ...later, "knowledge/deploy.md": deploy("Nothing now.") });
      await g.commit("2026-09-01");
      expect((await sides(local(g.root), c)).after.body).not.toContain("Payments key rotation");
      const s = sam(g.root);
      expect((await sides(s, c)).after.body).toContain("Payments key rotation");
      expect(taintOf(s)).toEqual(["security"]);
    }
  });

  it("resolves an old side's relative routes from the page's URL then, not its URL now", async () => {
    const g = kb();
    g.write({
      "knowledge/deploy.md": page({ id: "deploy", title: "Deploy", slug: "/old/reader" }, "# Deploy\n\nSee [Secret rotation procedure](keys).\n"),
      "knowledge/old-keys.md": page({ id: "old-keys", title: "Old keys", slug: "/old/keys", acl: "security" }),
      "knowledge/new-keys.md": page({ id: "new-keys", title: "New keys", slug: "/new/keys" }),
    });
    const c = await g.commit("2026-08-01");
    g.remove("knowledge/old-keys.md");
    g.write({ "knowledge/deploy.md": page({ id: "deploy", title: "Deploy", slug: "/new/reader" }, "# Deploy\n\nNothing now.\n") });
    await g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after.body).not.toContain("Secret rotation procedure");
  });

  it("redacts an old side against the docs site its config named then, as well as today's", async () => {
    const g = kb();
    const cfg = (site: string) => `format: 1\nknowledge_root: knowledge\nsite_url: ${site}\ngithub:\n  org: acme\n`;
    g.write({
      ".knowledge/config.yaml": cfg("https://old-docs.example.com"),
      "knowledge/vault.md": page({ id: "vault", title: "Vault", slug: "/vault-key", acl: "security" }),
      "knowledge/deploy.md": deploy("See [Secret rotation procedure](https://old-docs.example.com/vault-key)."),
    });
    const c = await g.commit("2026-08-01");
    g.write({ ".knowledge/config.yaml": cfg("https://new-docs.example.com"), "knowledge/deploy.md": deploy("Nothing now.") });
    await g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after.body).not.toContain("Secret rotation procedure");
    const s = sam(g.root);
    expect((await sides(s, c)).after.body).toContain("Secret rotation procedure");
    // A URL names no repo path, so only the per-team comparison can taint: sam's text without
    // security would have hidden it.
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("withholds a side whose commit's config can't be read: how its links were read then is unknown", async () => {
    const g = kb();
    g.write({ ".knowledge/config.yaml": "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\npolciy: {}\n", "knowledge/deploy.md": deploy("v1") });
    const c = await g.commit("2026-08-01");
    g.write({ ".knowledge/config.yaml": "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n", "knowledge/deploy.md": deploy("v2") });
    await g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after).toEqual({ withheld: true });
  });

  it("withholds a side whose commit had another knowledge root: pages outside today's weren't listed", async () => {
    const g = kb();
    const cfg = (root: string) => `format: 1\nknowledge_root: ${root}\ngithub:\n  org: acme\n`;
    g.write({
      ".knowledge/config.yaml": cfg("knowledge"),
      "knowledge/vault.md": page({ id: "vault", title: "Vault", slug: "/vault", acl: "security" }),
      "knowledge/public/deploy.md": deploy("See [Secret rotation procedure](/vault)."),
    });
    const c = await g.commit("2026-08-01");
    g.write({ ".knowledge/config.yaml": cfg("knowledge/public"), "knowledge/public/index.md": page({ id: "index", title: "Index" }), "knowledge/public/vault.md": page({ id: "vault-public", title: "Vault", slug: "/vault" }), "knowledge/public/deploy.md": deploy("Nothing now.") });
    await g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after).toEqual({ withheld: true });
  });

  it("doesn't let an old version stand in for a page that doesn't load now", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys" }), "knowledge/deploy.md": deploy("See [Old keys procedure](keys.md).") });
    const c = await g.commit("2026-08-01");
    g.remove("knowledge/keys.md");
    g.write({ "knowledge/security/keys.md": page({ id: "keys", title: "Keys", acl: "security", type: "not-a-type" }), "knowledge/deploy.md": deploy("Nothing now.") });
    await g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after.body).not.toContain("Old keys procedure");
  });

  it("counts the pages it reads against the cap, not every file that changed since", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("v1") });
    const c = await g.commit("2026-08-01");
    g.write(Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`knowledge/images/i${i}.png`, `png ${i}`])));
    await g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after.body).toContain("v1");
  });

  it("redacts the same after the page itself was read in that session", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }), "knowledge/deploy.md": deploy("See [Payments key rotation](keys.md).") });
    const c = await g.commit("2026-08-01");
    g.write({ "knowledge/keys.md": page({ id: "keys-public", title: "Public keys" }), "knowledge/deploy.md": deploy("See the keys page.") });
    await g.commit("2026-09-01");
    const s = local(g.root);
    await s.uiPage({ id: "deploy" });
    expect((await sides(s, c)).after.body).not.toContain("Payments key rotation");
  });

  it("redacts a link to a hidden page that's been deleted since", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }), "knowledge/deploy.md": deploy("See [Payments key rotation](keys.md).") });
    const c = await g.commit("2026-08-01");
    g.remove("knowledge/keys.md");
    g.write({ "knowledge/deploy.md": deploy("Nothing now.") });
    await g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after.body).not.toContain("Payments key rotation");
  });

  it("shows only supersedes ids of pages visible now", async () => {
    const g = kb();
    g.write({ "knowledge/old.md": page({ id: "old-secret", acl: "security" }), "knowledge/legacy.md": page({ id: "legacy" }), "knowledge/deploy.md": deploy("v1", { supersedes: ["old-secret", "legacy", "never-a-page"] }) });
    const c = await g.commit("2026-08-01");
    g.remove("knowledge/old.md");
    await g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after.fields!.supersedes).toEqual(["legacy"]);
  });

  it("taints a shown side with the pages its supersedes names, which no text shows", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }), "knowledge/deploy.md": deploy("v1", { supersedes: ["keys"] }) });
    const c = await g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("v2") });
    await g.commit("2026-09-01");
    const s = sam(g.root);
    expect((await sides(s, c)).after.fields!.supersedes).toEqual(["keys"]);
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("withholds a side that isn't this page, or one the reader couldn't see, as one value", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("secret v1", { acl: "security" }) });
    await g.commit("2026-07-01");
    g.write({ "knowledge/deploy.md": deploy("public v2") });
    const toPublic = await g.commit("2026-08-01");
    const hidden = (await sides(local(g.root), toPublic)).before;
    // sam could see it: shown, and the tab tainted by the audience it had then.
    const s = sam(g.root);
    expect((await sides(s, toPublic)).before.body).toContain("secret v1");
    expect(taintOf(s)).toEqual(["security"]);

    const h = kb();
    h.write({ "knowledge/deploy.md": page({ id: "another", title: "Another" }) });
    await h.commit("2026-07-01");
    h.write({ "knowledge/deploy.md": deploy("v2") });
    const fromAnother = await h.commit("2026-08-01");
    const another = (await sides(local(h.root), fromAnother)).before;

    const k = kb();
    k.write({ "knowledge/deploy.md": "not a page at all" });
    await k.commit("2026-07-01");
    k.write({ "knowledge/deploy.md": deploy("v2") });
    const fromText = await k.commit("2026-08-01");
    const text = (await sides(local(k.root), fromText)).before;

    expect(hidden).toEqual({ withheld: true });
    expect(another).toEqual(hidden);
    expect(text).toEqual(hidden);
  });

  it("withholds a side when a page it may link to can't be read as it was then (too large)", async () => {
    const g = kb();
    const big = page({ id: "big-secret", title: "Big", acl: "security", slug: "/big" }, `# Big\n\n${"x".repeat(1024 * 1024 + 10)}\n`);
    g.write({ "knowledge/big.md": big, "knowledge/deploy.md": deploy("See [the big one](big.md).") });
    const c = await g.commit("2026-08-01");
    g.remove("knowledge/big.md");
    g.write({ "knowledge/deploy.md": deploy("Nothing now.") });
    await g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after).toEqual({ withheld: true });
  });

  it("taints with what a side shows: the pages it links to, and the teams its text names", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }), "knowledge/deploy.md": deploy("v1") });
    await g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("See [the keys](keys.md).") });
    const c = await g.commit("2026-09-01");
    const s = sam(g.root);
    await s.uiHistory({ id: "deploy" });
    expect(taintOf(s)).toEqual([]);
    await s.uiHistory({ id: "deploy", commit: c });
    expect(taintOf(s)).toEqual(["security"]);
  });
});

type At = { commit: Record<string, unknown>; version: Side; links: Record<string, string>; attachments: number; path: string; acl: string };
const at = async (s: KnowledgeService, sha: string) => (await s.uiHistory({ id: "deploy", at: sha })) as unknown as At;
const between = async (s: KnowledgeService, from: string, commit: string) => (await s.uiHistory({ id: "deploy", from, commit })) as unknown as { before: Side; after: Side };

describe.each(MODES)("ui_history: a version, and two compared (%s)", (m) => {
  beforeEach(() => void (mode = m));

  it("gives the page as a commit left it, with its date and author and no subject, and any two of them", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("v1", { title: "Deploy it" }) });
    const c1 = await g.commit("2026-07-01", "Payments key rotation", "Ana");
    g.write({ "knowledge/deploy.md": deploy("v2") });
    const c2 = await g.commit("2026-08-01", "s", "Bo");
    g.write({ "knowledge/deploy.md": deploy("v3") });
    const c3 = await g.commit("2026-09-01", "s", "Cy");
    const old = await at(local(g.root), c1);
    expect(old).toEqual({
      checked: true,
      commit: { sha: c1, date: "2026-07-01", author: "Ana" },
      version: { title: "Deploy it", body: expect.stringContaining("v1"), fields: expect.objectContaining({ status: "canonical", owner_team: "platform" }) },
      links: {},
      attachments: 0,
      // For a restore: what would be broken, and the page's version now.
      broken: [],
      now: expect.stringMatching(/^[0-9a-f]{40}/),
      path: "knowledge/deploy.md",
      acl: "internal",
    });
    expect(JSON.stringify(old)).not.toContain("Payments");
    // Not neighbours, and either way round.
    const [a, b] = [await between(local(g.root), c1, c3), await between(local(g.root), c3, c1)];
    expect([a.before.body, a.after.body].map((t) => /v\d/.exec(t!)![0])).toEqual(["v1", "v3"]);
    expect([b.before.body, b.after.body].map((t) => /v\d/.exec(t!)![0])).toEqual(["v3", "v1"]);
    // One change's own sides are its neighbours'.
    expect(await between(local(g.root), c1, c2)).toEqual({ checked: true, ...(await sides(local(g.root), c2)), path: "knowledge/deploy.md", acl: "internal" });
  });

  it("refuses a commit outside the page's list, unknown or malformed, alike, for each of them", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("secret", { acl: "security" }) });
    const other = await g.commit("2026-07-01");
    g.write({ "knowledge/deploy.md": deploy("v1") });
    const mine = await g.commit("2026-08-01");
    for (const s of [local(g.root), sam(g.root)]) {
      for (const sha of [other, "a".repeat(40), "HEAD"]) {
        const refused = { code: "not_found", message: `no change \`${sha}\` to \`deploy\`` };
        expect(await rejection(s.uiHistory({ id: "deploy", at: sha }))).toMatchObject(refused);
        expect(await rejection(s.uiHistory({ id: "deploy", from: sha, commit: mine }))).toMatchObject(refused);
        expect(await rejection(s.uiHistory({ id: "deploy", from: mine, commit: sha }))).toMatchObject(refused);
      }
      expect(taintOf(s)).toEqual([]);
      for (const args of [{ from: mine }, { at: mine, commit: mine }, { at: mine, from: mine, commit: mine }]) expect(await rejection(s.uiHistory({ id: "deploy", ...args }))).toMatchObject({ code: "invalid" });
    }
  });

  it("redacts a version against the pages as they were then and as they are now", async () => {
    const g = kb();
    g.write({
      "knowledge/deploy.md": deploy("See [the vault](a.md), [the plan](b.md) and [the rest](c.md)."),
      "knowledge/a.md": page({ id: "a", title: "A", acl: "security" }),
      "knowledge/b.md": page({ id: "b", title: "B" }),
      "knowledge/c.md": page({ id: "c", title: "C" }),
    });
    const c1 = await g.commit("2026-07-01");
    g.write({ "knowledge/deploy.md": deploy("v2"), "knowledge/a.md": page({ id: "a2", title: "A2" }), "knowledge/b.md": page({ id: "b", title: "B", acl: "security" }) });
    const c2 = await g.commit("2026-08-01");
    const old = await at(local(g.root), c1);
    expect(old.version.body).not.toMatch(/the vault|the plan/);
    expect(old.version.body).toContain("[the rest](c.md)");
    expect(old.links).toEqual({ "knowledge/c.md": "c" });
    expect((await between(local(g.root), c1, c2)).before.body).toBe(old.version.body);
    // One who may see them sees them, and is tainted.
    const s = sam(g.root);
    const seen = await at(s, c1);
    expect(seen.version.body).toContain("the plan");
    expect(taintOf(s)).toEqual(["security"]);
    // The other version alone taints with nothing: only what's asked for is read.
    const t = sam(g.root);
    await at(t, c2);
    expect(taintOf(t)).toEqual([]);
  });

  it("sends a link to the page that was there then, where it is now, never to another that took its path", async () => {
    const g = kb();
    g.write({
      "knowledge/deploy.md": deploy("[moved](moved.md) [taken](taken.md) [gone](gone.md) [same](same.md) [later](later.md) [itself](deploy.md)"),
      "knowledge/moved.md": page({ id: "moved", title: "Moved" }),
      "knowledge/taken.md": page({ id: "taken", title: "Taken" }),
      "knowledge/gone.md": page({ id: "gone", title: "Gone" }),
      "knowledge/same.md": page({ id: "same", title: "Same" }),
    });
    const c1 = await g.commit("2026-07-01");
    g.remove("knowledge/moved.md", "knowledge/gone.md");
    g.write({
      "knowledge/deploy.md": deploy("v2"),
      "knowledge/new/moved.md": page({ id: "moved", title: "Moved" }),
      "knowledge/moved.md": page({ id: "squatter", title: "Squatter" }),
      "knowledge/taken.md": page({ id: "usurper", title: "Usurper" }),
      "knowledge/same.md": page({ id: "same", title: "Same, edited" }),
      "knowledge/later.md": page({ id: "later", title: "Later" }),
    });
    await g.commit("2026-08-01");
    expect((await at(local(g.root), c1)).links).toEqual({ "knowledge/moved.md": "moved", "knowledge/same.md": "same", "knowledge/later.md": "later" });
  });

  it("taints with today's audience of a page its link leads to, though it was for everyone then and at another path", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("[b](b.md)"), "knowledge/b.md": page({ id: "b", title: "B" }) });
    const c1 = await g.commit("2026-07-01");
    g.remove("knowledge/b.md");
    g.write({ "knowledge/deploy.md": deploy("v2"), "knowledge/c.md": page({ id: "b", title: "B", acl: "security" }) });
    await g.commit("2026-08-01");
    const s = sam(g.root);
    expect((await at(s, c1)).links).toEqual({ "knowledge/b.md": "b" });
    expect(taintOf(s)).toEqual(["security"]);
    // And someone it's hidden from is shown neither the link nor where it led.
    const outsider = await at(local(g.root), c1);
    expect([outsider.links, (outsider.version as { body: string }).body]).toEqual([{}, expect.stringContaining("[restricted page]")]);
  });

  it("withholds a version as one value, and gives nothing else of it", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("[x](a.assets/x.png) [b](b.md)"), "knowledge/b.md": page({ id: "b", title: "B" }), ".knowledge/config.yaml": "format: 1\nknowledge_root: [\n" });
    const c1 = await g.commit("2026-07-01");
    g.write({ "knowledge/deploy.md": deploy("v2"), ".knowledge/config.yaml": DEFAULT_CONFIG });
    const c2 = await g.commit("2026-08-01");
    expect(await at(local(g.root), c1)).toMatchObject({ version: { withheld: true }, links: {}, attachments: 0 });
    expect(await between(local(g.root), c1, c2)).toMatchObject({ before: { withheld: true }, after: { title: "Deploy" } });
  });

  it("counts the attachments a version names, each once, and says when the page wasn't there", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("![x](deploy.assets/x.png) [x](./deploy.assets/x.png) [y](deploy.assets/y.pdf) ![z](https://example.com/z.png)") });
    const c1 = await g.commit("2026-07-01");
    g.remove("knowledge/deploy.md");
    const c2 = await g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("v2") });
    await g.commit("2026-09-01");
    expect(await at(local(g.root), c1)).toMatchObject({ attachments: 2 });
    expect(await at(local(g.root), c2)).toMatchObject({ version: { absent: true }, links: {}, attachments: 0 });
  });
});

describe("ui_history: which history a folder has", () => {
  // Local mode outside git reads the folder's hidden history (docs/format-spec.md, local mode); this
  // test said `checked: false` there until that existed. GitHub mode outside git still has none.
  it("reads the folder's hidden history outside git in local mode, and is checked: false in GitHub mode", async () => {
    const g = storeKb();
    g.write({ "knowledge/deploy.md": deploy("v1") });
    const h = await local(g.root).uiHistory({ id: "deploy" });
    expect(h).toMatchObject({ checked: true, more: false });
    expect((h as { commits: { author: string }[] }).commits.map((c) => c.author)).toEqual([OUTSIDE]);
    const gh = gitKb();
    gh.write({ ".knowledge/config.yaml": `${DEFAULT_CONFIG}  repo: acme/knowledge\n`, "knowledge/deploy.md": deploy("v1") });
    expect(await local(gh.root).uiHistory({ id: "deploy" })).toEqual({ checked: false, commits: [], more: false, why: "the served folder isn't a git checkout with commits" });
    expect(existsSync(join(gh.root, ".knowledge", "git"))).toBe(false);
  });

  it("isn't read on a partial clone by a git that would fetch, list or change", async () => {
    const g = gitKb();
    g.write({ "knowledge/deploy.md": deploy("v1") });
    const c = await g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("v2") });
    await g.commit("2026-09-01");
    const clone = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-ui-partial-")));
    made.push(clone);
    execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${g.root}`, clone], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    const calls: string[][] = [];
    const older: GitRunner = {
      run: (cwd, args, opts) => (calls.push(args), args[0] === "--version" ? Promise.resolve({ status: 0, stdout: Buffer.from("git version 2.43.0\n"), stderr: "" }) : GIT.run(cwd, args, opts)),
      lines: (cwd, args, on, sep) => (calls.push(args), GIT.lines(cwd, args, on, sep)),
    };
    const s = local(clone);
    (s as unknown as { git: GitRunner }).git = older;
    const why = "this is a partial clone, and git 2.43.0 can't be kept from fetching what it lacks (2.44.1, 2.45.1, and 2.46 or later can)";
    expect(await s.uiHistory({ id: "deploy" })).toEqual({ checked: false, commits: [], more: false, why });
    // A change asked for is refused with why, not answered in the list's shape.
    expect(await rejection(s.uiHistory({ id: "deploy", commit: c }))).toMatchObject({ code: "unavailable", message: why });
    // Nothing that reads an object ran.
    expect(calls.filter((a) => ["log", "cat-file", "ls-tree"].includes(a[0]!))).toEqual([]);
  });
});
