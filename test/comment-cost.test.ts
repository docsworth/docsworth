import { afterEach, expect, it, vi } from "vitest";
import * as acl from "../src/core/acl.js";
import { EFFORT, findWords, searched, wordsAt } from "../src/core/comment-words.js";
import { type CommentsFile, noComments } from "../src/core/comments.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { bestInTurns, fixedIdentity, makeRepo, NOW, page } from "./helpers.js";

// A comment with a link takes about a millisecond of redaction, on the one thread that answers
// everyone, and a page is asked for again and again while its comments are fetched. So each text is
// redacted once a load for an audience, however often it's looked at.

vi.mock("../src/core/acl.js", async (original) => {
  const real = await original<typeof acl>();
  return { ...real, redactLinks: vi.fn(real.redactLinks) };
});

let cleanup = () => {};
afterEach(() => cleanup());

it("redacts a page's comments once for each audience, however often they're asked for", async () => {
  const repo = makeRepo(
    { "knowledge/index.md": page({ id: "home", title: "Home" }), "knowledge/plan.md": page({ id: "plan", title: "Plan", owner_team: "platform" }) },
    { config: "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n" },
  );
  cleanup = repo.cleanup;
  const loader = new RepoLoader(repo.root, { now: () => NOW });
  loader.comments.refresh = () => {};
  const tab = (login: string, userId: number, ...teams: string[]) => {
    const s = new KnowledgeService(repo.root, fixedIdentity({ mode: "github", login, userId, teams: new Set(teams), repoAccess: true, canWrite: true }), () => NOW, loader);
    s.surface = "http";
    return s;
  };
  const texts = Array.from({ length: 20 }, (_, i) => `See [home](index.md), number ${i}.`);
  const file: CommentsFile = { ...noComments("plan"), comments: texts.map((text, i) => ({ id: `${i}`.padStart(16, "0"), by: { login: "bob", id: 2 }, at: "2026-11-01T12:00:00.000Z", acl: "internal", text })) };
  loader.comments.remember("plan", file, "f".repeat(40));
  const asked = async (look: () => Promise<unknown>) => {
    vi.mocked(acl.redactLinks).mockClear();
    await look();
    return vi.mocked(acl.redactLinks).mock.calls.filter(([text]) => texts.includes(text)).length;
  };

  const bob = tab("bob", 2);
  expect(await asked(() => bob.uiComments({ id: "plan" }))).toBeGreaterThanOrEqual(texts.length);
  expect(await asked(() => bob.uiComments({ id: "plan" }))).toBe(0);
  expect(await asked(() => bob.uiOverview())).toBe(0);
  // Someone else who sees the same: the texts are theirs too, and whose each comment is isn't.
  const sam = tab("sam", 3);
  expect(await asked(() => sam.uiComments({ id: "plan" }))).toBe(0);
  expect((await sam.uiComments({ id: "plan" })).threads.some((t) => t.mine || t.can_edit)).toBe(false);
  expect((await bob.uiComments({ id: "plan" })).threads.every((t) => t.mine && t.can_edit)).toBe(true);
  // On another team, or in another file: asked again.
  expect(await asked(() => tab("alice", 1, "platform").uiComments({ id: "plan" }))).toBeGreaterThanOrEqual(texts.length);
  loader.comments.remember("plan", { ...file }, "e".repeat(40));
  expect(await asked(() => bob.uiComments({ id: "plan" }))).toBeGreaterThanOrEqual(texts.length);
});

it("a text longer than Docsworth writes isn't redacted for a list over every page, however many there are", async () => {
  const repo = makeRepo({ "knowledge/index.md": page({ id: "home", title: "Home" }), "knowledge/plan.md": page({ id: "plan", title: "Plan", owner_team: "platform" }) }, { config: "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n" });
  cleanup = repo.cleanup;
  const loader = new RepoLoader(repo.root, { now: () => NOW });
  loader.comments.refresh = () => {};
  const s = new KnowledgeService(repo.root, fixedIdentity({ mode: "github", login: "bob", userId: 2, teams: new Set(), repoAccess: true, canWrite: true }), () => NOW, loader);
  const [long, most] = [4001, 4000].map((n) => "[home](index.md) ".repeat(300).slice(0, n)) as [string, string];
  loader.comments.remember("plan", { ...noComments("plan"), comments: [long, most].map((text, i) => ({ id: `${i}`.padStart(16, "0"), by: { login: "sam", id: 3 }, at: "2026-11-01T12:00:00.000Z", acl: "internal", text })) }, "f".repeat(40));
  vi.mocked(acl.redactLinks).mockClear();
  await s.uiOverview();
  await s.uiForYou({ all: true });
  const read = vi.mocked(acl.redactLinks).mock.calls.map(([text]) => text);
  expect([read.includes(most), read.includes(long)]).toEqual([true, false]);
});

it("reads the page once to find the words of all its comments, and not at all where none is on any", async () => {
  const BODY = "# Plan\n\nWatch the canary, as [home](index.md) says.\n";
  const repo = makeRepo(
    { "knowledge/index.md": page({ id: "home", title: "Home" }), "knowledge/plan.md": page({ id: "plan", title: "Plan", owner_team: "platform" }, BODY) },
    { config: "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n" },
  );
  cleanup = repo.cleanup;
  const loader = new RepoLoader(repo.root, { now: () => NOW });
  loader.comments.refresh = () => {};
  const s = new KnowledgeService(repo.root, fixedIdentity({ mode: "github", login: "bob", userId: 2, teams: new Set(), repoAccess: true, canWrite: true }), () => NOW, loader);
  const reads = async (on: boolean) => {
    const comments = Array.from({ length: 200 }, (_, i) => ({ id: `${i}`.padStart(16, "0"), by: { login: "bob", id: 2 }, at: "2026-11-01T12:00:00.000Z", acl: "internal", text: "x", ...(on ? { on: { version: "a".repeat(40), exact: i % 2 ? "canary" : "gone", before: "", after: "" } } : {}) }));
    loader.comments.remember("plan", { ...noComments("plan"), comments }, (on ? "e" : "f").repeat(40));
    vi.mocked(acl.redactLinks).mockClear();
    const { threads } = await s.uiComments({ id: "plan" });
    expect(threads.filter((t) => t.on && "words" in t.on)).toHaveLength(on ? 100 : 0);
    return vi.mocked(acl.redactLinks).mock.calls.filter(([text]) => text === BODY).length;
  };
  expect(await reads(false)).toBe(0);
  // Once to look in, and once for the teams it names, which the tab is tainted with.
  expect(await reads(true)).toBeLessThanOrEqual(2);
});

it("spends one budget on all of an answer's comments: past it, words that are there count as not", async () => {
  // Each comment reads the page once, so these read a few pages' worth more than EFFORT.
  const BODY = `# Plan\n\nThe canary.\n\n${"Watch it for ten minutes. ".repeat(20_000)}\n`;
  const absent = Math.ceil(EFFORT / searched(BODY).bare.length);
  const repo = makeRepo({ "knowledge/plan.md": page({ id: "plan", title: "Plan", owner_team: "platform" }, BODY) }, { config: "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n" });
  cleanup = repo.cleanup;
  const loader = new RepoLoader(repo.root, { now: () => NOW });
  loader.comments.refresh = () => {};
  const s = new KnowledgeService(repo.root, fixedIdentity({ mode: "github", login: "bob", userId: 2, teams: new Set(), repoAccess: true, canWrite: true }), () => NOW, loader);
  const words = ["canary", ...Array.from({ length: absent }, () => "nowhere"), "canary"];
  const comments = words.map((exact, i) => ({ id: `${i}`.padStart(16, "0"), by: { login: "bob", id: 2 }, at: "2026-11-01T12:00:00.000Z", acl: "internal", text: `${i}`, on: { version: "a".repeat(40), exact, before: "", after: "" } }));
  loader.comments.remember("plan", { ...noComments("plan"), comments }, "e".repeat(40));
  const told = new Map((await s.uiComments({ id: "plan" })).threads.map((t) => [t.text, t.on]));
  expect(told.get("0")).toMatchObject({ words: "canary" });
  expect(told.get(`${absent + 1}`)).toEqual({ gone: true });
});

it("a thousand comments cost about what they do on prose, whatever they and 1 MB of page say", { timeout: 120_000 }, () => {
  // An answer's cost is bounded by EFFORT, so what each character read and each place found takes has to be
  // about the same everywhere: a search that reads the words again at every near miss took 14 s on the first.
  const [near, everywhere, sides, prose] = ["a", "漢", "字", "Watch the canary for ten minutes. "].map((s) => s.repeat((1 << 20) / s.length)) as [string, string, string, string];
  const words = new Map([
    [near, { exact: `${"a".repeat(49)}b${"a".repeat(250)}`, before: "", after: "" }],
    [everywhere, wordsAt(everywhere, 0, 1)],
    // Longer than Docsworth keeps: what a browser may send.
    [sides, { exact: "字", before: "字".repeat(10_000), after: "" }],
    [prose, { exact: "Watch the canary for an hour", before: "", after: "" }],
  ]);
  const look = (text: string) => {
    const page = searched(text);
    const effort = { left: EFFORT };
    for (let i = 0; i < 1000; i++) findWords(page, words.get(text)!, effort);
  };
  const [a, b, c, benign] = bestInTurns(look, [near, everywhere, sides, prose]);
  expect(Math.max(a, b, c)).toBeLessThan(10 * benign);
});
