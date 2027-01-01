import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { LONG_NOTES } from "../src/core/mcp/text.js";
import { DRAFT_MAX_CHARS, KnowledgeService } from "../src/core/service.js";
import { LONG_PAGE } from "../src/core/words.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, NOW } from "./helpers.js";

// An agent changes the text of a page it has just drafted, while the page is still in its draft pull request: only a text it
// wrote itself in the same session and that nobody has changed since, since it can't read one that no checkout has.

let acme: ReturnType<typeof acmeOnGitHub>;
let gh: FakeGitHub;
beforeEach(() => {
  acme = acmeOnGitHub();
  gh = new FakeGitHub(
    "acme/knowledge",
    "acme",
    { alice: { login: "alice", teams: ["platform"], push: true }, pat: { login: "pat", teams: ["payments"], push: true }, sam: { login: "sam", teams: ["security"], push: true } },
    acme.root,
  );
});
afterEach(() => {
  acme.cleanup();
  expect(gh.violations).toEqual([]); // no write to the default branch
});

const service = (login = "alice") => new KnowledgeService(acme.root, new IdentityProvider(loadConfig(acme.root), new GitHubClient(login, { fetch: gh.fetch, sleep: async () => {} })), () => NOW);
const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
const DRAFT = { type: "runbook", title: "Drain a node", owner_team: "platform", description: "Take a node out: before maintenance", body: `# Drain a node\n\nTakes a node out.\n\n${words(40)}\n`, reason: "From the INC-412 thread." } as const;
const SHORT = "# Drain a node\n\nTakes a node out.\n\n1. Run `kubectl drain`.\n";
const refusal = (p: Promise<unknown>) => p.then(() => ({ code: "none", message: "it didn't refuse" }), (e: { code: string; message: string }) => ({ code: e.code, message: e.message }));
type Drafted = { id: string; path: string; branch?: string; pr_number?: number; note?: string };
const to = (d: Drafted, body: string) => ({ id: d.id, pr_number: d.pr_number, body, reason: "Shorter." });
/** What a new text for `d` is refused with, by what's wrong with it, where nothing may have been written. */
const refused = async (s: KnowledgeService, d: Drafted, args: object = to(d, SHORT)) => {
  const [text, tip] = [gh.file(d.path, d.branch), gh.head(d.branch!)];
  const r = await refusal(s.proposeEdit(args as Parameters<KnowledgeService["proposeEdit"]>[0]));
  expect([gh.file(d.path, d.branch), gh.head(d.branch!)]).toEqual([text, tip]);
  return r;
};
const frontmatter = (text: string) => text.slice(0, text.indexOf("\n---\n") + 5);

describe("a new text for a page the session drafted", () => {
  it("is one commit on its pull request, and nothing but the text changes", async () => {
    const s = service();
    const d = await s.draftPage(DRAFT);
    const [before, tip] = [gh.file(d.path, d.branch)!, gh.head(d.branch!)];
    expect(await s.proposeEdit(to(d, `${SHORT}\n\n`))).toEqual({ id: d.id, path: d.path, pr_url: d.pr_url, pr_number: d.pr_number, branch: d.branch, updated: true });
    expect(gh.file(d.path, d.branch)).toBe(`${frontmatter(before)}${SHORT}`);
    expect(gh.pulls).toHaveLength(1);
    expect(gh.file(d.path)).toBeUndefined();
    const commit = (gh as unknown as { commits: Map<string, { message: string; parent: string | null }> }).commits.get(gh.head(d.branch!))!;
    expect(commit.parent).toBe(tip);
    expect(commit.message).toBe("docs(rb-drain-a-node): new text for the draft\n\nShorter.\n\nLength: 47 to 10 words: 3 added, 40 removed.\n\nDocsworth-Agent: yes");
    // And again, over what it put there itself.
    await s.proposeEdit(to(d, "# Drain a node\n\nAsk platform.\n"));
    expect(gh.file(d.path, d.branch)).toBe(`${frontmatter(before)}# Drain a node\n\nAsk platform.\n`);
    expect(await refused(s, d, to(d, "# Drain a node\n\nAsk platform."))).toEqual({ code: "invalid", message: "`rb-drain-a-node` says that already: nothing to change" });
  });

  it("is what an agent whose page is long is told to send, and it's asked again only while the page is still long", async () => {
    const s = service();
    const d = (await s.draftPage({ ...DRAFT, body: words(LONG_PAGE + 1) })) as Drafted;
    expect(d.note).toContain(LONG_NOTES.github("1,501 words, 7 min read"));
    expect(LONG_NOTES.github("")).toContain("call `propose_edit` with this page's `id`, its `pr_number` and the whole shorter text as `body`");
    expect(await s.proposeEdit(to(d, words(LONG_PAGE + 2)))).toMatchObject({ note: LONG_NOTES.github("1,502 words, 7 min read") });
    expect(await s.proposeEdit(to(d, words(LONG_PAGE)))).not.toHaveProperty("note");
  });

  it("keeps the line saying where it was captured from", async () => {
    const s = service();
    const d = await s.draftPage({ ...DRAFT, source_url: "https://acme.example/t/1" });
    await s.proposeEdit(to(d, SHORT));
    expect(gh.file(d.path, d.branch)!.split("\n---\n")[1]).toBe(`> Captured from <https://acme.example/t/1> on 2026-11-02. Review it before merging.\n\n${SHORT}`);
  });

  it("goes with saying what the page replaces, before it and after", async () => {
    const s = service();
    const d = await s.draftPage(DRAFT);
    const replaces = { id: d.id, pr_number: d.pr_number, reason: "It does.", frontmatter: { supersedes: { add: ["rb-hotfix"] } } };
    await s.proposeEdit(replaces);
    await s.proposeEdit(to(d, SHORT));
    expect(gh.file(d.path, d.branch)).toMatch(/\nsupersedes:\n {2}- rb-hotfix\n---\n# Drain a node\n\nTakes a node out\.\n\n1\. Run/);
    await s.proposeEdit({ ...replaces, frontmatter: { supersedes: { remove: ["rb-hotfix"] } } });
    await s.proposeEdit(to(d, "Ask platform.\n"));
    expect(gh.file(d.path, d.branch)).toBe(`${frontmatter(gh.file(d.path, d.branch)!)}Ask platform.\n`);
  });

  it("is written to its own page, among the others of the pull request", async () => {
    const s = service();
    const first = await s.draftPage(DRAFT);
    const second = await s.draftPage({ ...DRAFT, title: "Order a desk", pr_number: first.pr_number });
    const other = gh.file(first.path, first.branch);
    await s.proposeEdit(to({ ...second, pr_number: first.pr_number }, SHORT));
    expect(gh.file(second.path, first.branch)).toContain("Run `kubectl drain`");
    expect(gh.file(first.path, first.branch)).toBe(other);
  });
});

describe("is refused, with nothing written,", () => {
  const LOST = { code: "invalid", message: "the text of `rb-drain-a-node` in PR #1 isn't what this session last put there, so a new one could take out someone's words: change it on GitHub, or once that PR is merged" };

  it("where someone changed the page on GitHub since", async () => {
    const s = service();
    const d = await s.draftPage(DRAFT);
    gh.push(d.branch!, d.path, gh.file(d.path, d.branch)!.replace("Takes a node out.", "Takes a node out. Never the last one!"));
    expect(await refused(s, d)).toEqual(LOST);
    // Saying what it replaces is still done, and doesn't make their words its own.
    await s.proposeEdit({ id: d.id, pr_number: d.pr_number, reason: "It does.", frontmatter: { supersedes: { add: ["rb-hotfix"] } } });
    expect(await refused(s, d)).toEqual(LOST);
    expect(gh.file(d.path, d.branch)).toContain("Never the last one!");
  });

  it("where another session of the same person wrote it", async () => {
    const d = await service().draftPage(DRAFT);
    expect(await refused(service(), d)).toEqual(LOST);
  });

  it("of a page opened verified, whose text its user vouched for, and an agent isn't asked to shorten one", async () => {
    const s = service();
    const d = (await s.draftPage({ ...DRAFT, body: words(LONG_PAGE + 1), verified: true })) as Drafted;
    expect(d.note ?? "").not.toContain("This page is long");
    expect(await refused(s, d)).toEqual({ code: "invalid", message: "`rb-drain-a-node` was opened verified in PR #1: its text is what was said to be true, so it can't be changed from here. Change it on GitHub, or once that PR is merged" });
  });

  it("once the session has read a page for a team, as any page for everyone is", async () => {
    const s = service("sam");
    const d = await s.draftPage({ ...DRAFT, owner_team: "security", dir: "security" });
    await s.read({ id: "pol-secrets", include_stale: true });
    expect(await refused(s, d)).toEqual({ code: "forbidden", message: "this session read pages restricted to @acme/security; propose_edit can only target pages with the same audience (this page is `internal`)" });
  });

  it("beside anything else, or when it's empty or too big", async () => {
    const s = service();
    const d = await s.draftPage(DRAFT);
    const alone = { code: "invalid", message: "`rb-drain-a-node` is still in PR #1, where only its text (a whole new `body`) or what it replaces (`frontmatter.supersedes`) can be changed from here, each alone: change the rest of it on GitHub, or once that PR is merged" };
    for (const more of [{ frontmatter: { title: "T" } }, { frontmatter: { supersedes: { add: ["rb-hotfix"] } } }, { polish: true }, { attachments: [{ name: "a.png", data: "iVBORw0KGgo=" }] }]) expect(await refused(s, d, { ...to(d, SHORT), ...more }), JSON.stringify(more)).toMatchObject({ code: "invalid" });
    expect(await refused(s, d, { ...to(d, SHORT), frontmatter: { title: "T" } })).toEqual(alone);
    expect(await refused(s, d, { ...to(d, SHORT), polish: true })).toEqual(alone);
    expect(await refused(s, d, to(d, " \n"))).toEqual({ code: "invalid", message: "`body` is empty" });
    expect(await refused(s, d, to(d, "x".repeat(DRAFT_MAX_CHARS + 1)))).toEqual({ code: "invalid", message: "`body` is over 512 KB" });
  });

  it("in any pull request but the caller's own open draft that adds the page: one not_found for each, a hidden page's id too", async () => {
    const s = service();
    const d = await s.draftPage(DRAFT);
    const none = (id: string, n: number) => ({ code: "not_found", message: `no page with id \`${id}\`, and no open Docsworth draft PR #${n} of yours adds one` });
    expect(await refused(service("pat"), d)).toEqual(none(d.id, 1));
    expect(await refused(s, d, { ...to(d, SHORT), pr_number: 999 })).toEqual(none(d.id, 999));
    for (const id of ["pol-secrets", "never-was"]) expect(await refused(s, d, { ...to(d, SHORT), id })).toEqual(none(id, 1));
    gh.closePull(1);
    expect(await refused(s, d)).toEqual(none(d.id, 1));
  });

  it("where the pull request moved after it was read", async () => {
    const s = service();
    const d = await s.draftPage(DRAFT);
    const theirs = `${gh.file(d.path, d.branch)!}\nTheirs.\n`;
    (s as unknown as { beforeDraftAdd: () => void }).beforeDraftAdd = () => gh.push(d.branch!, d.path, theirs);
    expect(await refusal(s.proposeEdit(to(d, SHORT)))).toMatchObject({ code: "unavailable" });
    expect(gh.file(d.path, d.branch)).toBe(theirs);
  });
});
