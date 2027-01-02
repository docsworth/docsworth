import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { LOCAL_IDENTITY } from "../src/core/identity.js";
import { KnowledgeService } from "../src/core/service.js";
import { A, doc, kb } from "./changed-fixture.js";
import { DEFAULT_CONFIG, fixedIdentity, NOW } from "./helpers.js";

// A folder in local mode, in git: the files of its own repository that its pages name in `sources`, read from the checkout by
// the rules GitHub's answers go through. No GitHub here to ask: every answer is git's.

const services: KnowledgeService[] = [];
afterEach(() => services.splice(0).forEach((s) => s.close()));

const SCRIPT = "deploy/rollback.sh";
/** As the fixture's `origin` names it. */
const OURS = "acme/knowledge";
const who = (...teams: string[]): Identity => ({ ...LOCAL_IDENTITY, login: "Ana", canWrite: true, teams: new Set(teams) });
/** As the web app asks, or an agent. */
const as = (root: string, identity = who("platform"), surface: "http" | "stdio" = "http") => {
  const s = new KnowledgeService(root, fixedIdentity(identity), () => NOW);
  s.surface = surface;
  services.push(s);
  return s;
};
const refused = (p: Promise<unknown>) => p.then(() => "answered", (e: { code: string }) => e.code);
const tainted = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted];
const named = (commit: string, path = SCRIPT, repo = OURS) => ({ sources: [{ repo, path, commit }] });

/** A page that names a script, which changed after the page was verified. */
function world({ then = "roll back\n", now = "pause\nroll back\n" } = {}) {
  const k = kb(DEFAULT_CONFIG);
  const old = k.put("2026-10-01", { [SCRIPT]: then, "deploy/same.sh": "same\n" });
  k.put("2026-10-05", { [A]: doc("a", "Roll back.\n", named(old)) });
  k.put("2026-10-20", { [SCRIPT]: now });
  return { ...k, old, head: () => k.git(["rev-parse", "HEAD"]).trim() };
}

describe("a page's files in local mode", () => {
  it("are read from the checkout: which changed since the commit the page names, and the lines that did", async () => {
    const k = world();
    const s = as(k.root);
    const changed = { repo: OURS, path: SCRIPT, commit: k.old.slice(0, 7), state: "changed", change: "modified", compare_url: "", file_url: null, checked: null, day: "2026-10-01" };
    expect(await s.uiSources({ id: "a" })).toEqual({ checked: true, problem: false, sources: [changed] });
    expect(await s.uiSourceChange({ id: "a", source: 0 })).toEqual({ ...changed, before: "roll back\n", after: "pause\nroll back\n" });
    // The overview's list. Since when isn't said: a commit's own date isn't when it came onto the branch.
    const list = (await s.uiSourceChanges()) as { pages: object[]; total: number };
    expect(list).toMatchObject({ checked: true, total: 1, unchecked: 0, pages: [{ id: "a", changed: 1 }] });
    expect(list.pages[0]).not.toHaveProperty("waiting");
  });

  it("are told to an agent that reads the page", async () => {
    const k = world();
    const r = await as(k.root, who(), "stdio").read({ id: "a" });
    expect(r).toMatchObject({ citable: true, source_changed: true, changed_sources: [{ repo: OURS, path: SCRIPT, commit: k.old, change: "modified" }] });
    expect(r).not.toHaveProperty("source_unchecked");
  });

  it("are as the last commit has them: not what's on the disk alone, and not as origin was last fetched", async () => {
    const k = kb(DEFAULT_CONFIG);
    const old = k.put("2026-10-01", { [SCRIPT]: "one\n" });
    k.put("2026-10-05", { [A]: doc("a", "x\n", named(old)) });
    k.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    k.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const s = as(k.root);
    const state = async () => ((await s.uiSources({ id: "a" })) as { sources: { state: string }[] }).sources[0]!.state;
    k.write({ [SCRIPT]: "two\n" });
    expect(await state()).toBe("unchanged");
    k.put("2026-10-20", { [SCRIPT]: "two\n" });
    expect(await state()).toBe("changed");
  });

  it("in another repository aren't read, and neither is named", async () => {
    const k = world();
    k.put("2026-10-21", { [A]: doc("a", "x\n", { sources: [...named(k.old).sources, ...named(k.old, "x.sh", "acme/other").sources] }) });
    const r = await as(k.root).uiSources({ id: "a" });
    expect(r.sources).toEqual([expect.objectContaining({ path: SCRIPT, state: "changed" }), { state: "unchecked", reason: "it's in another repository, and those are read only where your pages are on GitHub" }]);
    expect(await as(k.root, who(), "stdio").read({ id: "a" })).toMatchObject({ changed_sources: [{ path: SCRIPT }], source_unchecked: true });
  });

  it.each([
    ["with no origin, which names the repository", ["remote", "remove", "origin"]],
    ["with an origin that isn't on GitHub", ["remote", "set-url", "origin", `https://git.example.com/${OURS}.git`]],
  ])("aren't read %s", async (_, args) => {
    const k = world();
    k.git(args);
    expect(await as(k.root).uiSources({ id: "a" })).toMatchObject({ checked: false, count: 1 });
    expect(await refused(as(k.root).uiSourceChange({ id: "a", source: 0 }))).toBe("unavailable");
    expect(await as(k.root, who(), "stdio").read({ id: "a" })).toMatchObject({ source_unchecked: true });
  });

  it("aren't read where the folder isn't the checkout's top: a path would name another file", async () => {
    const k = kb(DEFAULT_CONFIG);
    const old = k.put("2026-10-01", { [SCRIPT]: "one\n", "wiki/.knowledge/config.yaml": DEFAULT_CONFIG, "wiki/CODEOWNERS": "/knowledge/ @acme/platform\n" });
    k.put("2026-10-20", { [SCRIPT]: "two\n", [`wiki/${A}`]: doc("a", "x\n", named(old)) });
    expect(await as(`${k.root}/wiki`).uiSources({ id: "a" })).toMatchObject({ checked: false });
  });
});

describe("what someone isn't shown, in those files", () => {
  const SECRET = "knowledge/keys.md";
  const hidden = { [SECRET]: doc("keys", "Keys.\n", { acl: "security" }) };

  it("is a page's path in the file's text, in either version: for them, and not for its team", async () => {
    const k = world({ then: `# see ${SECRET}\nroll back\n`, now: `# see ${SECRET}\npause\nroll back\n` });
    k.put("2026-10-21", hidden);
    const theirs = await as(k.root).uiSourceChange({ id: "a", source: 0 });
    expect(theirs).toMatchObject({ before: "[restricted page]\nroll back\n", after: "[restricted page]\npause\nroll back\n" });
    const team = as(k.root, who("platform", "security"));
    expect(await team.uiSourceChange({ id: "a", source: 0 })).toMatchObject({ after: `# see ${SECRET}\npause\nroll back\n` });
    expect(tainted(team)).toEqual(["security"]);
  });

  it("is a change to such a line alone: that it's so is said, and not the line", async () => {
    const k = world();
    const old = k.put("2026-10-21", { ...hidden, [SCRIPT]: `/deploy/ @acme/platform\n\n/${SECRET} @acme/security\n` });
    k.put("2026-10-22", { [A]: doc("a", "x\n", named(old)), [SCRIPT]: `/deploy/ @acme/platform\n\n/${SECRET} @acme/devex\n` });
    const r = await as(k.root).uiSourceChange({ id: "a", source: 0 });
    expect(r).toMatchObject({ path: SCRIPT, state: "changed", why: "what changed names a page you can't see, or is beside a line that does" });
    expect(JSON.stringify(r)).not.toMatch(/keys|devex/);
  });

  it("is a file whose path names a page: not in a list, a read or a verify", async () => {
    const path = `backup/${SECRET}`;
    const k = world();
    const old = k.put("2026-10-21", { ...hidden, [path]: "one\n" });
    k.put("2026-10-22", { [A]: doc("a", "x\n", named(old, path)), [path]: "two\n" });
    const s = as(k.root);
    const why = "its path names a page you can't see";
    expect((await s.uiSources({ id: "a" })).sources).toEqual([{ state: "unchecked", reason: why }]);
    const read = await as(k.root, who("platform"), "stdio").read({ id: "a" });
    expect(read).toMatchObject({ source_unchecked: true });
    const { version } = (await s.uiPage({ id: "a" })) as { version: string };
    const verified = (await s.verify({ id: "a", version })) as { sources: object };
    expect(verified.sources).toEqual({ repinned: [], left: [{ reason: why }] });
    for (const answer of [read, verified, await s.uiSourceChange({ id: "a", source: 0 })]) expect(JSON.stringify(answer)).not.toContain("keys");
    expect(await as(k.root, who("platform", "security")).uiSources({ id: "a" })).toMatchObject({ sources: [{ path }] });
  });

  it("is another page, named as a file: it's refused, and not named", async () => {
    const k = world();
    k.put("2026-10-21", { ...hidden, [A]: doc("a", "x\n", named(k.old, SECRET)) });
    k.put("2026-10-22", { [A]: doc("a", "x\n", named(k.head(), SECRET)), [SECRET]: doc("keys", "New keys.\n", { acl: "security" }) });
    const s = as(k.root);
    const r = { state: "unchecked", reason: expect.stringMatching(/^it's in the knowledge repository's pages folder/) };
    expect((await s.uiSources({ id: "a" })).sources).toEqual([r]);
    expect(await s.uiSourceChange({ id: "a", source: 0 })).toEqual(r);
  });
});

describe("Verify in the web app, in local mode", () => {
  const verify = async (k: ReturnType<typeof world>) => {
    const s = as(k.root);
    const { version } = (await s.uiPage({ id: "a" })) as { version: string };
    return { s, r: (await s.verify({ id: "a", version })) as { sources: { repinned: object[]; left: object[] } } };
  };

  it("moves the page to the file as it is now, and says what it moved past", async () => {
    const k = world();
    const { s, r } = await verify(k);
    expect(r.sources).toEqual({ repinned: [{ repo: OURS, path: SCRIPT, from: k.old, to: k.head(), change: { state: "changed", compare_url: "" } }], left: [] });
    expect(await s.uiSources({ id: "a" })).toMatchObject({ sources: [{ state: "unchanged", commit: k.head().slice(0, 7) }] });
    expect(await s.uiSourceChanges()).toMatchObject({ total: 0 });
  });

  it("leaves a file in another repository as it was, with why", async () => {
    const k = world();
    k.put("2026-10-21", { [A]: doc("a", "x\n", { sources: [...named(k.old, "x.sh", "acme/other").sources, ...named(k.old).sources] }) });
    const token = Object.fromEntries(["GITHUB_TOKEN", "GH_TOKEN", "DOCSWORTH_NO_GH_CLI"].map((name) => [name, process.env[name]]));
    try {
      delete process.env.GITHUB_TOKEN, delete process.env.GH_TOKEN, (process.env.DOCSWORTH_NO_GH_CLI = "1");
      const { r } = await verify(k);
      expect(r.sources).toMatchObject({ repinned: [{ path: SCRIPT }], left: [{ reason: "not read: set GITHUB_TOKEN or run `gh auth login`" }] });
    } finally {
      for (const [name, was] of Object.entries(token)) was === undefined ? delete process.env[name] : (process.env[name] = was);
    }
  });
});
