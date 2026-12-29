import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { canSee, type Identity } from "../src/core/acl.js";
import { splitFrontmatter } from "../src/core/frontmatter.js";
import { GitHubClient } from "../src/core/github.js";
import { loadRepo, type Repo } from "../src/core/repo.js";
import { plainText } from "../src/core/search.js";
import { forgetPrFiles, KnowledgeService, RepoLoader } from "../src/core/service.js";
import { mayHoldTask, openTasks } from "../src/core/tasks.js";
import { FUZZ_IDENTITIES, fuzzRepo } from "./acl-fuzz-fixture.js";
import { body, leaks, type Rng, rng } from "./acl-oracle.js";
import { FakeGitHub, type RawPullFile } from "./fake-github.js";
import { fixedIdentity, NOW, page } from "./helpers.js";

// ui_tasks, ui_folder and ui_my_changes (the reader's own, and what waits for their review) over generated pages and pull requests, for five readers. Every page's text, and some titles
// and descriptions, name random pages, hidden ones too, in the ACL fuzz's forms (acl-oracle.ts), in
// and out of tasks. What a view gives must hold no page its reader can't see, be the page's own
// words, and taint as the page does; by itself it must taint nothing.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const item = (mark: string, text: string) => `- ${mark} ${text.trim().replace(/\n/g, "\n  ")}`;
/** `text` in a task, open or done, or beside one, or in something that only looks like one. */
const TASKS: ((t: string) => string)[] = [
  (t) => item("[ ]", t),
  (t) => item("[ ]", `do ${t}`),
  (t) => `${item("[ ]", "first")}\n${item("[x]", t)}\n  ${item("[ ]", "nested").trim()}`,
  (t) => `1. [ ] ${t.trim().replace(/\n/g, "\n   ")}`,
  (t) => `> ${item("[ ]", t).replace(/\n/g, "\n> ")}`,
  (t) => `<details>\n<summary>more</summary>\n\n${item("[ ]", t)}\n\n</details>`,
  (t) => `${item("[ ]", "plain")}\n\n${t}`,
  (t) => `## Steps ${t.replace(/\n+/g, " ")}\n\n${item("[ ]", "under it")}`,
  (t) => `\`\`\`\n- [ ] ${t.replace(/`/g, "")}\n\`\`\``,
  (t) => t,
];

/** The fuzz repo with every loaded page's text generated, and some titles and descriptions naming a page; with `links`, each page links to that many, and most have a description. */
function generated(seed: number, simple = false, links = 0): { repo: Repo; root: string } {
  const { repo, cleanup } = fuzzRepo();
  cleanups.push(cleanup);
  const r = rng(seed);
  const targets = repo.pages.map((p) => p.path);
  const root = repo.config.knowledge_root;
  // The plain form alone where the same repo is also read with the hidden pages gone.
  const plain = (from: string) => `[a page](${"../".repeat(from.split("/").length - 1)}${pick(r, targets.filter((t) => !/[^\w./-]/.test(t)))})`;
  const naming = (from: string) => (simple ? plain(from) : body(r, from, targets, root, 1));
  for (const p of repo.pages) {
    const file = join(repo.root, p.path);
    const { data } = splitFrontmatter(readFileSync(file, "utf8"));
    const fm = data as Record<string, unknown>;
    if (r() < 0.2) fm.title = `About ${naming(p.path).replace(/\s+/g, " ").trim().slice(0, 180)}`;
    if (r() < (links ? 0.9 : 0.4)) fm.description = r() < 0.5 ? "What it is" : naming(p.path).replace(/\s+/g, " ").trim();
    const parts = Array.from({ length: 1 + Math.floor(r() * 3) }, () => pick(r, TASKS)(r() < 0.35 ? "a plain step" : naming(p.path)));
    for (let i = 0; i < links; i++) parts.push(plain(p.path));
    writeFileSync(file, `---\n${stringify(fm)}---\n# ${fm.title}\n\n${parts.join("\n\n")}\n`);
  }
  return { repo: loadRepo(repo.root), root: repo.root };
}

/** Each repo loaded once, for all its readers, as one server's tabs share a load (and what it keeps for each audience). */
const loaders = new Map<string, RepoLoader>();
const service = (root: string, who: Identity, github: GitHubClient | null = null) => {
  let loader = loaders.get(root);
  if (!loader) {
    const made = new RepoLoader(root, { now: () => NOW });
    loaders.set(root, (loader = made));
    cleanups.push(() => (made.close(), loaders.delete(root)));
  }
  const s = new KnowledgeService(root, { ...fixedIdentity(who), github }, () => NOW, loader);
  cleanups.push(() => s.close());
  return s;
};
const taintOf = (s: KnowledgeService) => [...(s as unknown as { tainted: Set<string> }).tainted].sort();
/** The taint of opening each page, each in a tab of its own, asked once a page. */
const opened = new Map<string, Promise<string[]>>();
async function taintOfOpening(root: string, who: Identity, ids: string[]): Promise<string[]> {
  const each = ids.map((id) => {
    const key = JSON.stringify([root, [...who.teams], who.repoAccess, id]);
    if (!opened.has(key)) {
      const s = service(root, who);
      opened.set(key, s.uiPage({ id }).then(() => taintOf(s)));
    }
    return opened.get(key)!;
  });
  return [...new Set((await Promise.all(each)).flat())].sort();
}
/** A folder with nothing its reader can see. */
const notFound = (e: { code: string }) => {
  expect(e.code).toBe("not_found");
  return null;
};
// `FINDING_SEEDS=100-140` for a longer run by hand.
const [FROM, TO] = (process.env.FINDING_SEEDS ?? "1-4").split("-").map(Number) as [number, number];
const SEEDS = Array.from({ length: TO - FROM + 1 }, (_, i) => FROM + i);
const LONG = 120_000;

describe("open tasks and folders over generated pages", () => {
  it("name no page their reader can't see, and hold only the page's own words", async () => {
    let tasks = 0;
    let hiding = 0;
    for (const seed of SEEDS) {
      const { repo, root } = generated(seed);
      const byId = new Map(repo.pages.map((p) => [p.id, p]));
      for (const who of FUZZ_IDENTITIES) {
        const s = service(root, who);
        const r = await s.uiTasks({ all: true, limit: 1000 });
        for (const p of r.pages) {
          expect(canSee(byId.get(p.id)!, who)).toBe(true);
          const shown = plainText((await s.uiPage({ id: p.id })).content!);
          for (const text of [...p.tasks.map((t) => t.text), ...p.headings, p.title]) expect(leaks(text, p.path, repo, who), text).toEqual([]);
          for (const { text } of p.tasks) expect(shown, `${p.path}: ${text}`).toContain(text.replace(/…$/, ""));
          tasks += p.tasks.length;
          hiding += p.tasks.filter((t) => t.text.includes("[restricted page]")).length;
        }
        for (const path of [".", ...new Set(repo.pages.map((p) => p.path.split("/").slice(1, -1).join("/")).filter(Boolean))]) {
          const f = await s.uiFolder({ path, all: true, limit: 1000 }).catch(notFound);
          for (const p of f?.pages ?? []) {
            expect(canSee(byId.get(p.id)!, who)).toBe(true);
            for (const text of [p.title, p.description ?? ""]) expect(leaks(text, p.path, repo, who), text).toEqual([]);
          }
        }
      }
    }
    // It met what it's about: tasks, and ones that named a hidden page.
    expect(tasks).toBeGreaterThan(500);
    expect(hiding).toBeGreaterThan(30);
  }, LONG);

  it("by themselves, taint nothing; with `all`, as what they show does", async () => {
    let quiet = 0;
    let left = 0;
    let tainted = 0;
    for (const seed of SEEDS) {
      const { repo, root } = generated(seed);
      const byId = new Map(repo.pages.map((p) => [p.id, p]));
      for (const who of FUZZ_IDENTITIES) {
        const s = service(root, who);
        const own = await s.uiTasks({ limit: 1000 });
        expect(taintOf(s)).toEqual([]);
        expect(await taintOfOpening(root, who, own.pages.map((p) => p.id))).toEqual([]);
        quiet += own.pages.length;
        left += own.others;
        const all = await s.uiTasks({ all: true, limit: 1000 });
        expect(all.pages.length).toBe(own.pages.length + own.others);
        expect(all.others).toBe(0);
        expect(taintOf(s)).toEqual(await taintOfOpening(root, who, all.pages.map((p) => p.id)));
        tainted += taintOf(s).length;
        // Fewer at a time: among them all, a team's own pages cover for the taint of a page that only names one.
        for (const limit of [1, 2, 4]) {
          const few = service(root, who);
          const given = await few.uiTasks({ all: true, limit });
          expect(taintOf(few), `the first ${limit}`).toEqual(await taintOfOpening(root, who, given.pages.map((p) => p.id)));
        }

        for (const path of [".", "security", "runbooks", "services", "team space"]) {
          const f = service(root, who);
          const by = await f.uiFolder({ path, limit: 1000 }).catch(notFound);
          if (!by) continue;
          // Its index page's audience and no other: opening that page adds it too.
          const index = by.index ? await taintOfOpening(root, who, [by.index.id]) : [];
          expect(index).toEqual(expect.arrayContaining(taintOf(f)));
          if (!by.index || byId.get(by.index.id)!.acl === "internal") expect(taintOf(f).filter((t) => !index.includes(t))).toEqual([]);
          const whole = service(root, who);
          const r = await whole.uiFolder({ path, all: true, limit: 1000 });
          // Every team whose page is given, or named in a title or a description given: as a reader without that team is shown another text.
          const want = new Set(r.pages.map((p) => byId.get(p.id)!.acl).filter((a) => a !== "internal"));
          for (const team of who.teams) {
            const without = await service(root, { ...who, teams: new Set([...who.teams].filter((t) => t !== team)) }).uiFolder({ path, all: true, limit: 1000 }).catch(() => null);
            const theirs = new Map(without?.pages.map((p) => [p.id, p]));
            if (r.pages.some((p) => theirs.has(p.id) && (theirs.get(p.id)!.title !== p.title || theirs.get(p.id)!.description !== p.description))) want.add(team);
          }
          expect(taintOf(whole), path).toEqual(expect.arrayContaining([...want]));
        }
      }
    }
    expect(quiet).toBeGreaterThan(100);
    expect(left).toBeGreaterThan(20);
    expect(tainted).toBeGreaterThan(10);
  }, LONG);

  it("say of a page's links only what adds nothing to having opened it, and with `all`, what each link's own page says", async () => {
    let said = 0;
    let held = 0;
    let hiding = 0;
    let tainted = 0;
    for (const seed of SEEDS) {
      const { repo, root } = generated(seed, false, 5);
      const byId = new Map(repo.pages.map((p) => [p.id, p]));
      const describe = new Map<string, Promise<string | null>>();
      /** The description on page `id`'s own page. */
      const own = (who: Identity, id: string) => {
        const key = JSON.stringify([[...who.teams], who.repoAccess, id]);
        if (!describe.has(key)) describe.set(key, service(root, who).uiPage({ id }).then((p) => (p as { description?: string | null }).description ?? null));
        return describe.get(key)!;
      };
      for (const who of FUZZ_IDENTITIES)
        for (const from of repo.pages.filter((p) => canSee(p, who))) {
          const s = service(root, who);
          await s.uiPage({ id: from.id });
          const before = taintOf(s);
          const r = await s.uiLinksOut({ id: from.id });
          expect(taintOf(s), from.path).toEqual(before);
          // Its text may have named a team already, and hide that a description does: so ask a reader on no team but the page's.
          const alone: Identity = { ...who, teams: new Set([...who.teams].filter((t) => t.toLowerCase() === from.acl.toLowerCase())) };
          for (const p of r.pages) {
            expect(["internal", from.acl]).toContain(byId.get(p.id)!.acl);
            const full = await own(who, p.id);
            if (p.description === undefined) {
              held += Number(full !== null);
              continue;
            }
            said++;
            hiding += Number(p.description.includes("[restricted page]"));
            expect(p.description, `${from.path} to ${p.path}`).toBe(await own(alone, p.id));
            expect(leaks(p.description, p.path, repo, who), p.description).toEqual([]);
          }
          const whole = service(root, who);
          const all = await whole.uiLinksOut({ id: from.id, all: true });
          for (const p of all.pages) expect(p.description ?? null).toBe(await own(who, p.id));
          for (const team of who.teams) {
            const without: Identity = { ...who, teams: new Set([...who.teams].filter((t) => t !== team)) };
            for (const p of all.pages) {
              if (byId.get(p.id)!.acl !== "internal" || p.description === undefined || (await own(without, p.id)) === p.description) continue;
              expect(taintOf(whole), `${from.path} to ${p.path}`).toContain(team);
              tainted++;
            }
          }
        }
    }
    expect([said > 100, held > 10, hiding > 10, tainted > 10], JSON.stringify({ said, held, hiding, tainted })).toEqual([true, true, true, true]);
  }, LONG);

  it("list the caller's pull requests by pages they can see, and taint as those pages' titles do", async () => {
    let listed = 0;
    let fresh = 0;
    let left = 0;
    let untold = 0;
    let tainted = 0;
    for (const seed of SEEDS) {
      const { repo, root } = generated(seed);
      const at = repo.config.knowledge_root;
      const r = rng(seed + 1000);
      for (const who of FUZZ_IDENTITIES.filter((w) => w.mode === "github")) {
        forgetPrFiles();
        const gh = new FakeGitHub(repo.config.github.repo!, "acme", { [who.login!]: { login: who.login!, teams: [...who.teams], push: true } }, root);
        const text = (p: string) => readFileSync(join(root, p), "utf8");
        const seen = (p: string | undefined) => (p !== undefined && repo.byPath.has(p) && canSee(repo.byPath.get(p)!, who) ? [repo.byPath.get(p)!] : []);
        const pulls = new Map<number, RawPullFile[]>();
        for (let n = 0; n < 16; n++) {
          const made = `${at}/runbooks/made-${n}.md`;
          const files = Array.from({ length: r() < 0.4 ? 2 : 1 }, (_, k): RawPullFile[] => {
            const { path } = pick(r, repo.pages);
            const to = made.replace(".md", `-${k}.md`);
            const as = r();
            if (as < 0.45) return [{ filename: path, status: "modified", content: text(path) }];
            // A page moved and opened to everyone, its id kept or not, as a rename or as a deletion and an addition.
            const open = page({ id: r() < 0.5 ? repo.byPath.get(path)!.id : `moved-${n}-${k}`, title: `Was ${path}` });
            if (as < 0.55) return [{ filename: to, previous_filename: path, status: "renamed", content: open }];
            if (as < 0.65) return [{ filename: path, status: "removed", content: text(path) }, { filename: to, status: "added", content: open }];
            const title = r() < 0.5 ? "A new page" : `New ${body(r, to, repo.pages.map((p) => p.path), root, 1).replace(/\s+/g, " ").trim().slice(0, 180)}`;
            return [{ filename: to, status: "added", content: page({ id: `made-${n}-${k}`, title, acl: pick(r, ["internal", "internal", "payments", "security"]) }) }];
          }).flat();
          pulls.set(gh.rawPull({ head: `docsworth/propose/any-20261102T090000-${String(n).padStart(6, "0")}`, files, user: who.login }), files);
        }
        const github = new GitHubClient(who.login!, { fetch: gh.fetch, sleep: async () => {} });
        const ask = async (args: { all?: boolean; limit?: number }) => {
          const s = service(root, who, github);
          const a = await s.uiMyChanges({ limit: 1000, ...args });
          if (!a.checked || "folder" in a) throw new Error(JSON.stringify(a));
          return { ...a, taint: taintOf(s) };
        };
        const own = await ask({});
        const all = await ask({ all: true });
        expect(own.taint).toEqual([]);
        expect([all.others, all.total]).toEqual([0, own.total + own.others]);
        left += own.others;
        for (const c of own.changes) for (const f of pulls.get(c.number)!) for (const p of [...seen(f.filename), ...seen(f.previous_filename)]) expect(p.acl, `#${c.number}`).toBe("internal");
        for (const c of all.changes) {
          const files = pulls.get(c.number)!;
          const visible = files.flatMap((f) => [...seen(f.filename), ...seen(f.previous_filename)]);
          listed++;
          if (c.page.id !== undefined) expect(visible.map((p) => p.id)).toContain(c.page.id);
          else {
            // Known by its head alone: a new page for them, from a pull request that takes away or changes none they can't see.
            fresh++;
            const audiences = files.flatMap((f) => (f.status === "added" && "content" in f ? [/^acl: (\S+)$/m.exec(f.content)?.[1] ?? "internal"] : []));
            expect(audiences.filter((acl) => acl === "internal" || who.teams.has(acl)), `#${c.number}: ${audiences}`).not.toEqual([]);
            expect(files.filter((f) => f.status !== "added").flatMap((f) => (seen(f.previous_filename ?? f.filename).length ? [] : [f])), `#${c.number}`).toEqual([]);
            const was = /^Was (.*)$/.exec(c.page.title);
            if (was) expect(seen(was[1]), c.page.title).toHaveLength(1);
          }
          // Read on the page it's the title of: a link in it is relative to that one.
          const on = visible.find((p) => p.id === c.page.id)?.path ?? `${at}/runbooks/made.md`;
          expect(leaks(c.page.title, on, repo, who), c.page.title).toEqual([]);
        }
        for (const [n, files] of pulls) {
          const tellable = files.some((f) => f.status === "added" || seen(f.filename).length || seen(f.previous_filename).length);
          if (tellable) continue;
          untold++;
          expect(all.changes.map((c) => c.number)).not.toContain(n);
        }
        // The newest alone: tainted with every page of it they can see, as listing those pages' titles is.
        const [first] = (await ask({ all: true, limit: 1 })).changes;
        const ids = first ? pulls.get(first.number)!.flatMap((f) => [...seen(f.filename), ...seen(f.previous_filename)]).map((p) => p.id) : [];
        const titles = service(root, who);
        await titles.uiTitles({ ids });
        expect((await ask({ all: true, limit: 1 })).taint).toEqual(expect.arrayContaining(taintOf(titles)));
        tainted += taintOf(titles).length;
      }
    }
    expect(listed).toBeGreaterThan(80);
    expect(fresh).toBeGreaterThan(20);
    expect(left).toBeGreaterThan(10);
    expect(untold).toBeGreaterThan(10);
    expect(tainted).toBeGreaterThan(0);
  }, LONG);

  it("give for review the others' pull requests on pages the reader's teams own and they can see, and taint as those pages' titles do", async () => {
    const met = { listed: 0, fresh: 0, left: 0, untold: 0, tainted: 0, own: 0 };
    for (const seed of SEEDS) {
      const { repo, root } = generated(seed);
      const at = repo.config.knowledge_root;
      const r = rng(seed + 2000);
      const paths = repo.pages.map((p) => p.path);
      const people = FUZZ_IDENTITIES.filter((w) => w.mode === "github");
      forgetPrFiles();
      const gh = new FakeGitHub(repo.config.github.repo!, "acme", Object.fromEntries(people.map((w) => [w.login!, { login: w.login!, teams: [...w.teams], push: true }])), root);
      const text = (p: string) => readFileSync(join(root, p), "utf8");
      const teams = ["platform", "payments", "security", "devex"];
      /** Each pull request: who opened it, its files, and of the pages it adds, whose each is and for whom. */
      const pulls = new Map<number, { by: string; files: RawPullFile[]; adds: { owner: string; acl: string }[] }>();
      for (let n = 0; n < 40; n++) {
        const adds: { owner: string; acl: string }[] = [];
        const files = Array.from({ length: r() < 0.4 ? 2 : 1 }, (_, k): RawPullFile[] => {
          const path = pick(r, paths);
          const to = `${at}/runbooks/made-${n}-${k}.md`;
          const as = r();
          if (as < 0.5) return [{ filename: path, status: "modified", content: text(path) }];
          const add = { owner: pick(r, teams), acl: pick(r, ["internal", "internal", "payments", "security"]) };
          adds.push(add);
          // A page moved, and given to a team, its id kept or not, as a rename or as a deletion and an addition; or a new one.
          const moved = page({ id: r() < 0.5 ? repo.byPath.get(path)!.id : `moved-${n}-${k}`, title: `Was ${path}`, owner_team: add.owner, acl: add.acl });
          if (as < 0.6) return [{ filename: to, previous_filename: path, status: "renamed", content: moved }];
          if (as < 0.7) return [{ filename: path, status: "removed", content: text(path) }, { filename: to, status: "added", content: moved }];
          const title = r() < 0.5 ? "A new page" : `New ${body(r, to, paths, root, 1).replace(/\s+/g, " ").trim().slice(0, 180)}`;
          return [{ filename: to, status: "added", content: page({ id: `made-${n}-${k}`, title, owner_team: add.owner, acl: add.acl }) }];
        }).flat();
        const by = pick(r, people).login!;
        pulls.set(gh.rawPull({ head: `docsworth/propose/any-20261102T090000-${String(n).padStart(6, "0")}`, files, user: by }), { by, files, adds });
      }
      for (const who of people) {
        const seen = (p: string | undefined) => (p !== undefined && repo.byPath.has(p) && canSee(repo.byPath.get(p)!, who) ? [repo.byPath.get(p)!] : []);
        const touched = (files: readonly RawPullFile[]) => files.flatMap((f) => [...seen(f.filename), ...seen(f.previous_filename)]);
        const github = new GitHubClient(who.login!, { fetch: gh.fetch, sleep: async () => {} });
        const ask = async (args: { reviews_all?: boolean; reviews_limit?: number }) => {
          const s = service(root, who, github);
          const a = await s.uiMyChanges({ reviews: true, reviews_limit: 1000, limit: 1000, ...args });
          if (!a.checked || "folder" in a) throw new Error(JSON.stringify(a));
          if (!a.reviews) return null;
          if (!a.reviews.checked) throw new Error(a.reviews.why);
          for (const c of a.changes) expect(pulls.get(c.number)!.by).toBe(who.login);
          met.own += a.changes.length;
          return { ...a.reviews, taint: taintOf(s) };
        };
        const own = await ask({});
        if (!who.teams.size) {
          expect(own).toBeNull();
          continue;
        }
        const all = (await ask({ reviews_all: true }))!;
        expect(own!.taint).toEqual([]);
        expect([all.others, all.total, all.changes.length]).toEqual([0, own!.total + own!.others, all.total]);
        met.left += own!.others;
        for (const c of own!.changes) for (const p of touched(pulls.get(c.number)!.files)) expect(p.acl, `#${c.number}`).toBe("internal");
        const listed = new Set(all.changes.map((c) => c.number));
        for (const c of all.changes) {
          const { by, files, adds } = pulls.get(c.number)!;
          expect(c.by).toBe(by);
          expect(by).not.toBe(who.login);
          met.listed++;
          const visible = touched(files);
          const named = visible.find((p) => p.id === c.page.id);
          if (c.page.id !== undefined) expect(who.teams.has(named!.owner_team), `#${c.number}`).toBe(true);
          else {
            // Known by its head alone: one their team would own and they could see, from a pull request that takes away or changes none they can't.
            met.fresh++;
            expect(adds.some((a) => who.teams.has(a.owner) && (a.acl === "internal" || who.teams.has(a.acl))), `#${c.number}`).toBe(true);
            expect(files.filter((f) => f.status !== "added").flatMap((f) => (seen(f.previous_filename ?? f.filename).length ? [] : [f])), `#${c.number}`).toEqual([]);
            const was = /^Was (.*)$/.exec(c.page.title);
            if (was) expect(seen(was[1]), c.page.title).toHaveLength(1);
          }
          expect(leaks(c.page.title, named?.path ?? `${at}/runbooks/made.md`, repo, who), c.page.title).toEqual([]);
        }
        // None is missing: each of someone else's that changes a page their team owns, which they can see, is there; and none about pages they can't.
        for (const [n, { by, files, adds }] of pulls) {
          if (by === who.login) continue;
          const theirs = touched(files).some((p) => who.teams.has(p.owner_team));
          if (theirs) expect(listed.has(n), `#${n}`).toBe(true);
          else if (!adds.length) {
            met.untold++;
            expect(listed.has(n), `#${n}`).toBe(false);
          }
        }
        // The newest alone taints with every page of it they can see, as listing those pages' titles does.
        const one = (await ask({ reviews_all: true, reviews_limit: 1 }))!;
        const titles = service(root, who);
        await titles.uiTitles({ ids: one.changes[0] ? touched(pulls.get(one.changes[0].number)!.files).map((p) => p.id) : [] });
        expect(one.taint).toEqual(expect.arrayContaining(taintOf(titles)));
        met.tainted += taintOf(titles).length;
      }
    }
    expect([met.listed > 80, met.fresh > 15, met.left > 10, met.untold > 20, met.tainted > 0, met.own > 20], JSON.stringify(met)).toEqual([true, true, true, true, true, true]);
  }, LONG);

  it("answer as they would with the hidden pages never written", async () => {
    let gone = 0;
    for (const seed of SEEDS) {
      for (const who of FUZZ_IDENTITIES) {
        const { repo, root } = generated(seed, true);
        const whole = service(root, who);
        const ask = async (s: KnowledgeService) => ({
          tasks: [await s.uiTasks({ limit: 1000 }), await s.uiTasks({ all: true, limit: 1000 })],
          folders: await Promise.all(
            [".", "security", "runbooks", "services", "services/ledger", "team space", "never-was"].flatMap((path) =>
              [false, true].map((all) => s.uiFolder({ path, all }).catch((e: { code: string; message: string }) => ({ code: e.code, message: e.message }))),
            ),
          ),
        });
        const before = await ask(whole);
        for (const p of repo.pages) if (!canSee(p, who)) rmSync(join(root, p.path));
        for (const p of repo.invalid) rmSync(join(root, p.path));
        // Loaded anew, as if they had never been there.
        loaders.get(root)!.close();
        loaders.delete(root);
        gone += repo.pages.filter((p) => !canSee(p, who)).length;
        expect(JSON.stringify(before)).toBe(JSON.stringify(await ask(service(root, who))));
      }
    }
    expect(gone).toBeGreaterThan(100);
  }, LONG);

  it("skips no page that has a task without parsing it", () => {
    let held = 0;
    for (const seed of SEEDS)
      for (const p of generated(seed).repo.pages) {
        if (!openTasks(p.body, p.title).tasks.length) continue;
        held++;
        expect(mayHoldTask(p.body), p.body).toBe(true);
      }
    expect(held).toBeGreaterThan(100);
  });
});
