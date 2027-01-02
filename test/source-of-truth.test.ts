import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { splitFrontmatter } from "../src/core/frontmatter.js";
import { IdentityProvider } from "../src/core/identity.js";
import { lintRepo } from "../src/core/lint.js";
import { localFilePath } from "../src/core/local-identity.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { TRUTH_NOTES } from "../src/core/mcp/text.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService, resetSourceCaches } from "../src/core/service.js";
import { CODE_NAMES_NO_FILE, truthProblem } from "../src/core/source-rules.js";
import { gitAt } from "./git-fixture.js";
import { FakeSourceRepos } from "./fake-source-repos.js";
import { copyAcme, NOW, overHttp, page } from "./helpers.js";
import { writePathFixture } from "./write-path-fixture.js";

// Where a page says its truth lives (`source_of_truth`): the page, the files it names, or a link. What
// agents are told to do about it, how it's set, and that a link hides what the page's own text would.

const LINK = "https://docs.example.com/price-list?tab=2#eu";
const SECRET = "knowledge/security/secret-plan.md";
const TO_SECRET = `https://github.com/acme/knowledge/blob/main/${SECRET}#zanzibar`;
const at = (id: string) => `knowledge/runbooks/${id}.md`;
const guide = (id: string, fm: Record<string, unknown> = {}, body = "# Guide\n\nThe limit is 40.\n") => page({ id, title: id, type: "runbook", owner_team: "platform", last_verified: "2026-10-20", ...fm }, body);
const FILE = { repo: "acme/infra", path: "deploy.sh" };

let t: ReturnType<typeof writePathFixture>;
let fake: FakeSourceRepos;
const cleanups: (() => void)[] = [];
function start(pages: Record<string, string> = {}) {
  fake = new FakeSourceRepos();
  fake.add("acme/infra", { id: 11 });
  const pin = fake.commit("acme/infra", { "deploy.sh": "1", "other.sh": "1" }, undefined, { at: "2026-10-01T10:00:00Z" });
  t = writePathFixture({
    [SECRET]: page({ id: "rb-secret-plan", title: "Secret plan", owner_team: "security", acl: "security", last_verified: "2026-10-20" }, "# Secret plan\n\nZanzibar.\n"),
    [at("gd-none")]: guide("gd-none"),
    [at("gd-page")]: guide("gd-page", { source_of_truth: "page" }),
    [at("gd-code")]: guide("gd-code", { source_of_truth: "code", sources: [{ ...FILE, commit: pin }, { repo: "acme/infra", path: "other.sh", commit: pin }] }),
    [at("gd-link")]: guide("gd-link", { source_of_truth: LINK }),
    [at("gd-hid")]: guide("gd-hid", { source_of_truth: TO_SECRET }),
    ...pages,
  });
  t.gh.sources = fake;
  cleanups.push(t.cleanup);
}
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  resetSourceCaches();
  start();
});
afterEach(() => {
  expect(t.gh.violations).toEqual([]);
  cleanups.splice(0).forEach((f) => f());
  vi.useRealTimers();
});

type Answer = { data: Record<string, any>; error?: undefined } | { data?: undefined; error: { code: string; message: string } };
async function agent(service: KnowledgeService) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(service).connect(b);
  const client = new Client({ name: "truth", version: "0" });
  await client.connect(a);
  cleanups.push(() => (void client.close(), service.close()));
  return async (name: string, args: Record<string, unknown>): Promise<Answer> => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: any; content: { text: string }[] };
    return r.isError ? { error: r.structuredContent?.error ?? { code: "?", message: r.content[0]!.text } } : { data: r.structuredContent };
  };
}
const as = (login: string) => agent(t.service(login));
const headOf = (n: number, path: string) => splitFrontmatter(t.gh.file(path, t.gh.pulls.find((p) => p.number === n)!.head)!).data!;
const set = (id: string, frontmatter: Record<string, unknown>) => ({ id, frontmatter, reason: "Asked." });

describe("the value", () => {
  it("is `page`, `code` or an http or https link, with nobody's password in it", () => {
    for (const ok of ["page", "code", LINK, "http://wiki/x", "HTTPS://Example.com/a_b*c"]) expect(truthProblem(ok), ok).toBeNull();
    for (const bad of ["", "docs", "Page", "example.com/x", "//example.com/x", "javascript:alert(1)", "mailto:a@example.com", "https://", "https://a b", "https://a\nb", "https://a<b", "https://a\\b", "https://https://example.com/x", "http://HTTP://example.com", `https://a/${"x".repeat(2000)}`, null, 5, true, ["page"], { url: LINK }]) expect(truthProblem(bad), String(bad)).toMatch(/^must be `page`, `code`, or an http or https link/);
    for (const secret of ["https://ana:hunter2@example.com/x", "https://token@example.com/x"]) expect(truthProblem(secret)).toBe("is a link with a user name or password in it, which everyone who can read the page would see");
  });

  it("malformed, is lint's error and leaves the page served as one that doesn't say; so is `code` with no file", async () => {
    t.cleanup();
    cleanups.length = 0;
    start({ [at("gd-bad")]: guide("gd-bad", { source_of_truth: "the wiki" }), [at("gd-nofile")]: guide("gd-nofile", { source_of_truth: "code" }) });
    const found = lintRepo(loadRepo(t.root), NOW).diagnostics.filter((d) => d.path.startsWith("knowledge/runbooks/gd-"));
    expect(found).toEqual([
      { severity: "error", path: at("gd-bad"), rule: "source_of_truth", message: "`source_of_truth` must be `page`, `code`, or an http or https link of at most 2000 characters" },
      { severity: "error", path: at("gd-nofile"), rule: "source_of_truth", message: CODE_NAMES_NO_FILE },
    ]);
    const { data } = await (await as("alice"))("read", { id: "gd-bad" });
    expect(data).toMatchObject({ citable: true });
    expect(data).not.toHaveProperty("source_of_truth");
    expect(await t.service("alice").uiPage({ id: "gd-bad" })).toMatchObject({ source_of_truth: null, truth_problem: true });
  });
});

describe("what an agent's read says", () => {
  const read = async (id: string, login = "alice", more = {}) => (await (await as(login))("read", { id, ...more })).data!;

  it("where the page says, and what to do where the two disagree", async () => {
    expect(await read("gd-page")).toMatchObject({ source_of_truth: { where: "page" }, note: TRUTH_NOTES.page });
    expect(await read("gd-link")).toMatchObject({ source_of_truth: { where: "elsewhere", url: LINK }, note: TRUTH_NOTES.link });
    expect(await read("gd-code")).toMatchObject({ source_of_truth: { where: "code", files: [FILE, { repo: "acme/infra", path: "other.sh" }] }, note: TRUTH_NOTES.code });
  });

  it("nothing, and no other word changed, where the page doesn't", async () => {
    const { id: _, title: _t, path: _p, ...none } = await read("gd-none");
    const { id: _2, title: _t2, path: _p2, source_of_truth: _s, note: _n, ...page } = await read("gd-page");
    expect(none).not.toHaveProperty("note");
    expect(none).toEqual(page);
  });

  it("with a file that changed: before what the page follows", async () => {
    fake.commit("acme/infra", { "deploy.sh": "2", "other.sh": "1" }, undefined, { at: "2026-10-25T10:00:00Z" });
    const r = await read("gd-code");
    expect(r).toMatchObject({ source_of_truth: { where: "code", files: [FILE, { path: "other.sh" }] }, changed_sources: [FILE] });
    expect(r.note).toMatch(/^A file the page describes changed since the version it names .* The page follows the files in `source_of_truth`: where they disagree, go by the file and tell the user\. /);
  });

  it("names no file it couldn't confirm, and says so where that's all of them", async () => {
    fake.fail = (_m, path) => (path.startsWith("/repos/acme/infra") ? { status: 404, json: { message: "Not Found" } } : null);
    const r = await read("gd-code");
    expect(r.source_of_truth).toEqual({ where: "code" });
    expect(r).toMatchObject({ source_unchecked: true, note: TRUTH_NOTES.codeUnknown });
    expect(JSON.stringify(r)).not.toContain("acme/infra");
  });

  it("not of a page that can't be cited, whose text it would tell them to go by", async () => {
    t.both(at("gd-page"), guide("gd-page", { source_of_truth: "page", status: "draft" }));
    t.both(at("gd-code"), guide("gd-code", { source_of_truth: "code", status: "draft", sources: [{ ...FILE, commit: "a".repeat(40) }] }));
    for (const id of ["gd-page", "gd-code"]) for (const more of [{}, { include_stale: true }]) expect(await read(id, "alice", more)).not.toHaveProperty("source_of_truth");
  });

  it("but its link, to who asks for its text: what to check it against before it's verified", async () => {
    for (const [more, why] of [[{ last_verified: "2026-01-02" }, "overdue"], [{ status: "draft" }, "draft"]] as const) {
      t.both(at("gd-link"), guide("gd-link", { source_of_truth: LINK, ...more }));
      const r = await read("gd-link", "alice", { include_stale: true });
      expect(r, why).toMatchObject({ citable: false, source_of_truth: { where: "elsewhere", url: LINK } });
      expect(r.note, why).toContain(TRUTH_NOTES.link);
      const withheld = await read("gd-link");
      expect(withheld.citable, why).toBe(false);
      expect(JSON.stringify(withheld), why).not.toContain(LINK);
    }
  });
});

describe("a link that names a page some can't see", () => {
  it("is hidden from them in every view, with no word of where it goes", async () => {
    const ask = await as("alice");
    const { data } = await ask("read", { id: "gd-hid" });
    expect(data).toMatchObject({ source_of_truth: { where: "elsewhere" }, note: TRUTH_NOTES.hidden });
    expect(data!.source_of_truth).not.toHaveProperty("url");
    const page = await t.service("alice").uiPage({ id: "gd-hid" });
    expect(page).toMatchObject({ source_of_truth: "[restricted page]", truth_redacted: true });
    for (const seen of [data, page]) expect(JSON.stringify(seen)).not.toMatch(/secret|zanzibar/i);
    // And shown to who can.
    expect((await (await as("sam"))("read", { id: "gd-hid" })).data).toMatchObject({ source_of_truth: { where: "elsewhere", url: TO_SECRET }, note: TRUTH_NOTES.link });
    expect(await t.service("sam").uiPage({ id: "gd-hid" })).toMatchObject({ source_of_truth: TO_SECRET });
  });

  it("on a page that isn't citable too: hidden from who can't see it, and a taint for who's shown it", async () => {
    t.both(at("gd-hid"), guide("gd-hid", { source_of_truth: TO_SECRET, status: "draft" }));
    const hidden = (await (await as("alice"))("read", { id: "gd-hid", include_stale: true })).data!;
    expect(hidden.source_of_truth).toEqual({ where: "elsewhere" });
    expect(hidden.note).toContain(TRUTH_NOTES.hidden);
    expect(JSON.stringify(hidden)).not.toMatch(/secret|zanzibar/i);
    for (const [more, taints] of [[{ include_stale: true }, true], [{}, false]] as const) {
      const s = overHttp(t.service("sam"));
      await s.read({ id: "gd-hid", ...more });
      const write = s.proposeEdit(set("gd-none", { title: "Zanzibar" }));
      await (taints ? expect(write).rejects.toMatchObject({ code: "forbidden" }) : expect(write).resolves.toHaveProperty("pr_number"));
    }
  });

  it("taints who's shown it, as the text does: they can't write to another page, nor its words in this one", async () => {
    const elsewhere = set("gd-none", { title: "Zanzibar" });
    for (const open of [(s: KnowledgeService) => s.read({ id: "gd-hid" }), (s: KnowledgeService) => s.uiPage({ id: "gd-hid" })]) {
      const s = overHttp(t.service("sam"));
      await open(s);
      await expect(s.proposeEdit(elsewhere)).rejects.toMatchObject({ code: "forbidden" });
      // Of an address, any three words running, as in the page's text.
      for (const words of [set("gd-hid", { title: "Security: secret plan" }), { id: "gd-hid", append: "See the security secret plan.", reason: "r" }, { id: "gd-hid", append: "x", reason: "the security secret plan moved" }, set("gd-hid", { source_of_truth: "https://example.com/security/secret-plan" })])
        await expect(s.proposeEdit(words), JSON.stringify(words)).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("security secret plan") });
      // What it holds already may stay, and may be taken off.
      await expect(s.proposeEdit({ id: "gd-hid", append: "One more line.", reason: "r" })).resolves.toHaveProperty("pr_number");
      await expect(s.proposeEdit(set("gd-hid", { source_of_truth: null }))).resolves.toHaveProperty("pr_number");
    }
  });

  it("holds back its words once the page has it, though the session read the page before it did", async () => {
    const body = "# G\n\nSee [the plan](../security/secret-plan.md).\n";
    t.both(at("gd-none"), guide("gd-none", {}, body));
    const s = overHttp(t.service("sam"));
    await s.uiPage({ id: "gd-none" });
    const reason = { id: "gd-none", append: "x", reason: "for omega sigma kappa" };
    await expect(s.proposeEdit(reason)).resolves.toHaveProperty("pr_number");
    t.both(at("gd-none"), guide("gd-none", { source_of_truth: TO_SECRET.replace("zanzibar", "omega-sigma-kappa") }, body));
    s.invalidate();
    await expect(s.proposeEdit(reason)).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("omega sigma kappa") });
  });

  it("can't be replaced, or taken off, by someone it's hidden from", async () => {
    const ask = await as("alice");
    for (const value of ["page", null]) expect((await ask("propose_edit", set("gd-hid", { source_of_truth: value }))).error).toEqual({ code: "invalid", message: "this page's `source_of_truth` is a page you can't see, so it can't be replaced from your view" });
    expect(t.gh.pulls).toEqual([]);
  });

  it("is hidden in the version a PR has of the page, and in an old version, by the rules of its own time too", async () => {
    const sam = t.service("sam");
    const { pr_number } = (await sam.proposeEdit(set("gd-none", { source_of_truth: TO_SECRET }))) as { pr_number: number };
    expect(await t.service("sam").uiPrPage({ id: "gd-none", pr_number })).toMatchObject({ source_of_truth: TO_SECRET });
    // Alice's own, with a link she can't have seen where it goes.
    const own = (await t.service("alice").proposeEdit(set("gd-none", { source_of_truth: TO_SECRET }))) as { pr_number: number };
    expect(await t.service("alice").uiPrPage({ id: "gd-none", pr_number: own.pr_number })).toMatchObject({ source_of_truth: "[restricted page]", truth_redacted: true });
  });
});

describe("setting it", () => {
  it("on a page that didn't say, over another answer, and away; and in the PR only the field's name", async () => {
    const ask = await as("alice");
    const first = await ask("propose_edit", set("gd-none", { source_of_truth: LINK }));
    expect(headOf(first.data!.pr_number, at("gd-none")).source_of_truth).toBe(LINK);
    expect(t.gh.pulls.at(-1)!.body).toContain("**Fields changed:** source_of_truth\n");
    expect(t.gh.pulls.at(-1)!.body).not.toContain("docs.example.com");
    expect(headOf((await ask("propose_edit", set("gd-link", { source_of_truth: "page" }))).data!.pr_number, at("gd-link")).source_of_truth).toBe("page");
    expect(headOf((await ask("propose_edit", set("gd-link", { source_of_truth: null }))).data!.pr_number, at("gd-link"))).not.toHaveProperty("source_of_truth");
    expect((await ask("propose_edit", set("gd-page", { source_of_truth: "page" }))).error).toEqual({ code: "invalid", message: "the change is empty" });
  });

  it("refuses what isn't one of the three, and `code` with no file to follow, by either tool and in any order", async () => {
    const ask = await as("alice");
    expect((await ask("propose_edit", set("gd-none", { source_of_truth: "the wiki" }))).error).toEqual({ code: "invalid", message: "`source_of_truth` must be `page`, `code`, or an http or https link of at most 2000 characters, or null to remove it" });
    expect((await ask("propose_edit", set("gd-none", { source_of_truth: "https://a:b@example.com" }))).error!.message).toMatch(/user name or password/);
    const noFile = { code: "invalid", message: CODE_NAMES_NO_FILE };
    expect((await ask("propose_edit", set("gd-none", { source_of_truth: "code" }))).error).toEqual(noFile);
    const both = [FILE, { repo: "acme/infra", path: "other.sh" }];
    expect((await ask("propose_edit", set("gd-code", { sources: { remove: both } }))).error).toEqual(noFile);
    const draft = { type: "runbook", title: "A new guide", owner_team: "platform", body: "b", reason: "r" };
    expect((await ask("draft_page", { ...draft, source_of_truth: "code" })).error).toEqual(noFile);
    expect((await ask("draft_page", { ...draft, source_of_truth: "email" })).error!.message).toMatch(/^`source_of_truth` must be/);
    expect(t.gh.pulls).toEqual([]);
    // Together, or one of two taken off, or both with another answer: each leaves the page saying what's so.
    expect(headOf((await ask("propose_edit", set("gd-none", { source_of_truth: "code", sources: { add: [FILE] } }))).data!.pr_number, at("gd-none"))).toMatchObject({ source_of_truth: "code", sources: [FILE] });
    expect((await ask("propose_edit", set("gd-code", { sources: { remove: [FILE] } }))).data).toBeDefined();
    expect((await ask("propose_edit", set("gd-code", { source_of_truth: "page", sources: { remove: both } }))).data).toBeDefined();
    // And a change to something else on a page that says it already isn't refused for it.
    t.both(at("gd-none"), guide("gd-none", { source_of_truth: "code" }));
    expect((await (await as("alice"))("propose_edit", set("gd-none", { title: "Other" }))).data).toBeDefined();
  });

  it("in a new page, each way", async () => {
    const ask = await as("alice");
    const draft = async (title: string, more: Record<string, unknown>) => {
      const { data } = await ask("draft_page", { type: "runbook", title, owner_team: "platform", body: "b", reason: "r", ...more });
      return headOf(data!.pr_number, data!.path);
    };
    expect(await draft("Alpha steps", { source_of_truth: "page" })).toMatchObject({ source_of_truth: "page" });
    expect(await draft("Beta limits", { source_of_truth: LINK })).toMatchObject({ source_of_truth: LINK });
    expect(await draft("Gamma script", { source_of_truth: "code", sources: [FILE] })).toMatchObject({ source_of_truth: "code", sources: [FILE] });
    expect(await draft("Delta notes", {})).not.toHaveProperty("source_of_truth");
  });
});

describe("in a folder with no GitHub repository", () => {
  function folder() {
    const copy = copyAcme();
    const home = mkdtempSync(join(tmpdir(), "docsworth-truth-"));
    cleanups.push(copy.cleanup, () => rmSync(home, { recursive: true, force: true }));
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(home, "config"), HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
    writeFileSync(join(home, "gitconfig"), "");
    mkdirSync(join(home, "config", "docsworth"), { recursive: true });
    writeFileSync(localFilePath(env), `name: Luke\nrepos:\n  - path: ${copy.root}\n    teams: [platform]\n`);
    const service = () => new KnowledgeService(copy.root, IdentityProvider.fromEnv(loadConfig(copy.root), env, {}, copy.root), () => NOW);
    return { root: copy.root, service };
  }

  it("is set at once, waits for a person as any change does, and is among the fields an agent is given of that change", async () => {
    const f = folder();
    const ask = await agent(f.service());
    expect((await ask("propose_edit", set("rb-deploy-prod", { source_of_truth: "page" }))).data).toMatchObject({ applied: true, status: "draft" });
    expect(readFileSync(join(f.root, "knowledge/runbooks/deploy-production.md"), "utf8")).toContain("\nsource_of_truth: page\n");
    const read = (await ask("read", { id: "rb-deploy-prod", include_stale: true })).data!;
    expect(read).toMatchObject({ pending: true, citable: true, draft_frontmatter: { source_of_truth: "page" } });
    expect(read).not.toHaveProperty("source_of_truth"); // of the version they're answered from, which doesn't say
    const s = f.service();
    s.surface = "http";
    cleanups.push(() => s.close());
    expect(await s.uiPage({ id: "rb-deploy-prod" })).toMatchObject({ source_of_truth: "page", verified: { change: { before: { fields: { source_of_truth: null } }, after: { fields: { source_of_truth: "page" } } } } });
  });
});

it("in a folder, a waiting change's link taints an agent that's given it, as the page's own would", async () => {
  const copy = copyAcme();
  cleanups.push(copy.cleanup);
  const secret = "knowledge/security/secret-plan.md";
  writeFileSync(join(copy.root, secret), page({ id: "rb-secret-plan", title: "Secret plan", owner_team: "security", acl: "security", last_verified: "2026-10-20" }));
  writeFileSync(join(copy.root, ".knowledge/config.yaml"), `${readFileSync(join(copy.root, ".knowledge/config.yaml"), "utf8")}\nsite_url: https://docs.acme.example\n`);
  const identity = { mode: "local" as const, login: "sam", teams: new Set(["security", "platform"]), repoAccess: true, canWrite: true };
  const s = () => new KnowledgeService(copy.root, { get: async () => identity, fresh: async () => identity, github: null } as never, () => NOW);
  const link = "https://docs.acme.example/security/secret-plan";
  await s().proposeEdit(set("rb-deploy-prod", { source_of_truth: link }));
  const given = s();
  const shown = await given.read({ id: "rb-deploy-prod", include_stale: true });
  expect(shown).toMatchObject({ pending: true, draft_frontmatter: { source_of_truth: link } });
  await expect(given.proposeEdit({ id: "rb-rollback-deploy", append: "x", reason: "r" })).rejects.toMatchObject({ code: "forbidden" });
  // Without the change, nothing of it was given.
  const without = s();
  await without.read({ id: "rb-deploy-prod" });
  await expect(without.proposeEdit({ id: "rb-rollback-deploy", append: "x", reason: "r" })).resolves.toMatchObject({ applied: true });
});

it("an old version's link is hidden by the pages of its own time, and taints as they were", async () => {
  // Security's then, everyone's now: today's pages alone would show where it went.
  const path = SECRET;
  const g = gitAt(t.root);
  g.write({ [at("gd-old")]: guide("gd-old", { source_of_truth: TO_SECRET }) });
  const sha = g.commit("2026-10-21", "one", "Ana");
  g.write({ [path]: page({ id: "rb-open-plan", title: "Open plan", owner_team: "platform", last_verified: "2026-10-22" }), [at("gd-old")]: guide("gd-old", { source_of_truth: "page" }) });
  g.commit("2026-10-22", "two", "Ana");
  const at1 = async (login: string) => {
    const s = overHttp(t.service(login));
    const r = (await s.uiHistory({ id: "gd-old", at: sha } as never)) as { version?: { fields: { source_of_truth: string | null } } };
    return { shown: r.version!.fields.source_of_truth, blocked: await s.proposeEdit(set("gd-none", { title: "T" })).then(() => null, (e: { code: string }) => e.code) };
  };
  expect(await at1("alice")).toEqual({ shown: "[restricted page]", blocked: null });
  expect(await at1("sam")).toEqual({ shown: TO_SECRET, blocked: "forbidden" });
});
