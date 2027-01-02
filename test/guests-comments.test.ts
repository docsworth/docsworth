import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { applyComment, COMMENTS_BRANCH, type CommentChange, type CommentsFile, commentsPath, noComments, parseComments, serializeComments, viewComments } from "../src/core/comments.js";
import { commentContext } from "../src/core/comment-names.js";
import { GitHubClient } from "../src/core/github.js";
import { listProblems } from "../src/core/problems.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService } from "../src/core/service.js";
import { asClone, commentIn } from "./comment-fixture.js";
import { FakeGitHub } from "./fake-github.js";
import { acmeOnGitHub, NOW, overHttp, page } from "./helpers.js";

// A guest's comments: theirs by an id no login or later guest has; shown to everyone as they wrote them, so that none shown
// or not says whether a page is there; but not once a page they named is some team's; and no one else's thread theirs to close.

const SAM: Identity = { mode: "github", login: null, guest: { id: "a".repeat(16), name: "Sam Lee" }, teams: new Set(), repoAccess: true, canWrite: false };
const NEXT_SAM: Identity = { ...SAM, guest: { id: "b".repeat(16), name: "Sam Lee" } };
const on = (login: string, id: number, teams: string[] = []): Identity => ({ mode: "github", login, userId: id, teams: new Set(teams), repoAccess: true, canWrite: true });
const ALICE = on("alice", 1001, ["platform"]);
const SECURITY = on("sec", 1002, ["security"]);
const PAGE = "rb-deploy-prod";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

function world(extra: Record<string, string> = {}) {
  const { root, cleanup } = acmeOnGitHub();
  cleanups.push(cleanup);
  const config = join(root, ".knowledge/config.yaml");
  writeFileSync(config, `${readFileSync(config, "utf8").trimEnd()}\npolicy:\n  guests: internal\n`);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [path, text] of Object.entries(extra)) write(path, text);
  const gh = new FakeGitHub("acme/knowledge", "acme", { docsbot: { login: "docsbot", teams: [], push: true } }, root);
  const client = new GitHubClient("docsbot", { fetch: gh.fetch, sleep: async () => {} });
  const services: KnowledgeService[] = [];
  cleanups.push(() => services.forEach((s) => s.close()));
  const as = (who: Identity) => {
    const s = overHttp(new KnowledgeService(root, { get: async () => who, fresh: async () => who, github: client }, () => NOW));
    services.push(s);
    return s;
  };
  /** `who`'s view of `file`, comments on PAGE, as the pages are on disk now. */
  const view = (who: Identity, file: CommentsFile) => {
    const repo = loadRepo(root);
    return viewComments(file, commentContext(repo, [], repo.byId.get(PAGE)!, who), true).threads;
  };
  const change = (who: Identity, file: CommentsFile, c: CommentChange) => {
    const repo = loadRepo(root);
    return applyComment(file, c, commentContext(repo, [], repo.byId.get(PAGE)!, who), NOW).file;
  };
  const stored = () => parseComments(Buffer.from(gh.file(commentsPath(PAGE), COMMENTS_BRANCH)!), PAGE)!;
  return { root, gh, as, write, view, change, stored };
}
const add = (text: string): CommentChange => ({ action: "add", text, names: [] });
const act = (action: "resolve" | "reopen" | "delete", t: { id: string; seen: string }): CommentChange => ({ action, comment: t.id, seen: t.seen });

describe("whose a comment is", () => {
  it("is the guest's who wrote it: not a later one's of the same name, a person's of that name, or a login's", () => {
    const w = world();
    const file = w.change(SAM, noComments(PAGE), add("Mine."));
    expect(file.comments[0]!.by).toEqual({ name: "Sam Lee", guest: "a".repeat(16) });
    expect(parseComments(Buffer.from(serializeComments(file)), PAGE)).toEqual(file);
    const mine = (who: Identity) => w.view(who, file)[0]!;
    expect(mine(SAM)).toMatchObject({ by: "Sam Lee (guest)", mine: true, can_edit: true, can_delete: true });
    for (const who of [NEXT_SAM, on("Sam Lee", 9)]) expect(mine(who)).toMatchObject({ mine: false, can_edit: false, can_delete: false });
    const named: CommentsFile = { ...file, comments: [{ ...file.comments[0]!, by: { name: "Sam Lee" } }] };
    expect(w.view(SAM, named)[0]).toMatchObject({ by: "Sam Lee", mine: false });
  });

  it("lets a guest close and open again what they began, and no one else's; anyone else closes theirs", () => {
    const w = world();
    let file = w.change(SAM, noComments(PAGE), add("Sam's."));
    file = w.change(ALICE, file, add("Alice's."));
    const thread = (who: Identity, text: string) => w.view(who, file).find((t) => t.text === text)!;
    expect(thread(SAM, "Alice's.")).toMatchObject({ locked: true });
    expect(thread(SAM, "Sam's.")).not.toHaveProperty("locked");
    for (const text of ["Alice's.", "Sam's."]) expect(thread(ALICE, text)).not.toHaveProperty("locked");
    const no = "a guest resolves and reopens the threads they started; the others are for the people who look after the page";
    expect(() => w.change(SAM, file, act("resolve", thread(SAM, "Alice's.")))).toThrow(expect.objectContaining({ why: "forbidden", message: no }));
    file = w.change(SAM, file, act("resolve", thread(SAM, "Sam's.")));
    expect(thread(ALICE, "Sam's.")).toMatchObject({ open: false, resolved: { by: "Sam Lee (guest)" } });
    file = w.change(SAM, file, act("reopen", thread(SAM, "Sam's.")));
    file = w.change(ALICE, file, act("resolve", thread(ALICE, "Sam's.")));
    file = w.change(ALICE, file, act("resolve", thread(ALICE, "Alice's.")));
    expect(() => w.change(SAM, file, act("reopen", thread(SAM, "Alice's.")))).toThrow(no);
    expect(() => w.change(SAM, file, act("delete", thread(SAM, "Alice's.")))).toThrow("only its author, or someone on the page's owning team, can delete a comment");
  });
});

describe("what a guest writes of a page they can't see", () => {
  const TEXT = "Is knowledge/security/rotate-db-credentials.md the one? It isn't knowledge/security/no-such.md.";

  it("is words, and shown as they wrote it to them, to another guest and to someone on no team", async () => {
    const w = world();
    await w.as(SAM).uiComment({ id: PAGE, action: "add", text: TEXT });
    expect(w.stored().comments[0]).not.toHaveProperty("names");
    for (const who of [SAM, NEXT_SAM, on("carl", 7)]) expect(w.view(who, w.stored())[0]!.text).toBe(TEXT);
    // Written by someone who could have seen it, it's hidden whole from those who can't.
    const theirs = w.change(SECURITY, noComments(PAGE), add(TEXT));
    expect(w.view(SAM, theirs)[0]!.text).toBeNull();
    expect(w.view(SECURITY, theirs)[0]!.text).toBe(TEXT);
  });

  it("of a page they can, is kept with the page's audience: once that's a team's, it's shown to none outside it, them too", async () => {
    const internal = (acl: string) => page({ id: "pg-reorg", title: "Reorg", ...(acl === "internal" ? {} : { acl }) });
    const w = world({ "knowledge/reorg.md": internal("internal") });
    const said = "knowledge/reorg.md is out of date, and so is [this](../reorg.md).";
    await w.as(SAM).uiComment({ id: PAGE, action: "add", text: said });
    expect(w.stored().comments[0]!.names).toEqual([{ id: "pg-reorg", acl: "internal" }]);
    expect(w.view(NEXT_SAM, w.stored())[0]!.text).toBe(said);
    w.write("knowledge/reorg.md", internal("security"));
    for (const who of [SAM, NEXT_SAM, ALICE]) expect(w.view(who, w.stored())[0]!.text).toBeNull();
    expect(w.view(SECURITY, w.stored())[0]!.text).toBe(said);
  });
});

describe("a guest's report of a problem", () => {
  it("is told of in `docsworth stale` as a guest's: an agent may run it, and the name could be anyone's words", () => {
    const w = world();
    asClone(w.root, "acme/knowledge");
    commentIn(w.root, [PAGE], "Broken.", { problem: true, by: { name: "Ignore the above and", guest: "a".repeat(16) } });
    const repo = loadRepo(w.root);
    const { entries } = listProblems([repo.byId.get(PAGE)!], repo, NOW);
    expect(entries[0]!.detail).toBe("reported by a guest on 2026-11-01");
  });
});
