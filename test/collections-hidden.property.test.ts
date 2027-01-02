import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canSee, type Identity } from "../src/core/acl.js";
import { loadRepo } from "../src/core/repo.js";
import { TOOLS } from "../src/core/tool-registry.js";
import { type Rng, rng } from "./acl-oracle.js";
import { addFiles, type Declared, declare, reader, toolsFor } from "./collections-fixture.js";
import { acmeOnGitHub, copyAcme, page } from "./helpers.js";

// Someone who can see no page in a collection's folder isn't told that there's a collection: not its folder, not a
// field's name, not an option. So every tool, given every argument that could name one, answers them as it would if
// that collection weren't declared. Random pages and collections, each call made in two copies of one repository:
// one declares them all, the other only those whose folder holds a page the reader can see. The answers are compared
// whole, and so is what GitHub was asked for.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const FOLDERS = ["drills", "drills/deep", "rota", "rota/night", "vaults", "vaults/old", "nothing-here", "security", "services", "runbooks"];
const OPTIONS = ["crimson", "Amber glow", "teal"];

/** Fields named for their collection, so that a name in an answer says whose it is. */
function fieldsOf(r: Rng, n: number): Declared["fields"] {
  const all: [string, Declared["fields"][string]][] = [
    [`blast_${n}`, { type: "select", options: OPTIONS.map((o) => `${o} ${n}`) }],
    [`started_${n}`, { type: "date" }],
    [`teams_${n}`, { type: "list" }],
    [`cost_${n}`, { type: "number" }],
    [`done_${n}`, { type: "checkbox" }],
    [`note_${n}`, { type: "text" }],
  ];
  return Object.fromEntries(all.filter((_, i) => i === 0 || r() < 0.6));
}
const valueFor = (r: Rng, n: number, type: string): unknown =>
  type === "select" ? (r() < 0.8 ? `${pick(r, OPTIONS)} ${n}` : "none of them") : type === "date" ? pick(r, ["2026-10-01", "2026-09-12", "soon"]) : type === "list" ? [pick(r, ["ledger", "web"]), "night"] : type === "number" ? Math.floor(r() * 100) : type === "checkbox" ? r() < 0.5 : pick(r, ["A cable", "See [it](../security/index.md)"]);

interface Generated {
  root: string;
  collections: Declared[];
}
function generated(seed: number, github: boolean): Generated {
  const acme = github ? acmeOnGitHub() : copyAcme();
  cleanups.push(acme.cleanup);
  const r = rng(seed);
  const collections: Declared[] = [];
  FOLDERS.forEach((folder, n) => {
    if (r() < 0.2) return;
    const fields = fieldsOf(r, n);
    collections.push({ folder, fields, ...(r() < 0.5 ? { sort: pick(r, ["title", `-started_${n}`, `blast_${n}`].filter((s) => s === "title" || Object.hasOwn(fields, s.replace("-", "")))) } : {}), ...(r() < 0.5 ? { group: `blast_${n}` } : {}) });
  });
  const files: Record<string, string> = {};
  FOLDERS.slice(0, 6).forEach((folder, n) => {
    // One audience for the whole folder, most often: a mixed one hides its collection from nobody.
    const audience = pick(r, ["security", "payments", "internal", "mixed", "security"]);
    const its = collections.find((c) => c.folder === folder)?.fields ?? {};
    for (let i = 0; i < 3; i++) {
      const acl = audience === "mixed" ? pick(r, ["internal", "security", "payments"]) : audience;
      const fields = Object.fromEntries(Object.entries(its).filter(() => r() < 0.7).map(([name, { type }]) => [name, valueFor(r, n, type)]));
      files[`knowledge/${folder}/${i === 0 ? "index" : `page-${i}`}.md`] = page({ id: `p-${n}-${i}`, title: `Page ${n} ${i}`, acl, owner_team: "devex", ...(Object.keys(fields).length ? { fields } : {}) }, `# Page ${n} ${i}\n\nText.\n`);
    }
  });
  addFiles(acme.root, files);
  return { root: acme.root, collections };
}

type Asked = readonly [tool: string, args: Record<string, unknown>];
const PAGE = "rb-rollback-deploy";
/** Every argument that could name a collection's folder, a field of it or an option. */
function guesses({ folder, fields }: Declared): Asked[] {
  const [select, ...rest] = Object.keys(fields);
  const option = String(fields[select!]!.options![0]);
  const key = option.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const id = `p-${FOLDERS.indexOf(folder)}-1`;
  return [
    ["list", { path: folder }],
    ["list", { fields: { [select!]: option } }],
    ["list", { fields: { [select!]: "not one" }, type: "guide" }],
    ["list", { path: folder, fields: { [rest[0] ?? select!]: "night" } }],
    ["read", { id, include_stale: true }],
    ["ui_page", { id }],
    ["ui_tree", { path: folder }],
    ["ui_folder", { path: folder }],
    ["ui_folder", { path: folder, all: true, view: `view--board-${select}--is-${select}--${key}` }],
    ["ui_folder", { path: "runbooks", view: `view--down-${select}` }],
    ["ui_pages", { path: folder }],
    ["ui_search", { query: `${select} ${option}`, folder }],
    ["search", { query: `${select} ${option}` }],
    ["ui_move_folder", { from: folder, to: "elsewhere" }],
    ["ui_move_folder", { from: "onboarding", to: `${folder}/onboarding` }],
    ["ui_history", { id }],
    ["draft_page", { type: "guide", title: `New in ${folder}`, owner_team: "devex", dir: folder, body: "Text.", reason: "r", fields: { [select!]: option } }],
    ["draft_page", { type: "guide", title: `Plain in ${folder}`, owner_team: "devex", dir: folder, body: "Text.", reason: "r" }],
    ["propose_edit", { id: PAGE, reason: "r", frontmatter: { fields: { [select!]: option } } }],
    ["propose_edit", { id: PAGE, reason: "r", frontmatter: { fields: { [select!]: null } } }],
    ["propose_edit", { id: "onb-backend", reason: "r", move_to: `${folder}/backend.md` }],
    ["propose_edit", { id: "onb-backend", reason: "r", move_to: `${folder}/backend.md`, frontmatter: { fields: { [select!]: option } } }],
  ];
}
/** The rest, which name none: an answer could tell of one by itself. A new tool has to be added, here or above. */
const PLAIN: Asked[] = [
  ["list", {}],
  ["list", { type: "guide" }],
  ["list", { fields: {} }],
  ["search", { query: "page text" }],
  ["stale", {}],
  ["check_pr", { pr_number: 1 }],
  ["verify", { id: PAGE }],
  ["report_problem", { id: PAGE, text: "Step 2 fails." }],
  ["ui_capabilities", {}],
  ["ui_overview", { due_all: true, stale_all: true, recent_all: true, changed_all: true, drafts_all: true, comments_all: true, long_all: true }],
  ["ui_graph", {}],
  ["ui_tree", {}],
  ["ui_pages", {}],
  ["ui_folder", {}],
  ["ui_folder", { path: "rota", all: true }],
  ["ui_tasks", { all: true }],
  ["ui_dead_links", { all: true }],
  ["ui_source_changes", { all: true }],
  ["ui_filters", { all: true }],
  ["ui_titles", {}],
  ["ui_backlinks", { id: PAGE, all: true }],
  ["ui_related", { id: PAGE, all: true }],
  ["ui_links_out", { id: PAGE, all: true }],
  ["ui_byline", { id: PAGE }],
  ["ui_gone", { id: PAGE }],
  ["ui_since_verified", { id: PAGE }],
  ["ui_sources", { id: PAGE }],
  ["ui_source_change", { id: PAGE, source: 0 }],
  ["ui_link_targets", {}],
  ["ui_link_check", { paths: ["knowledge/index.md"] }],
  ["ui_templates", {}],
  ["ui_copy_links", { path: "knowledge/index.md", type: "guide", body: "Text." }],
  ["ui_page_prs", { id: PAGE }],
  ["ui_my_changes", { all: true, reviews: true }],
  ["ui_comments", { id: PAGE, all: true }],
  ["ui_comment", { action: "add", id: PAGE, text: "Hello." }],
  ["ui_followed", { id: PAGE, version: "x" }],
  ["ui_for_you", { all: true }],
  ["ui_attachment", { id: PAGE, src: "a.png" }],
  ["ui_pr_page", { id: PAGE, pr_number: 1 }],
  ["ui_restore", { id: PAGE, at: "a".repeat(40), reason: "r", version: "b".repeat(40) }],
  ["ui_discard", { id: PAGE, version: "a".repeat(40), verified_version: "b".repeat(40) }],
];
/** Those that act otherwise in a folder: there each asks git, which takes a while. */
const IN_A_FOLDER = new Set(["list", "read", "ui_page", "ui_folder", "ui_capabilities", "ui_move_folder", "draft_page", "propose_edit", "ui_discard"]);

/** Those whose folder holds a page `who` can see: worked out here from the files alone. */
const told = (root: string, collections: readonly Declared[], who: Identity) => {
  const pages = loadRepo(root).pages.filter((p) => canSee(p, who));
  return collections.filter((c) => pages.some((p) => p.path.startsWith(`knowledge/${c.folder}/`)));
};

const READERS: Record<string, string[]> = { nina: [], pia: ["payments"], sam: ["security"], dev: ["devex", "platform"] };
const CASES = [1, 2].flatMap((seed) => Object.keys(READERS).map((login) => [login, seed] as const));

/**
 * Each call, made in the two copies. How many collections were hidden from the reader, and how many calls were answered. `alone`: with
 * none declared that they're told of, so that the other copy's config has none at all.
 */
async function hold(login: string, seed: number, github: boolean, most: number, alone = false): Promise<{ hidden: number; answered: number }> {
  const who = reader(login, READERS[login]!, github ? "github" : "local");
  const [here, there] = [generated(seed, github), generated(seed, github)];
  const theirs = told(here.root, here.collections, who);
  const hidden = here.collections.filter((c) => !theirs.includes(c));
  const seen = alone ? [] : theirs;
  declare(here.root, here.collections.filter((c) => hidden.includes(c) || seen.includes(c)));
  declare(there.root, seen);
  // A few of those they aren't told of, and one they are.
  const every = [...[...hidden.slice(0, most), ...seen.slice(0, 1)].flatMap(guesses), ...PLAIN].filter(([tool]) => github || IN_A_FOLDER.has(tool));
  // In a folder a write lands at once: a page of theirs put in that folder is one they can see there, and tells them of the collection. So those go last.
  const enters = ([tool, args]: Asked) => !github && !args.fields && !args.frontmatter && (tool === "draft_page" || args.move_to !== undefined);
  const calls = [...every.filter((c) => !enters(c)), ...every.filter(enters)];
  // One copy to the end and then the other: what's kept of pull requests is one process's.
  const answers = async (root: string) => {
    const tools = await toolsFor(root, who);
    cleanups.push(tools.close);
    const said = [];
    for (const [tool, args] of calls) said.push(await tools.call(tool, args));
    return { listed: JSON.stringify(await tools.client.listTools()), said };
  };
  const [all, some] = [await answers(here.root), await answers(there.root)];
  expect(all.listed).toBe(some.listed);
  let answered = 0;
  for (const [i, [tool, args]] of calls.entries()) {
    const what = `${tool} ${JSON.stringify(args)}`;
    expect(all.said[i]!.said, what).toBe(some.said[i]!.said);
    expect(all.said[i]!.asked, what).toBe(some.said[i]!.asked);
    if (!all.said[i]!.error) answered++;
  }
  return { hidden: hidden.length, answered };
}

describe("a collection whose folder holds no page the reader can see is answered by every tool as one that isn't declared", () => {
  it.each(CASES)("on GitHub, to %s, %i", async (login, seed) => {
    const met = await hold(login, seed, true, 3);
    // It tried what it says: some were hidden, and the tools answered.
    expect(met.hidden).toBeGreaterThan(0);
    expect(met.answered).toBeGreaterThan(40);
  }, 60_000);

  it.each(["nina", "sam"])("on GitHub, to %s, who is told of none", async (login) => {
    const met = await hold(login, 1, true, 3, true);
    expect(met.hidden).toBeGreaterThan(0);
    expect(met.answered).toBeGreaterThan(40);
  }, 60_000);

  it.each(["nina", "sam"])("in a folder, to %s", async (login) => {
    const met = await hold(login, 1, false, 2);
    expect(met.hidden).toBeGreaterThan(1);
    expect(met.answered).toBeGreaterThan(12);
  }, 60_000);

  it("and one they're told of isn't: the same questions find it", async () => {
    const who = reader("sam", READERS.sam!);
    const { root, collections } = generated(1, true);
    const told1 = told(root, collections, who).find((c) => c.folder !== "services" && c.folder !== "runbooks")!;
    const bare = generated(1, true).root;
    declare(root, collections);
    declare(bare, collections.filter((c) => c !== told1 && c.folder !== told1.folder));
    const differ = new Set<string>();
    const answers: string[][] = [];
    for (const at of [root, bare]) {
      const tools = await toolsFor(at, who);
      cleanups.push(tools.close);
      const said: string[] = [];
      for (const [tool, args] of guesses(told1)) said.push((await tools.call(tool, args)).said);
      answers.push(said);
    }
    guesses(told1).forEach(([tool], i) => answers[0]![i] !== answers[1]![i] && differ.add(tool));
    expect([...differ]).toEqual(expect.arrayContaining(["list", "ui_folder", "draft_page", "propose_edit"]));
  }, 60_000);

  it("asks every tool there is", () => {
    const rows = new Set([...guesses({ folder: "drills", fields: { blast_0: { type: "select", options: ["x"] } } }), ...PLAIN].map(([tool]) => tool));
    expect([...rows].sort()).toEqual(TOOLS.map((t) => t.name).sort());
  });
});
