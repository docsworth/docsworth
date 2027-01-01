import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { type AuditEvent, AuditLog } from "../src/core/audit-log.js";
import { COMMENTS_BRANCH, type CommentsFile, commentsPath, noComments, parseComments, serializeComments, type StoredComment } from "../src/core/comments.js";
import { CommentStore } from "../src/core/comment-store.js";
import { loadConfig } from "../src/core/config.js";
import { GitHubClient } from "../src/core/github.js";
import { IdentityProvider } from "../src/core/identity.js";
import { auditTransport } from "../src/core/mcp/audit-transport.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { sessionContextAt } from "../src/core/session-context.js";
import { withLock } from "../src/core/store.js";
import { TOOLS } from "../src/core/tool-registry.js";
import { CommentLimit, COMMENTS_A_MINUTE, coAuthor, teamWrites } from "../src/core/team/writes.js";
import { PrLedger } from "../src/core/team/ledger.js";
import { RECORDS_BRANCH } from "../src/core/verifications.js";
import { asClone, commentIn } from "./comment-fixture.js";
import { FakeGitHub } from "./fake-github.js";
import { fixedIdentity, makeRepo, NOW, page } from "./helpers.js";

// The web app's two comment tools over a real KnowledgeService: what a write is refused for and
// where it lands (R2 to R7), what a tab is tainted with (R12), what agents are answered (R13), and
// what the audit log keeps (R18). Who sees which comment is test/comments.test.ts's.

const CONFIG = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n";
const PAGES = {
  "knowledge/index.md": page({ id: "home", title: "Home" }),
  "knowledge/plan.md": page({ id: "plan", title: "The plan", owner_team: "platform" }, "# The plan\n\nWatch the canary.\n"),
  "knowledge/draft.md": page({ id: "wip", title: "In progress", owner_team: "platform", status: "draft" }),
  "knowledge/old.md": page({ id: "old", title: "Old way", owner_team: "platform", status: "deprecated" }),
  "knowledge/keys.md": page({ id: "keys", title: "Break glass", owner_team: "security", acl: "security" }),
};
/** Each page owned by its team here too: one that isn't is on the overview's stale list, which taints. */
const CODEOWNERS = "/knowledge/ @acme/platform\n/knowledge/keys.md @acme/security\n";
const USERS = {
  alice: { login: "alice", teams: ["platform"], push: true, id: 1 },
  bob: { login: "bob", teams: [], push: true, id: 2 },
  sam: { login: "sam", teams: ["security"], push: true, id: 3 },
  reader: { login: "reader", teams: ["platform"], push: false, id: 4 },
};

let gh: FakeGitHub;
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((c) => c());
  expect(gh?.violations ?? []).toEqual([]);
});

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
function onGitHub(config = CONFIG) {
  const repo = makeRepo(PAGES, { config, codeowners: CODEOWNERS });
  cleanups.push(repo.cleanup);
  gh = new FakeGitHub("acme/knowledge", "acme", USERS, repo.root);
  const loader = new RepoLoader(repo.root, { now: () => NOW });
  /** A tab of `login`'s: its own taint, on the one server. */
  const tab = (login: string, fetch: Fetch = gh.fetch) => {
    const s = new KnowledgeService(repo.root, new IdentityProvider(loadConfig(repo.root), new GitHubClient(login, { fetch, sleep: async () => {} })), () => NOW, loader);
    s.surface = "http";
    return s;
  };
  const onBranch = (id: string): CommentsFile | null => {
    const text = gh.file(commentsPath(id), COMMENTS_BRANCH);
    return text === undefined ? null : parseComments(Buffer.from(text), id);
  };
  return { root: repo.root, loader, tab, onBranch };
}
const say = (s: KnowledgeService, id: string, text: string, reply_to?: string) => s.uiComment({ id, action: "add", text, ...(reply_to ? { reply_to } : {}) });
const refusal = (message: string, code: string) => expect.objectContaining({ message, code });
/** The requests that change anything on GitHub. */
const writes = () => gh.requests.filter((q) => q.method !== "GET");
/** A stored comment, as another server or time left it. */
const stored = (n: number, over: Partial<StoredComment> = {}): StoredComment => ({ id: `${n}`.padStart(16, "0"), by: { login: "sam", id: 3 }, at: `2026-11-01T12:00:0${n}.000Z`, acl: "internal", text: `stored ${n}`, ...over });
const file = (id: string, ...comments: StoredComment[]): CommentsFile => ({ ...noComments(id), comments });

describe("a comment lands with no PR (R3, R4, R6)", () => {
  it("as one file on the comments branch: a root commit, then fast-forward, and nothing else moves", async () => {
    const f = onGitHub();
    const main = gh.heads.get("main");
    const first = await say(f.tab("alice"), "plan", "Still 5%?");
    expect(first).toEqual({ id: "plan", action: "add", comment: expect.stringMatching(/^[0-9a-f]{16}$/), commit: gh.heads.get(COMMENTS_BRANCH) });
    expect(gh.commits.get(gh.heads.get(COMMENTS_BRANCH)!)?.parent).toBeNull();
    const reply = await say(f.tab("bob"), "plan", "Yes.", first.comment);
    expect(gh.commits.get(gh.heads.get(COMMENTS_BRANCH)!)?.parent).toBe("commit" in first && first.commit);
    expect(f.onBranch("plan")?.comments).toMatchObject([
      { id: first.comment, by: { login: "alice", id: 1 }, acl: "internal", text: "Still 5%?" },
      { id: reply.comment, reply_to: first.comment, by: { login: "bob", id: 2 }, text: "Yes." },
    ]);
    expect([...gh.branches.get(COMMENTS_BRANCH)!.keys()]).toEqual(["pages/plan.json"]);
    expect([gh.heads.get("main"), gh.pulls, gh.heads.has(RECORDS_BRANCH)]).toEqual([main, [], false]);
    expect(writes().filter((q) => /refs/.test(q.path)).map((q) => q.method)).toEqual(["POST", "PATCH"]);
  });

  it("the commit says the page and nothing of the text", async () => {
    const f = onGitHub();
    await say(f.tab("alice"), "plan", "@bob the secret plan");
    expect(gh.commits.get(gh.heads.get(COMMENTS_BRANCH)!)?.message).toBe("comment(plan)");
  });

  it.each([
    ["the config calls the comments branch the default", (f: ReturnType<typeof onGitHub>) => writeFileSync(join(f.root, ".knowledge/config.yaml"), `${CONFIG}  default_branch: ${COMMENTS_BRANCH}\n`)],
    ["GitHub does", () => ((gh as { defaultBranch: string }).defaultBranch = COMMENTS_BRANCH)],
  ])("refuses, creating nothing, where %s", async (_what, make) => {
    const f = onGitHub(`${CONFIG}  default_branch: main\n`);
    gh.branches.set(COMMENTS_BRANCH, new Map(gh.branches.get("main")!));
    gh.heads.set(COMMENTS_BRANCH, gh.heads.get("main")!);
    make(f);
    f.loader.invalidate();
    await expect(say(f.tab("alice"), "plan", "x")).rejects.toThrow(refusal(`${COMMENTS_BRANCH} is this repository's default branch: comments are kept only on a branch of their own`, "unavailable"));
    expect(writes()).toEqual([]);
  });

  it("in team mode by the server's account, crediting the person in its last line", async () => {
    const f = onGitHub();
    const server = new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} });
    const who: Identity = { mode: "github", login: "bob", userId: 2, teams: new Set(), repoAccess: true, canWrite: true };
    const team = teamWrites({ person: { userId: 2, login: "bob", tokenId: "t" }, ledger: new PrLedger(join(f.root, "state")), gh: () => server, serverLogin: "alice", serverCanWrite: true, comments: new CommentLimit() });
    await say(new KnowledgeService(f.root, { get: async () => who, fresh: async () => who, github: server }, () => NOW, f.loader, team), "plan", "hello");
    expect(gh.commits.get(gh.heads.get(COMMENTS_BRANCH)!)?.message).toBe(`comment(plan)\n\n${coAuthor(2, "bob")}`);
    expect(f.onBranch("plan")?.comments[0]!.by).toEqual({ login: "bob", id: 2 });
  });
});

describe("what a comment is refused for, before anything is written (R2)", () => {
  const NO_PAGE = "one of this comment's links names no page you can see: fix it or take it out";
  it.each([
    ["on a page they can't see, as on none", "alice", { id: "keys", text: "x" }, "no page with id `keys`", "not_found"],
    ["on no page", "alice", { id: "nope", text: "x" }, "no page with id `nope`", "not_found"],
    ["without push", "reader", { id: "plan", text: "x" }, "your token has no push access to acme/knowledge", "forbidden"],
    ["with no text", "alice", { id: "plan", text: " \n\t\n" }, "a comment needs some text", "invalid"],
    ["too long", "alice", { id: "plan", text: "x".repeat(4001) }, "a comment is at most 4000 characters, and this one is 4001", "invalid"],
    ["holding the placeholder", "alice", { id: "plan", text: "see [restricted page]" }, "a comment can't hold `[restricted page]`, which stands in place of a link someone can't see", "invalid"],
    ["linking a page they can't see", "alice", { id: "plan", text: "see [it](keys.md)" }, NO_PAGE, "invalid"],
    ["linking no page", "alice", { id: "plan", text: "see [it](nothing.md)" }, NO_PAGE, "invalid"],
    ["in reply to no comment", "alice", { id: "plan", text: "x", reply_to: "0".repeat(16) }, "no such comment on this page; it may have been deleted", "not_found"],
  ])("%s", async (_what, login, args, message, code) => {
    const f = onGitHub();
    await expect(f.tab(login).uiComment({ action: "add", ...args })).rejects.toThrow(refusal(message, code));
    expect(writes()).toEqual([]);
  });

  it("takes 4,000 characters, and a link to a page the author can see, noting it", async () => {
    const f = onGitHub();
    await say(f.tab("alice"), "plan", "x".repeat(4000));
    await say(f.tab("sam"), "plan", "see [it](keys.md)");
    expect(f.onBranch("plan")?.comments[1]).toMatchObject({ names: [{ id: "keys", acl: "security" }] });
    expect((await f.tab("alice").uiComments({ id: "plan" })).threads.map((t) => t.text).sort()).toEqual([null, "x".repeat(4000)].sort());
  });

  it("an edit notes the pages its new text links, and not the old text's", async () => {
    const f = onGitHub();
    await say(f.tab("sam"), "plan", "see [it](keys.md)");
    const edit = async (text: string) => {
      const [t] = (await f.tab("sam").uiComments({ id: "plan", all: true })).threads;
      await f.tab("sam").uiComment({ id: "plan", action: "edit", comment: t!.id, seen: t!.seen, text });
      return f.onBranch("plan")!.comments[0]!.names;
    };
    expect(await edit("nothing now")).toBeUndefined();
    expect(await edit("no, [it](keys.md)")).toEqual([{ id: "keys", acl: "security" }]);
  });

  it("each action with what isn't its own", async () => {
    const tab = onGitHub().tab("alice");
    const c = "0".repeat(16);
    for (const [args, message] of [
      [{ action: "add", text: "x", comment: c }, "`add` takes `text`, `reply_to`, `on` and `problem` alone"],
      [{ action: "edit", text: "x", comment: c }, "`edit` needs `comment` and `seen`, as `ui_comments` gave them, and no `reply_to`"],
      [{ action: "delete", comment: c, seen: "s", text: "x" }, "`delete` takes no `text`"],
      [{ action: "resolve", comment: c, seen: "s", reply_to: c }, "`resolve` needs `comment` and `seen`, as `ui_comments` gave them, and no `reply_to`"],
    ] as const)
      await expect(tab.uiComment({ id: "plan", ...args })).rejects.toThrow(refusal(message, "invalid"));
  });

  it.each([
    ["changed hands", { owner_team: "security" }],
    ["changed audience", { owner_team: "platform", acl: "platform" }],
    ["gone", null],
  ])("where the page at the default branch's head has %s", async (_what, fm) => {
    const f = onGitHub();
    const s = f.tab("alice");
    gh.push("main", "knowledge/plan.md", fm && page({ id: "plan", title: "The plan", ...fm }));
    await expect(say(s, "plan", "x")).rejects.toThrow(refusal("`plan` on main no longer matches the server's checkout; update the checkout, then try again", "unavailable"));
    expect(writes()).toEqual([]);
  });

  it("where the policy turns writes, or comments, off, or gives them to a team they aren't on", async () => {
    const f = onGitHub();
    const set = (policy: string) => {
      writeFileSync(join(f.root, ".knowledge/config.yaml"), `${CONFIG}policy:\n${policy}`);
      f.loader.invalidate();
    };
    set("  writes: disabled\n");
    await expect(say(f.tab("alice"), "plan", "x")).rejects.toThrow(refusal("writes are disabled by policy (policy.writes in .knowledge/config.yaml)", "forbidden"));
    set("  tools:\n    comment:\n      teams: []\n");
    await expect(say(f.tab("alice"), "plan", "x")).rejects.toThrow(refusal("policy disables `comment` (which `ui_comment` answers to) for everyone", "forbidden"));
    expect((await f.tab("alice").uiCapabilities()).write_tools).not.toContain("ui_comment");
    set("  tools:\n    comment:\n      teams: [platform]\n");
    await expect(say(f.tab("bob"), "plan", "x")).rejects.toThrow(refusal("policy allows `comment` (which `ui_comment` answers to) only for @acme/platform", "forbidden"));
    expect(writes()).toEqual([]);
    await say(f.tab("alice"), "plan", "x");
  });

  it("not for a page's status: a draft and a retired page take comments", async () => {
    const f = onGitHub();
    for (const id of ["wip", "old"]) await say(f.tab("bob"), id, "x");
    expect([f.onBranch("wip")?.comments.length, f.onBranch("old")?.comments.length]).toEqual([1, 1]);
  });

  it("the eleventh in a minute of one person's, over every repo of a team server, before GitHub is asked anything", async () => {
    const f = onGitHub();
    let clock = 0;
    const limit = new CommentLimit(() => clock);
    const server = new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} });
    const as = (login: "bob" | "sam", userId: number) => {
      const who: Identity = { mode: "github", login, userId, teams: new Set(), repoAccess: true, canWrite: true };
      const team = teamWrites({ person: { userId, login, tokenId: "t" }, ledger: new PrLedger(join(f.root, "state")), gh: () => server, serverLogin: "alice", serverCanWrite: true, comments: limit });
      return new KnowledgeService(f.root, { get: async () => who, fresh: async () => who, github: server }, () => NOW, f.loader, team);
    };
    // A refusal of the words alone costs nothing, so it isn't counted.
    await expect(say(as("bob", 2), "plan", "")).rejects.toThrow("needs some text");
    for (let i = 0; i < COMMENTS_A_MINUTE; i++) await say(as("bob", 2), "plan", `n ${i}`);
    const asked = gh.requests.length;
    clock = 20_000;
    await expect(say(as("bob", 2), "plan", "one more")).rejects.toThrow(refusal("that's 10 comments in a minute, the most one person can make here; try again in 40 s", "unavailable"));
    expect(gh.requests.length).toBe(asked);
    await say(as("sam", 3), "plan", "another person");
    clock = 60_000;
    await say(as("bob", 2), "plan", "one more");
  });
});

describe("nobody's comment is lost (R5)", () => {
  /** Another comment landing on the branch just before each of the next `times` moves. */
  let landed = 0;
  const racing = (times: number): Fetch => {
    let left = times;
    return async (url, init) => {
      if (left > 0 && init?.method === "PATCH" && String(url).includes(`/git/refs/heads/${COMMENTS_BRANCH}`)) {
        left--;
        const there = parseComments(Buffer.from(gh.file(commentsPath("plan"), COMMENTS_BRANCH)!), "plan")!;
        gh.push(COMMENTS_BRANCH, commentsPath("plan"), serializeComments({ ...there, comments: [...there.comments, stored(++landed)] }));
      }
      return gh.fetch(url, init);
    };
  };

  it("one that lands while another is written is kept, and three in a row are given up on", async () => {
    const f = onGitHub();
    landed = 0;
    await say(f.tab("alice"), "plan", "first");
    await say(f.tab("bob", racing(2)), "plan", "second");
    expect(f.onBranch("plan")?.comments.map((c) => c.text)).toEqual(["first", "stored 1", "stored 2", "second"]);
    await expect(say(f.tab("bob", racing(3)), "plan", "third")).rejects.toThrow(refusal("other comments kept landing while this one was written; try again", "unavailable"));
    expect(f.onBranch("plan")?.comments.map((c) => c.text)).not.toContain("third");
  });

  it("whose it is, and whether it changed, are asked of the file at each try", async () => {
    const f = onGitHub();
    const { comment } = await say(f.tab("bob"), "plan", "bob's");
    const { threads } = await f.tab("bob").uiComments({ id: "plan" });
    // Between the read and the move, someone replies: the retry sees a thread bob hasn't.
    let once = true;
    const replied: Fetch = async (url, init) => {
      if (once && init?.method === "PATCH") {
        once = false;
        const there = f.onBranch("plan")!;
        gh.push(COMMENTS_BRANCH, commentsPath("plan"), serializeComments({ ...there, comments: [...there.comments, stored(1, { reply_to: comment })] }));
      }
      return gh.fetch(url, init);
    };
    await expect(f.tab("bob", replied).uiComment({ id: "plan", action: "delete", comment, seen: threads[0]!.seen })).rejects.toThrow(
      refusal("this thread has changed since you saw it; look at it again, then try once more", "unavailable"),
    );
    expect(f.onBranch("plan")?.comments.map((c) => c.text)).toEqual(["bob's", "stored 1"]);
  });

  it("a refusal over what someone wrote elsewhere shows it at once, so the next try is of what's there", async () => {
    const f = onGitHub();
    const { comment } = await say(f.tab("bob"), "plan", "Resolve me?");
    const bob = f.tab("bob");
    const seen = async () => (await bob.uiComments({ id: "plan" })).threads[0]!;
    const before = await seen();
    // Alice's own server, whose write this one hasn't fetched.
    const elsewhere = new RepoLoader(f.root, { now: () => NOW });
    const alice = new KnowledgeService(f.root, new IdentityProvider(loadConfig(f.root), new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} })), () => NOW, elsewhere);
    await say(alice, "plan", "Not yet", comment);
    expect((await seen()).replies).toEqual([]);
    const resolve = (t: { seen: string }) => bob.uiComment({ id: "plan", action: "resolve", comment, seen: t.seen });
    await expect(resolve(before)).rejects.toThrow(refusal("this thread has changed since you saw it; look at it again, then try once more", "unavailable"));
    const now = await seen();
    expect(now.replies.map((r) => r.text)).toEqual(["Not yet"]);
    await resolve(now);
    expect((await seen()).open).toBe(false);
  });

  it("a file it can't read is never written over", async () => {
    const f = onGitHub();
    await say(f.tab("alice"), "wip", "elsewhere");
    for (const bad of ['{"format":2}', ""]) {
      gh.push(COMMENTS_BRANCH, commentsPath("plan"), bad);
      await expect(say(f.tab("alice"), "plan", "x")).rejects.toThrow(refusal("`plan`'s comments file can't be read, and Docsworth won't write over it; a newer Docsworth may have written it", "unavailable"));
      expect(gh.file(commentsPath("plan"), COMMENTS_BRANCH)).toBe(bad);
    }
  });

  it("several at once from one server all land, each on the last", async () => {
    const f = onGitHub();
    await say(f.tab("alice"), "plan", "0");
    await Promise.all(["1", "2", "3", "4"].map((n) => say(f.tab("bob"), "plan", n)));
    expect(f.onBranch("plan")?.comments.map((c) => c.text)).toEqual(["0", "1", "2", "3", "4"]);
  });
});

describe("reading them", () => {
  it("asks GitHub only who's calling, and shows what this server wrote at once", async () => {
    const f = onGitHub();
    const { comment } = await say(f.tab("sam"), "plan", "see [it](draft.md) and [home](index.md)");
    const tab = f.tab("bob");
    await tab.uiCapabilities();
    const asked = gh.requests.length;
    const r = await tab.uiComments({ id: "plan" });
    expect(gh.requests.length).toBe(asked);
    expect(r).toMatchObject({ id: "plan", path: "knowledge/plan.md", others: 0, threads: [{ id: comment, by: "sam", mine: false, open: true }], links: { "knowledge/draft.md": "wip", "knowledge/index.md": "home" } });
    await expect(tab.uiComments({ id: "keys" })).rejects.toThrow(refusal("no page with id `keys`", "not_found"));
  });

  it("starts a fetch, so asking again soon may show more, and answers to the `read` policy", async () => {
    const f = onGitHub();
    const asked: (string | null)[] = [];
    f.loader.comments.refresh = (repo) => void asked.push(repo);
    await f.tab("bob").uiComments({ id: "plan" });
    expect(asked).toEqual(["acme/knowledge"]);
    writeFileSync(join(f.root, ".knowledge/config.yaml"), `${CONFIG}policy:\n  tools:\n    read:\n      teams: [platform]\n`);
    f.loader.invalidate();
    await expect(f.tab("bob").uiComments({ id: "plan" })).rejects.toThrow(refusal("policy allows `read` (which `ui_comments` answers to) only for @acme/platform", "forbidden"));
    await f.tab("alice").uiComments({ id: "plan" });
  });

  it("says when it couldn't read any", async () => {
    // The folder isn't a clone, and nothing has been written.
    const f = onGitHub();
    expect(await f.tab("bob").uiComments({ id: "plan" })).toMatchObject({ threads: [], unread: "this server's folder isn't a git clone, so it has no comments to read" });
    expect(await f.tab("bob").uiOverview()).toMatchObject({ open_comments: [], open_comments_short: true });
  });
});

describe("what a tab is tainted with (R12)", () => {
  const LEAK = (tool: string, what: string) => refusal(`this session read pages restricted to @acme/security; ${tool} can only ${what} with the same audience (this page is \`internal\`)`, "forbidden");
  /** The plan's comments, as the server has them and on the branch too, for a write to find. */
  const onTheBranch = (f: ReturnType<typeof onGitHub>, comments: CommentsFile) => {
    f.loader.comments.remember("plan", comments, "f".repeat(40));
    gh.branches.set(COMMENTS_BRANCH, new Map());
    gh.createdBranches.add(COMMENTS_BRANCH);
    gh.push(COMMENTS_BRANCH, commentsPath("plan"), serializeComments(comments));
  };
  /** `plan`, open to everyone now, with a comment from when it was security's, and one naming their page. */
  const widened = () => {
    const f = onGitHub();
    const comments = file("plan", stored(1, { acl: "security", text: "for us" }), stored(2, { text: "see [it](keys.md)", names: [{ id: "keys", acl: "security" }] }), stored(3));
    onTheBranch(f, comments);
    return f;
  };

  it("the section shown by itself, and the overview, leave it free to comment and edit", async () => {
    const f = widened();
    const tab = f.tab("sam");
    expect(await tab.uiComments({ id: "plan" })).toMatchObject({ threads: [{ text: "stored 3" }], others: 2 });
    expect(await tab.uiOverview()).toMatchObject({ open_comments: [{ id: "plan", open: 1, last: { by: "sam", at: "2026-11-01T12:00:03.000Z" } }], open_comments_total: 1, open_comments_others: 2 });
    await say(tab, "plan", "fine");
  });

  it.each([
    ["the section", (s: KnowledgeService) => s.uiComments({ id: "plan", all: true })],
    ["the overview's list", (s: KnowledgeService) => s.uiOverview({ comments_all: true })],
  ])("the rest of %s, asked for, stops it writing text into an internal page", async (_what, open) => {
    const f = widened();
    const tab = f.tab("sam");
    await open(tab);
    await expect(say(tab, "plan", "x")).rejects.toThrow(LEAK("ui_comment", "comment on pages"));
    await expect(tab.proposeEdit({ id: "plan", append: "x", reason: "r" })).rejects.toThrow(LEAK("propose_edit", "target pages"));
  });

  it("what's for them taints as the page would: nothing by itself, and with the teams of the rest, asked for", async () => {
    const f = onGitHub();
    const kim = { by: { login: "kim", id: 9 } };
    onTheBranch(f, file("plan", stored(1, { ...kim, acl: "security", text: "@sam" }), stored(2, { ...kim, text: "@sam" })));
    const tab = f.tab("sam");
    expect(await tab.uiForYou()).toMatchObject({ pages: [{ id: "plan", items: [{ id: stored(2).id }] }], others: [expect.stringMatching(/^[0-9a-f]{16}$/)] });
    await say(tab, "plan", "fine");
    expect((await tab.uiForYou({ all: true })).pages[0]!.items).toHaveLength(2);
    await expect(say(tab, "plan", "x")).rejects.toThrow(LEAK("ui_comment", "comment on pages"));
  });

  it("whoever the policy refuses `read` is told so, and of nothing", async () => {
    const f = onGitHub();
    f.loader.comments.remember("plan", file("plan", stored(1, { text: "@bob" })), "f".repeat(40));
    writeFileSync(join(f.root, ".knowledge/config.yaml"), `${CONFIG}policy:\n  tools:\n    read:\n      teams: [security]\n`);
    f.loader.invalidate();
    await expect(f.tab("bob").uiForYou()).rejects.toMatchObject({ code: "forbidden" });
  });

  it("the overview's list taints with each page on it, whoever its comments were for", async () => {
    const f = onGitHub();
    // Written while the page was everyone's; it's security's now.
    f.loader.comments.remember("keys", file("keys", stored(1)), "f".repeat(40));
    const tab = f.tab("sam");
    expect((await tab.uiOverview({ comments_all: true })).open_comments).toMatchObject([{ id: "keys", open: 1 }]);
    await expect(say(tab, "plan", "x")).rejects.toThrow(LEAK("ui_comment", "comment on pages"));
  });

  it("but not from taking its own back, or resolving: they carry no words, and there's no other way to", async () => {
    const f = widened();
    const tab = f.tab("sam");
    const at = async (n: number) => (await tab.uiComments({ id: "plan", all: true })).threads.find((t) => t.id === stored(n).id)!;
    await tab.uiComment({ id: "plan", action: "resolve", comment: stored(1).id, seen: (await at(1)).seen });
    await tab.uiComment({ id: "plan", action: "delete", comment: stored(1).id, seen: (await at(1)).seen });
    expect(f.onBranch("plan")?.comments.map((c) => c.text)).toEqual(["see [it](keys.md)", "stored 3"]);
    await expect(tab.uiComment({ id: "plan", action: "edit", comment: stored(3).id, seen: (await at(3)).seen, text: "x" })).rejects.toThrow(LEAK("ui_comment", "comment on pages"));
  });

  it("a team that only comments name now, on a team server: its people see its comments, behind the click, tainted by them", async () => {
    const f = onGitHub();
    f.loader.comments.remember("plan", file("plan", stored(1, { acl: "old-team", text: "ours" })), "f".repeat(40));
    const who: Identity = { mode: "github", login: "sam", userId: 3, teams: new Set(), commentTeams: new Set(["old-team"]), repoAccess: true, canWrite: true };
    const github = new GitHubClient("sam", { fetch: gh.fetch, sleep: async () => {} });
    const tab = new KnowledgeService(f.root, { get: async () => who, fresh: async () => who, github }, () => NOW, f.loader);
    expect(await tab.uiComments({ id: "plan" })).toMatchObject({ threads: [], others: 1 });
    expect(await tab.uiOverview()).toMatchObject({ open_comments: [], open_comments_others: 1 });
    expect(await tab.uiComments({ id: "plan", all: true })).toMatchObject({ threads: [{ text: "ours" }] });
    await expect(say(tab, "plan", "x")).rejects.toThrow("this session read pages restricted to @acme/old-team");
  });

  it("someone not on the team is told of none of it", async () => {
    const f = widened();
    for (const args of [{}, { all: true }]) {
      const r = await f.tab("bob").uiComments({ id: "plan", ...args });
      expect(r).toMatchObject({ others: 0, threads: [{ text: "stored 3" }, { text: null }] });
      expect(JSON.stringify(r)).not.toMatch(/for us|keys|security|names/);
    }
    expect(await f.tab("bob").uiOverview({ comments_all: true })).toMatchObject({ open_comments: [{ id: "plan", open: 2 }], open_comments_others: 0 });
  });

  it("the overview's row says who wrote last, passing over what was taken back, in a file written by hand too", async () => {
    const f = onGitHub();
    const taken = { deleted: true as const, text: "" };
    const last = async (...comments: StoredComment[]) => {
      f.loader.comments.remember("plan", file("plan", ...comments), "f".repeat(40));
      return (await f.tab("bob").uiOverview()).open_comments.map((r) => r.last.at.slice(17, 19));
    };
    expect(await last(stored(1), stored(3, { reply_to: stored(1).id }), stored(2, { reply_to: stored(1).id }))).toEqual(["03"]);
    expect(await last(stored(4, taken), stored(5, { reply_to: stored(4).id }))).toEqual(["05"]);
    expect(await last(stored(6, taken), stored(5, { reply_to: stored(6).id }))).toEqual(["05"]);
    // Docsworth never marks a reply so, but anyone with push can.
    expect(await last(stored(1, taken), stored(2, { ...taken, reply_to: stored(1).id }))).toHaveLength(1);
  });

  it("the overview counts a thread as open to whoever it is: one resolved while its page was a team's is, to everyone else", async () => {
    const f = onGitHub();
    const by = { by: { login: "alice", id: 1 }, at: "2026-11-01T13:00:00.000Z", acl: "platform" };
    f.loader.comments.remember("plan", file("plan", stored(1, { resolved: [by] })), "f".repeat(40));
    expect((await f.tab("bob").uiOverview()).open_comments).toMatchObject([{ id: "plan", open: 1 }]);
    expect((await f.tab("alice").uiOverview({ comments_all: true })).open_comments).toEqual([]);
  });

  it("the overview counts a thread a team's reply reopened among those behind the click", async () => {
    const f = onGitHub();
    const done = { by: { login: "bob", id: 2 }, at: "2026-11-01T13:00:00.000Z", acl: "internal" };
    f.loader.comments.remember("plan", file("plan", stored(1, { resolved: [done] }), stored(2, { reply_to: stored(1).id, acl: "security", at: "2026-11-01T14:00:00.000Z" })), "f".repeat(40));
    expect(await f.tab("sam").uiOverview()).toMatchObject({ open_comments: [], open_comments_others: 1 });
    expect(await f.tab("sam").uiOverview({ comments_all: true })).toMatchObject({ open_comments: [{ id: "plan", open: 1 }], open_comments_others: 0 });
    expect(await f.tab("bob").uiOverview()).toMatchObject({ open_comments: [], open_comments_others: 0 });
  });

  it("the overview reads so much of them and says its list is short, the newest first and what's resolved for nothing", async () => {
    const f = onGitHub();
    const t = (n: number) => `${n.toString(16)}`.padStart(16, "0");
    const many = (n: number, over: Partial<StoredComment> = {}) => Array.from({ length: n }, (_, i) => stored(1, { id: t(i + 10), text: "x", ...over }));
    const done = { resolved: [{ by: { login: "sam", id: 3 }, at: "2026-11-01T13:00:00.000Z", acl: "internal" }] };
    const put = (id: string, ...comments: StoredComment[]) => f.loader.comments.remember(id, file(id, ...comments), "f".repeat(40));
    // A clone that has the branch, so nothing else makes the list short.
    asClone(f.root, "acme/knowledge");
    commentIn(f.root, ["old"], "on a retired page");
    f.loader.comments.refresh = () => {};
    const overview = async () => {
      const o = await f.tab("bob").uiOverview();
      return [o.open_comments.map((r) => [r.id, r.open]), "open_comments_short" in o];
    };
    put("home", stored(2), ...many(1500, done));
    put("plan", stored(3));
    expect(await overview()).toEqual([[["plan", 1], ["home", 1]], false]);
    // Those he can't see take none of it, or a short list would say they're there: nor replies under one.
    put("wip", stored(1), ...many(1500, { acl: "security" }));
    expect(await overview()).toEqual([[["plan", 1], ["home", 1], ["wip", 1]], false]);
    put("wip", stored(1), stored(5, { acl: "security" }), ...many(1500, { reply_to: stored(5).id }));
    expect(await overview()).toEqual([[["plan", 1], ["home", 1], ["wip", 1]], false]);
    put("wip", ...many(1500));
    expect(await overview()).toEqual([[["plan", 1], ["home", 1]], true]);
    // Two that fit alone and not together: the one last written on.
    put("wip", ...many(600));
    put("plan", stored(3), ...many(600));
    expect(await overview()).toEqual([[["plan", 601], ["home", 1]], true]);
    put("wip", stored(4), ...many(600));
    expect(await overview()).toEqual([[["wip", 601], ["home", 1]], true]);
    put("wip", ...many(1500));
    // One page's own are all read: a file's size bounds those.
    expect((await f.tab("bob").uiComments({ id: "wip" })).threads).toHaveLength(1500);
  }, 30_000);

  it("the overview lists no resolved thread, no retired page, and nothing for whoever may not read", async () => {
    const f = onGitHub();
    f.loader.comments.remember("old", file("old", stored(1)), "f".repeat(40));
    f.loader.comments.remember("keys", file("keys", stored(1, { acl: "security" })), "f".repeat(40));
    f.loader.comments.remember("plan", file("plan", stored(1, { resolved: [{ by: { login: "sam", id: 3 }, at: "2026-11-01T13:00:00.000Z", acl: "internal" }] })), "f".repeat(40));
    expect(await f.tab("bob").uiOverview()).toMatchObject({ open_comments: [], open_comments_total: 0, open_comments_others: 0 });
    // A team's page waits behind the click, as a count.
    expect(await f.tab("sam").uiOverview()).toMatchObject({ open_comments: [], open_comments_others: 1 });
    expect((await f.tab("sam").uiOverview({ comments_all: true })).open_comments).toMatchObject([{ id: "keys", open: 1 }]);
    writeFileSync(join(f.root, ".knowledge/config.yaml"), `${CONFIG}policy:\n  tools:\n    read:\n      teams: []\n`);
    f.loader.invalidate();
    expect(await f.tab("sam").uiOverview({ comments_all: true })).toMatchObject({ open_comments: [], open_comments_others: 0 });
  });
});

describe("in a local folder (R7)", () => {
  const LOCAL: Identity = { mode: "local", login: "Gin", teams: new Set(), repoAccess: true, canWrite: true };
  const local = () => {
    const repo = makeRepo(PAGES, { codeowners: CODEOWNERS });
    cleanups.push(repo.cleanup);
    const loader = new RepoLoader(repo.root, { now: () => NOW });
    const tab = new KnowledgeService(repo.root, fixedIdentity(LOCAL), () => NOW, loader);
    tab.surface = "http";
    return { root: repo.root, tab, dir: join(repo.root, ".knowledge/comments") };
  };

  it("keeps them beside the config, out of git and out of the folder's history", async () => {
    const f = local();
    const { comment } = await say(f.tab, "plan", "A MARKED comment");
    expect(await f.tab.uiComments({ id: "plan" })).toMatchObject({ threads: [{ id: comment, by: "Gin", mine: true, text: "A MARKED comment" }] });
    expect(existsSync(join(f.root, ".knowledge/git"))).toBe(true);
    const git = (...args: string[]) => execFileSync("git", ["--git-dir", join(f.root, ".knowledge/git"), ...args], { encoding: "utf8" });
    const kept = git("ls-tree", "-r", "--name-only", git("rev-parse", "HEAD").trim());
    expect(kept).toContain("knowledge/plan.md");
    expect(kept).not.toContain("comments");
    execFileSync("git", ["init", "-q", f.root]);
    expect(execFileSync("git", ["-C", f.root, "status", "--porcelain", "-uall"], { encoding: "utf8" })).not.toContain("comments");
    const [t] = (await f.tab.uiComments({ id: "plan" })).threads;
    expect(await f.tab.uiComment({ id: "plan", action: "delete", comment, seen: t!.seen })).toEqual({ id: "plan", action: "delete", comment, applied: true, path: ".knowledge/comments/plan.json" });
    expect(readFileSync(join(f.dir, "plan.json"), "utf8")).not.toContain("MARKED");
  });

  it("checks the page on disk under the lock, not as it was loaded", async () => {
    const f = local();
    const was = { ...(await f.tab.uiComments({ id: "plan" })) };
    expect(was.threads).toEqual([]);
    // Another write holds the folder's lock, and changes the page while this one waits for it.
    let release = () => {};
    const other = withLock(f.root, () => new Promise<void>((r) => (release = r)));
    const id = f.tab as unknown as { writeContext: (...a: unknown[]) => Promise<unknown> };
    const real = id.writeContext.bind(f.tab);
    id.writeContext = async (...a) => {
      const ctx = await real(...a);
      setTimeout(() => {
        writeFileSync(join(f.root, "knowledge/plan.md"), page({ id: "plan", title: "The plan", owner_team: "security", acl: "security" }));
        release();
      }, 100);
      return ctx;
    };
    await expect(say(f.tab, "plan", "x")).rejects.toThrow(refusal("`plan` changed on disk while this was written; try again", "unavailable"));
    await other;
    expect(existsSync(f.dir)).toBe(false);
  });

  it("a file it can't read is said, and never written over", async () => {
    const f = local();
    await say(f.tab, "plan", "x");
    writeFileSync(join(f.dir, "plan.json"), "{}");
    expect(await f.tab.uiComments({ id: "plan" })).toMatchObject({ threads: [], unread: expect.stringContaining("can't be read") });
    await expect(say(f.tab, "plan", "y")).rejects.toThrow(refusal("`plan`'s comments file can't be read, and Docsworth won't write over it; a newer Docsworth may have written it", "unavailable"));
    expect(readFileSync(join(f.dir, "plan.json"), "utf8")).toBe("{}");
  });
});

describe("agents (R1, R13)", () => {
  const connect = async (service: KnowledgeService, surface: "stdio" | "http") => {
    const [c, s] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service, { surface }).connect(s);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(c);
    cleanups.push(() => void client.close());
    return client;
  };

  it("have none of the tools", async () => {
    const f = onGitHub();
    const names = async (surface: "stdio" | "http") => (await (await connect(f.tab("alice"), surface)).listTools()).tools.map((t) => t.name).filter((n) => /^ui_comment|you/.test(n));
    expect(await names("stdio")).toEqual([]);
    expect(await names("http")).toEqual(["ui_comments", "ui_for_you", "ui_comment"]);
  });

  it.each([
    ["on GitHub", null],
    // The person's teams grow by one that nothing but a comment names.
    ["on a team server", { mode: "github", login: "sam", userId: 3, teams: new Set(["security"]), repoAccess: true, canWrite: true } as Identity],
  ])("%s, are answered byte for byte the same with a comment on every page", async (_where, person) => {
    const f = onGitHub();
    asClone(f.root, "acme/knowledge");
    f.loader.comments.refresh = () => {}; // nothing to fetch from
    let who = person;
    const github = new GitHubClient("sam", { fetch: gh.fetch, sleep: async () => {} });
    const agent = () => (who ? new KnowledgeService(f.root, { get: async () => who!, fresh: async () => who!, github }, () => NOW, f.loader) : f.tab("sam"));
    const pr = await f.tab("sam").proposeEdit({ id: "plan", append: "More.", reason: "r" });
    const everything = async () => {
      const client = await connect(agent(), "stdio");
      const out: string[] = [];
      const call = async (name: string, args: Record<string, unknown>) => out.push(`${name} ${JSON.stringify(args)}: ${JSON.stringify((await client.callTool({ name, arguments: args })).structuredContent)}`);
      for (const id of ["home", "plan", "wip", "old", "keys"]) await call("read", { id, include_stale: true });
      for (const query of ["MARKED", "plan canary", "break glass"]) await call("search", { query, include_stale: true });
      await call("list", {});
      await call("stale", {});
      await call("draft_page", { type: "guide", title: "T", owner_team: "old-team", acl: "old-team", body: "# T\n", reason: "r" });
      await call("check_pr", { pr_number: (pr as { pr_number: number }).pr_number });
      out.push(JSON.stringify(sessionContextAt(f.root, NOW)));
      return out;
    };
    const before = await everything();
    // Each read tool an agent has was asked: a new one must be added here.
    const reads = TOOLS.filter((t) => t.surface === "all" && !t.write).map((t) => t.name);
    expect(reads.filter((n) => !before.some((o) => o.startsWith(`${n} `)))).toEqual([]);
    for (const id of ["home", "plan", "wip", "old"]) f.loader.comments.remember(id, file(id, stored(1, { by: { login: "alice", id: 1 }, text: "@sam MARKED plan canary", on: { version: "a".repeat(40), exact: "canary", before: "MARKED", after: "" } }), stored(2, { acl: "old-team", text: "MARKED" })), "f".repeat(40));
    if (who) who = { ...who, commentTeams: new Set(["old-team"]) };
    f.loader.comments.remember("keys", file("keys", stored(1, { acl: "security", text: "MARKED break glass" })), "f".repeat(40));
    // And as the clone and the folder have them, for whatever reads those itself, as the session pointer does.
    commentIn(f.root, ["home", "plan", "wip", "old", "keys"], "@sam MARKED plan canary");
    f.loader.invalidate();
    expect(new CommentStore(f.root).read("plan", "acme/knowledge")).toMatchObject({ file: { comments: [{ text: "@sam MARKED plan canary" }] } });
    expect(new CommentStore(f.root).read("plan", null)).toMatchObject({ file: { comments: [{ text: "@sam MARKED plan canary" }] } });
    // They're there to be read, by the app.
    expect((await f.tab("sam").uiComments({ id: "keys" })).threads[0]!.text).toContain("MARKED");
    expect((await f.tab("sam").uiForYou()).pages.flatMap((p) => p.items.map((i) => i.why))).toContain("named");
    expect(await everything()).toEqual(before);
  });

  it("no other code reads them: only these files import the comments' own", () => {
    // Docsworth pro reaches core by src/core/host.ts alone, which would be in the list too.
    const users = (readdirSync("src", { recursive: true }) as string[]).filter((f) => /\.ts$/.test(f) && /from "[^"]*\/comment(?:s|-store|-names)\.js"/.test(readFileSync(join("src", f), "utf8")));
    expect(users.sort()).toEqual([
      "core/comment-names.ts",
      "core/comment-store.ts",
      "core/followed.ts", // who wrote one, for who followed a page: no comment
      "core/for-you.ts",
      "core/mcp/server.ts",
      "core/problems.ts", // who reported a problem and when, for `docsworth stale`
      "core/service.ts",
      "core/tool-registry.ts",
      "core/writes.ts",
    ]);
  });
});

describe("naming someone reveals nothing (R16)", () => {
  /** A comment by alice naming `login`: what she's answered, GitHub's requests and the audit's lines, and the commit's message, with what each run makes new made the same. */
  const naming = async (login: string) => {
    const f = onGitHub();
    f.loader.comments.refresh = () => {};
    const events: AuditEvent[] = [];
    const audit = new AuditLog([{ name: "memory", required: true, write: async (e) => void events.push(e) }], { session: "s", server: { version: "t", repo: null, commit: null } }, () => NOW, () => {});
    const [service, identity] = [f.tab("alice"), new IdentityProvider(loadConfig(f.root), new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} }))];
    const [c, s] = InMemoryTransport.createLinkedPair();
    await createMcpServer(service, { surface: "http" }).connect(auditTransport(s, audit, () => identity.get(), { includeQueries: true, log: () => {}, known: () => service.knownValues() }));
    const client = new Client({ name: "web", version: "0" });
    await client.connect(c);
    cleanups.push(() => void client.close());
    const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })).structuredContent as Record<string, any>;
    const first = await call("ui_comment", { id: "plan", action: "add", text: `@${login} is 5% right?` });
    const listed = await call("ui_comments", { id: "plan" });
    const edited = await call("ui_comment", { id: "plan", action: "edit", comment: first.comment, seen: listed.threads[0].seen, text: `or @${login}, 10%?` });
    const mine = await call("ui_for_you", {});
    expect(JSON.stringify(events)).not.toContain(login === "alice" ? "@alice" : login);
    const answers = JSON.stringify([first, listed, edited, mine, gh.requests.map((q) => [q.method, q.path]), events.map(({ time: _t, duration_ms: _d, ...e }: any) => e), gh.commits.get(gh.heads.get(COMMENTS_BRANCH)!)?.message]);
    return answers.replaceAll(login === "alice" ? "@alice" : `@${login}`, "@someone").replace(/\b(?:[0-9a-f]{40}|[0-9a-f]{32}|[0-9a-f]{16})\b|commit\d+|[0-9a-f]{8}-[0-9a-f-]{27}|\d{4}-\d\d-\d\dT[\d:.]+Z/g, "•");
  };

  it("whoever it is: a reader of the page, someone who can't see it, on a team, no one, or yourself", async () => {
    const bob = await naming("bob");
    expect(bob).toContain("@someone is 5% right?");
    for (const login of ["sam", "reader", "nobody-here", "alice"]) expect(await naming(login)).toBe(bob);
  });

  it("and the audit log is the same whether a comment names the one whose app looks, or not", async () => {
    const looking = async (text: string) => {
      const f = onGitHub();
      f.loader.comments.refresh = () => {};
      f.loader.comments.remember("plan", file("plan", stored(1, { text })), "f".repeat(40));
      const events: AuditEvent[] = [];
      const audit = new AuditLog([{ name: "memory", required: true, write: async (e) => void events.push(e) }], { session: "s", server: { version: "t", repo: null, commit: null } }, () => NOW, () => {});
      const [service, identity] = [f.tab("bob"), new IdentityProvider(loadConfig(f.root), new GitHubClient("bob", { fetch: gh.fetch, sleep: async () => {} }))];
      const [c, s] = InMemoryTransport.createLinkedPair();
      await createMcpServer(service, { surface: "http" }).connect(auditTransport(s, audit, () => identity.get(), { includeQueries: true, log: () => {}, known: () => service.knownValues() }));
      const client = new Client({ name: "web", version: "0" });
      await client.connect(c);
      cleanups.push(() => void client.close());
      const found: number[] = [];
      for (const args of [{}, { all: true }]) found.push(((await client.callTool({ name: "ui_for_you", arguments: args })).structuredContent as { pages: unknown[] }).pages.length);
      return { found, events: events.map(({ time: _t, duration_ms: _d, ...e }: any) => ({ ...e, id: undefined, call_id: undefined })) };
    };
    const [named, not] = [await looking("@bob?"), await looking("@nobody?")];
    expect([named.found, not.found]).toEqual([[1, 1], [0, 0]]);
    expect(named.events.map((e) => [e.tool, e.outcome, e.args])).toEqual([["ui_for_you", "ok", undefined], ["ui_for_you", "ok", { all: true }]]);
    expect(named.events).toEqual(not.events);
  });

  it("nor does it reach anyone who can't see the page, however they ask", async () => {
    const f = onGitHub();
    f.loader.comments.refresh = () => {};
    f.loader.comments.remember("keys", file("keys", stored(1, { acl: "security", text: "@bob @alice" })), "f".repeat(40));
    const none = await (async () => {
      const g = onGitHub();
      g.loader.comments.refresh = () => {};
      return [await g.tab("bob").uiForYou(), await g.tab("bob").uiForYou({ all: true })];
    })();
    for (const login of ["bob", "alice"]) expect([await f.tab(login).uiForYou(), await f.tab(login).uiForYou({ all: true })]).toEqual(none);
  });
});

describe("the audit log (R18)", () => {
  it("has a line for each read, and one before and after each write, never with the text", async () => {
    const f = onGitHub();
    const events: AuditEvent[] = [];
    const audit = new AuditLog([{ name: "memory", required: true, write: async (e) => void events.push(e) }], { session: "s", server: { version: "t", repo: null, commit: null } }, () => NOW, () => {});
    const service = f.tab("alice");
    const [c, s] = InMemoryTransport.createLinkedPair();
    const identity = new IdentityProvider(loadConfig(f.root), new GitHubClient("alice", { fetch: gh.fetch, sleep: async () => {} }));
    await createMcpServer(service, { surface: "http" }).connect(auditTransport(s, audit, () => identity.get(), { includeQueries: true, log: () => {}, known: () => service.knownValues() }));
    const client = new Client({ name: "web", version: "0" });
    await client.connect(c);
    cleanups.push(() => void client.close());
    const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })).structuredContent as Record<string, any>;

    const { version } = (await service.uiPage({ id: "plan" })) as { version: string };
    const { comment, commit } = await call("ui_comment", { id: "plan", action: "add", text: "A MARKED word, see [home](index.md)", on: { version, exact: "canary", before: "Watch the ", after: "." } });
    const { threads } = await call("ui_comments", { id: "plan" });
    await call("ui_comment", { id: "plan", action: "edit", comment, seen: "MARKED-seen", text: "MARKED again" });
    await call("ui_comment", { id: "plan", action: "resolve", comment, seen: threads[0].seen });
    const line = (e: AuditEvent) => [e.kind, e.tool, e.actor?.login, e.args, e.outcome, e.code, e.returned, e.comment, e.comment_commit].map((x) => x ?? null);
    const edit = { id: "plan", action: "edit", comment };
    const resolve = { id: "plan", action: "resolve", comment };
    expect(events.map(line)).toEqual([
      ["tool_intent", "ui_comment", "alice", { id: "plan", action: "add" }, null, null, null, null, null],
      ["tool_call", "ui_comment", "alice", { id: "plan", action: "add" }, "ok", null, null, comment, commit],
      ["tool_call", "ui_comments", "alice", { id: "plan" }, "ok", null, ["home"], null, null],
      ["tool_intent", "ui_comment", "alice", edit, null, null, null, null, null],
      ["tool_call", "ui_comment", "alice", edit, "error", "unavailable", null, null, null],
      ["tool_intent", "ui_comment", "alice", resolve, null, null, null, null, null],
      ["tool_call", "ui_comment", "alice", resolve, "ok", null, null, comment, gh.heads.get(COMMENTS_BRANCH)],
    ]);
    expect(JSON.stringify(events)).not.toMatch(/MARKED|canary/);
    expect(threads[0].on).toMatchObject({ words: "canary" }); // it was on them
    // A comment id that isn't one is what someone typed.
    await call("ui_comment", { id: "plan", action: "resolve", comment: "MARKED", seen: "x" });
    expect(events.at(-1)?.args).toEqual({ id: "plan", action: "resolve", comment: "<invalid>" });
  });
});
