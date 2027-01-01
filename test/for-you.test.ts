import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { canSee, type Identity } from "../src/core/acl.js";
import { COMMENT_MAX, type CommentsFile, noComments, type StoredComment } from "../src/core/comments.js";
import { CommentStore } from "../src/core/comment-store.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { type Rng, rng } from "./acl-oracle.js";
import { asClone } from "./comment-fixture.js";
import { fixedIdentity, makeRepo, NOW, page } from "./helpers.js";

// "For you": which comments are for someone, and that the answer says nothing of what they can't see
// (R16, and R9 to R12 as they bear on it). Through the service, so that what's read and where a list is
// cut short are in it. An agent's `read`, which says that a problem is reported, is held to the same.

const CONFIG = "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\n  repo: acme/knowledge\n";
const person = (login: string, userId: number, ...teams: string[]): Identity => ({ mode: "github", login, userId, teams: new Set(teams), repoAccess: true, canWrite: true });
const [ALICE, BOB, SAM, KIM] = [person("alice", 1, "platform"), person("bob", 2), person("sam", 3, "security"), person("kim", 4, "security", "payments")] as const;
const PEOPLE = [ALICE, BOB, SAM, KIM];
const DAY = 86_400_000;
/** `n` days before now, to the minute. */
const ago = (days: number, minutes = 0) => new Date(NOW.getTime() - days * DAY + minutes * 60_000).toISOString();

const PAGES = [
  { id: "plan", path: "plan.md", acl: "internal", owner_team: "platform" },
  { id: "guide", path: "guide.md", acl: "internal", owner_team: "security" },
  { id: "old", path: "old.md", acl: "internal", owner_team: "platform", status: "deprecated" },
  { id: "keys", path: "keys.md", acl: "security", owner_team: "security" },
  { id: "vault", path: "vault.md", acl: "security", owner_team: "payments" },
  { id: "bills", path: "bills.md", acl: "payments", owner_team: "payments" },
];

let repo: ReturnType<typeof makeRepo>;
let loader: RepoLoader;
beforeAll(async () => {
  repo = makeRepo(Object.fromEntries(PAGES.map(({ path, ...p }) => [`knowledge/${path}`, page({ title: `The ${p.id}`, ...p })])), { config: CONFIG });
  asClone(repo.root, "acme/knowledge");
  loader = new RepoLoader(repo.root, { now: () => NOW });
  // A fetch that worked and brought no branch: nothing but the budget makes a list short, and no file put
  // below is looked for in one, by a git of its own.
  const store = new CommentStore(repo.root, { fetch: async () => true });
  store.refresh("acme/knowledge");
  await store.settled();
  store.refresh = () => {};
  Object.assign(loader, { comments: store });
});
afterAll(() => repo.cleanup());
const put = (files: Record<string, StoredComment[]>) => {
  for (const { id } of PAGES) loader.comments.remember(id, { ...noComments(id), comments: files[id] ?? [] } satisfies CommentsFile, "f".repeat(40));
};
afterEach(() => put({}));
const as = (who: Identity, work?: number) => {
  const s = new KnowledgeService(repo.root, fixedIdentity(who), () => NOW, loader);
  s.surface = "http";
  Object.assign(s, { changeDates: async () => ({ dates: null, why: null }) }); // the overview's, of git each time
  if (work !== undefined) s.commentsWork = work;
  return s;
};
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();

const id = (n: number) => n.toString(16).padStart(16, "0");
const by = (who: Identity) => ({ login: who.login!, id: who.userId! });
/** A comment, `days` before now. */
const said = (n: number, who: Identity, text: string, days: number, over: Partial<StoredComment> = {}): StoredComment => ({ id: id(n), by: by(who), at: ago(days), acl: "internal", text, ...over });
const under = (n: number) => ({ reply_to: id(n) });
const resolved = (days: number, acl = "internal") => ({ resolved: [{ by: by(BOB), at: ago(days), acl }] });
/** What's for `who` on the plan: each comment's number and why. */
const forThem = async (who: Identity, ...comments: StoredComment[]) => {
  put({ plan: comments });
  const { pages } = await as(who).uiForYou();
  return pages.flatMap((p) => p.items.map((i) => `${Number.parseInt(i.id, 16)} ${i.why}${i.resolved ? ", resolved" : ""}`)).sort();
};

describe("what's for someone", () => {
  it("a comment that names them, in any case, whoever's page it's on", async () => {
    expect(await forThem(BOB, said(1, SAM, "Ask @Bob.", 1), said(2, SAM, "Ask @bobby.", 1), said(3, SAM, "`@bob`", 1), said(4, SAM, "@b&#111;b too", 1))).toEqual(["1 named", "4 named"]);
    expect(await forThem(person("Kim-Lee", 9), said(1, SAM, "Ask @kim-lee.", 1), said(2, SAM, "Ask @KIM-LEE.", 1))).toEqual(["1 named", "2 named"]);
  });

  it("an answer after they wrote in the thread, or were named in it; not before", async () => {
    expect(await forThem(BOB, said(1, SAM, "x", 9), said(2, SAM, "before", 8, under(1)), said(3, BOB, "mine", 7, under(1)), said(4, SAM, "after", 6, under(1)))).toEqual(["4 replied"]);
    expect(await forThem(BOB, said(1, SAM, "x", 9), said(2, SAM, "@bob?", 8, under(1)), said(3, ALICE, "Yes.", 7, under(1)))).toEqual(["2 named", "3 replied"]);
    // Under one they took back, too.
    expect(await forThem(BOB, said(1, BOB, "", 9, { deleted: true }), said(2, SAM, "why?", 8, under(1)))).toEqual(["2 replied"]);
  });

  it("every comment in an open thread on their team's page, and not on a retired one", async () => {
    const thread = [said(1, SAM, "x", 90), said(2, BOB, "y", 80, under(1))];
    expect(await forThem(ALICE, ...thread)).toEqual(["1 team", "2 team"]);
    expect(await forThem(KIM, ...thread)).toEqual([]);
    put({ old: thread });
    expect(await as(ALICE).uiForYou()).toEqual({ pages: [], others: [] });
    put({ old: [said(1, SAM, "@alice", 90)] });
    expect((await as(ALICE).uiForYou()).pages).toMatchObject([{ id: "old", items: [{ why: "named" }] }]);
  });

  it("never their own, even naming themselves, nor one taken back", async () => {
    expect(await forThem(ALICE, said(1, ALICE, "note to @alice", 1), said(2, ALICE, "@alice", 1, under(1)))).toEqual([]);
    expect(await forThem(ALICE, said(1, SAM, "", 2, { deleted: true }), said(2, SAM, "y", 1, under(1)))).toEqual(["2 team"]);
  });

  it("for 30 days once their thread is resolved, or one is written again after; and never as the team's", async () => {
    // Asked while they were away, and resolved the day they're back: it's still theirs to see.
    expect(await forThem(BOB, said(1, SAM, "@bob", 400, resolved(29)), said(2, ALICE, "never mind", 399, under(1)))).toEqual(["1 named, resolved", "2 replied, resolved"]);
    expect(await forThem(BOB, said(1, SAM, "@bob", 400, resolved(31)), said(2, ALICE, "never mind", 399, under(1)))).toEqual([]);
    expect(await forThem(BOB, said(1, SAM, "@bob", 400, { ...resolved(31), edited: ago(29) }), said(2, ALICE, "never mind", 399, under(1)))).toEqual(["1 named, resolved"]);
    expect(await forThem(ALICE, said(1, SAM, "x", 1, resolved(0)))).toEqual([]);
    // An open one, however old.
    expect(await forThem(BOB, said(1, SAM, "@bob", 400))).toEqual(["1 named"]);
  });

  it("one whose text they aren't shown never says it names them, and still answers them", async () => {
    const hidden = { text: "@bob see [it](keys.md)", names: [{ id: "keys", acl: "security" }] };
    expect(await forThem(BOB, said(1, SAM, "", 2, hidden))).toEqual([]);
    expect(await forThem(BOB, said(1, BOB, "x", 3), said(2, SAM, "", 2, { ...hidden, ...under(1) }), said(3, SAM, "y", 1, under(1)))).toEqual(["2 replied", "3 replied"]);
    expect(await forThem(SAM, said(1, BOB, "", 2, { ...hidden, text: "@sam see [it](keys.md)" }))).toEqual([]); // behind the click
  });

  it("the page with the newest first, saying who and when; no text, and nothing for whoever may not read", async () => {
    put({ plan: [said(1, SAM, "SECRET @bob", 3), said(2, ALICE, "SECRET @bob", 1, { edited: ago(0.5) })], guide: [said(3, SAM, "SECRET @bob", 0.75)] });
    const answer = await as(BOB).uiForYou();
    expect(answer.pages.map((p) => [p.title, ...p.items.map((i) => [i.by, i.at])])).toEqual([
      ["The plan", ["alice", ago(0.5)], ["sam", ago(3)]],
      ["The guide", ["sam", ago(0.75)]],
    ]);
    expect(JSON.stringify(answer)).not.toContain("SECRET");
    expect(await as({ ...BOB, repoAccess: false }).uiForYou({ all: true })).toEqual({ pages: [], others: [] });
  });

  it("asked for all of it, one their team alone has resolved is there still, as it was unasked: no count is left with nothing to show", async () => {
    put({ guide: [said(1, BOB, "x", 1, resolved(0, "security"))] });
    const [some, all] = [as(SAM), as(SAM)];
    const [unasked, asked] = [await some.uiForYou(), await all.uiForYou({ all: true })];
    expect([taintOf(some), taintOf(all)]).toEqual([[], ["security"]]); // that they resolved it is the team's
    expect(unasked).toMatchObject({ pages: [{ id: "guide", items: [{ id: id(1), why: "team" }] }], others: [] });
    expect(asked).toEqual({ ...unasked, pages: [{ ...unasked.pages[0], items: [{ ...unasked.pages[0]!.items[0], resolved: true }] }] });
  });
});

describe("its mark", () => {
  const marks = async (who: Identity, c: StoredComment) => {
    put({ plan: [c] });
    const { pages, others } = await as(who).uiForYou();
    const { threads } = await as(who).uiComments({ id: "plan", all: true });
    for (const m of [...others, ...pages.flatMap((p) => p.items.map((i) => i.mark))]) expect(m).toBe(threads[0]!.mark); // the page's own
    return threads[0]!.mark;
  };
  it("is the same after an edit, unless it names them now, or did and was written again", async () => {
    const plain = await marks(ALICE, said(1, SAM, "x", 5));
    expect(await marks(ALICE, said(1, SAM, "y", 5, { edited: ago(4) }))).toBe(plain);
    const named = await marks(ALICE, said(1, SAM, "y @alice", 5, { edited: ago(3) }));
    expect(await marks(ALICE, said(1, SAM, "z @alice", 5, { edited: ago(2) }))).not.toBe(named);
    expect(new Set([plain, named, await marks(ALICE, said(2, SAM, "x", 5))]).size).toBe(3);
    // To anyone else the edit changes nothing.
    expect(await marks(BOB, said(1, SAM, "y @alice", 5, { edited: ago(3) }))).toBe(await marks(BOB, said(1, SAM, "x", 5)));
  });
  it("behind the click too, where only the mark is given", async () => {
    const waiting = async (text: string) => {
      put({ keys: [said(1, KIM, text, 5, { acl: "security", edited: ago(1) })] });
      const answer = await as(SAM).uiForYou();
      expect(answer.pages).toEqual([]);
      return answer.others;
    };
    const [before, after] = [await waiting("x"), await waiting("x @sam")];
    expect([before.length, after.length]).toEqual([1, 1]);
    expect(after).not.toEqual(before);
  });
  it("is the same everywhere for one longer than Docsworth writes, which is never read as naming anyone", async () => {
    await marks(ALICE, said(1, SAM, `@alice ${"x".repeat(COMMENT_MAX)}`, 1));
    expect(await forThem(ALICE, said(1, SAM, `@alice ${"x".repeat(COMMENT_MAX)}`, 1))).toEqual(["1 team"]);
  });
});

// ---- Whatever the files hold ----------------------------------------------------------------------

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const TEXTS = ["Fine.", "@alice?", "ask @bob", "@sam and @KIM", "@al&#105;ce", "`@bob`", "**@sam**"];
/** A text whose reader isn't shown it, as long as any. */
const unseen = (r: Rng) => `${pick(r, ["", "@alice ", "@bob ", "@sam @kim "])}${"x".repeat(Math.floor(r() ** 3 * 6000))} [it](keys.md)`;

function randomFiles(r: Rng): Record<string, StoredComment[]> {
  let n = 0;
  const teams = ["internal", "internal", "security", "payments"];
  const file = (p: (typeof PAGES)[number]) => {
    const firsts: string[] = [];
    return Array.from({ length: Math.floor(r() * 9) }, (): StoredComment => {
      const reply = firsts.length && r() < 0.6 ? { reply_to: pick(r, firsts) } : {};
      const link = r() < 0.35 ? pick(r, PAGES) : null;
      const marks = () => pick(r, [[], [pick(r, teams)], ["internal", "security"]]).map((acl) => ({ by: by(pick(r, PEOPLE)), at: ago(r() * 50), acl, ...(r() < 0.3 ? { reopened: true as const } : {}) }));
      const c: StoredComment = {
        id: id(++n + Math.floor(r() * 2 ** 40) * 4096),
        ...reply,
        by: by(pick(r, PEOPLE)),
        at: ago(r() * 60),
        acl: r() < 0.6 ? p.acl : pick(r, teams),
        text: pick(r, TEXTS) + (link ? ` see [it](${link.path})` : "") + (r() < 0.2 ? " and so on".repeat(Math.floor(r() * 300)) : ""),
        ...(link ? { names: [{ id: link.id, acl: r() < 0.8 ? link.acl : pick(r, teams) }] } : {}),
        ...(r() < 0.2 ? { edited: ago(r() * 40) } : {}),
      };
      if (!("reply_to" in c)) {
        firsts.push(c.id);
        if (r() < 0.5) c.resolved = marks();
        if (r() < 0.5) Object.assign(c, { problem: true }, r() < 0.5 ? { agent: true } : {});
        if (r() < 0.1) return { ...c, text: "", deleted: true, names: undefined };
      }
      return c;
    });
  };
  return Object.fromEntries(PAGES.map((p) => [p.id, file(p)]));
}
const aclOf = new Map(PAGES.map((p) => [p.id, p.acl]));
/** `files` with all that `who` can't see gone or changed: comments, resolutions, whole pages, and texts that name a page they can't see. */
function otherwise(r: Rng, files: Record<string, StoredComment[]>, who: Identity): { files: Record<string, StoredComment[]>; changed: number } {
  let changed = 0;
  const sees = (acl: string) => canSee({ acl }, who);
  const out = Object.entries(files).map(([page, comments]) => {
    if (!sees(aclOf.get(page)!)) return [page, ((changed += comments.length), [])];
    const shown = comments.filter((c) => sees(c.acl) && (!c.reply_to || sees(comments.find((f) => f.id === c.reply_to)!.acl)));
    changed += comments.length - shown.length;
    return [
      page,
      shown.map((c) => {
        const hidden = !c.deleted && (c.names ?? []).some((n) => !sees(n.acl) || !sees(aclOf.get(n.id)!));
        if (hidden) changed++;
        return { ...c, ...(hidden ? { text: unseen(r) } : {}), ...(c.resolved ? { resolved: c.resolved.filter((x) => sees(x.acl)) } : {}) };
      }),
    ];
  });
  return { files: Object.fromEntries(out), changed };
}

describe.each([1, 2, 3])("whatever is written, seed %i", (seed) => {
  it("the answer is the same without what they can't see, holds only what the page shows them, and unasked taints nothing", { timeout: 60_000 }, async () => {
    const r = rng(seed);
    const seen = { items: 0, changed: 0, short: 0, waiting: 0, named: 0, replied: 0, team: 0 };
    for (let run = 0; run < 60; run++) {
      const files = randomFiles(r);
      for (const who of PEOPLE) {
        // Often enough for a few pages of them, and not all.
        const work = pick(r, [6_000, 15_000, 40_000, 512 * 1024]);
        const ask = async () => {
          const [unasked, asked] = [as(who, work), as(who, work)];
          const answers = [await unasked.uiForYou(), await asked.uiForYou({ all: true }), await as(who, work).uiOverview(), await as(who, work).uiOverview({ comments_all: true })] as const;
          expect(taintOf(unasked)).toEqual([]);
          return { answers, taint: taintOf(asked) };
        };
        put(files);
        const mine = await ask();
        const [quiet, all] = mine.answers;
        const at = `run ${run}, ${who.login}, ${work}`;

        // Only what the page shows them, by its own mark.
        for (const p of all.pages) {
          const { threads } = await as(who).uiComments({ id: p.id, all: true });
          const there = new Map(threads.flatMap((t) => [t, ...t.replies].map((c) => [c.id, { c, t }] as const)));
          for (const i of p.items) {
            const { c, t } = there.get(i.id)!;
            expect([c.mark, c.by, c.mine, c.deleted, i.resolved ?? false], at).toEqual([i.mark, i.by, false, undefined, !t.open]);
            seen[i.why]++;
          }
        }
        // What's asked for is what's unasked, and the rest.
        const [some, every] = [quiet, all].map((a) => a.pages.flatMap((p) => p.items.map((i) => i.mark))) as [string[], string[]];
        expect(all.others, at).toEqual([]);
        expect(every.filter((m) => !some.includes(m)).sort(), at).toEqual(quiet.others);
        expect(some.filter((m) => !every.includes(m)), at).toEqual([]);
        for (const p of quiet.pages) expect(aclOf.get(p.id), at).toBe("internal");
        // It taints with each page listed.
        for (const p of all.pages) if (aclOf.get(p.id) !== "internal") expect(mine.taint, at).toContain(aclOf.get(p.id));

        const other = otherwise(r, files, who);
        put(other.files);
        expect(await ask(), at).toEqual(mine);
        seen.changed += other.changed;
        seen.items += every.length;
        seen.waiting += quiet.others.length;
        if ("short" in all) seen.short++;
      }
    }
    // Or it proves nothing.
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(what === "short" ? 20 : 60);
  });
});

describe.each([1, 2, 3])("an agent's read, whatever is written, seed %i", (seed) => {
  it("is the same without what they can't see, and taints with its page alone; and says as many problems are open as the page shows, unasked, to someone on no other team", { timeout: 60_000 }, async () => {
    const r = rng(seed);
    const seen = { told: 0, untold: 0, changed: 0, compared: 0 };
    for (let run = 0; run < 40; run++) {
      const files = randomFiles(r);
      for (const who of PEOPLE) {
        const read = async () => {
          const out: { id: string; problem_reported?: { count: number; since: string } }[] = [];
          for (const p of PAGES.filter((p) => canSee(p, who))) {
            const agent = as(who);
            out.push(await agent.read({ id: p.id }));
            expect(taintOf(agent)).toEqual(p.acl === "internal" ? [] : [p.acl]);
          }
          return out;
        };
        put(files);
        const mine = await read();
        for (const { id, problem_reported } of mine) {
          problem_reported ? seen.told++ : seen.untold++;
          if (![...who.teams].every((t) => t === "platform" || t === aclOf.get(id))) continue;
          const open = (await as(who).uiComments({ id })).threads.filter((t) => t.open && t.problem);
          expect(problem_reported, `run ${run}, ${who.login}, ${id}`).toEqual(open.length ? { count: open.length, since: open.map((t) => t.at.slice(0, 10)).sort()[0] } : undefined);
          seen.compared += open.length;
        }
        const other = otherwise(r, files, who);
        put(other.files);
        expect(await read(), `run ${run}, ${who.login}`).toEqual(mine);
        seen.changed += other.changed;
      }
    }
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(60);
  });
});

it("a text they aren't shown takes the same of the budget whatever it says, and as much as any does", async () => {
  // Newest first: one hidden from bob, then one that names him. With room for one more after the first, or not.
  const answer = async (text: string, work: number) => {
    put({ plan: [said(1, BOB, "x", 1), said(2, SAM, text, 0.5, { ...under(1), names: [{ id: "keys", acl: "security" }] })], guide: [said(3, SAM, "@bob", 2)] });
    const { pages, short } = { short: false, ...(await as(BOB, work).uiForYou()) };
    return [pages.map((p) => p.id), short];
  };
  const spent = 500 + COMMENT_MAX;
  for (const text of ["[it](keys.md)", `[it](keys.md) ${"x".repeat(COMMENT_MAX - 20)}`, `[it](keys.md) ${"x".repeat(9000)}`]) {
    expect(await answer(text, spent + 499)).toEqual([["plan"], true]);
    expect(await answer(text, spent + 500)).toEqual([["plan", "guide"], false]);
  }
});
