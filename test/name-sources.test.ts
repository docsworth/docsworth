import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubClient } from "../src/core/github.js";
import { type NamedSource, nameSources, SOURCE_REASONS, shownSources } from "../src/core/sources.js";
import { FakeSourceRepos } from "./fake-source-repos.js";
import { NOW } from "./helpers.js";

// The commit a file is named by (`nameSources`): the default branch as it stood on the page's
// verified day, so what changed since is reported from the moment the file is named.

// GitHub's record of a branch goes back a year from the real day: this one's.
beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

const opts = { knowledgeRepo: "acme/knowledge" };
function fixture() {
  const fake = new FakeSourceRepos();
  fake.add("acme/knowledge", { id: 1 });
  fake.commit("acme/knowledge", { "knowledge/secret.md": "S" });
  fake.add("acme/infra", { id: 2 });
  const gh = new GitHubClient("t", { fetch: fake.fetch, sleep: async () => {} });
  const name = (files: { repo: string; path: string }[], asOf: string | null, more = {}) => nameSources(files, gh, { ...opts, ...more }, asOf);
  const one = async (path: string, asOf: string | null, repo = "acme/infra") => (await name([{ repo, path }], asOf))[0]!;
  return { fake, gh, name, one };
}
const A = "a.sh";

describe("nameSources: which commit", () => {
  it("takes the default branch's newest commit up to the end of the day, and says the file changed since", async () => {
    const { fake, one } = fixture();
    fake.commit("acme/infra", { [A]: "1" }, undefined, { at: "2026-10-01T09:00:00Z" });
    const then = fake.commit("acme/infra", { [A]: "2" }, undefined, { at: "2026-10-14T23:59:59Z" });
    const head = fake.commit("acme/infra", { [A]: "3" }, undefined, { at: "2026-10-15T00:00:00Z" });
    expect(await one(A, "2026-10-14")).toEqual({ repo: "acme/infra", path: A, commit: then, stood: true, change: { state: "changed", compare_url: `https://github.com/acme/infra/compare/${then}..${head}` } });
    // The day after, the newest is the version named: nothing changed since.
    expect(await one(A, "2026-10-15")).toEqual({ repo: "acme/infra", path: A, commit: head, stood: true, change: { state: "unchanged" } });
  });

  it("goes by when the branch moved, not by its commits' dates: one made earlier on another branch, or by a wrong clock", async () => {
    const { fake, one } = fixture();
    const main = fake.commit("acme/infra", { [A]: "old" }, undefined, { at: "2026-10-01T09:00:00Z" });
    // Made on a branch that week, and merged a month later.
    const side = fake.commit("acme/infra", { [A]: "new" }, "feature", { at: "2026-10-13T09:00:00Z" });
    fake.move("acme/infra", side, undefined, "2026-11-01T09:00:00Z");
    expect(await one(A, "2026-10-14")).toMatchObject({ commit: main, stood: true, change: { state: "changed" } });
    // A dozen in a row from a machine that thinks it's 2015, then one that thinks it's 2030.
    for (let n = 0; n < 12; n++) fake.commit("acme/infra", { [A]: `${n}` }, undefined, { at: "2026-11-01T10:00:00Z", dated: "2015-01-01T00:00:00Z" });
    fake.commit("acme/infra", { [A]: "late" }, undefined, { at: "2026-11-01T11:00:00Z", dated: "2030-01-01T00:00:00Z" });
    expect(await one(A, "2026-10-14")).toMatchObject({ commit: main, stood: true });
  });

  it("takes what was pushed over since, while GitHub has it, and says it couldn't once it's gone", async () => {
    const { fake, one } = fixture();
    const then = fake.commit("acme/infra", { [A]: "1" }, undefined, { at: "2026-10-01T09:00:00Z" });
    const head = fake.commit("acme/infra", { [A]: "2" }, undefined, { at: "2026-10-20T09:00:00Z" });
    expect(await one(A, "2026-10-14")).toMatchObject({ commit: then, stood: true });
    fake.drop("acme/infra", then);
    expect(await one(A, "2026-10-14")).toMatchObject({ commit: head, stood: false });
  });

  it("reads as many pages of moves as the day is back, and gives up past 2,000", async () => {
    const { fake, one } = fixture();
    const first = fake.commit("acme/infra", { [A]: "0" }, undefined, { at: "2026-10-01T09:00:00Z" });
    const push = (n: number) => {
      for (let i = 0; i < n; i++) fake.commit("acme/infra", { [A]: "1" }, undefined, { at: "2026-10-20T09:00:00Z" });
    };
    const pages = () => fake.requests.splice(0).filter((r) => r.includes("/activity?")).length;
    for (const [more, asked] of [[99, 1], [1, 2], [150, 3], [1749, 20]] as const) {
      push(more);
      fake.requests.length = 0;
      expect(await one(A, "2026-10-14")).toMatchObject({ commit: first, stood: true });
      expect(pages()).toBe(asked);
    }
    push(1);
    expect(await one(A, "2026-10-14")).toMatchObject({ stood: false });
    expect(pages()).toBe(20);
  });

  it("takes the newest, and says it isn't that day's, where GitHub doesn't say where the branch stood", async () => {
    const { fake, one } = fixture();
    const head = fake.commit("acme/infra", { [A]: "1" }, undefined, { at: "2026-10-20T09:00:00Z" });
    const newest = { commit: head, stood: false, change: { state: "unchanged" } };
    expect(await one(A, "2026-10-14")).toMatchObject(newest); // the branch was made since
    // Or made again: what it was before says nothing of that day.
    fake.move("acme/infra", "0".repeat(40), undefined, "2026-10-21T08:00:00Z");
    fake.move("acme/infra", head, undefined, "2026-10-21T08:30:00Z");
    expect(await one(A, "2026-10-21")).toMatchObject({ commit: head, stood: true });
    expect(await one(A, "2026-10-14")).toMatchObject(newest);
    // A branch that hasn't moved in a year stands where it did; past a year, its record is gone.
    fake.add("acme/still", { id: 9 });
    const still = fake.commit("acme/still", { [A]: "1" });
    expect(await one(A, "2026-10-14", "acme/still")).toMatchObject({ commit: still, stood: true });
    expect(await one(A, "2025-10-14", "acme/still")).toMatchObject({ commit: still, stood: false });
    // A GitHub that has no such record (an old Enterprise one).
    fake.commit("acme/infra", { [A]: "2" }, undefined, { at: "2026-10-21T09:00:00Z" });
    fake.fail = (_m, path) => (path.endsWith("/activity") ? { status: 404, json: { message: "Not Found" } } : null);
    expect(await one(A, "2026-10-20")).toMatchObject({ stood: false, change: { state: "unchanged" } });
  });

  it("takes the newest for a new page, for a day before the repository, and for one the file wasn't there on, or was a link", async () => {
    const { fake, one } = fixture();
    fake.commit("acme/infra", { "b.sh": "b", "c.sh": { symlink: "b.sh" } }, undefined, { at: "2026-10-01T09:00:00Z" });
    const head = fake.commit("acme/infra", { [A]: "1", "b.sh": "b2", "c.sh": "c" }, undefined, { at: "2026-10-20T09:00:00Z" });
    const newest = { commit: head, stood: false, change: { state: "unchanged" } };
    expect(await one("b.sh", null)).toMatchObject(newest);
    expect(await one("b.sh", "2026-09-30")).toMatchObject(newest);
    expect(await one(A, "2026-10-14")).toMatchObject(newest);
    expect(await one("c.sh", "2026-10-14")).toMatchObject(newest);
  });

  it("asks for a repository's history once, however many of its files are named", async () => {
    const { fake, name } = fixture();
    fake.commit("acme/infra", { [A]: "1", "b.sh": "1" }, undefined, { at: "2026-10-01T09:00:00Z" });
    fake.commit("acme/infra", { [A]: "2", "b.sh": "2" }, undefined, { at: "2026-10-20T09:00:00Z" });
    await name([{ repo: "acme/infra", path: A }], "2026-10-14");
    const alone = fake.requests.length;
    fake.requests.length = 0;
    await name([{ repo: "acme/infra", path: A }, { repo: "Acme/Infra", path: "b.sh" }], "2026-10-14");
    expect(fake.requests.length).toBe(alone);
  });
});

describe("nameSources: what can't be named", () => {
  it("answers alike for a repository that isn't there and one the token can't read", async () => {
    const { fake, one } = fixture();
    fake.add("acme/private", { id: 3 });
    fake.commit("acme/private", { [A]: "1" });
    fake.fail = (_m, path) => (path.startsWith("/repos/acme/private") ? { status: 404, json: { message: "Not Found" } } : null);
    const { why: hidden } = (await one(A, null, "acme/private")) as { why: string };
    const { why: missing } = (await one(A, null, "acme/nowhere")) as { why: string };
    expect(hidden).toBe(SOURCE_REASONS.repo);
    expect(missing).toBe(hidden);
  });

  it("asks what the person can read before anything is read with the server's token", async () => {
    const { fake, name } = fixture();
    fake.commit("acme/infra", { [A]: "1" });
    const canRead = async (repo: string) => (repo === "acme/infra" ? "you can't read it" : true);
    expect(await name([{ repo: "acme/infra", path: A }], null, { canRead })).toEqual([{ repo: "acme/infra", path: A, why: "you can't read it" }]);
    expect(fake.requests).toEqual([]);
  });

  it("refuses the knowledge repository's pages by name and by id, before GitHub is asked for the file", async () => {
    const { fake, one } = fixture();
    fake.rename("acme/wiki", "acme/knowledge");
    for (const repo of ["Acme/Knowledge", "acme/wiki"]) expect(await one("knowledge/secret.md", null, repo)).toMatchObject({ why: SOURCE_REASONS.knowledge });
    expect(fake.requests.filter((r) => /\/git\//.test(r))).toEqual([]);
  });

  it("refuses a file that isn't there now, and one that isn't a regular file", async () => {
    const { fake, one } = fixture();
    fake.commit("acme/infra", { [A]: "1" }, undefined, { at: "2026-10-01T09:00:00Z" });
    fake.commit("acme/infra", { "b.sh": { symlink: "x" }, d: { gitlink: "c".repeat(40) } }, undefined, { at: "2026-10-20T09:00:00Z" });
    expect(await one(A, "2026-10-14")).toMatchObject({ why: SOURCE_REASONS.notThere });
    expect(await one("b.sh", null)).toMatchObject({ why: SOURCE_REASONS.notFileThere });
    expect(await one("d", null)).toMatchObject({ why: SOURCE_REASONS.notFileThere });
  });

  it("names nothing while GitHub isn't answering where the branch stood: that's no answer, unlike having none", async () => {
    const { fake, one } = fixture();
    fake.commit("acme/infra", { [A]: "1" }, undefined, { at: "2026-10-01T09:00:00Z" });
    fake.commit("acme/infra", { [A]: "2" }, undefined, { at: "2026-10-20T09:00:00Z" });
    fake.fail = (_m, path) => (path.endsWith("/activity") ? { status: 502, json: {} } : null);
    expect(await one(A, "2026-10-14")).toMatchObject({ why: SOURCE_REASONS.noAnswer });
  });

  it("shares one budget of requests across the files, and says when it's spent", async () => {
    const { fake, name } = fixture();
    fake.commit("acme/infra", { [A]: "1", "b/c.sh": "1" });
    const out = await name([{ repo: "acme/infra", path: A }, { repo: "acme/infra", path: "b/c.sh" }], null, { budget: 5 });
    expect((out[0] as NamedSource).commit).toMatch(/^[0-9a-f]{40}$/);
    expect(out[1]).toMatchObject({ why: SOURCE_REASONS.budget(5) });
  });
});

describe("shownSources: which files the caller may be told a page names", () => {
  it("is those whose repository is confirmed, and none of the knowledge one's while where its pages are isn't given", async () => {
    const { fake, gh } = fixture();
    fake.rename("acme/wiki", "acme/knowledge");
    fake.commit("acme/infra", { [A]: "1" });
    const files = ["acme/infra", "acme/nowhere", "acme/wiki"].map((repo) => ({ repo, path: A }));
    expect(await shownSources(files, gh, opts)).toEqual([true, false, false]);
    expect(await shownSources(files, gh, {})).toEqual([false, false, false]);
  });
});
