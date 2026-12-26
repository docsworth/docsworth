import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canSee, type Identity } from "../src/core/acl.js";
import { commentContext, pagesNamed } from "../src/core/comment-names.js";
import {
  applyComment,
  audiencesOf,
  type CommentChange,
  type CommentContext,
  COMMENTS_FILE_MAX, COMMENTS_MAX,
  COMMENTS_MARKS_MAX,
  COMMENTS_READ_MAX,
  type CommentsFile,
  CommentError,
  noComments,
  parseComments,
  serializeComments,
  type StoredComment,
  viewComments, openTo,
} from "../src/core/comments.js";
import type { Page, Repo } from "../src/core/repo.js";
import { rng } from "./acl-oracle.js";
import { makeRepo, page as pageText } from "./helpers.js";

// Comments as a file, one reader's view of it, and each change to it: who sees a comment (R9 to
// R12), whose it is to change (R5), and the limits (R17). No git and no server.

const T0 = Date.parse("2026-11-02T12:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

const person = (login: string, id: number, ...teams: string[]): Identity => ({ mode: "github", login, accountId: id, teams: new Set(teams), repoAccess: true, canWrite: true });
const ALICE = person("alice", 1, "platform");
const BOB = person("bob", 2);
const SAM = person("sam", 3, "security");
const PLAIN = "nothing named";

/** A context with no repo behind it: every text shows, and names nothing. */
const ctx = (who: Identity, acl = "internal", more: Partial<CommentContext> = {}): CommentContext => ({
  page: { id: "p", acl, owner_team: "platform" },
  who,
  audienceNow: () => "internal",
  shown: (t) => t,
  teams: () => [],
  ...more,
});
const add = (f: CommentsFile, who: Identity, text = PLAIN, o: { acl?: string; to?: string; t?: number; names?: StoredComment["names"] } = {}) =>
  applyComment(f, { action: "add", text, names: o.names ?? [], ...(o.to ? { reply_to: o.to } : {}) }, ctx(who, o.acl), at(o.t ?? 0));
const seenBy = (f: CommentsFile, id: string, who: Identity, acl?: string) => viewComments(f, ctx(who, acl), true).threads.find((t) => t.id === id || t.replies.some((r) => r.id === id))?.seen ?? "none";
const change = (f: CommentsFile, action: "delete" | "resolve" | "reopen", comment: string, who: Identity, o: { acl?: string; t?: number; seen?: string } = {}) =>
  applyComment(f, { action, comment, seen: o.seen ?? seenBy(f, comment, who, o.acl) }, ctx(who, o.acl), at(o.t ?? 60)).file;
const edit = (f: CommentsFile, comment: string, who: Identity, text: string, o: { acl?: string; t?: number; seen?: string } = {}) =>
  applyComment(f, { action: "edit", comment, text, names: [], seen: o.seen ?? seenBy(f, comment, who, o.acl) }, ctx(who, o.acl), at(o.t ?? 60)).file;
const why = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    if (e instanceof CommentError) return [e.why, e.message];
    throw e;
  }
  return null;
};
const NOT_THERE = ["not_found", "no such comment on this page; it may have been deleted"];
const CHANGED = ["changed", "this thread has changed since you saw it; look at it again, then try once more"];

describe("the file", () => {
  it("reads back as written, and holds nothing it doesn't know", () => {
    const { file } = add(noComments("p"), ALICE, "Hello", { names: [{ id: "q", acl: "security" }] });
    const text = serializeComments(file);
    expect(parseComments(Buffer.from(text), "p")).toEqual(file);
    expect(file.comments[0]).toEqual({ id: expect.stringMatching(/^[0-9a-f]{16}$/), by: { login: "alice", id: 1 }, at: "2026-11-02T12:00:00.000Z", acl: "internal", text: "Hello", names: [{ id: "q", acl: "security" }] });
  });

  it.each([
    ["another page's", (f: any) => ({ ...f, id: "q" })],
    ["a field it doesn't know", (f: any) => ({ ...f, comments: [{ ...f.comments[0], likes: 3 }] })],
    ["a newer format", (f: any) => ({ ...f, format: 2 })],
    ["a comment with no audience", (f: any) => ({ ...f, comments: [{ ...f.comments[0], acl: undefined }] })],
    ["two comments with one id", (f: any) => ({ ...f, comments: [f.comments[0], f.comments[0]] })],
    ["a reply to no comment", (f: any) => ({ ...f, comments: [{ ...f.comments[0], reply_to: "0".repeat(16) }] })],
  ])("doesn't read %s", (_what, break_) => {
    const { file } = add(noComments("p"), ALICE);
    expect(parseComments(Buffer.from(JSON.stringify(break_(file))), "p")).toBeNull();
  });

  it("reads the format spec's example", () => {
    const spec = readFileSync(new URL("../docs/format-spec.md", import.meta.url), "utf8");
    const example = /^## Comments\n[^]*?```json\n([^]*?)```/m.exec(spec)![1]!;
    expect(parseComments(Buffer.from(example), "rb-deploy-prod")?.comments[0]).toMatchObject({ on: { exact: "Soak for 30 minutes" } });
  });

  it("doesn't read an empty one, or one past what it takes", () => {
    expect(parseComments(Buffer.from(""), "p")).toBeNull();
    const big = (n: number) => Buffer.from(serializeComments({ ...noComments("p"), comments: [{ ...add(noComments("p"), ALICE).file.comments[0]!, text: "x".repeat(n) }] }));
    expect(parseComments(big(COMMENTS_READ_MAX), "p")).toBeNull();
    expect(parseComments(big(COMMENTS_READ_MAX - 1000), "p")).not.toBeNull();
  });
});

describe("who sees a comment (R9, R10)", () => {
  it("on a page since opened to more people, one written for a team stays with it", () => {
    let f = add(noComments("p"), SAM, "for us", { acl: "security" }).file;
    f = add(f, BOB, "for all", { t: 1 }).file;
    expect(viewComments(f, ctx(BOB), true)).toMatchObject({ threads: [{ text: "for all" }], others: 0 });
    expect(viewComments(f, ctx(SAM), true).threads.map((t) => t.text)).toEqual(["for all", "for us"]);
  });

  it("a reply shows only with its first comment, and by its own audience too", () => {
    const narrow = add(noComments("p"), SAM, "for us", { acl: "security" });
    const under = add(narrow.file, SAM, "a reply for all", { to: narrow.comment }).file;
    expect(viewComments(under, ctx(BOB), true)).toEqual({ threads: [], others: 0, audiences: [] });
    const wide = add(noComments("p"), BOB, "for all");
    const reply = add(wide.file, SAM, "a reply for us", { to: wide.comment, acl: "security" }).file;
    expect(viewComments(reply, ctx(BOB), true).threads[0]!.replies).toEqual([]);
    expect(viewComments(reply, ctx(SAM), true).threads[0]!.replies).toMatchObject([{ text: "a reply for us" }]);
  });

  it("one whose audience is no team's shows to no one", () => {
    const f = add(noComments("p"), BOB).file;
    f.comments[0]!.acl = "Not A Team";
    expect(viewComments(f, ctx(SAM), true)).toEqual({ threads: [], others: 0, audiences: [] });
  });

  it("a comment they can't see, one taken back and one that never was are the same answer", () => {
    const hidden = add(noComments("p"), SAM, "for us", { acl: "security" });
    const mine = add(hidden.file, BOB);
    const f = change(mine.file, "delete", mine.comment, BOB);
    for (const id of [hidden.comment, mine.comment, "0".repeat(16)]) {
      expect(why(() => change(f, "delete", id, BOB))).toEqual(NOT_THERE);
      expect(why(() => change(f, "resolve", id, BOB))).toEqual(NOT_THERE);
      expect(why(() => edit(f, id, BOB, "x"))).toEqual(NOT_THERE);
      expect(why(() => add(f, BOB, "x", { to: id }))).toEqual(NOT_THERE);
    }
  });

  it("one taken back says so only to someone who sees a reply to it", () => {
    const first = add(noComments("p"), BOB, "for all");
    const f = change(add(first.file, SAM, "for us", { to: first.comment, acl: "security" }).file, "delete", first.comment, BOB);
    expect(viewComments(f, ctx(BOB), true).threads).toEqual([]);
    expect(viewComments(f, ctx(SAM), true).threads).toMatchObject([{ deleted: true, text: "", replies: [{ text: "for us" }] }]);
    // Nor unasked, where the reply waits behind the click.
    expect(viewComments(f, ctx(SAM), false)).toMatchObject({ threads: [], others: 1 });
  });
});

describe("the teams a file's comments are for", () => {
  it("are each comment's, each page's it named and each resolution's", () => {
    const c = add(noComments("p"), BOB).file.comments[0]!;
    const by = c.by;
    const f: CommentsFile = { ...noComments("p"), comments: [{ ...c, acl: "Written-For", names: [{ id: "q", acl: "named" }], resolved: [{ by, at: c.at, acl: "resolved-for" }] }, { ...c, id: "0".repeat(16), acl: "internal" }] };
    expect([...audiencesOf(f)].sort()).toEqual(["named", "resolved-for", "written-for"]);
  });
});

it("a thread reopened for a team alone waits behind the click, though each of its comments shows", () => {
  const first = add(noComments("p"), BOB);
  const resolved = change(first.file, "resolve", first.comment, BOB, { t: 10 });
  const reopened = change(resolved, "reopen", first.comment, SAM, { acl: "security", t: 20 });
  expect(viewComments(reopened, ctx(SAM), false)).toMatchObject({ threads: [{ open: false }], others: 1, audiences: [] });
  expect(viewComments(reopened, ctx(SAM), true)).toMatchObject({ threads: [{ open: true }], others: 0, audiences: ["security"] });
  // Not to someone who may not see that: nothing says it's there.
  expect(viewComments(reopened, ctx(BOB), false)).toMatchObject({ threads: [{ open: false }], others: 0 });
});

it("what a reader's list of open threads is made from is theirs alone: no reply under a comment they can't see", () => {
  const first = add(noComments("p"), SAM, "for security", { acl: "security" });
  const { file } = add(add(first.file, SAM, "since the page opened", { to: first.comment, t: 5 }).file, BOB, "for all", { t: 1 });
  expect(openTo(file, "internal", BOB).comments.map((c) => c.text)).toEqual(["for all"]);
  expect(openTo(file, "internal", SAM).comments).toEqual(file.comments);
  // Nor what they can't see being why one is kept: a resolved thread a team has since answered, or reopened.
  const one = add(noComments("p"), BOB);
  const done = change(one.file, "resolve", one.comment, BOB, { t: 10 });
  const answered = add(done, SAM, "for security", { to: one.comment, acl: "security", t: 20 }).file;
  const reopened = change(done, "reopen", one.comment, SAM, { acl: "security", t: 20 });
  for (const f of [answered, reopened]) expect([openTo(f, "internal", BOB).comments, openTo(f, "internal", SAM).comments.length > 0]).toEqual([[], true]);
});

it("a file without what's resolved has none of those threads' replies either", () => {
  const first = add(noComments("p"), BOB);
  const resolved = change(add(first.file, SAM, "a reply", { to: first.comment }).file, "resolve", first.comment, BOB, { t: 60 });
  expect(openTo(resolved, "internal", BOB).comments).toEqual([]);
  const open = add(resolved, BOB, "another");
  expect(openTo(open.file, "internal", BOB).comments.map((c) => c.id)).toEqual([open.comment]);
});

describe("a comment that names a page (R11)", () => {
  const names = [{ id: "q", acl: "internal" }];
  const text = (who: Identity, o: Partial<CommentContext>, n: StoredComment["names"] = names) => viewComments(add(noComments("p"), ALICE, "about Q", { names: n }).file, ctx(who, "internal", o), true).threads[0]!.text;

  it("hides all its text from someone who couldn't see that page then, or can't now", () => {
    expect(text(BOB, {})).toBe("about Q");
    expect(text(BOB, {}, [{ id: "q", acl: "security" }])).toBeNull();
    expect(text(SAM, {}, [{ id: "q", acl: "security" }])).toBe("about Q");
    expect(text(BOB, { audienceNow: () => "security" })).toBeNull();
    expect(text(BOB, { shown: () => null })).toBeNull();
  });
  it("and from everyone once the page is gone, or doesn't load", () => {
    expect(text(ALICE, { audienceNow: () => null })).toBeNull();
  });
  it("and its author can't edit one whose text they aren't shown, only take it back", () => {
    const f = add(noComments("p"), BOB, "See [x](q.md)", { names: [{ id: "q", acl: "internal" }] }).file;
    expect(viewComments(f, ctx(BOB), true).threads[0]).toMatchObject({ mine: true, can_edit: true });
    const hidden = ctx(BOB, "internal", { audienceNow: () => "security" });
    expect(viewComments(f, hidden, true).threads[0]).toMatchObject({ text: null, mine: true, can_edit: false, can_delete: true });
  });

  it("says nothing of which page", () => {
    const view = viewComments(add(noComments("p"), ALICE, "about Q", { names: [{ id: "secret-page", acl: "security" }] }).file, ctx(BOB), true);
    expect(JSON.stringify(view)).not.toMatch(/secret-page|security/);
  });
});

describe("what shows unasked (R12)", () => {
  it("leaves out what would taint the tab beyond the page, counted, and shows it when asked", () => {
    let f = add(noComments("p"), SAM, "for us", { acl: "security" }).file;
    f = add(f, BOB, "for all", { t: 1 }).file;
    expect(viewComments(f, ctx(SAM), false)).toMatchObject({ threads: [{ text: "for all" }], others: 1, audiences: [] });
    expect(viewComments(f, ctx(SAM), true)).toMatchObject({ others: 0, audiences: ["security"] });
    // On the team's own page, its own comments add nothing.
    expect(viewComments(f, ctx(SAM, "security"), false)).toMatchObject({ others: 0, audiences: ["security"] });
  });

  it("counts a thread's replies with it, and never one taken back whose reply they can't see", () => {
    const first = add(noComments("p"), SAM, "for us", { acl: "security" });
    const f = add(add(first.file, SAM, "one", { to: first.comment, acl: "security" }).file, SAM, "two", { to: first.comment, acl: "security" }).file;
    expect(viewComments(f, ctx(SAM), false)).toEqual({ threads: [], others: 3, audiences: [] });
    // Then the page was platform's for a while, and is everyone's now.
    const back = change(add(first.file, person("pat", 9, "platform", "security"), "for platform", { to: first.comment, acl: "platform" }).file, "delete", first.comment, SAM, { acl: "security" });
    expect(back.comments).toHaveLength(2);
    expect(viewComments(back, ctx(SAM), false)).toEqual({ threads: [], others: 0, audiences: [] });
  });

  it("one that names another team's page waits too, and taints with that team", () => {
    const f = add(noComments("p"), BOB, "see theirs").file;
    const theirs = { teams: () => ["security"] };
    expect(viewComments(f, ctx(SAM, "internal", theirs), false)).toEqual({ threads: [], others: 1, audiences: [] });
    expect(viewComments(f, ctx(SAM, "internal", theirs), true).audiences).toEqual(["security"]);
  });

  it("who resolved it while the page was narrow is that audience's", () => {
    const first = add(noComments("p"), BOB, "for all");
    const f = change(first.file, "resolve", first.comment, SAM, { acl: "security" });
    expect(viewComments(f, ctx(BOB), true).threads[0]).toMatchObject({ open: true });
    expect(viewComments(f, ctx(SAM), false)).toMatchObject({ threads: [{ open: true }], audiences: [] });
    expect(viewComments(f, ctx(SAM), true)).toMatchObject({ threads: [{ open: false, resolved: { by: "sam" } }], audiences: ["security"] });
    expect([...audiencesOf(f)]).toEqual(["security"]);
  });
});

describe("resolving", () => {
  it("folds a thread, saying who; reopening or a reply opens it", () => {
    const first = add(noComments("p"), BOB);
    const resolved = change(first.file, "resolve", first.comment, ALICE);
    expect(viewComments(resolved, ctx(BOB), true).threads[0]).toMatchObject({ open: false, resolved: { by: "alice", at: at(60).toISOString() } });
    expect(viewComments(change(resolved, "reopen", first.comment, BOB, { t: 61 }), ctx(BOB), true).threads[0]).toMatchObject({ open: true });
    const replied = add(resolved, BOB, "still broken", { to: first.comment, t: 61 }).file;
    expect(viewComments(replied, ctx(BOB), true).threads[0]).toMatchObject({ open: true });
    expect(viewComments(replied, ctx(BOB), true).threads[0]).not.toHaveProperty("resolved");
  });

  it("a reply reopens it from a computer whose clock is an hour slow", () => {
    const first = add(noComments("p"), BOB);
    const f = add(change(first.file, "resolve", first.comment, ALICE, { t: 60 }), BOB, "still broken", { to: first.comment, t: 0 }).file;
    expect(viewComments(f, ctx(ALICE), true).threads[0]).toMatchObject({ open: true });
  });

  it("a reply someone can't see doesn't reopen it for them, nor say it's there", () => {
    const first = add(noComments("p"), BOB);
    const resolved = change(first.file, "resolve", first.comment, BOB);
    const before = viewComments(resolved, ctx(BOB), true);
    const f = add(resolved, SAM, "for us", { to: first.comment, acl: "security", t: 90 }).file;
    expect(viewComments(f, ctx(BOB), true)).toEqual(before);
    expect(viewComments(f, ctx(SAM), true).threads[0]).toMatchObject({ open: true });
  });

  it("what another audience did to the thread stays theirs, and shows in nothing", () => {
    const first = add(noComments("p"), BOB);
    const resolved = change(first.file, "resolve", first.comment, BOB);
    // The page is security's for a while: they open it again, on a computer two hours fast.
    const f = change(resolved, "reopen", first.comment, SAM, { acl: "security", t: 180 });
    expect(viewComments(f, ctx(SAM), true).threads[0]).toMatchObject({ open: true });
    expect(viewComments(f, ctx(BOB), true)).toEqual(viewComments(resolved, ctx(BOB), true)); // `seen` too
    // Nor does the next reply's time follow one they can't see.
    expect(add(f, BOB, "r", { to: first.comment, t: 90 }).file.comments.at(-1)!.at).toBe(at(90).toISOString());
  });

  it("keeps one entry an audience, and a time a forged one can't break", () => {
    const first = add(noComments("p"), BOB);
    let f = first.file;
    for (const action of ["resolve", "reopen", "resolve"] as const) f = change(f, action, first.comment, BOB);
    expect(f.comments[0]!.resolved).toHaveLength(1);
    f.comments[0]!.resolved![0]!.at = "9999-12-31T23:59:59.999Z";
    const next = add(f, BOB, "after", { to: first.comment }).file;
    expect(parseComments(Buffer.from(serializeComments(next)), "p")).not.toBeNull();
  });

  it("is by the thread's first comment", () => {
    const first = add(noComments("p"), BOB);
    const reply = add(first.file, BOB, "r", { to: first.comment });
    expect(why(() => change(reply.file, "resolve", reply.comment, BOB))).toEqual(["invalid", "a thread is resolved by its first comment, not a reply"]);
  });
});

describe("whose it is to change (R5)", () => {
  const first = add(noComments("p"), BOB, "bob's");
  const ONLY_AUTHOR = ["forbidden", "only its author can edit a comment"];

  it("an edit is its author's alone, and says so", () => {
    const f = edit(first.file, first.comment, BOB, "bob's, again");
    expect(viewComments(f, ctx(SAM), true).threads[0]).toMatchObject({ text: "bob's, again", edited: at(60).toISOString(), mine: false, can_edit: false });
    for (const who of [SAM, ALICE]) expect(why(() => edit(first.file, first.comment, who, "x"))).toEqual(ONLY_AUTHOR);
  });

  it("a delete is its author's or the owning team's", () => {
    expect(change(first.file, "delete", first.comment, BOB).comments).toEqual([]);
    expect(change(first.file, "delete", first.comment, ALICE).comments).toEqual([]);
    expect(why(() => change(first.file, "delete", first.comment, SAM))).toEqual(["forbidden", "only its author, or someone on the page's owning team, can delete a comment"]);
  });

  it("the author is the account, not whoever has its login now", () => {
    expect(why(() => edit(first.file, first.comment, person("bob", 99), "x"))).toEqual(ONLY_AUTHOR);
    expect(viewComments(edit(first.file, first.comment, person("bobby", 2), "renamed"), ctx(BOB), true).threads[0]).toMatchObject({ text: "renamed", by: "bob" });
  });

  it("no one comments without an account's id, and in local mode the name is who they are", () => {
    const { accountId: _none, ...noId } = BOB;
    expect(why(() => add(noComments("p"), noId))?.[0]).toBe("forbidden");
    const gin: Identity = { ...noId, mode: "local", login: "Gin" };
    const mine = add(noComments("p"), gin);
    expect(mine.file.comments[0]!.by).toEqual({ name: "Gin" });
    expect(viewComments(mine.file, ctx(gin), true).threads[0]).toMatchObject({ by: "Gin", mine: true });
    // A name isn't an account: neither is taken for the other.
    expect(viewComments(mine.file, ctx(person("Gin", 5)), true).threads[0]).toMatchObject({ mine: false });
  });

  it("no edit once the page's audience has changed, or a later detail would reach the first one", () => {
    expect(why(() => edit(first.file, first.comment, { ...BOB, teams: new Set(["security"]) }, "x", { acl: "security" }))).toEqual([
      "forbidden",
      "this comment can't be edited now: the page's audience has changed since it was written; delete it and write another",
    ]);
  });

  it("nothing changes a thread that changed since they saw it, but by what they can't see", () => {
    const seen = seenBy(first.file, first.comment, BOB);
    const replied = add(first.file, SAM, "r", { to: first.comment }).file;
    expect(why(() => edit(replied, first.comment, BOB, "x", { seen }))).toEqual(CHANGED);
    expect(why(() => change(replied, "delete", first.comment, BOB, { seen }))).toEqual(CHANGED);
    expect(why(() => change(replied, "resolve", first.comment, BOB, { seen }))).toEqual(CHANGED);
    const unseen = add(first.file, SAM, "for us", { to: first.comment, acl: "security" }).file;
    expect(edit(unseen, first.comment, BOB, "x", { seen }).comments[0]!.text).toBe("x");
    // Two edits in the same millisecond are two.
    const once = edit(first.file, first.comment, BOB, "one");
    expect(seenBy(edit(once, first.comment, BOB, "two"), first.comment, BOB)).not.toBe(seenBy(once, first.comment, BOB));
  });

  it("an edit of one that names a page its author can't see now says that, not that the page's audience changed", () => {
    const { file, comment } = add(noComments("p"), BOB, "about Q", { names: [{ id: "q", acl: "internal" }] });
    const seen = seenBy(file, comment, BOB);
    expect(why(() => applyComment(file, { action: "edit", comment, text: "x", names: [], seen }, ctx(BOB, "internal", { audienceNow: () => "security" }), at(60)))).toEqual(["forbidden", "this comment names a page you can't see now, so it can't be edited; delete it and write another"]);
  });

  it("one already taken back is answered as gone, not as someone else's or as the page's audience having changed", () => {
    const first = add(noComments("p"), BOB);
    const { file } = add(first.file, SAM, "an answer", { to: first.comment });
    const gone = change(file, "delete", first.comment, BOB);
    expect(why(() => edit(gone, first.comment, BOB, "better words"))).toEqual(NOT_THERE);
    expect(why(() => change(gone, "delete", first.comment, BOB))).toEqual(NOT_THERE);
    // Its thread goes on.
    expect(change(gone, "resolve", first.comment, BOB).comments).toHaveLength(2);
  });

  it("a text taken back leaves the file, and the place goes with its last reply", () => {
    const named = add(noComments("p"), BOB, "the secret", { names: [{ id: "q", acl: "internal" }] });
    const reply = add(named.file, SAM, "r", { to: named.comment });
    const f = change(reply.file, "delete", named.comment, BOB);
    expect(serializeComments(f)).not.toMatch(/the secret|"q"/);
    expect(f.comments).toHaveLength(2);
    expect(change(f, "delete", reply.comment, SAM).comments).toEqual([]);
  });
});

describe("limits (R17)", () => {
  const first = add(noComments("p"), BOB, "short");
  const sized = (bytes: number, more: Partial<StoredComment> = {}): CommentsFile => {
    const filler = { ...first.file.comments[0]!, id: "f".repeat(16), text: "", ...more };
    const f = { ...first.file, comments: [...first.file.comments, filler] };
    return { ...f, comments: [f.comments[0]!, { ...filler, text: "x".repeat(bytes - serializeComments(f).length) }] };
  };
  const FULL = ["invalid", "this page's comments are full: delete some first"];

  it("a full page takes no more text, and everything else", () => {
    const f = sized(COMMENTS_FILE_MAX);
    expect(serializeComments(f)).toHaveLength(COMMENTS_FILE_MAX);
    expect(why(() => add(f, BOB, "x"))).toEqual(FULL);
    expect(why(() => add(f, BOB, "x", { to: first.comment }))).toEqual(FULL);
    expect(why(() => edit(f, first.comment, BOB, "longer than it was"))).toEqual(FULL);
    const resolved = change(f, "resolve", first.comment, BOB);
    expect(serializeComments(resolved).length).toBeGreaterThan(COMMENTS_FILE_MAX);
    expect(parseComments(Buffer.from(serializeComments(resolved)), "p")).not.toBeNull();
    expect(change(resolved, "delete", "f".repeat(16), BOB).comments).toHaveLength(1);
  });

  it("an edit that makes it no larger goes through", () => {
    const f = sized(COMMENTS_FILE_MAX);
    const again = edit(f, "f".repeat(16), BOB, "much shorter");
    expect(again.comments[1]!.text).toBe("much shorter");
  });

  it("…measured in bytes: as many letters of another script are more", () => {
    // Edited before, so another edit adds no field: only its text's bytes tell the two apart.
    const f = edit(sized(COMMENTS_FILE_MAX), "f".repeat(16), BOB, "x".repeat(COMMENTS_FILE_MAX - 2000));
    const was = f.comments[1]!.text;
    expect(edit(f, "f".repeat(16), BOB, "y".repeat(was.length)).comments[1]!.text).toHaveLength(was.length);
    expect(why(() => edit(f, "f".repeat(16), BOB, "\u6f22".repeat(was.length)))).toEqual(FULL);
  });

  it("as many comments as are read, and one more isn't", () => {
    const many = (n: number): CommentsFile => ({ ...first.file, comments: [...first.file.comments, ...Array.from({ length: n - 1 }, (_, i) => ({ ...first.file.comments[0]!, id: `${i}`.padStart(16, "0") }))] });
    const f = add(many(COMMENTS_MAX - 1), BOB, "the last").file;
    expect(parseComments(Buffer.from(serializeComments(f)), "p")?.comments).toHaveLength(COMMENTS_MAX);
    expect(why(() => add(f, BOB, "x"))).toEqual(FULL);
    expect(change(change(f, "resolve", first.comment, BOB), "delete", first.comment, BOB).comments).toHaveLength(COMMENTS_MAX - 1);
    expect(parseComments(Buffer.from(serializeComments(many(COMMENTS_MAX + 1))), "p")).toBeNull();
  });

  it("nothing leaves a file too large to read", () => {
    expect(why(() => change(sized(COMMENTS_MARKS_MAX), "resolve", first.comment, BOB))).toEqual(FULL);
    expect(change(sized(COMMENTS_MARKS_MAX - 1000), "resolve", first.comment, BOB).comments).toHaveLength(2);
    expect(change(sized(COMMENTS_READ_MAX), "delete", first.comment, BOB).comments).toHaveLength(1);
    // One with replies is marked as deleted, which takes more than a letter did: past any resolving, there's room to mark them all.
    const one = add(noComments("p"), BOB, "x");
    const under = add(one.file, BOB, "x", { to: one.comment }).file;
    const more = serializeComments(change(under, "delete", one.comment, BOB)).length - serializeComments(under).length;
    expect(more).toBeGreaterThan(0);
    expect(COMMENTS_MARKS_MAX + more * COMMENTS_MAX).toBeLessThanOrEqual(COMMENTS_READ_MAX);
  });

  it("nor does a change to one filled by hand past what any change here leaves", () => {
    const TOO_LARGE = ["invalid", "this page's comments file is too large to save with that change: delete a longer comment, or shorten the file by hand"];
    const big = "f".repeat(16);
    const f = { ...sized(COMMENTS_READ_MAX, { reply_to: first.comment }) };
    f.comments = [{ ...f.comments[0]!, text: "x" }, { ...f.comments[1]!, text: `${f.comments[1]!.text}xxxx` }];
    expect(serializeComments(f)).toHaveLength(COMMENTS_READ_MAX);
    expect(why(() => change(f, "delete", first.comment, BOB))).toEqual(TOO_LARGE);
    expect(change(f, "delete", big, BOB).comments).toHaveLength(1);
    // Written without spaces it can be read, and be larger as it's saved.
    const loose = sized(COMMENTS_READ_MAX + 5000);
    expect(why(() => edit(loose, big, BOB, loose.comments[1]!.text.slice(100)))).toEqual(TOO_LARGE);
    expect(why(() => change(loose, "delete", first.comment, BOB))).toEqual(TOO_LARGE);
    expect(edit(loose, big, BOB, "short").comments[1]!.text).toBe("short");
  });
});

// Random histories of a small repo: pages that change audience, move and go, and people who write,
// reply, edit, delete, resolve and link each other's pages. After each step, what each reader is
// shown is held against a record kept beside it, which knows only who could see what, and when.
describe("no reader is shown what they can't see, whatever happened (R9 to R12)", () => {
  let base: Repo & { cleanup: () => void };
  beforeAll(() => {
    base = makeRepo({ "knowledge/index.md": pageText({ id: "home", title: "Home" }) });
  });
  afterAll(() => base.cleanup());

  const TEAMS = ["alpha", "beta"];
  const PEOPLE = [person("nina", 11), person("ann", 12, "alpha"), person("ben", 13, "beta"), person("abe", 14, "alpha", "beta")];
  interface Rec {
    id: string;
    page: string;
    acl: string;
    first?: string;
    token: string;
    /** Each page it links, with the audience then and the label's words. */
    links: { id: string; acl: string; label: string }[];
    gone?: boolean;
  }

  it.each([1, 2, 3, 4])("seed %i", (seed) => {
    const r = rng(seed);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    const counts = { shown: 0, hidden: 0, byName: 0, waiting: 0, settled: 0 };
    for (let run = 0; run < 25; run++) {
      const template = base.pages[0]!;
      let n = 0;
      const make = (): Page => ({ ...template, id: `page-${++n}`, path: `knowledge/dir-${n % 2}/topic-${n}.md`, title: `T${n}`, acl: pick(["internal", ...TEAMS]), owner_team: pick(TEAMS), body: "", links: [] });
      let pages = [make(), make(), make(), make()];
      const files = new Map<string, CommentsFile>();
      const log: Rec[] = [];
      let clock = 0;
      const repoNow = (): Repo => ({ ...base, pages, byId: new Map(pages.map((p) => [p.id, p])), byPath: new Map(pages.map((p) => [p.path, p])) });

      for (let step = 0; step < 24; step++) {
        clock++;
        const repo = repoNow();
        const what = r();
        if (what < 0.15) pages = pages.map((p) => (p === pages[0] ? { ...p, acl: pick(["internal", ...TEAMS]) } : p)).sort(() => r() - 0.5);
        else if (what < 0.22) pages = pages.map((p, i) => (i ? p : { ...p, path: `knowledge/dir-${n % 2}/moved-${++n}.md` }));
        else if (what < 0.25 && pages.length > 3) pages = [...pages.slice(1), make()];
        else {
          const who = pick(PEOPLE);
          const seeing = pages.filter((p) => canSee(p, who));
          if (!seeing.length) continue;
          const on = pick(seeing);
          const c = commentContext(repo, [], on, who);
          const file = files.get(on.id) ?? noComments(on.id);
          const threads = viewComments(file, c, true).threads;
          const token = `Body${run}x${step}z`;
          const links = r() < 0.5 ? [pick(seeing)].filter((p) => p !== on).map((p) => ({ id: p.id, acl: p.acl, label: `Label${run}x${step}z`, path: p.path })) : [];
          const text = [token, ...links.map((l) => `[${l.label}](../${l.path.slice("knowledge/".length)})`)].join(" ");
          const names = pagesNamed(text, on.path, repo);
          expect(names?.map((x) => x.id)).toEqual(links.map((l) => l.id));
          const t = threads.length ? pick(threads) : null;
          const mine = [t, ...(t?.replies ?? [])].find((v) => v?.can_edit);
          const taken = [t, ...(t?.replies ?? [])].find((v) => v?.can_delete);
          const go = r();
          const act: CommentChange =
            t && mine && go < 0.15
              ? { action: "edit", comment: mine.id, seen: t.seen, text, names: names! }
              : t && taken && go < 0.25
                ? { action: "delete", comment: taken.id, seen: t.seen }
                : t && go < 0.45
                  ? { action: t.open ? "resolve" : "reopen", comment: t.id, seen: t.seen }
                  : { action: "add", text, names: names!, ...(t && go < 0.75 ? { reply_to: t.id } : {}) };
          const done = applyComment(file, act, c, at(clock));
          expect(parseComments(Buffer.from(serializeComments(done.file)), on.id)).toEqual(done.file);
          files.set(on.id, done.file);
          if (act.action === "add") log.push({ id: done.comment, page: on.id, acl: on.acl, ...(act.reply_to ? { first: act.reply_to } : {}), token, links });
          if (act.action === "edit") Object.assign(log.find((x) => x.id === act.comment)!, { token, links });
          if (act.action === "delete") log.find((x) => x.id === act.comment)!.gone = true;
        }

        const now = repoNow();
        for (const who of PEOPLE)
          for (const p of pages.filter((x) => canSee(x, who))) {
            const file = files.get(p.id);
            if (!file) continue;
            const c = commentContext(now, [], p, who);
            const [full, quiet] = [viewComments(file, c, true), viewComments(file, c, false)];
            // The overview's reading, without what's resolved for everyone: the same open threads, and
            // the same whatever else is in the file that this reader can't see.
            const brief = openTo(file, p.acl, who);
            const theirs = { ...file, comments: file.comments.filter((x) => canSee(x, who) && (!x.reply_to || canSee(file.comments.find((f) => f.id === x.reply_to)!, who))).map((x) => ({ ...x, ...(x.resolved ? { resolved: x.resolved.filter((r) => canSee(r, who)) } : {}) })) };
            expect(openTo(theirs, p.acl, who).comments.map((x) => x.id)).toEqual(brief.comments.map((x) => x.id));
            for (const everything of [true, false]) expect(viewComments(brief, c, everything).threads.filter((t) => t.open)).toEqual((everything ? full : quiet).threads.filter((t) => t.open));
            counts.settled += file.comments.length - brief.comments.length;
            const [all, unasked] = [JSON.stringify(full), JSON.stringify(quiet)];
            const at = `run ${run}, step ${step}, ${who.login} on ${p.id} (${p.acl})`;
            const sees = (x: Rec): boolean => canSee(x, who) && (!x.first || canSee(log.find((f) => f.id === x.first)!, who));
            const reads = (x: Rec) => sees(x) && !x.gone && x.links.every((l) => canSee(l, who) && now.byId.has(l.id) && canSee(now.byId.get(l.id)!, who));
            const here = log.filter((x) => x.page === p.id);
            for (const x of here) {
              if (!x.gone) expect(all.includes(`"id":"${x.id}"`), `${at}: ${x.id} listed`).toBe(sees(x));
              expect(all.includes(x.token), `${at}: ${x.token} read`).toBe(reads(x));
              for (const l of x.links) if (!reads(x)) expect(all, `${at}: ${l.label}`).not.toContain(l.label);
              reads(x) ? counts.shown++ : counts.hidden++;
              if (sees(x) && !x.gone && !reads(x)) counts.byName++;
              // Unasked: nothing for another audience, by its own or by a page it names.
              const beyond = [x.acl, ...x.links.flatMap((l) => [l.acl, now.byId.get(l.id)?.acl ?? "internal"])].some((a) => a !== "internal" && a !== p.acl);
              if (reads(x) && beyond) {
                counts.waiting++;
                expect(unasked, `${at}: ${x.token} unasked`).not.toContain(x.token);
              }
            }
            expect(all, at).not.toContain('"names"');
            for (const q of pages) if (!canSee(q, who)) expect(all, `${at}: ${q.id}`).not.toMatch(new RegExp(`${q.id}\\b|${q.path}`));
            // Teams the reader isn't on are never said, nor counted.
            for (const t of TEAMS) if (!who.teams.has(t)) expect(all, `${at}: ${t}`).not.toContain(t);
            expect(quiet.audiences.every((a) => a === p.acl), `${at}: ${quiet.audiences}`).toBe(true);
            const size = (v: typeof full) => v.threads.reduce((k, t) => k + 1 + t.replies.length, 0);
            expect(full.others, at).toBe(0);
            // A thread all of whose comments show, and whose state alone waits, counts as one more.
            const states = quiet.threads.filter((t) => full.threads.some((f) => f.id === t.id && f.open !== t.open && f.replies.length === t.replies.length)).length;
            expect(size(quiet) + quiet.others, at).toBeLessThanOrEqual(size(full) + states);
            for (const t of quiet.threads) if (full.threads.find((f) => f.id === t.id)!.open !== t.open) expect(quiet.others, at).toBeGreaterThan(0);
            // Only visible comments count, taken back or not.
            expect(size(full), at).toBeLessThanOrEqual(here.filter(sees).length);
          }
      }
    }
    // The run reached each case it's for.
    for (const [k, v] of Object.entries(counts)) expect(v, k).toBeGreaterThan(20);
  }, 120_000);
});
