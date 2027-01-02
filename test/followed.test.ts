import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { type Author, authorOf, COMMENTS_BRANCH } from "../src/core/comments.js";
import { followedPath, type FollowedFile, marked as markedBy, MARKS_MAX, noMarks, parseFollowed, serializeFollowed, textOf, viewFollowed } from "../src/core/followed.js";
import { GitHubClient } from "../src/core/github.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { PrLedger } from "../src/core/team/ledger.js";
import { coAuthor, CommentLimit, COMMENTS_A_MINUTE, teamWrites } from "../src/core/team/writes.js";
import { asClone } from "./comment-fixture.js";
import { FakeGitHub } from "./fake-github.js";
import { gitIn } from "./git-fixture.js";
import { acmeOnGitHub, copyAcme, NOW, overHttp } from "./helpers.js";

// "It worked": who followed a page's steps, of which text of it, on which day. It lands beside the page's comments with no pull
// request and no words, is shown beside the page to whoever could see it then and can now, and changes nothing else: not the page's
// status or date, nor a byte of what an agent is given.

const on = (login: string, id: number, teams: string[] = ["platform"], canWrite = true): Identity => ({ mode: "github", login, userId: id, teams: new Set(teams), repoAccess: true, canWrite });
const PAT = on("pat", 1);
const SAM = on("sam", 2);
const PAGE = "rb-deploy-prod";
const FILE = "knowledge/runbooks/deploy-production.md";
const marked = (f: FollowedFile, p: Parameters<typeof markedBy>[1], who: Identity, day: string, undo?: boolean) => markedBy(f, p, authorOf(who) as Author, day, undo);
const page = (body = "# Steps\n", acl = "internal") => ({ body, acl });

const cleanups: (() => void | Promise<void>)[] = [];
let gh: FakeGitHub | null = null;
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  expect(gh?.violations ?? []).toEqual([]);
  gh = null;
});

describe("what's kept", () => {
  it("is one mark for each person and text, of the day they last said so", () => {
    let f = marked(noMarks("p"), page(), PAT, "2026-11-01")!;
    expect(f.followed).toEqual([{ by: { login: "pat", id: 1 }, on: "2026-11-01", text: textOf(page()), acl: "internal" }]);
    expect(marked(f, page(), PAT, "2026-11-01")).toBeNull(); // said today already
    expect(marked(f, page("# Steps\n", "platform"), PAT, "2026-11-01")!.followed).toEqual([{ ...f.followed[0], acl: "platform" }]); // but not to these readers
    f = marked(f, page(), { ...PAT, login: "pat-renamed" }, "2026-11-02")!;
    expect(f.followed.map((m) => m.on)).toEqual(["2026-11-02"]);
    f = marked(marked(f, page(), SAM, "2026-11-03")!, page("# Other steps\n"), PAT, "2026-11-04")!;
    expect(f.followed.map((m) => [(m.by as { login: string }).login, m.on])).toEqual([["pat", "2026-11-04"], ["sam", "2026-11-03"], ["pat-renamed", "2026-11-02"]]);
    expect(parseFollowed(Buffer.from(serializeFollowed(f)), "p")).toEqual(f);
  });

  it("is taken back by whoever said it, of the text as it is, and no one else's", () => {
    const f = marked(marked(noMarks("p"), page(), PAT, "2026-11-01")!, page(), SAM, "2026-11-02")!;
    expect(marked(f, page(), PAT, "2026-11-05", true)!.followed.map((m) => m.on)).toEqual(["2026-11-02"]);
    expect(marked(f, page("# Other\n"), PAT, "2026-11-05", true)).toBeNull();
    expect(marked(f, page(), on("pat", 99), "2026-11-05", true)).toBeNull(); // the login, and another account
    // A guest is theirs by an id, which a later one of the name hasn't, nor someone of that name in local mode.
    const sam = (guest: string): Author => ({ name: "Sam Lee", guest: guest.repeat(16) });
    const g = markedBy(noMarks("p"), page(), sam("a"), "2026-11-01")!;
    for (const other of [sam("b"), { name: "Sam Lee" }, { login: "Sam Lee", id: 1 }]) expect(markedBy(g, page(), other, "2026-11-05", true)).toBeNull();
    expect(markedBy(g, page(), sam("a"), "2026-11-05", true)!.followed).toEqual([]);
    expect(markedBy(markedBy(noMarks("p"), page(), { name: "Sam Lee" }, "2026-11-01")!, page(), sam("a"), "2026-11-05", true)).toBeNull();
  });

  it("is the newest, past the most a file keeps", () => {
    let f = noMarks("p");
    for (let i = 0; i < MARKS_MAX + 3; i++) f = marked(f, page(), on(`u${i}`, i + 1), `2026-10-${`${i + 1}`.padStart(2, "0")}`)!;
    expect(f.followed).toHaveLength(MARKS_MAX);
    expect(f.followed.at(-1)!.on).toBe("2026-10-04");
  });

  it("is of the same text however a checkout ends its lines", () => {
    expect(textOf(page("a\r\nb\r\n"))).toBe(textOf(page("a\nb\n")));
    expect(textOf(page("a\nb"))).not.toBe(textOf(page("a b")));
  });

  it("isn't read where anything in it is missing, extra or malformed, or it's another page's", () => {
    const f = marked(noMarks("p"), page(), PAT, "2026-11-01")!;
    const m = f.followed[0]!;
    const bytes = (x: unknown) => Buffer.from(JSON.stringify(x));
    for (const bad of [{ ...f, format: 2 }, { ...f, more: 1 }, { ...f, followed: [{ ...m, note: "hi" }] }, { ...f, followed: [{ ...m, on: "2026-02-30" }] }, { ...f, followed: [{ ...m, text: "x" }] }, { ...f, followed: Array(MARKS_MAX + 1).fill(m) }]) expect(parseFollowed(bytes(bad), "p")).toBeNull();
    expect(parseFollowed(bytes(f), "other")).toBeNull();
    expect(parseFollowed(Buffer.from("{"), "p")).toBeNull();
  });
});

describe("what a reader is told", () => {
  const file = (...marks: [Identity, string, string, string][]): FollowedFile => marks.reduce((f, [who, day, body, acl]) => marked(f, page(body, acl), who, day)!, noMarks("p"));

  it("is how many followed the text as it is, and who last; or the last of an earlier one", () => {
    const f = file([PAT, "2026-10-01", "old", "internal"], [PAT, "2026-10-20", "new", "internal"], [SAM, "2026-10-22", "new", "internal"]);
    expect(viewFollowed(f, page("new"), PAT)).toEqual({ now: { people: 2, last: { by: "sam", on: "2026-10-22" }, mine: "2026-10-20" } });
    expect(viewFollowed(f, page("new"), on("lee", 3))!.now).not.toHaveProperty("mine");
    let full = noMarks("p");
    for (let i = 0; i < MARKS_MAX; i++) full = marked(full, page("new"), on(`u${i}`, i + 1), "2026-10-01")!;
    expect(viewFollowed(full, page("new"), PAT)).toMatchObject({ now: { people: MARKS_MAX, more: true } });
    // Two of a new text, in a file full of an old one's, are two.
    const mixed = marked(marked(full, page("newer"), PAT, "2026-10-02")!, page("newer"), SAM, "2026-10-02")!;
    expect(viewFollowed(mixed, page("newer"), PAT)!.now).toEqual({ people: 2, last: { by: expect.any(String), on: "2026-10-02" }, mine: "2026-10-02" });
    // Nor does a full file say that there are some they aren't shown: made while the page was a team's alone, say.
    const hidden = { ...full, followed: full.followed.map((m, i) => (i % 2 ? { ...m, acl: "security" } : m)) };
    expect(viewFollowed(hidden, page("new"), PAT)!.now).toEqual({ people: MARKS_MAX / 2, last: { by: expect.any(String), on: "2026-10-01" } });
    // And of a team's page, no one off it is told a thing.
    const secret = marked(noMarks("p"), page("new", "security"), on("lee", 3, ["security"]), "2026-10-01")!;
    expect(viewFollowed(secret, page("new", "security"), PAT)).toBeNull();
    expect(viewFollowed(secret, page("new", "security"), on("lee", 3, ["security"]))).toMatchObject({ now: { people: 1 } });
    expect(viewFollowed(f, page("newer"), PAT)).toEqual({ before: { by: "sam", on: "2026-10-22" } });
    expect(viewFollowed(noMarks("p"), page(), PAT)).toBeNull();
  });

  it("holds nothing of what was said while the page was for a team, once it's for others", () => {
    const f = file([SAM, "2026-10-01", "x", "security"], [PAT, "2026-09-01", "x", "internal"]);
    const security = on("sec", 9, ["security"]);
    expect(viewFollowed(f, page("x"), PAT)).toMatchObject({ now: { people: 1, last: { by: "pat" } } });
    // Nor for one on that team: shown by itself beside an internal page, it would say that the tab has read the team's.
    expect(viewFollowed(f, page("x"), security)).toMatchObject({ now: { people: 1 } });
    expect(viewFollowed(f, page("x", "security"), security)).toMatchObject({ now: { people: 2, last: { by: "sam" } } });
  });
});

/** A server's own loader of `root`. Once it's written, it fetches the comments' branch in the background, which writes in `.git`: that's done before the folder goes. */
function loaderOf(root: string) {
  const loader = new RepoLoader(root, { now: () => NOW });
  cleanups.push(async () => {
    await loader.comments.settled();
    loader.close();
  });
  return loader;
}

/** The acme example on GitHub, as a clone, and a session of `who`'s on it. */
function world() {
  const { root, cleanup } = acmeOnGitHub();
  cleanups.push(cleanup);
  asClone(root, "acme/knowledge");
  const fake = (gh = new FakeGitHub("acme/knowledge", "acme", { pat: { login: "pat", teams: ["platform"], push: true, id: 1 } }, root));
  const client = new GitHubClient("pat", { fetch: fake.fetch, sleep: async () => {} });
  const as = (who: Identity) => {
    return overHttp(new KnowledgeService(root, { get: async () => who, fresh: async () => who, github: client }, () => NOW, loaderOf(root)));
  };
  const stored = () => parseFollowed(Buffer.from(fake.file(followedPath(PAGE), COMMENTS_BRANCH)!), PAGE)!;
  return { root, fake, as, stored };
}
const version = async (s: KnowledgeService, id = PAGE) => ((await s.uiPage({ id })) as { version: string }).version;

describe("saying so, on GitHub", () => {
  it("lands in a file of its own beside the comments, with no pull request, and shows at once", async () => {
    const t = world();
    const s = t.as(PAT);
    const before = t.fake.file(FILE);
    await s.uiComment({ id: PAGE, action: "add", text: "Hm." });
    const r = await s.uiFollowed({ id: PAGE, version: await version(s) });
    expect(r).toEqual({ id: PAGE, followed: { now: { people: 1, last: { by: "pat", on: "2026-11-02" }, mine: "2026-11-02" } }, commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(t.stored().followed).toHaveLength(1);
    expect(t.fake.file(`pages/${PAGE}.json`, COMMENTS_BRANCH)).toContain("Hm."); // the comments stay
    expect(t.fake.pulls).toEqual([]);
    expect(t.fake.file(FILE)).toBe(before);
    expect(await s.uiComments({ id: PAGE })).toMatchObject({ threads: [{ text: "Hm." }], followed: r.followed });
    // Said again the same day, nothing is written.
    const commits = t.fake.commits.size;
    expect(await s.uiFollowed({ id: PAGE, version: await version(s) })).toEqual({ id: PAGE, followed: r.followed });
    expect(t.fake.commits.size).toBe(commits);
    const back = await s.uiFollowed({ id: PAGE, version: await version(s), undo: true });
    expect(back).toMatchObject({ followed: null, commit: expect.any(String) });
    expect([r, back].map((x) => t.fake.commits.get((x as unknown as { commit: string }).commit)!.message)).toEqual([`followed(${PAGE})`, `followed(${PAGE}): taken back`]);
    expect(await s.uiComments({ id: PAGE })).not.toHaveProperty("followed");
  });

  it("is of the text they had on screen: another is refused, and so is a file a newer Docsworth wrote", async () => {
    const t = world();
    const s = t.as(PAT);
    await expect(s.uiFollowed({ id: PAGE, version: "0".repeat(40) })).rejects.toThrow(expect.objectContaining({ code: "unavailable", message: `\`${PAGE}\` changed since you opened it, so what you followed isn't what it says now; reload it` }));
    await s.uiFollowed({ id: PAGE, version: await version(s) });
    t.fake.push(COMMENTS_BRANCH, followedPath(PAGE), '{"format": 2}');
    const own = t.as(SAM);
    await expect(own.uiFollowed({ id: PAGE, version: await version(own) })).rejects.toThrow(`who followed \`${PAGE}\` can't be read, and Docsworth won't write over it`);
    expect(t.fake.file(followedPath(PAGE), COMMENTS_BRANCH)).toBe('{"format": 2}');
  });

  it("is refused as a comment is: with no push access, by the policy, and of a page that's hidden, as one that isn't there", async () => {
    const t = world();
    const reader = t.as(on("carl", 7, [], false));
    await expect(reader.uiFollowed({ id: PAGE, version: await version(reader) })).rejects.toThrow("your token has no push access to acme/knowledge");
    const said = (id: string) => reader.uiFollowed({ id, version: "x" }).then(() => null, (e: { code: string; message: string }) => [e.code, e.message.replace(id, "ID")]);
    expect(await said("pol-db-creds")).toEqual(["not_found", "no page with id `ID`"]);
    expect(await said("pol-db-creds")).toEqual(await said("pol-no-such"));
    // Nor as an account GitHub doesn't name, whose mark no one could take back.
    const { userId: _, ...nobody } = PAT;
    await expect(t.as(nobody).uiFollowed({ id: PAGE, version: await version(reader) })).rejects.toThrow("GitHub didn't say which account this is");
    const config = join(t.root, ".knowledge/config.yaml");
    writeFileSync(config, `${readFileSync(config, "utf8").trimEnd()}\npolicy:\n  tools:\n    comment: { teams: [] }\n`);
    const s = t.as(PAT);
    await expect(s.uiFollowed({ id: PAGE, version: await version(s) })).rejects.toThrow("policy disables `comment` (which `ui_followed` answers to) for everyone");
  });

  it("is read from the clone once the branch is fetched, and a file that can't be is as none", async () => {
    const t = world();
    const git = gitIn(t.root);
    const put = (text: string) => {
      const blob = git(["hash-object", "-w", "--stdin"], {}, text).trim();
      const dir = git(["mktree"], {}, `100644 blob ${blob}\t${PAGE}.json\n`).trim();
      const tree = git(["mktree"], {}, `040000 tree ${dir}\tfollowed\n`).trim();
      git(["update-ref", `refs/remotes/origin/${COMMENTS_BRANCH}`, git(["-c", "user.name=t", "commit-tree", tree, "-m", "x"]).trim()]);
    };
    const body = readFileSync(join(t.root, FILE), "utf8").split("---\n").slice(2).join("---\n");
    put(serializeFollowed(marked(noMarks(PAGE), { body, acl: "internal" }, SAM, "2026-10-30")!));
    expect(await t.as(PAT).uiComments({ id: PAGE })).toMatchObject({ followed: { now: { people: 1, last: { by: "sam", on: "2026-10-30" } } } });
    put("{}");
    expect(await t.as(PAT).uiComments({ id: PAGE })).not.toHaveProperty("followed");
  });
});

describe("what comes of it", () => {
  it("is shown as it is on GitHub where it was said, or taken back, through another server: this one's clone may not have it yet", async () => {
    const t = world();
    const [laptop, here] = [t.as(PAT), t.as(PAT)];
    const now = await version(here);
    await laptop.uiFollowed({ id: PAGE, version: now });
    expect(await here.uiComments({ id: PAGE })).not.toHaveProperty("followed");
    expect(await here.uiFollowed({ id: PAGE, version: now })).toEqual({ id: PAGE, followed: { now: { people: 1, last: { by: "pat", on: "2026-11-02" }, mine: "2026-11-02" } } });
    expect(await here.uiComments({ id: PAGE })).toMatchObject({ followed: { now: { mine: "2026-11-02" } } });
    await laptop.uiFollowed({ id: PAGE, version: now, undo: true });
    expect(await here.uiFollowed({ id: PAGE, version: now, undo: true })).toEqual({ id: PAGE, followed: null });
    expect(await here.uiComments({ id: PAGE })).not.toHaveProperty("followed");
  });

  it("is nothing for the page or for an agent: its status, its date, and every byte `read`, `search`, `list` and `stale` give", async () => {
    const t = world();
    // One service throughout: it has the mark, as it shows a person.
    const s = t.as(PAT);
    const given = async () => JSON.stringify([await s.read({ id: PAGE }), await s.search({ query: "deploy to production" }), await s.list({ path: "runbooks" }), await s.stale({}), await s.read({ id: "rb-scale-cluster", include_stale: true })]);
    const before = await given();
    for (const id of [PAGE, "rb-scale-cluster"]) {
      await s.uiFollowed({ id, version: await version(s, id) });
      expect(await s.uiComments({ id })).toMatchObject({ followed: { now: { people: 1 } } });
    }
    expect(await given()).toBe(before);
    expect(await s.uiPage({ id: "rb-scale-cluster" })).toMatchObject({ citable: false });
  });
});

describe("on a team server", () => {
  it("is by its account, crediting the person, and counted with their comments", async () => {
    const t = world();
    const server = new GitHubClient("pat", { fetch: t.fake.fetch, sleep: async () => {} });
    const team = teamWrites({ person: { userId: 2, login: "sam", tokenId: "t" }, ledger: new PrLedger(join(t.root, "state")), gh: () => server, serverLogin: "pat", serverCanWrite: true, comments: new CommentLimit(() => NOW.getTime()) });
    const s = overHttp(new KnowledgeService(t.root, { get: async () => SAM, fresh: async () => SAM, github: server }, () => NOW, loaderOf(t.root), team));
    const now = await version(s);
    await s.uiFollowed({ id: PAGE, version: now });
    expect(t.fake.commits.get(t.fake.heads.get(COMMENTS_BRANCH)!)!.message).toBe(`followed(${PAGE})\n\n${coAuthor(2, "sam")}`);
    expect(t.stored().followed).toMatchObject([{ by: { login: "sam", id: 2 } }]);
    for (let i = 1; i < COMMENTS_A_MINUTE; i++) await s.uiFollowed({ id: PAGE, version: now, undo: i % 2 === 1 });
    await expect(s.uiFollowed({ id: PAGE, version: now })).rejects.toThrow("that's 10 comments in a minute, the most one person can make here; try again in 60 s");
  });
});

describe("in a folder with no GitHub", () => {
  const LOCAL: Identity = { mode: "local", login: "Luke", teams: new Set(["platform"]), repoAccess: true, canWrite: true };
  it("is kept beside its comments, and taken back", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const s = overHttp(new KnowledgeService(acme.root, { get: async () => LOCAL, fresh: async () => LOCAL, github: null }, () => NOW));
    cleanups.push(() => s.close());
    const at = join(acme.root, ".knowledge/comments/followed", `${PAGE}.json`);
    expect(await s.uiFollowed({ id: PAGE, version: await version(s) })).toMatchObject({ applied: true, path: `.knowledge/comments/followed/${PAGE}.json`, followed: { now: { people: 1, last: { by: "Luke", on: "2026-11-02" }, mine: "2026-11-02" } } });
    expect(existsSync(at)).toBe(true);
    expect(readFileSync(join(acme.root, ".knowledge/comments/.gitignore"), "utf8")).toBe("*\n");
    expect(await s.uiComments({ id: PAGE })).toMatchObject({ threads: [], followed: { now: { mine: "2026-11-02" } } });
    expect(await s.uiFollowed({ id: PAGE, version: await version(s), undo: true })).toMatchObject({ followed: null });
    writeFileSync(at, "{}");
    await expect(s.uiFollowed({ id: PAGE, version: await version(s) })).rejects.toThrow("can't be read, and Docsworth won't write over it");
    expect(readFileSync(at, "utf8")).toBe("{}");
  });

  it("isn't read through a link out of the folder", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const s = overHttp(new KnowledgeService(acme.root, { get: async () => LOCAL, fresh: async () => LOCAL, github: null }, () => NOW));
    cleanups.push(() => s.close());
    await s.uiFollowed({ id: PAGE, version: await version(s) });
    const at = join(acme.root, ".knowledge/comments/followed");
    const outside = mkdtempSync(join(tmpdir(), "docsworth-followed-"));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    renameSync(at, join(outside, "followed"));
    expect(await s.uiComments({ id: PAGE })).not.toHaveProperty("followed");
    symlinkSync(join(outside, "followed"), at);
    expect(await s.uiComments({ id: PAGE })).not.toHaveProperty("followed");
  });

  it("is of the text they followed, and asks the disk whose page it is now: one given to a team meanwhile is refused", async () => {
    for (const [change, refused] of [[(s: string) => `${s}\nAnd one more step.\n`, false], [(s: string) => s.replace("---\n", "---\nacl: security\n"), true]] as const) {
      const acme = copyAcme();
      cleanups.push(acme.cleanup);
      const s = overHttp(new KnowledgeService(acme.root, { get: async () => LOCAL, fresh: async () => LOCAL, github: null }, () => NOW));
      cleanups.push(() => s.close());
      const now = await version(s);
      const inner = s as unknown as { writeContext: (...a: unknown[]) => Promise<unknown> };
      const real = inner.writeContext.bind(s);
      inner.writeContext = async (...a) => {
        const ctx = await real(...a);
        const was = readFileSync(join(acme.root, FILE), "utf8");
        expect(change(was)).not.toBe(was);
        writeFileSync(join(acme.root, FILE), change(was));
        return ctx;
      };
      const said = s.uiFollowed({ id: PAGE, version: now });
      if (refused) await expect(said).rejects.toThrow(`\`${PAGE}\` changed on disk while this was written; try again`);
      else await said;
      expect(existsSync(join(acme.root, ".knowledge/comments/followed", `${PAGE}.json`))).toBe(!refused);
      // Read again, the page has another text: what they followed is the one before it.
      s.invalidate();
      if (!refused) expect(await s.uiComments({ id: PAGE })).toMatchObject({ followed: { before: { by: "Luke", on: "2026-11-02" } } });
    }
  });

  it("is never written through a link, nor over what isn't a directory", async () => {
    for (const how of ["a link out of the folder", "a file"]) {
      const acme = copyAcme();
      cleanups.push(acme.cleanup);
      const outside = mkdtempSync(join(tmpdir(), "docsworth-followed-"));
      cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
      mkdirSync(join(acme.root, ".knowledge/comments"), { recursive: true });
      const at = join(acme.root, ".knowledge/comments/followed");
      if (how === "a file") writeFileSync(at, how);
      else symlinkSync(outside, at);
      const s = overHttp(new KnowledgeService(acme.root, { get: async () => LOCAL, fresh: async () => LOCAL, github: null }, () => NOW));
      cleanups.push(() => s.close());
      await expect(s.uiFollowed({ id: PAGE, version: await version(s) }), how).rejects.toThrow("`.knowledge/comments/followed` isn't a directory of the folder's own, so Docsworth won't write there");
      expect(readdirSync(outside)).toEqual([]);
    }
  });
});
