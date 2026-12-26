import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canSee, type Identity } from "../src/core/acl.js";
import { GitHubClient } from "../src/core/github.js";
import { loadRepo } from "../src/core/repo.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { type Rng, rng } from "./acl-oracle.js";
import { FakeGitHub } from "./fake-github.js";
import { fixedIdentity, NOW, page } from "./helpers.js";

// A folder's move over generated repos, for readers who can't see all of them (R3): with the pages
// they can't see taken away, and with other pages in their place, the preview, what refuses it, the
// answer, the pull request's words and every text written are the same. On GitHub and in a folder.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const ORG = "acme";
const TEAMS = ["internal", "internal", "internal", "security", "payments"];
const user = (login: string, teams: string[]): Identity => ({ mode: "github", login, teams: new Set(teams), repoAccess: true, canWrite: true });
const READERS = [user("nina", []), user("pia", ["payments"]), user("sam", ["security"])];
const SITE = "https://docs.acme.dev/kb";

interface Made {
  from: string;
  to: string;
  files: Map<string, string>;
  /** Each page's audience, by path; null for one that doesn't load. */
  acl: Map<string, string | null>;
}

/** A repo whose folder `from` holds pages of several audiences, some that don't load, and links between all of them, in every form. */
function generated(seed: number): Made {
  const r = rng(seed);
  const from = pick(r, ["hb", "hb/ops", "guides"]);
  // Now and then a place that's refused: CODEOWNERS gives `held` to another team.
  const to = pick(r, ["team/hb", "team/hb", "archive", "there", "held/hb"]);
  const names = ["index", "a", "b", "c", "sub/index", "sub/d", "sub/deep/e", ...(r() < 0.15 ? ["odd#name"] : [])];
  const acl = new Map<string, string | null>();
  for (const n of names) if (r() < 0.8) acl.set(`${from}/${n}.md`, r() < 0.08 ? null : pick(r, TEAMS));
  acl.set(`${from}/always.md`, "internal");
  for (const p of ["home.md", "guides/out.md", "there/already.md", "zone/x.md"]) if (!acl.has(p)) acl.set(p, p === "home.md" ? "internal" : pick(r, TEAMS));
  // A hidden page where one would go refuses the move, as today (R3's exception), so none is there.
  const pages = [...acl.keys()];
  const targets = [...pages, from, `${from}/sub`, `${from}/gone.md`, "nowhere.md"];
  const link = (at: string): string => {
    const t = pick(r, targets);
    const rel = posix.relative(posix.dirname(at), t) || ".";
    const route = t.replace(/\.md$/, "").replace(/\/index$/, "");
    return pick(r, [
      `[x](${rel.replace("#", "%23")})`,
      `[x](${rel.replace("#", "%23")}#part)`,
      `[x](./${rel.replace("#", "%23")} "t")`,
      `[x][r${seed}]\n\n[r${seed}]: <${rel}>`,
      `<a href="${rel}">x</a>`,
      `[x](${SITE}/${route})`,
      `[x](https://github.com/acme/knowledge/blob/main/knowledge/${t})`,
      `![x](${at.split("/").pop()!.replace(/\.md$/, "")}.assets/p.png)`,
    ]);
  };
  const files = new Map<string, string>();
  for (const [p, a] of acl) {
    const id = p.replace(/\.md$/, "").replace(/[^a-z0-9]+/g, "-");
    const text = Array.from({ length: 1 + Math.floor(r() * 3) }, () => `Text ${link(p)}.`).join("\n\n");
    // One whose owner isn't its folder's now is nothing a move changes.
    files.set(`knowledge/${p}`, a === null ? `---\ntitle: Broken\n---\n${text}\n` : page({ id, title: `Page ${id}`, acl: a, owner_team: "devex" }, `# T\n\n${text}\n`));
    if (r() < 0.3) files.set(`knowledge/${p.replace(/\.md$/, "")}.assets/p.png`, `picture of ${p}`);
  }
  if (r() < 0.5) files.set(".knowledge/templates/t.md", `---\ntitle: T\ntype: guide\n${r() < 0.5 ? `dir: ${from}/sub\n` : ""}---\n[x](../${pick(r, pages).replace("#", "%23")})\n`);
  files.set(".knowledge/config.yaml", `format: 1\nknowledge_root: knowledge\ngithub:\n  org: ${ORG}\n  repo: acme/knowledge\nsite_url: ${SITE}\n`);
  files.set("CODEOWNERS", `/knowledge/ @${ORG}/devex\n/knowledge/held/ @${ORG}/sre\n`);
  return { from, to, files, acl };
}

/** `made` with every page `who` can't see taken away, or each put in place of another: what no answer may tell apart. */
function without(made: Made, who: Identity, how: "gone" | "others"): Made {
  const files = new Map(made.files);
  const hidden = [...made.acl].filter(([, a]) => a === null || !canSee({ acl: a } as never, who)).map(([p]) => p);
  for (const p of hidden) {
    files.delete(`knowledge/${p}`);
    files.delete(`knowledge/${p.replace(/\.md$/, "")}.assets/p.png`);
  }
  if (how === "others")
    for (const [i, dir] of [made.from, `${made.from}/sub`, `${made.from}/new`, "zone"].entries())
      files.set(`knowledge/${dir}/hidden-${i}.md`, page({ id: `hidden-${i}`, title: `Hidden ${i}`, acl: "legal", owner_team: "devex" }, `[a](always.md) [b](../${made.from}/always.md) <a href="../home.md">c</a>\n`));
  return { ...made, files };
}

function onDisk(made: Made, repoSlug = true): string {
  const root = mkdtempSync(join(tmpdir(), "docsworth-move-prop-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const [p, text] of made.files) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), !repoSlug && p.endsWith("config.yaml") ? text.replace(/^ {2}repo:.*\n/m, "") : text);
  }
  return root;
}
/** One load for all a run's tabs, as one server's share it. */
const loaderFor = (root: string) => {
  const loader = new RepoLoader(root, { now: () => NOW });
  cleanups.push(() => loader.close());
  return loader;
};
const settled = (p: Promise<unknown>) => p.then((v) => v, (e: { code?: string; message: string }) => ({ code: e.code, message: e.message }));
const seenOf = (r: unknown) => (r as { seen?: string }).seen;

/** All that `who` is told and all that's written, moving the folder on GitHub: with nothing of when or which branch. */
async function onGitHub(made: Made, who: Identity) {
  const root = onDisk(made);
  const gh = new FakeGitHub("acme/knowledge", ORG, { [who.login!]: { login: who.login!, teams: [...who.teams], push: true } }, root);
  const loader = loaderFor(root);
  const service = () => {
    const s = new KnowledgeService(root, { ...fixedIdentity(who), github: new GitHubClient(who.login!, { fetch: gh.fetch, sleep: async () => {} }) }, () => NOW, loader);
    cleanups.push(() => s.close());
    return s;
  };
  const args = { from: made.from, to: made.to };
  const preview = await settled(service().uiMoveFolder(args));
  const all = await settled(service().uiMoveFolder({ ...args, all: true }));
  const answer = (await settled(service().uiMoveFolder({ ...args, reason: "r", seen: seenOf(preview) ?? "0".repeat(64) }))) as { branch?: string };
  const pr = gh.pulls[0];
  const at = answer.branch;
  // What's written: each file the branch has otherwise than main, in place or gone.
  const main = gh.branches.get("main")!;
  const written = at ? [...new Set([...main.keys(), ...gh.branches.get(at)!.keys()])].filter((p) => main.get(p)?.sha !== gh.branches.get(at)!.get(p)?.sha).sort().map((p) => [p, gh.file(p, at) ?? null]) : [];
  const check = at ? await settled(service().checkPr({ pr_number: pr!.number })) : null;
  expect(gh.violations).toEqual([]);
  const told = JSON.stringify({ preview, all, answer, pr: pr && { title: pr.title, body: pr.body }, written, check }).replaceAll(at ?? "no branch", "BRANCH");
  return { told, moved: Boolean(at), refused: !at };
}

/** The same in a folder in no repository. */
async function inFolder(made: Made, who: Identity) {
  const root = onDisk(made, false);
  const me: Identity = { ...who, mode: "local" };
  const loader = loaderFor(root);
  const service = () => {
    const s = new KnowledgeService(root, fixedIdentity(me), () => NOW, loader);
    s.surface = "http";
    cleanups.push(() => s.close());
    return s;
  };
  const before = new Map(made.files);
  const args = { from: made.from, to: made.to };
  const preview = await settled(service().uiMoveFolder(args));
  const all = await settled(service().uiMoveFolder({ ...args, all: true }));
  const { history, ...answer } = (await settled(service().uiMoveFolder({ ...args, reason: "r", seen: seenOf(preview) ?? "0".repeat(64) }))) as { history?: string; applied?: true };
  const after = new Map<string, string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const p = posix.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else after.set(relative(root, join(root, p)).split(sep).join("/"), readFileSync(join(root, p), "utf8"));
    }
  };
  walk("knowledge");
  const written = [...new Set([...before.keys(), ...after.keys()])].filter((p) => p.startsWith("knowledge/") && before.get(p) !== after.get(p)).sort().map((p) => [p, after.get(p) ?? null]);
  return { told: JSON.stringify({ preview, all, answer, written }), moved: Boolean(answer.applied), refused: !answer.applied };
}

// `MOVE_SEEDS=100-300` for a longer run by hand.
const [FROM, TO] = (process.env.MOVE_SEEDS ?? "1-12").split("-").map(Number) as [number, number];
const SEEDS = Array.from({ length: TO - FROM + 1 }, (_, i) => FROM + i);

describe("pages the mover can't see (R3)", () => {
  it.each([
    ["on GitHub", onGitHub],
    ["in a folder", inFolder],
  ])("change nothing they're told or that's written, %s", async (_, run) => {
    let moved = 0;
    let refused = 0;
    let hiding = 0;
    for (const seed of SEEDS) {
      const made = generated(seed);
      const who = READERS[seed % READERS.length]!;
      const whole = await run(made, who);
      moved += Number(whole.moved);
      refused += Number(whole.refused);
      for (const how of ["gone", "others"] as const) {
        const other = without(made, who, how);
        if (how === "gone" && other.files.size < made.files.size) hiding++;
        expect((await run(other, who)).told, `seed ${seed}, ${who.login}, ${how}`).toBe(whole.told);
      }
      cleanups.splice(0).forEach((c) => c());
    }
    // It both moved and was refused, with pages to hide.
    expect(moved).toBeGreaterThan(SEEDS.length / 4);
    expect(refused).toBeGreaterThan(0);
    expect(hiding).toBeGreaterThan(SEEDS.length / 2);
  }, 240_000);

  it("the comparison finds a page that does show (the control)", async () => {
    let told = 0;
    for (const seed of SEEDS.slice(0, 8)) {
      const made = generated(seed);
      const who = READERS[seed % READERS.length]!;
      // Someone on every team, who sees what the others don't, with and without it.
      const all = user("ada", ["security", "payments", "legal"]);
      if ((await onGitHub(made, all)).told !== (await onGitHub(without(made, who, "others"), all)).told) told++;
    }
    expect(told).toBe(8);
  }, 60_000);

  it("the pages generated load, but for those meant not to", () => {
    const made = generated(3);
    const repo = loadRepo(onDisk(made));
    expect(repo.pages.map((p) => p.path.slice("knowledge/".length)).sort()).toEqual([...made.acl].filter(([, a]) => a !== null).map(([p]) => p).sort());
  });
});
