import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { AROUND, type Words, WORDS_MAX, wordsAt } from "../src/core/comment-words.js";
import { COMMENTS_BRANCH, type CommentsFile, commentsPath, noComments, parseComments, serializeComments, type StoredComment } from "../src/core/comments.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { FakeGitHub } from "./fake-github.js";
import { gitAt } from "./git-fixture.js";
import { fixedIdentity, makeRepo, NOW, page } from "./helpers.js";

// A comment on words of a page (R14, R15), over a real KnowledgeService: what's kept of them, what they're
// refused for, and what each reader is told. That no reader is sent words their page doesn't show is
// test/comment-words-acl.test.ts's, and how words are found, test/comment-words.test.ts's.

const CONFIG = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n";
const LONG = Array.from({ length: 90 }, (_, i) => `w${i}`).join(" ");
const BODY = `# The plan

Watch the *canary* for ten   minutes, then ask [Zebra](keys.md) and Falcon. If Falcon is out, ask [Falcon](keys.md).

| Step | Done |
| --- | --- |
| one | yes |
| two | yes |

${LONG}

Roll it back.
`;
const PAGES = {
  "knowledge/index.md": page({ id: "home", title: "Home" }),
  "knowledge/plan.md": page({ id: "plan", title: "The plan", owner_team: "platform" }, BODY),
  "knowledge/keys.md": page({ id: "keys", title: "Break glass", owner_team: "security", acl: "security" }),
};
const CODEOWNERS = "/knowledge/ @acme/platform\n/knowledge/keys.md @acme/security\n";
const USERS = {
  alice: { login: "alice", teams: ["platform"], push: true, id: 1 },
  sam: { login: "sam", teams: ["security"], push: true, id: 3 },
};

/** The page's file as git names it. */
const blobAt = (root: string) => {
  const text = readFileSync(join(root, "knowledge/plan.md"));
  return createHash("sha1").update(`blob ${text.length}\0`).update(text).digest("hex");
};

let gh: FakeGitHub | undefined;
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((c) => c());
  expect(gh?.violations ?? []).toEqual([]);
  gh = undefined;
});

/** The pages in a folder or, with `git`, a checkout with one commit. */
function onGitHub({ git = false } = {}) {
  const repo = makeRepo(PAGES, { config: CONFIG, codeowners: CODEOWNERS });
  cleanups.push(repo.cleanup);
  const checkout = git ? gitAt(repo.root) : null;
  const first = checkout?.commit("2026-10-01");
  const github = (gh = new FakeGitHub("acme/knowledge", "acme", USERS, repo.root));
  const loader = new RepoLoader(repo.root, { now: () => NOW });
  loader.comments.refresh = () => {}; // nothing to fetch from
  const tab = (login: string) => {
    const s = new KnowledgeService(repo.root, new IdentityProvider(loadConfig(repo.root), new GitHubClient(login, { fetch: github.fetch, sleep: async () => {} })), () => NOW, loader);
    s.surface = "http";
    return s;
  };
  const onBranch = (id: string) => {
    const text = github.file(commentsPath(id), COMMENTS_BRANCH);
    return text === undefined ? null : parseComments(Buffer.from(text), id);
  };
  /** `file`, as this server read it from the branch. */
  const have = (...comments: StoredComment[]) => {
    const file: CommentsFile = { ...noComments("plan"), comments };
    loader.comments.remember("plan", file, "f".repeat(40));
    github.branches.set(COMMENTS_BRANCH, new Map());
    github.createdBranches.add(COMMENTS_BRANCH);
    github.push(COMMENTS_BRANCH, commentsPath("plan"), serializeComments(file));
  };
  const blob = () => blobAt(repo.root);
  return { root: repo.root, loader, tab, onBranch, have, blob, checkout: checkout!, first: first! };
}
const words = (exact: string, before = "", after = ""): Words => ({ exact, before, after });
const version = async (s: KnowledgeService) => ((await s.uiPage({ id: "plan" })) as { version: string }).version;
const say = async (s: KnowledgeService, on: Words & { version?: string }) => s.uiComment({ id: "plan", action: "add", text: "This.", on: { version: on.version ?? (await version(s)), exact: on.exact, before: on.before, after: on.after } });
const refusal = (message: string, code: string) => expect.objectContaining({ message, code });
const stored = (n: number, on: StoredComment["on"] | null, over: Partial<StoredComment> = {}): StoredComment => ({ id: `${n}`.padStart(16, "0"), by: { login: "sam", id: 3 }, at: `2026-11-01T12:00:0${n}.000Z`, acl: "internal", text: `stored ${n}`, ...(on ? { on } : {}), ...over });
const told = async (s: KnowledgeService) => Object.fromEntries((await s.uiComments({ id: "plan" })).threads.map((t) => [t.text, t.on]));

describe("a comment on words of the page (R14)", () => {
  it("keeps the server's own words, and the file they were in, whatever the browser sent", async () => {
    const f = onGitHub();
    const s = f.tab("alice");
    await say(s, words("the\ncanary  for", "not what is there", "nor this"));
    expect(f.onBranch("plan")!.comments[0]!.on).toEqual({ version: f.blob(), exact: "the canary for", before: "Watch ", after: " ten minutes, then ask [restricted page]".slice(0, AROUND) });
    expect(await told(s)).toEqual({ "This.": { words: "the canary for", before: "Watch ", after: " ten minutes, then ask [restricted page]".slice(0, AROUND) } });
    // To someone who sees the link, what's around them is theirs.
    expect(await told(f.tab("sam"))).toEqual({ "This.": { words: "the canary for", before: "Watch ", after: " ten minutes, then ask Zebra and Falcon.".slice(0, AROUND) } });
  });

  it("tells one place from another by what's around it", async () => {
    const f = onGitHub();
    const around = { before: "[restricted page]. Step Done one ".slice(-AROUND), after: ` two yes ${LONG}`.slice(0, AROUND) };
    await say(f.tab("alice"), { exact: "yes", ...around });
    expect(await told(f.tab("alice"))).toEqual({ "This.": { words: "yes", ...around } });
    // The other team's page has another word before it, further off than what's kept. It's found by the rest.
    expect(await told(f.tab("sam"))).toEqual({ "This.": { gone: true } });
  });

  it(`takes ${WORDS_MAX} characters, which the file can be read back with, and not one more`, async () => {
    const f = onGitHub();
    const s = f.tab("alice");
    // Cut inside a word, to be exactly as long.
    const at = (n: number) => words(LONG.slice(0, n), "one yes two yes ", LONG.slice(n, n + AROUND));
    expect(at(WORDS_MAX).exact.trim()).toHaveLength(WORDS_MAX);
    await say(s, at(WORDS_MAX));
    expect(f.onBranch("plan")!.comments[0]!.on).toMatchObject({ exact: LONG.slice(0, WORDS_MAX), before: expect.stringMatching(/^[^]{32}$/), after: LONG.slice(WORDS_MAX, WORDS_MAX + AROUND) });
    const over = LONG.slice(0, WORDS_MAX + 1).trim().length > WORDS_MAX ? WORDS_MAX + 1 : WORDS_MAX + 2;
    await expect(say(s, at(over))).rejects.toThrow(refusal(`a comment is on at most 300 characters of a page, and those are ${over}: choose fewer, or comment on the page instead`, "invalid"));
  });

  it("takes those right beside a link they can't see", async () => {
    const f = onGitHub();
    const s = f.tab("alice");
    await say(s, words("then ask"));
    await say(s, words("and"));
    expect(f.onBranch("plan")!.comments.map((c) => c.on!.exact)).toEqual(["then ask", "and"]);
  });

  const BESIDE = "Watch the canary for ten minutes, then ask [restricted page] and Falcon. If Falcon is out, ask [restricted page].";
  const NOT_THERE = "those words aren't on the page as you see it: choose others, or comment on the page instead";
  it.each<[string, Words & { version?: string }, string, string]>([
    ["read in another version of the page", { ...words("canary"), version: "0".repeat(40) }, "the page has changed since you chose those words: reload it and choose them again, or comment on the page instead", "unavailable"],
    ["that aren't on it", words("canaries"), NOT_THERE, "invalid"],
    ["that are a link's they can't see, as if they weren't on it", words("Zebra"), NOT_THERE, "invalid"],
    ["of its title, which the page shows apart", words("The plan"), NOT_THERE, "invalid"],
    ["of nothing", words("  "), NOT_THERE, "invalid"],
    ["there more than once, with nothing to tell them by", words("yes"), "those words are on the page more than once, with the same text around them: choose more of it, or comment on the page instead", "invalid"],
    ...["ask [restricted page] and", "ask [restricted", "page] and", "restricted"].map((over): [string, Words, string, string] => [
      `over a link they can't see, or a part of it: ${over}`,
      wordsAt(BESIDE, BESIDE.indexOf(over), BESIDE.indexOf(over) + over.length),
      "those words run into `[restricted page]`, where someone who can see that link reads something else: choose the words beside it, or comment on the page instead",
      "invalid",
    ]),
  ])("refuses words %s, and writes nothing", async (_what, on, message, code) => {
    const f = onGitHub();
    await expect(say(f.tab("alice"), on)).rejects.toThrow(refusal(message, code));
    expect(gh!.requests.filter((q) => q.method !== "GET")).toEqual([]);
  });

  it("refuses them for anything but a new thread", async () => {
    const f = onGitHub();
    f.have(stored(1, null, { by: { login: "alice", id: 1 } }));
    const s = f.tab("alice");
    const on = { version: f.blob(), ...words("canary") };
    const [t] = (await s.uiComments({ id: "plan" })).threads;
    const MOVED = "only a new thread is on words of the page: a reply is where its thread is, and an edit doesn't move it";
    for (const args of [
      { action: "add", text: "x", reply_to: t!.id },
      { action: "edit", text: "x", comment: t!.id, seen: t!.seen },
      { action: "resolve", comment: t!.id, seen: t!.seen },
    ] as const)
      await expect(s.uiComment({ id: "plan", ...args, on })).rejects.toThrow(refusal(MOVED, "invalid"));
  });

  it("stays on them through an edit, and isn't on any once it's deleted under its replies", async () => {
    const f = onGitHub();
    const s = f.tab("alice");
    const { comment } = await say(s, words("canary"));
    await s.uiComment({ id: "plan", action: "add", text: "Why?", reply_to: comment });
    const seen = async () => (await s.uiComments({ id: "plan" })).threads[0]!;
    await s.uiComment({ id: "plan", action: "edit", comment, seen: (await seen()).seen, text: "That." });
    expect(await seen()).toMatchObject({ text: "That.", on: { words: "canary" } });
    await s.uiComment({ id: "plan", action: "delete", comment, seen: (await seen()).seen });
    expect(await seen()).toMatchObject({ deleted: true, replies: [{ text: "Why?" }] });
    expect(await seen()).not.toHaveProperty("on");
    expect(gh!.file(commentsPath("plan"), COMMENTS_BRANCH)).not.toContain("canary");
  });
});

describe("what a reader without the words is told (R15)", () => {
  const V = (n: number) => `${n}`.repeat(40);
  const FALCON = "Zebra and Falcon. If Falcon is out, ask ".slice(-AROUND);

  it("the same whether they're hidden from them or edited away, however often they stand elsewhere", async () => {
    const f = onGitHub({ git: true });
    const blob = f.blob();
    f.have(
      stored(1, { version: blob, ...words("Zebra", "for ten minutes, then ask ", " and Falcon. If Falcon is out, as") }),
      // Twice in what everyone reads, and once more as the hidden link's label.
      stored(2, { version: blob, ...words("Falcon", FALCON, ". Step Done one yes two yes w0 w1".slice(0, AROUND)) }),
      stored(3, { version: blob, ...words("edited away", "x ", " y") }),
    );
    expect(await told(f.tab("alice"))).toEqual({ "stored 1": { gone: true, at: f.first }, "stored 2": { gone: true, at: f.first }, "stored 3": { gone: true, at: f.first } });
    // Someone on the team has the first, and `Falcon` in the one place it was.
    expect(await told(f.tab("sam"))).toMatchObject({ "stored 1": { words: "Zebra" }, "stored 2": { words: "Falcon", before: FALCON }, "stored 3": { gone: true, at: f.first } });
  });

  it("the newest commit that left the page as it was, and none for a version its history doesn't list", async () => {
    const f = onGitHub({ git: true });
    const was = f.blob();
    const rewrite = (body: string, date: string) => {
      f.checkout.write({ "knowledge/plan.md": page({ id: "plan", title: "The plan", owner_team: "platform" }, body) });
      return f.checkout.commit(date);
    };
    rewrite("# The plan\n\nOther.\n", "2026-10-02");
    const back = rewrite(BODY, "2026-10-03"); // as it was at first
    rewrite("# The plan\n\nNow.\n", "2026-10-04");
    f.loader.invalidate();
    f.have(stored(1, { version: was, ...words("canary") }), stored(2, { version: V(7), ...words("canary") }));
    expect(await told(f.tab("alice"))).toEqual({ "stored 1": { gone: true, at: back }, "stored 2": { gone: true } });
  });

  it("no commit where the page has no git history", async () => {
    const f = onGitHub();
    f.have(stored(1, { version: f.blob(), ...words("nowhere") }));
    expect(await told(f.tab("alice"))).toEqual({ "stored 1": { gone: true } });
  });

  it("nothing of the words on the overview, nor before the click that shows the comment", async () => {
    const f = onGitHub();
    f.have(stored(1, { version: f.blob(), ...words("canary") }), stored(2, { version: f.blob(), ...words("Zebra") }, { acl: "security" }));
    expect(JSON.stringify(await f.tab("sam").uiOverview())).not.toMatch(/canary|Zebra/);
    expect(await f.tab("sam").uiComments({ id: "plan" })).toMatchObject({ threads: [{ on: { words: "canary" } }], others: 1 });
    expect(JSON.stringify(await f.tab("sam").uiComments({ id: "plan" }))).not.toContain('"Zebra"');
    expect(await f.tab("sam").uiComments({ id: "plan", all: true })).toMatchObject({ threads: [{ on: { words: "Zebra" } }, { on: { words: "canary" } }], others: 0 });
  });

  it("nothing of the words of one that was deleted, in a file written by hand too", async () => {
    const f = onGitHub();
    f.have(stored(1, { version: f.blob(), ...words("canary") }, { deleted: true, text: "" }), stored(2, null, { reply_to: "1".padStart(16, "0") }));
    const { threads } = await f.tab("alice").uiComments({ id: "plan" });
    expect(threads).toMatchObject([{ deleted: true, replies: [{ text: "stored 2" }] }]);
    expect(JSON.stringify(threads)).not.toContain("canary");
  });

  it("words of a page that names a team's page taint the tab as the page itself does", async () => {
    const f = onGitHub();
    const edit = (s: KnowledgeService) => s.proposeEdit({ id: "home", append: "x", reason: "r" });
    f.have(stored(1, null));
    const without = f.tab("sam");
    await without.uiComments({ id: "plan" });
    await edit(without);
    f.have(stored(1, { version: f.blob(), ...words("gone from it") }));
    const gone = f.tab("sam");
    await gone.uiComments({ id: "plan" });
    await edit(gone);
    f.have(stored(1, { version: f.blob(), ...words("canary") }));
    const shown = f.tab("sam");
    await shown.uiComments({ id: "plan" });
    await expect(edit(shown)).rejects.toThrow(refusal("this session read pages restricted to @acme/security; propose_edit can only target pages with the same audience (this page is `internal`)", "forbidden"));
  });
});

describe("in a local folder", () => {
  it("is on the page as its history knows it, attachments or not, and finds that again", async () => {
    const repo = makeRepo(PAGES, { codeowners: CODEOWNERS });
    cleanups.push(repo.cleanup);
    const put = (path: string, text: string) => (mkdirSync(dirname(join(repo.root, path)), { recursive: true }), writeFileSync(join(repo.root, path), text));
    put("knowledge/plan.md", page({ id: "plan", title: "The plan", owner_team: "platform" }, "# The plan\n\nWatch ![a graph](plan.assets/a.png) the canary.\n"));
    put("knowledge/plan.assets/a.png", "not much of one");
    const loader = new RepoLoader(repo.root, { now: () => NOW });
    const who: Identity = { mode: "local", login: "Gin", teams: new Set(), repoAccess: true, canWrite: true };
    const s = new KnowledgeService(repo.root, fixedIdentity(who), () => NOW, loader);
    s.surface = "http";
    await say(s, words("image: a graph the"));
    const blob = blobAt(repo.root);
    expect(await version(s)).not.toBe(blob); // it covers the attachment
    const kept = loader.comments.read("plan", null);
    expect("file" in kept && kept.file?.comments[0]!.on).toMatchObject({ version: blob, exact: "image: a graph the" });
    expect(await told(s)).toMatchObject({ "This.": { words: "image: a graph the", before: "Watch " } });
    await expect(say(s, { ...words("canary"), version: "0".repeat(40) })).rejects.toThrow(/^the page has changed since you chose those words/);
    await s.proposeEdit({ id: "plan", replace_all: "# The plan\n\nWatch it.\n", reason: "r" } as never).catch(() => null);
    put("knowledge/plan.md", page({ id: "plan", title: "The plan", owner_team: "platform" }, "# The plan\n\nWatch it.\n"));
    loader.invalidate();
    expect(await told(s)).toEqual({ "This.": { gone: true, at: expect.stringMatching(/^[0-9a-f]{40}$/) } });
  });
});
