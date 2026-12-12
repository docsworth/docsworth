import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { GIT, type GitRunner } from "../src/core/git.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { KnowledgeService, type ToolError } from "../src/core/service.js";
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

function kb() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "docsworth-ui-history-")));
  made.push(root);
  const g = gitAt(root);
  g.write({ ".knowledge/config.yaml": DEFAULT_CONFIG, CODEOWNERS: DEFAULT_CODEOWNERS, "knowledge/index.md": page({ id: "index", title: "Index" }) });
  return g;
}
const local = (root: string) => new KnowledgeService(root, fixedIdentity(LOCAL_IDENTITY), () => NOW);
const sam = (root: string) => new KnowledgeService(root, fixedIdentity(SAM), () => NOW);
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ToolError);
const deploy = (body: string, fm: Record<string, unknown> = {}) => page({ id: "deploy", title: "Deploy", ...fm }, `# Deploy\n\n${body}\n`);
type Side = { title?: string; body?: string; withheld?: true; absent?: true; fields?: Record<string, unknown> };
const sides = async (s: KnowledgeService, commit: string) => (await s.uiHistory({ id: "deploy", commit })) as unknown as { before: Side; after: Side };

describe("ui_history: the list", () => {
  it("names each change by date, author and sha, never its subject, newest first, with a limit", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("v1"), "knowledge/keys.md": page({ id: "keys", title: "Payments key rotation", acl: "security" }) });
    const c1 = g.commit("2026-08-01", "Add Payments key rotation", "Ana");
    g.write({ "knowledge/deploy.md": deploy("v2") });
    const c2 = g.commit("2026-09-01", "Link deploy to Payments key rotation", "Bo");
    const h = await local(g.root).uiHistory({ id: "deploy" });
    expect(h).toEqual({ checked: true, commits: [{ sha: c2, date: "2026-09-01", author: "Bo" }, { sha: c1, date: "2026-08-01", author: "Ana" }], more: false });
    expect(JSON.stringify(h)).not.toMatch(/Payments key rotation|Link deploy/);
    expect(await local(g.root).uiHistory({ id: "deploy", limit: 1 })).toEqual({ checked: true, commits: [{ sha: c2, date: "2026-09-01", author: "Bo" }], more: true });
  });

  it("stops where the path held another page, or one the reader can't see", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": page({ id: "old-secret", title: "Old secret", acl: "security" }) });
    const c1 = g.commit("2026-07-01");
    g.write({ "knowledge/deploy.md": page({ id: "something-else", title: "Else" }) });
    const c2 = g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("v1") });
    const c3 = g.commit("2026-09-01");
    expect((await local(g.root).uiHistory({ id: "deploy" })).commits).toEqual([{ sha: c3, date: "2026-09-01", author: "Tess Tester" }]);
    // A change the list cut off can't be opened: it was another page's.
    for (const c of [c1, c2]) expect(await rejection(local(g.root).uiHistory({ id: "deploy", commit: c }))).toMatchObject({ code: "not_found", message: `no change \`${c}\` to \`deploy\`` });
  });

  it("reads a page's versions only as far as the answer needs", async () => {
    const g = kb();
    for (let i = 0; i < 30; i++) {
      g.write({ "knowledge/deploy.md": deploy(`v${i}`) });
      g.commit(`2026-0${1 + Math.floor(i / 10)}-${String(1 + (i % 10)).padStart(2, "0")}`);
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
    g.commit("2026-07-01");
    g.write({ "knowledge/deploy.md": deploy("public v2") });
    const c2 = g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("public v3") });
    const c3 = g.commit("2026-09-01");
    const s = sam(g.root);
    expect((await s.uiHistory({ id: "deploy" })).commits?.map((c) => c.sha)).toEqual([c3, c2]);
    expect(taintOf(s)).toEqual([]);
  });

  it("is checked: false outside git", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("v1") });
    expect(await local(g.root).uiHistory({ id: "deploy" })).toEqual({ checked: false, commits: [], more: false, why: "the served folder isn't a git checkout with commits" });
  });

  it("refuses a commit outside the page's list, from another file or unknown, alike", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("v1") });
    g.commit("2026-08-01");
    g.write({ "knowledge/other.md": page({ id: "other", title: "Other" }) });
    const other = g.commit("2026-09-01");
    const fromOther = await rejection(local(g.root).uiHistory({ id: "deploy", commit: other }));
    expect(fromOther).toMatchObject({ code: "not_found", message: `no change \`${other}\` to \`deploy\`` });
    for (const commit of ["b".repeat(40), "c".repeat(64), "abc", "B".repeat(40)])
      expect(await rejection(local(g.root).uiHistory({ id: "deploy", commit }))).toMatchObject({ code: "not_found", message: `no change \`${commit}\` to \`deploy\`` });
  });
});

describe("ui_history: a change's sides", () => {
  it("shows an add's before as absent, and a delete's after; the body and fields of each side shown", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("v1", { applies_to: ["service:payments"] }) });
    const add = g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("v2", { status: "draft" }) });
    const edit = g.commit("2026-09-01");
    const a = await sides(local(g.root), add);
    expect(a.before).toEqual({ absent: true });
    expect(a.after.body).toContain("v1");
    const e = await sides(local(g.root), edit);
    expect(e.before.body).toContain("v1");
    expect(e.after.body).toContain("v2");
    expect(e.after.fields).toEqual({ type: "guide", status: "draft", owner_team: "platform", acl: "internal", review_every: "90d", last_verified: "2026-10-15", applies_to: [], description: null, supersedes: [], sources: 0 });
    expect(e.before.fields).toMatchObject({ status: "canonical", applies_to: ["service:payments"] });
  });

  it("redacts both sides' links to a page the reader can't see now", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }), "knowledge/deploy.md": deploy("See [Payments key rotation](keys.md).") });
    g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("See [Payments key rotation](keys.md) first.") });
    const c = g.commit("2026-09-01");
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
    const c = g.commit("2026-08-01");
    g.write({ "knowledge/keys.md": page({ id: "keys-public", title: "Public keys" }), "knowledge/deploy.md": deploy("See the keys page.") });
    g.commit("2026-09-01");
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
      const c = g.commit("2026-08-01");
      g.remove("knowledge/keys.md");
      g.write({ ...later, "knowledge/deploy.md": deploy("Nothing now.") });
      g.commit("2026-09-01");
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
    const c = g.commit("2026-08-01");
    g.remove("knowledge/old-keys.md");
    g.write({ "knowledge/deploy.md": page({ id: "deploy", title: "Deploy", slug: "/new/reader" }, "# Deploy\n\nNothing now.\n") });
    g.commit("2026-09-01");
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
    const c = g.commit("2026-08-01");
    g.write({ ".knowledge/config.yaml": cfg("https://new-docs.example.com"), "knowledge/deploy.md": deploy("Nothing now.") });
    g.commit("2026-09-01");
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
    const c = g.commit("2026-08-01");
    g.write({ ".knowledge/config.yaml": "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n", "knowledge/deploy.md": deploy("v2") });
    g.commit("2026-09-01");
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
    const c = g.commit("2026-08-01");
    g.write({ ".knowledge/config.yaml": cfg("knowledge/public"), "knowledge/public/index.md": page({ id: "index", title: "Index" }), "knowledge/public/vault.md": page({ id: "vault-public", title: "Vault", slug: "/vault" }), "knowledge/public/deploy.md": deploy("Nothing now.") });
    g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after).toEqual({ withheld: true });
  });

  it("doesn't let an old version stand in for a page that doesn't load now", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys" }), "knowledge/deploy.md": deploy("See [Old keys procedure](keys.md).") });
    const c = g.commit("2026-08-01");
    g.remove("knowledge/keys.md");
    g.write({ "knowledge/security/keys.md": page({ id: "keys", title: "Keys", acl: "security", type: "not-a-type" }), "knowledge/deploy.md": deploy("Nothing now.") });
    g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after.body).not.toContain("Old keys procedure");
  });

  it("counts the pages it reads against the cap, not every file that changed since", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("v1") });
    const c = g.commit("2026-08-01");
    g.write(Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`knowledge/images/i${i}.png`, `png ${i}`])));
    g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after.body).toContain("v1");
  });

  it("redacts the same after the page itself was read in that session", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }), "knowledge/deploy.md": deploy("See [Payments key rotation](keys.md).") });
    const c = g.commit("2026-08-01");
    g.write({ "knowledge/keys.md": page({ id: "keys-public", title: "Public keys" }), "knowledge/deploy.md": deploy("See the keys page.") });
    g.commit("2026-09-01");
    const s = local(g.root);
    await s.uiPage({ id: "deploy" });
    expect((await sides(s, c)).after.body).not.toContain("Payments key rotation");
  });

  it("redacts a link to a hidden page that's been deleted since", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }), "knowledge/deploy.md": deploy("See [Payments key rotation](keys.md).") });
    const c = g.commit("2026-08-01");
    g.remove("knowledge/keys.md");
    g.write({ "knowledge/deploy.md": deploy("Nothing now.") });
    g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after.body).not.toContain("Payments key rotation");
  });

  it("shows only supersedes ids of pages visible now", async () => {
    const g = kb();
    g.write({ "knowledge/old.md": page({ id: "old-secret", acl: "security" }), "knowledge/legacy.md": page({ id: "legacy" }), "knowledge/deploy.md": deploy("v1", { supersedes: ["old-secret", "legacy", "never-a-page"] }) });
    const c = g.commit("2026-08-01");
    g.remove("knowledge/old.md");
    g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after.fields!.supersedes).toEqual(["legacy"]);
  });

  it("taints a shown side with the pages its supersedes names, which no text shows", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }), "knowledge/deploy.md": deploy("v1", { supersedes: ["keys"] }) });
    const c = g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("v2") });
    g.commit("2026-09-01");
    const s = sam(g.root);
    expect((await sides(s, c)).after.fields!.supersedes).toEqual(["keys"]);
    expect(taintOf(s)).toEqual(["security"]);
  });

  it("withholds a side that isn't this page, or one the reader couldn't see, as one value", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("secret v1", { acl: "security" }) });
    g.commit("2026-07-01");
    g.write({ "knowledge/deploy.md": deploy("public v2") });
    const toPublic = g.commit("2026-08-01");
    const hidden = (await sides(local(g.root), toPublic)).before;
    // sam could see it: shown, and the tab tainted by the audience it had then.
    const s = sam(g.root);
    expect((await sides(s, toPublic)).before.body).toContain("secret v1");
    expect(taintOf(s)).toEqual(["security"]);

    const h = kb();
    h.write({ "knowledge/deploy.md": page({ id: "another", title: "Another" }) });
    h.commit("2026-07-01");
    h.write({ "knowledge/deploy.md": deploy("v2") });
    const fromAnother = h.commit("2026-08-01");
    const another = (await sides(local(h.root), fromAnother)).before;

    const k = kb();
    k.write({ "knowledge/deploy.md": "not a page at all" });
    k.commit("2026-07-01");
    k.write({ "knowledge/deploy.md": deploy("v2") });
    const fromText = k.commit("2026-08-01");
    const text = (await sides(local(k.root), fromText)).before;

    expect(hidden).toEqual({ withheld: true });
    expect(another).toEqual(hidden);
    expect(text).toEqual(hidden);
  });

  it("withholds a side when a page it may link to can't be read as it was then (too large)", async () => {
    const g = kb();
    const big = page({ id: "big-secret", title: "Big", acl: "security", slug: "/big" }, `# Big\n\n${"x".repeat(1024 * 1024 + 10)}\n`);
    g.write({ "knowledge/big.md": big, "knowledge/deploy.md": deploy("See [the big one](big.md).") });
    const c = g.commit("2026-08-01");
    g.remove("knowledge/big.md");
    g.write({ "knowledge/deploy.md": deploy("Nothing now.") });
    g.commit("2026-09-01");
    expect((await sides(local(g.root), c)).after).toEqual({ withheld: true });
  });

  it("isn't read on a partial clone by a git that would fetch, list or change", async () => {
    const g = kb();
    g.write({ "knowledge/deploy.md": deploy("v1") });
    const c = g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("v2") });
    g.commit("2026-09-01");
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

  it("taints with what a side shows: the pages it links to, and the teams its text names", async () => {
    const g = kb();
    g.write({ "knowledge/keys.md": page({ id: "keys", title: "Keys", acl: "security" }), "knowledge/deploy.md": deploy("v1") });
    g.commit("2026-08-01");
    g.write({ "knowledge/deploy.md": deploy("See [the keys](keys.md).") });
    const c = g.commit("2026-09-01");
    const s = sam(g.root);
    await s.uiHistory({ id: "deploy" });
    expect(taintOf(s)).toEqual([]);
    await s.uiHistory({ id: "deploy", commit: c });
    expect(taintOf(s)).toEqual(["security"]);
  });
});
