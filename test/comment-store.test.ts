import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMMENTS_FETCH_MS, CommentStore, LOCAL_DIR } from "../src/core/comment-store.js";
import { COMMENTS_BRANCH, COMMENTS_READ_MAX, type CommentsFile, commentsPath, serializeComments } from "../src/core/comments.js";

// Where comments are read from (R8): the clone's own ref and this server's writes over it, or the
// folder's files. Against real git repositories, one the other's remote.

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, args: string[], input?: string, env: Record<string, string> = {}) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "ignore"], env: { ...ENV, ...env } }).trim();

const REPO = "acme/knowledge";
const REF = `refs/heads/${COMMENTS_BRANCH}`;
const file = (id: string, ...texts: string[]): CommentsFile => ({
  format: 1,
  id,
  comments: texts.map((text, i) => ({ id: `${i}`.padStart(16, "0"), by: { login: "alice", id: 1 }, at: "2026-11-02T12:00:00.000Z", acl: "internal", text })),
});
const texts = (r: ReturnType<CommentStore["read"]>) => ("unread" in r ? r : (r.file?.comments.map((c) => c.text) ?? null));

const made: string[] = [];
afterEach(() => {
  // Only what a test here made, by mkdtemp.
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "docsworth-comments-"));
  made.push(d);
  return d;
};

/** A commit of `files` on the comments branch at `cwd`, on `parent` if given, as the writer leaves it. */
function put(cwd: string, files: Record<string, string>, parent?: string): string {
  const env = { GIT_INDEX_FILE: join(tmp(), "index") };
  if (parent) git(cwd, ["read-tree", parent], undefined, env);
  for (const [path, content] of Object.entries(files)) git(cwd, ["update-index", "--add", "--cacheinfo", `100644,${git(cwd, ["hash-object", "-w", "--stdin"], content)},${path}`], undefined, env);
  const commit = git(cwd, ["commit-tree", git(cwd, ["write-tree"], undefined, env), ...(parent ? ["-p", parent] : []), "-m", "comment"]);
  git(cwd, ["update-ref", REF, commit]);
  return commit;
}
/** Another server on the same clone, with nothing read yet. */
const setUpAgain = (s: { root: string }) => new CommentStore(s.root);
const page = (id: string, ...t: string[]) => ({ [commentsPath(id)]: serializeComments(file(id, ...t)) });

/** A repository, and a clone of it whose remote names acme/knowledge but is fetched from there. */
function setUp() {
  const server = join(tmp(), "acme", "knowledge.git");
  mkdirSync(dirname(server), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", server], { env: ENV });
  const root = tmp();
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["remote", "add", "origin", "https://github.com/acme/knowledge.git"]);
  git(root, ["config", `url.file://${server}.insteadOf`, "https://github.com/acme/knowledge.git"]);
  let now = 1_000_000;
  const store = new CommentStore(root, { clock: () => now });
  return {
    server,
    root,
    store,
    /** A minute on, then a fetch, waited for. */
    fetch: async () => {
      now += COMMENTS_FETCH_MS;
      store.refresh(REPO);
      await store.settled();
    },
    later: (ms: number) => (now += ms),
  };
}

describe("comments from the clone", () => {
  it("shows a page's after a fetch, and before one says it hasn't looked", async () => {
    const s = setUp();
    put(s.server, page("a", "hello"));
    expect(s.store.read("a", REPO)).toEqual({ unread: "this server hasn't fetched the comments yet" });
    await s.fetch();
    expect(texts(s.store.read("a", REPO))).toEqual(["hello"]);
    expect(s.store.read("b", REPO)).toEqual({ file: null });
    expect(s.store.state()).toEqual({ checking: false, fetched_at: expect.any(String), failed: false });
  });

  it("a branch that isn't there yet is a fetch that worked: no comments", async () => {
    const s = setUp();
    await s.fetch();
    expect(s.store.state().failed).toBe(false);
    expect(s.store.read("a", REPO)).toEqual({ file: null });
  });

  it("a fetch that fails is said, and what was fetched before still shows", async () => {
    const s = setUp();
    put(s.server, page("a", "hello"));
    await s.fetch();
    rmSync(s.server, { recursive: true });
    await s.fetch();
    expect(s.store.state().failed).toBe(true);
    expect(texts(s.store.read("a", REPO))).toEqual(["hello"]);
  });

  it("a file copied to another page's name is that page's in neither order, and leaves the first page's alone", async () => {
    for (const order of [["a", "b"], ["b", "a"]]) {
      const s = setUp();
      put(s.server, { ...page("a", "about a"), [commentsPath("b")]: serializeComments(file("a", "about a")) });
      await s.fetch();
      const read = Object.fromEntries(order.map((id) => [id, texts(s.store.read(id, REPO))]));
      expect(read).toEqual({ a: ["about a"], b: { unread: "this page's comments file can't be read; a newer Docsworth may have written it" } });
      const { files, short } = setUpAgain(s).readAll(() => true, REPO);
      expect([[...files.keys()], short]).toEqual([["a"], true]);
    }
  });

  it("many opens in a minute fetch once", async () => {
    let fetches = 0;
    let now = 1_000_000;
    const s = setUp();
    const store = new CommentStore(s.root, { clock: () => now, fetch: async () => (fetches++, true) });
    for (let i = 0; i < 5; i++) store.refresh(REPO);
    await store.settled();
    store.refresh(REPO);
    expect(fetches).toBe(1);
    now += COMMENTS_FETCH_MS - 1;
    store.refresh(REPO);
    expect(fetches).toBe(1);
    now += 1;
    store.refresh(REPO);
    expect(fetches).toBe(2);
    store.refresh(null);
    expect(fetches).toBe(2);
  });

  it("never two at once, however long one takes", async () => {
    let now = 1_000_000;
    let [begun, end] = [0, () => {}];
    const s = setUp();
    const store = new CommentStore(s.root, { clock: () => now, fetch: () => (begun++, new Promise((r) => (end = () => r(true)))) });
    store.refresh(REPO);
    now += 3 * COMMENTS_FETCH_MS;
    store.refresh(REPO);
    expect([begun, store.state().checking]).toEqual([1, true]);
    end();
    await store.settled();
    store.refresh(REPO);
    expect(begun).toBe(2);
    end();
    await store.settled();
  });

  it("a branch replaced or deleted is taken as it is, with what this server wrote before", async () => {
    const s = setUp();
    const first = put(s.server, page("a", "a secret"));
    await s.fetch();
    s.store.remember("b", file("b", "also secret"), put(s.server, page("b", "also secret"), first));
    expect(texts(s.store.read("b", REPO))).toEqual(["also secret"]);
    // Rewritten with no history of either.
    put(s.server, page("c", "clean"));
    await s.fetch();
    expect(["a", "b", "c"].map((id) => texts(s.store.read(id, REPO)))).toEqual([null, null, ["clean"]]);
    git(s.server, ["update-ref", "-d", REF]);
    await s.fetch();
    expect(texts(s.store.read("c", REPO))).toBeNull();
  });

  it("says a file it can't read is one, never that there are no comments", async () => {
    const s = setUp();
    put(s.server, { "pages/a.json": "{}", "pages/b.json": "", "pages/c.json": " ".repeat(COMMENTS_READ_MAX + 1), ...page("d", "fine"), "pages/not an id.json": "x" });
    await s.fetch();
    for (const id of ["a", "b"]) expect(s.store.read(id, REPO)).toEqual({ unread: "this page's comments file can't be read; a newer Docsworth may have written it" });
    expect(s.store.read("c", REPO)).toEqual({ unread: "this page's comments file is too large to read" });
    expect(texts(s.store.read("d", REPO))).toEqual(["fine"]);
    const some = (...ids: string[]) => {
      const { files, short } = s.store.readAll((id) => ids.includes(id), REPO);
      return [[...files.keys()], short];
    };
    // All of them at once, one that can't be read or is too large says there may be more.
    expect([some("a", "b", "c", "d"), some("a", "d"), some("c", "d"), some("d")]).toEqual([[["d"], true], [["d"], true], [["d"], true], [["d"], false]]);
  });

  it("says so where there's no clone, or no remote that's the repository's", () => {
    const bare = tmp();
    expect(new CommentStore(bare).read("a", REPO)).toMatchObject({ unread: expect.stringContaining("isn't a git clone") });
    const s = setUp();
    expect(s.store.read("a", "acme/other")).toMatchObject({ unread: expect.stringContaining("no remote for acme/other") });
  });

  it("reads nothing in a partial clone whose git would fetch what it lacks, and says so", async () => {
    const s = setUp();
    put(s.server, page("a", "hello"));
    await s.fetch();
    git(s.root, ["config", "remote.origin.promisor", "true"]);
    git(s.root, ["config", "remote.origin.partialclonefilter", "blob:none"]);
    const reads = (minor: number) => new CommentStore(s.root, { hooks: { gitVersion: { major: 2, minor, patch: 0 } } }).read("a", REPO);
    expect(reads(44)).toMatchObject({ unread: expect.stringContaining("a partial one") });
    expect(texts(reads(46))).toEqual(["hello"]);
    // The overview's list says so too, though a fetch has worked.
    const old = new CommentStore(s.root, { hooks: { gitVersion: { major: 2, minor: 44, patch: 0 } }, fetch: async () => true });
    old.refresh(REPO);
    await old.settled();
    expect(old.readAll(() => true, REPO)).toEqual({ files: new Map(), short: true });
  });

  it("nor what a partial clone lacks, which is never no comments", async () => {
    const s = setUp();
    git(s.server, ["config", "uploadpack.allowFilter", "true"]);
    git(s.root, ["config", "remote.origin.promisor", "true"]);
    git(s.root, ["config", "remote.origin.partialclonefilter", "blob:none"]);
    put(s.server, page("a", "hello"));
    await s.fetch();
    expect(git(s.root, ["ls-tree", "-l", "-r", `refs/remotes/origin/${COMMENTS_BRANCH}`], undefined, { GIT_NO_LAZY_FETCH: "1" })).toContain("BAD");
    expect(s.store.read("a", REPO)).toEqual({ unread: "this server's clone is a partial one, without this page's comments" });
    expect(s.store.read("b", REPO)).toEqual({ file: null });
    expect(s.store.readAll(() => true, REPO)).toEqual({ files: new Map(), short: true });
    expect(s.store.readAll((id) => id === "b", REPO)).toEqual({ files: new Map(), short: false });
  });
});

describe("this server's own writes", () => {
  it("show at once, and give way to the clone once it holds them", async () => {
    const s = setUp();
    await s.fetch();
    const mine = put(s.server, page("a", "one"));
    s.store.remember("a", file("a", "one"), mine);
    expect(texts(s.store.read("a", REPO))).toEqual(["one"]);
    // Another server adds to it; then the clone has both.
    put(s.server, page("a", "one", "two"), mine);
    git(s.root, ["fetch", "-q", "origin", `+${REF}:refs/remotes/origin/${COMMENTS_BRANCH}`]);
    s.later(60_000);
    expect(texts(s.store.read("a", REPO))).toEqual(["one", "two"]);
  });

  it("outlast a fetch that began before them", async () => {
    let finish!: (ok: boolean) => void;
    const s = setUp();
    const store = new CommentStore(s.root, { clock: () => 1_000_000, fetch: () => new Promise((r) => (finish = r)) });
    store.refresh(REPO);
    store.remember("a", file("a", "mid-fetch"), "f".repeat(40));
    finish(true);
    await store.settled();
    expect(texts(store.read("a", REPO))).toEqual(["mid-fetch"]);
  });

  it("run one at a time, and a failed one doesn't stop the next", async () => {
    const store = new CommentStore(tmp());
    const order: string[] = [];
    const first = store.inTurn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push("first");
      throw new Error("no");
    });
    const second = store.inTurn(async () => void order.push("second"));
    await expect(first).rejects.toThrow("no");
    await second;
    expect(order).toEqual(["first", "second"]);
  });
});

describe("all of them at once", () => {
  it("reads only the pages asked for, this server's writes among them, and gives their teams", async () => {
    const s = setUp();
    const teams = file("a", "x");
    teams.comments[0]!.names = [{ id: "q", acl: "security" }, { id: "r", acl: "Not A Slug" }];
    put(s.server, { [commentsPath("a")]: serializeComments(teams), ...page("b", "y") });
    await s.fetch();
    s.store.remember("c", file("c", "z"), "f".repeat(40));
    const { files, short } = s.store.readAll((id) => id !== "b", REPO);
    expect([[...files.keys()].sort(), short]).toEqual([["a", "c"], false]);
    expect([...s.store.audiences(() => true, REPO)]).toEqual(["security"]);
  });

  it("reads up to so much, and says where there's more, or it hasn't looked yet", async () => {
    const s = setUp();
    put(s.server, { ...page("a", "x"), ...page("b", "y"), ...page("c", "z") });
    const one = Buffer.byteLength(serializeComments(file("a", "x")));
    const store = new CommentStore(s.root, { atOnce: 2 * one });
    const all = () => {
      const { files, short } = store.readAll(() => true, REPO);
      return [[...files.keys()], short];
    };
    expect(all()).toEqual([[], true]);
    await s.fetch();
    expect(all()).toEqual([["a", "b"], true]);
  });
});

describe("in a local folder", () => {
  const folder = () => {
    const root = tmp();
    mkdirSync(join(root, ".knowledge"));
    return { root, store: new CommentStore(root) };
  };

  it("keeps them in a directory git ignores, changing no file of the folder's", () => {
    const { root, store } = folder();
    git(root, ["init", "-q"]);
    expect(store.read("a", null)).toEqual({ file: null });
    store.writeLocal("a", file("a", "here"));
    expect(texts(store.read("a", null))).toEqual(["here"]);
    expect(readdirSync(join(root, LOCAL_DIR)).sort()).toEqual([".gitignore", "a.json"]);
    expect(git(root, ["status", "--porcelain", "-uall"])).toBe("");
    store.writeLocal("a", file("a", "again"));
    expect(texts(store.read("a", null))).toEqual(["again"]);
    expect([...store.readAll(() => true, null).files.keys()]).toEqual(["a"]);
  });

  it("never reads or writes through a link", () => {
    const elsewhere = tmp();
    writeFileSync(join(elsewhere, "a.json"), serializeComments(file("a", "not yours")));
    const { root, store } = folder();
    symlinkSync(elsewhere, join(root, LOCAL_DIR));
    expect(store.read("a", null)).toMatchObject({ unread: expect.stringContaining("isn't a directory of the folder's own") });
    expect(() => store.writeLocal("b", file("b", "x"))).toThrow("isn't a directory of the folder's own");
    expect(readdirSync(elsewhere)).toEqual(["a.json"]);

    // `.knowledge` itself, too.
    const root3 = tmp();
    mkdirSync(join(elsewhere, "comments"));
    writeFileSync(join(elsewhere, "comments", "a.json"), serializeComments(file("a", "not yours")));
    symlinkSync(elsewhere, join(root3, ".knowledge"));
    expect(new CommentStore(root3).read("a", null)).toMatchObject({ unread: expect.stringContaining("isn't a directory of the folder's own") });
    expect(new CommentStore(root3).readAll(() => true, null).files.size).toBe(0);
    expect(() => new CommentStore(root3).writeLocal("b", file("b", "x"))).toThrow("isn't a directory of the folder's own");
    expect(readdirSync(join(elsewhere, "comments"))).toEqual(["a.json"]);

    const two = folder();
    mkdirSync(join(two.root, LOCAL_DIR));
    symlinkSync(join(elsewhere, "a.json"), join(two.root, LOCAL_DIR, "a.json"));
    expect(two.store.read("a", null)).toMatchObject({ unread: expect.any(String) });
    expect(() => two.store.writeLocal("a", file("a", "x"))).toThrow("isn't a regular file");
    expect(readFileSync(join(elsewhere, "a.json"), "utf8")).toContain("not yours");
    expect(lstatSync(join(two.root, LOCAL_DIR, "a.json")).isSymbolicLink()).toBe(true);
  });

  it("refuses an id no file can be named for, and makes nothing", () => {
    const { root, store } = folder();
    expect(() => store.writeLocal("../x", file("x", "y"))).toThrow("too long for a file name");
    expect(() => store.writeLocal("a".repeat(260), file("a", "y"))).toThrow("too long for a file name");
    expect(existsSync(join(root, LOCAL_DIR))).toBe(false);
  });
});
