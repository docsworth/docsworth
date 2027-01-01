import { describe, expect, it } from "vitest";
import { GitHubClient } from "../src/core/github.js";
import { changedIn, changedLately, checkSources, SourceCache, sourceWait } from "../src/core/sources.js";
import { sinceWhen, waiting, waitingText } from "../src/core/waiting.js";
import type { Page } from "../src/core/repo.js";
import { rng } from "./acl-oracle.js";
import { FakeSourceRepos } from "./fake-source-repos.js";
import { makeRepo, page as pageText } from "./helpers.js";

// How long a flag has waited: since when, by GitHub's own record of a branch, and never by a commit's date.

/** Now, for GitHub's record keeps a year of its own clock. */
const NOW = new Date();
const day = (ago: number) => new Date(NOW.getTime() - ago * 86_400_000).toISOString().slice(0, 10);
const at = (ago: number) => `${day(ago)}T12:00:00Z`;
const page = (over: Partial<Page> = {}) => ({ id: "p", path: "docs/p.md", title: "P", owner_team: "platform", status: "canonical", last_verified: day(300), ...over }) as Page;

/** A repository whose `run.sh` says `first`, pinned there, then what each push said. `said`: [days ago, text, more of the push]. */
function pushed(said: [ago: number, text: string | null, how?: { dated?: string; beside?: boolean }][], { first = "1", from = 350 } = {}) {
  const fake = new FakeSourceRepos();
  fake.add("acme/infra", { id: 1 });
  const push = (ago: number, text: string | null, how: { dated?: string; from?: string[] } = {}, branch?: string) => fake.commit("acme/infra", { "other.md": String(ago), ...(text === null ? {} : { "ops/run.sh": text }) }, branch, { at: at(ago), ...how });
  const pin = push(from, first);
  for (const [ago, text, how] of said) push(ago, text, how);
  return { fake, pin, push };
}
async function report(fake: FakeSourceRepos, commit: string, path = "ops/run.sh", budget?: number) {
  const gh = new GitHubClient("t", { fetch: fake.fetch, sleep: async () => {} });
  const [r] = await checkSources([page({ sources: [{ repo: "acme/infra", path, commit }] })], gh, { when: true, ...(budget ? { budget } : {}) });
  return r!;
}
const changedOn = async (...args: Parameters<typeof report>) => (await report(...args)).sources[0]!.changed_on;

describe("the day a source changed", () => {
  it("is when the change that still stands came onto the branch: by GitHub's clock, not the commit's", async () => {
    const { fake, pin } = pushed([[60, "2", { dated: "2020-01-01T00:00:00Z" }], [40, "2"], [20, "2"]]);
    expect(await changedOn(fake, pin)).toEqual({ day: day(60) });
  });

  it("isn't an earlier change that was undone: change, back, and changed again", async () => {
    const { fake, pin } = pushed([[90, "2"], [70, "1"], [50, "3"], [30, "4"]]);
    expect(await changedOn(fake, pin)).toEqual({ day: day(50) });
  });

  it("is when a branch was merged, not when its commits were made", async () => {
    const { fake, pin, push } = pushed([[100, "1"]]);
    const work = push(90, "2", { from: [pin] }, "work");
    const next = push(80, "1");
    fake.commit("acme/infra", { "other.md": "80", "ops/run.sh": "2" }, undefined, { at: at(25), from: [next, work] });
    for (const ago of [20, 10, 5]) push(ago, "2");
    expect(await changedOn(fake, pin)).toEqual({ day: day(25) });
  });

  it("is when the first side came, where a merge joins two that both changed it: whatever their commits' dates", async () => {
    for (const written of [90, 50]) {
      const fake = new FakeSourceRepos();
      fake.add("acme/infra", { id: 1 });
      const pin = fake.commit("acme/infra", { "ops/a": "1", "ops/b": "1" }, undefined, { at: at(100) });
      const main = fake.commit("acme/infra", { "ops/a": "1", "ops/b": "2" }, undefined, { at: at(60) });
      const work = fake.commit("acme/infra", { "ops/a": "2", "ops/b": "1" }, "work", { at: at(written), from: [pin] });
      fake.commit("acme/infra", { "ops/a": "2", "ops/b": "2" }, undefined, { at: at(10), from: [main, work] });
      expect(await changedOn(fake, pin, "ops"), `${written}`).toEqual({ day: day(60) });
      // The file that only one of them changed.
      expect(await changedOn(fake, pin, "ops/a"), `${written}`).toEqual({ day: day(10) });
      expect(await changedOn(fake, pin, "ops/b"), `${written}`).toEqual({ day: day(60) });
    }
  });

  it("is when it came again, where a forced push had taken it off the branch: with a commit made on it, or merged", async () => {
    for (const how of ["on it", "merged"]) {
      const { fake, pin, push } = pushed([]);
      const change = push(60, "2");
      fake.move("acme/infra", pin, undefined, at(50));
      const own = push(40, "1");
      const back = fake.commit("acme/infra", { "other.md": "new", "ops/run.sh": "2" }, "work", { at: at(30), from: [change] });
      if (how === "merged") fake.commit("acme/infra", { "other.md": "new", "ops/run.sh": "2" }, undefined, { at: at(20), from: [own, back] });
      else fake.move("acme/infra", back, undefined, at(20));
      push(10, "2");
      expect(await changedOn(fake, pin), how).toEqual({ day: day(20) });
    }
    // Moved back to a commit that has it, and had it all along.
    const { fake, pin, push } = pushed([]);
    const change = push(60, "2");
    push(40, "2");
    fake.move("acme/infra", change, undefined, at(20));
    expect(await changedOn(fake, pin)).toEqual({ day: day(60) });
  });

  it("is of the branch as it was looked at, though the record has moved on, or hasn't come to it yet", async () => {
    const { fake, pin } = pushed([[60, "2"], [40, "2"]]);
    const cache = new SourceCache();
    const look = async () => (await checkSources([page({ sources: [{ repo: "acme/infra", path: "ops/run.sh", commit: pin }] })], new GitHubClient("t", { fetch: fake.fetch }), { when: true, cache }))[0]!.sources[0]!;
    // Pushed between the two reads: the record is newer than the head.
    let once = true;
    fake.fail = (_, path) => {
      if (once && path.endsWith("/activity")) (once = false), fake.commit("acme/infra", { "ops/run.sh": "3" }, undefined, { at: at(0) });
      return null;
    };
    expect((await look()).changed_on).toEqual({ day: day(60) });
    // A record that hasn't the head: nothing is said of when, whatever it says of the moves before.
    const behind = pushed([[100, "1"], [60, "2"]]);
    const list = behind.fake.fetch;
    const lag = async (url: string, init?: RequestInit) => {
      const res = await list(url, init);
      return url.includes("/activity") ? new Response(JSON.stringify(((await res.json()) as unknown[]).slice(1)), { status: 200 }) : res;
    };
    const [r] = await checkSources([page({ sources: [{ repo: "acme/infra", path: "ops/run.sh", commit: behind.pin }] })], new GitHubClient("t", { fetch: lag }), { when: true });
    expect(r!.sources[0]).toMatchObject({ outcome: { state: "changed" }, changed_on: null });
  });

  it("is told of a file that's gone, and of a folder", async () => {
    expect(await changedOn(...(({ fake, pin }) => [fake, pin] as const)(pushed([[60, null], [30, null]])))).toEqual({ day: day(60) });
    const { fake, pin } = pushed([[60, "2"], [30, "3"]]);
    expect(await changedOn(fake, pin, "ops")).toEqual({ day: day(60) });
    // A link with the same text in it isn't the file.
    const linked = pushed([], { first: "other.sh" });
    linked.fake.commit("acme/infra", { "ops/run.sh": { symlink: "other.sh" } }, undefined, { at: at(60) });
    linked.push(30, "2");
    expect(await changedOn(linked.fake, linked.pin)).toEqual({ day: day(60) });
  });

  it("is found among hundreds of moves, in few requests", async () => {
    const { fake, pin, push } = pushed([]);
    const work = push(210, "2", { from: [pin] }, "work");
    for (let i = 0; i < 230; i++) push(200, "1");
    fake.commit("acme/infra", { "other.md": "x", "ops/run.sh": "2" }, undefined, { at: at(33), from: [push(34, "1"), work] });
    for (let i = 0; i < 230; i++) push(i < 200 ? 10 : 5, "2");
    fake.requests.length = 0;
    expect(await changedOn(fake, pin)).toEqual({ day: day(33) });
    expect(fake.requests.length).toBeLessThan(20);
  });

  it("is some day before the record began, where it was there by then", async () => {
    const { fake, pin } = pushed([[400, "2"], [200, "2"], [100, "2"]], { from: 500 });
    expect(await changedOn(fake, pin)).toEqual({ day: day(200), before: true });
    // Within it, it's found however often the file has changed since.
    const busy = pushed(Array.from({ length: 110 }, (_, i) => [120 - i, `v${i}`] as [number, string]));
    expect(await changedOn(busy.fake, busy.pin)).toEqual({ day: day(120) });
  });

  it("is the day the branch stood at the page's own commit, where the file was changed again before that day ended, however old the branch is", async () => {
    for (const from of [200, 500]) {
      const { fake, push } = pushed([[80, "0"]], { first: "0", from });
      const morning = push(50, "1");
      push(50, "2");
      push(20, "3");
      expect(await changedOn(fake, morning), `${from}`).toEqual({ day: day(50) });
      // And the last such day, where it was put back to it.
      fake.move("acme/infra", morning, undefined, at(10));
      push(10, "5");
      expect(await changedOn(fake, morning), `${from}`).toEqual({ day: day(10) });
      // A commit the branch never stood at: one of a pull request's, before it was squashed.
      const beside = push(40, "4", { from: [morning] }, "work");
      expect(await changedOn(fake, beside), `${from}`).toBeNull();
    }
  });

  it("isn't guessed at: GitHub gives no record, or no answer, or the branch never had the file as the page names it", async () => {
    const { fake, pin, push } = pushed([[60, "2"]]);
    const elsewhere = push(70, "9", {}, "work");
    expect(await changedOn(fake, elsewhere)).toBeNull();
    for (const gone of ["/activity", "/graphql"]) {
      fake.fail = (_, path) => (path.endsWith(gone) ? { status: 403, json: { message: "no" } } : null);
      const r = await report(fake, pin);
      expect(r.sources[0], gone).toMatchObject({ outcome: { state: "changed" }, changed_on: null });
    }
    // Nor with a commit gone that the branch once stood at, which might have had it.
    const lost = pushed([[90, "3"], [60, "2"]]);
    const middle = lost.push(70, "4");
    lost.push(50, "2");
    lost.fake.drop("acme/infra", middle);
    expect(await changedOn(lost.fake, lost.pin)).toBeNull();
    fake.fail = null;
    // The requests are spent on what changed first.
    fake.requests.length = 0;
    await checkSources([page({ sources: [{ repo: "acme/infra", path: "ops/run.sh", commit: pin }] })], new GitHubClient("t", { fetch: fake.fetch, sleep: async () => {} }));
    expect((await report(fake, pin, "ops/run.sh", fake.requests.length)).sources[0]).toMatchObject({ outcome: { state: "changed" }, changed_on: null });
  });

  it("is what looking at the file as every day ended would give: random histories, with merges, forced pushes and dates that lie", async () => {
    const seen = { day: 0, none: 0, merged: 0, forced: 0, midday: 0, before: 0 };
    for (let seed = 1; seed <= 700; seed++) {
      const r = rng(seed);
      const pick = (n: number) => Math.floor(r() * n);
      const fake = new FakeSourceRepos();
      fake.add("acme/infra", { id: 1 });
      const [texts, stood] = [new Map<string, string>(), [] as { commit: string; ago: number }[]];
      // Some began before GitHub's record does.
      let [ago, count, main, work] = [seed % 2 ? 300 : 420, 0, "", null as string | null];
      const parents = new Map<string, string[]>();
      let [merged, forced] = [false, false];
      const commit = (text: string, branch: string | undefined, from: string[]) => {
        const sha = fake.commit("acme/infra", { "ops/run.sh": text, "other.md": `${count++}` }, branch, { at: at(ago), dated: at(pick(300)), from });
        texts.set(sha, text);
        parents.set(sha, from);
        return sha;
      };
      const on = (sha: string) => void stood.push({ commit: (main = sha), ago });
      on(commit("0", undefined, []));
      for (let i = 0; i < 4 + pick(14); i++) {
        ago -= pick(ago > 365 ? 25 : 10);
        if (Math.abs(ago - 365) < 2) ago = 363; // on the day the record begins, the hour would decide
        // As it was, or one of three others: so a change is often undone, and made again. Or one it never was before.
        const text = (sha: string) => (r() < 0.4 ? texts.get(sha)! : r() < 0.3 ? `own ${count}` : `${pick(3)}`);
        const what = r();
        if (what < 0.5) on(commit(text(main), undefined, [main]));
        else if (what < 0.7) work = commit(text(work ?? main), "work", [work ?? main]);
        else if (what < 0.9 && work) {
          // What a merge leaves is one side's, or neither's.
          on(commit(r() < 0.8 ? texts.get(pick(2) ? work : main)! : `${pick(3)}`, undefined, [main, work]));
          [work, merged] = [r() < 0.5 ? null : work, true];
        } else if (stood.length > 1) {
          const back = stood[pick(stood.length)]!.commit;
          if (back === main) continue;
          fake.move("acme/infra", back, undefined, at(ago));
          on(back);
          forced = true;
        }
      }
      // Nearly always a commit the branch stood at, as Docsworth writes; by hand it can be any.
      const pin = r() < 0.85 ? stood[pick(stood.length)]!.commit : [...texts.keys()][pick(texts.size)]!;
      const is = (sha: string) => texts.get(sha) === texts.get(pin);
      if (is(main)) continue;
      // What it stood at as each day ended. The newest day that ended with the file otherwise, where the one before it ended with it so.
      const ended = stood.filter((m, i) => stood[i + 1]?.ago !== m.ago);
      const by = ended.findLastIndex((m, i) => i > 0 && m.ago < 365 && is(ended[i - 1]!.commit) && !is(m.commit));
      const recorded = stood.filter((m) => m.ago < 365);
      const midday = recorded.findLast((m) => m.commit === pin);
      const old = stood.findLast((m) => m.ago >= 365);
      const had = new Set(old ? [old.commit] : []);
      for (const c of had) for (const p of parents.get(c)!) had.add(p);
      const right = by >= 0 ? { day: day(ended[by]!.ago) } : midday ? { day: day(midday.ago) } : had.has(pin) && recorded.length ? { day: day(recorded[0]!.ago), before: true } : null;
      expect(await changedOn(fake, pin), `seed ${seed}`).toEqual(right);
      right ? seen.day++ : seen.none++;
      if (by < 0 && midday) seen.midday++;
      if (right && "before" in right) seen.before++;
      if (right && merged) seen.merged++;
      if (right && forced) seen.forced++;
    }
    expect(seen.day).toBeGreaterThan(150);
    expect(Math.min(seen.merged, seen.forced), JSON.stringify(seen)).toBeGreaterThan(50);
    expect(Math.min(seen.midday, seen.before, seen.none), JSON.stringify(seen)).toBeGreaterThan(5);
  });

  it("isn't asked for unless it's wanted, or where nothing changed", async () => {
    const { fake, pin } = pushed([[60, "2"]]);
    const gh = new GitHubClient("t", { fetch: fake.fetch, sleep: async () => {} });
    const [r] = await checkSources([page({ sources: [{ repo: "acme/infra", path: "ops/run.sh", commit: pin }] })], gh);
    expect(r!.sources[0]).not.toHaveProperty("changed_on");
    expect((await report(fake, fake.commit("acme/infra", { "ops/run.sh": "2" }))).sources[0]).not.toHaveProperty("changed_on");
    expect(fake.requests.filter((q) => q.includes("/activity"))).toEqual([]);
  });
});

describe("GitHubClient.entriesAt", () => {
  const [A, B, C] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
  const answering = (json: unknown, baseUrl?: string) => {
    const asked: { url: string; init: RequestInit }[] = [];
    const gh = new GitHubClient("t", { baseUrl, sleep: async () => {}, fetch: async (url, init) => (asked.push({ url, init: init! }), new Response(JSON.stringify(json))) });
    return { gh, asked };
  };
  const missing = (c: string) => ({ type: "NOT_FOUND", path: ["repository", c, "file"], message: "Could not resolve file for path 'x'." });

  it("asks once for them all, by a query that only reads, and tells a file that isn't there from a commit that isn't", async () => {
    const { gh, asked } = answering({ data: { repository: { c0: { file: { oid: "1", mode: 33188, type: "blob" } }, c1: { file: null }, c2: null } }, errors: [missing("c1")] });
    expect(await gh.entriesAt("acme/infra", [A, B, C], "ops/\"run.sh")).toEqual([{ sha: "1", mode: "100644", type: "blob" }, null, undefined]);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe("https://api.github.com/graphql");
    const { query, variables } = JSON.parse(String(asked[0]!.init.body)) as { query: string; variables: unknown };
    expect(query).toMatch(/^query\(/);
    expect(query).not.toContain("run.sh"); // what a page says is a value, never part of the query
    expect(variables).toEqual({ owner: "acme", name: "infra", path: "ops/\"run.sh" });
    await expect(gh.entriesAt("acme/infra", ['x"){viewer{login}}'], "a")).rejects.toThrow("full commit ids");
  });

  it("asks a GitHub Enterprise Server beside its REST API", async () => {
    const { gh, asked } = answering({ data: { repository: { c0: { file: null } } }, errors: [missing("c0")] }, "https://ghe.example.com/api/v3");
    await gh.entriesAt("acme/infra", [A], "x");
    expect(new URL(asked[0]!.url).href).toBe("https://ghe.example.com/api/graphql");
  });

  it("takes any other error for no answer, though some of it came: a file it may not show isn't one that isn't there", async () => {
    const some = { data: { repository: { c0: { file: null } } } };
    for (const errors of [[{ type: "FORBIDDEN", path: ["repository", "c0", "file"], message: "no" }], [missing("c0"), { message: "Something went wrong" }], [{ type: "NOT_FOUND", path: ["repository"], message: "no" }]])
      await expect(answering({ ...some, errors }).gh.entriesAt("acme/infra", [A], "x"), JSON.stringify(errors)).rejects.toMatchObject({ status: 404 });
    await expect(answering({ data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }).gh.entriesAt("acme/infra", [A], "x")).rejects.toMatchObject({ status: 429, rateLimited: true });
  });
});

describe("how long a page has waited", () => {
  it("is since the first of its sources changed, or since it was verified, where that's later", async () => {
    const fake = pushed([[60, "2"]]);
    fake.fake.add("acme/web", { id: 2 });
    const pin = fake.fake.commit("acme/web", { "a.md": "1" }, undefined, { at: at(300) });
    fake.fake.commit("acme/web", { "a.md": "2" }, undefined, { at: at(20) });
    const p = page({ sources: [{ repo: "acme/web", path: "a.md", commit: pin }, { repo: "acme/infra", path: "ops/run.sh", commit: fake.pin }] });
    const [r] = await checkSources([p], new GitHubClient("t", { fetch: fake.fake.fetch, sleep: async () => {} }), { when: true });
    expect(sourceWait(r!, p, NOW)).toEqual({ since: day(60), days: 60 });
    expect(sourceWait(r!, page({ last_verified: day(40) }), NOW)).toEqual({ since: day(40), days: 40 });
    expect(sourceWait(r!, page({ last_verified: day(40), status: "draft" }), NOW)).toEqual({ since: day(60), days: 60 });
    r!.sources[1]!.changed_on = null;
    // One of them has no day: the page has waited that long at least.
    expect(sourceWait(r!, p, NOW)).toEqual({ since: day(20), days: 20, before: true });
    r!.sources[1]!.changed_on = { day: day(10), before: true };
    expect(sourceWait(r!, p, NOW)).toEqual({ since: day(20), days: 20, before: true });
    // A draft's date is no verification.
    expect(sourceWait(r!, page({ last_verified: day(20), status: "draft" }), NOW)).toEqual({ since: day(20), days: 20, before: true });
    // But no longer than since it was verified.
    expect(sourceWait(r!, page({ last_verified: day(15) }), NOW)).toEqual({ since: day(15), days: 15 });
    r!.sources[1]!.changed_on = null;
    r!.sources[0]!.changed_on = null;
    expect(sourceWait(r!, p, NOW)).toBeNull();
    for (const s of r!.sources) delete s.changed_on;
    expect(sourceWait(r!, p, NOW)).toBeUndefined();
  });

  it("is said in days, and that it isn't known where it isn't", () => {
    const now = new Date("2026-11-02T01:00:00Z");
    const w = (d: string, before?: true) => waiting({ day: d, ...(before ? { before } : {}) }, page({ last_verified: "2026-01-01" }), now);
    expect([waitingText(w("2026-11-01")), waitingText(w("2026-09-05")), waitingText(w("2026-09-05", true)), waitingText(null)]).toEqual(["waiting 1 day, since 2026-11-01", "waiting 58 days, since 2026-09-05", "waiting 58 days or more, since 2026-09-05 or earlier", "since when, GitHub doesn't say"]);
    expect([sinceWhen(w("2026-11-01")), sinceWhen(w("2026-09-05", true)), sinceWhen(null)]).toEqual(["1 day ago, on 2026-11-01", "58 days ago or more, on 2026-09-05 or earlier", "GitHub doesn't say since when"]);
    expect([waitingText(w("2026-11-02")), sinceWhen(w("2026-11-02"))]).toEqual(["since today, 2026-11-02", "today, 2026-11-02"]);
    // An old change can be known only to have come by today: that's not to say it did.
    expect([waitingText(w("2026-11-02", true)), sinceWhen(w("2026-11-02", true))]).toEqual(["since 2026-11-02 or earlier", "2026-11-02 or earlier"]);
    // A verification ends the doubt too; and for a day gone by, nothing has waited less than none.
    expect(waiting({ day: "2026-09-05", before: true }, page({ last_verified: "2026-10-01" }), now)).toEqual({ since: "2026-10-01", days: 32 });
    expect(w("2026-12-01")).toEqual({ since: "2026-11-02", days: 0 });
  });
});

describe("which pages the default branch changed in some days", () => {
  it("goes by what it had then, by GitHub's record: changed, moved and new ones, and not one changed and put back", async () => {
    const fake = new FakeSourceRepos();
    fake.add("acme/knowledge", { id: 9 });
    const files = { "docs/a.md": "a", "docs/b.md": "b", "docs/c.md": "c", "docs/d.md": "d" };
    fake.commit("acme/knowledge", files, undefined, { at: at(200) });
    fake.commit("acme/knowledge", { ...files, "docs/b.md": "b2" }, undefined, { at: at(31) });
    fake.commit("acme/knowledge", { ...files, "docs/b.md": "b2", "docs/a.md": "typo" }, undefined, { at: at(29), dated: "2020-01-01T00:00:00Z" });
    fake.commit("acme/knowledge", { "docs/a.md": "a", "docs/b.md": "b2", "docs/moved/c.md": "c", "docs/d.md": "d2", "docs/e.md": "e" }, undefined, { at: at(2) });
    const gh = new GitHubClient("t", { fetch: fake.fetch, sleep: async () => {} });
    const all = ["docs/a.md", "docs/b.md", "docs/moved/c.md", "docs/d.md", "docs/e.md"];
    expect(await changedIn(gh, "acme/knowledge", all, 30, NOW)).toEqual({ changed: new Set(["docs/moved/c.md", "docs/d.md", "docs/e.md"]) });
    expect(await changedIn(gh, "acme/knowledge", all, 32, NOW)).toEqual({ changed: new Set(["docs/b.md", "docs/moved/c.md", "docs/d.md", "docs/e.md"]) });
    // A push that the record hasn't come to yet: what it changed isn't in what the record says.
    const lag = new GitHubClient("t", { fetch: async (url, init) => (url.includes("/activity") ? new Response(JSON.stringify(((await (await fake.fetch(url, init)).json()) as unknown[]).slice(1))) : fake.fetch(url, init)) });
    expect(await changedIn(lag, "acme/knowledge", all, 30, NOW)).toEqual({ why: "GitHub doesn't give the default branch as it was then" });
    fake.fail = (_, path) => (path.endsWith("/activity") ? { status: 403, json: { message: "no" } } : null);
    expect(await changedIn(gh, "acme/knowledge", all, 30, NOW)).toEqual({ why: "GitHub doesn't give the default branch as it was then" });
    // With no GitHub repository, or no way to ask, nobody knows: that's never "nothing changed".
    const local = makeRepo({ "knowledge/a.md": pageText({ id: "a" }) });
    expect(await changedLately(local, ["knowledge/a.md"], 30, NOW)).toEqual({ why: "there's no GitHub repository to ask" });
    expect(await changedLately({ ...local, config: { ...local.config, github: { ...local.config.github, repo: "acme/knowledge" } } }, ["knowledge/a.md"], 30, NOW, { DOCSWORTH_NO_GH_CLI: "1" })).toEqual({ why: expect.stringContaining("GITHUB_TOKEN") });
    expect(await changedLately(local, [], 30, NOW)).toEqual({ changed: new Set() });
    local.cleanup();
    fake.fail = () => ({ status: 503, json: {} });
    expect(await changedIn(gh, "acme/knowledge", all, 30, NOW)).toEqual({ why: "GitHub didn't answer (a rate limit, a server error or the network)" });
  });
});
