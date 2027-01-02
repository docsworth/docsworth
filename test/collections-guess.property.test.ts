import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canSee } from "../src/core/acl.js";
import { viewText } from "../src/core/collection-view.js";
import type { FieldValue } from "../src/core/page-fields.js";
import { loadRepo, type Repo } from "../src/core/repo.js";
import { KnowledgeService, RepoLoader } from "../src/core/service.js";
import { FUZZ_IDENTITIES, fuzzRepo } from "./acl-fuzz-fixture.js";
import { body, leaks, rng } from "./acl-oracle.js";
import { addFiles, type Declared, declare, taintOf } from "./collections-fixture.js";
import { fixedIdentity, NOW, page } from "./helpers.js";

// Every filter, order, group and count goes by a value as its reader is shown it. Generated pages whose values name other
// pages, hidden ones too, in the ACL fuzz's forms, read by five readers; what each should get is worked out here from what
// `read` gives them of each page, and from nothing else.

const NOTES: Declared = {
  folder: "notes",
  fields: { state: { type: "select", options: ["open", "closed", "on hold"] }, about: { type: "text" }, pages: { type: "list" }, size: { type: "number" }, day: { type: "date" }, done: { type: "checkbox" } },
};
const N = 60;
let repo: Repo;
let loader: RepoLoader;
let cleanup: () => void;
beforeAll(() => {
  const made = fuzzRepo();
  cleanup = made.cleanup;
  const { root } = made.repo;
  const r = rng(5);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const targets = made.repo.pages.map((p) => p.path);
  const naming = (from: string) => body(r, from, targets, "knowledge", 1).replace(/\s+/g, " ").trim().slice(0, 190);
  const files: Record<string, string> = {};
  for (let i = 0; i < N; i++) {
    const path = `knowledge/notes/${i % 7 === 0 ? "deep/" : ""}n-${i}.md`;
    const fields: Record<string, unknown> = {};
    if (r() < 0.8) fields.state = r() < 0.8 ? pick(["open", "closed", "on hold"]) : naming(path);
    if (r() < 0.8) fields.about = r() < 0.7 ? naming(path) : pick(["the queue", "the login"]);
    if (r() < 0.6) fields.pages = Array.from({ length: 1 + Math.floor(r() * 2) }, () => (r() < 0.6 ? naming(path) : pick(["ledger", "web"])));
    if (r() < 0.7) fields.size = pick([1, 2, 10, "many"]);
    if (r() < 0.7) fields.day = pick(["2026-10-01", "2025-12-31", "soon"]);
    // One that doesn't fit is shown too, whatever shape it has, over several lines as well.
    if (r() < 0.5) fields.done = r() < 0.5 ? r() < 0.5 : pick([(t: string) => t, (t: string) => [t, "x"], (t: string) => ({ note: t, more: ["x"] }), (t: string) => [[t]]])(body(r, path, targets, "knowledge", 1));
    files[path] = page({ id: `n-${i}`, title: `Note ${String((i * 37) % N).padStart(2, "0")}`, acl: pick(["internal", "internal", "security", "payments"]), owner_team: "devex", ...(r() < 0.15 ? { last_verified: "2026-01-01" } : {}), fields });
  }
  files["knowledge/notes/index.md"] = page({ id: "notes", title: "Notes", owner_team: "devex" });
  addFiles(root, files);
  declare(root, [NOTES]);
  repo = loadRepo(root);
  loader = new RepoLoader(root, { now: () => NOW });
}, 60_000);
afterAll(() => (loader.close(), cleanup()));

interface Seen {
  id: string;
  title: string;
  citable: boolean;
  /** What `read` shows of each value that fits. */
  values: Record<string, FieldValue>;
  /** And of each value. */
  shown: FieldValue[];
  /** The teams reading the page adds to a session. */
  teams: string[];
}
type Row = { id: string; fields?: Record<string, FieldValue>; invalid_fields?: string[] };
const SORTS = ["title", "owner_team", "last_verified", ...Object.keys(NOTES.fields)];

describe.each(FUZZ_IDENTITIES.map((who) => [`${who.login ?? "no one"} (${[...who.teams].join(", ") || "no team"})`, who] as const))("to %s", (_, who) => {
  const service = () => new KnowledgeService(repo.root, fixedIdentity(who), () => NOW, loader);
  let seen: Seen[];
  beforeAll(async () => {
    seen = [];
    for (const p of repo.pages.filter((p) => p.path.startsWith("knowledge/notes/") && p.id !== "notes" && canSee(p, who))) {
      const s = service();
      const r = (await s.read({ id: p.id, include_stale: true })) as unknown as Row & { title: string; citable: boolean };
      const invalid = new Set(r.invalid_fields);
      seen.push({ id: p.id, title: r.title, citable: r.citable, values: Object.fromEntries(Object.entries(r.fields ?? {}).filter(([name]) => !invalid.has(name))), shown: Object.values(r.fields ?? {}), teams: taintOf(s).filter((t) => t !== "internal") });
    }
  }, 60_000);
  const texts = (v: FieldValue | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? [...v] : [String(v)]);

  it("shows no value that names a page they can't see", () => {
    const unseen = leaks;
    let named = 0;
    for (const { id, shown } of seen)
      for (const v of shown.flatMap(texts)) {
        const path = repo.byId.get(id)!.path;
        expect(unseen(v, path, repo, who), `${id}: ${v}`).toEqual([]);
        if (v.includes("[restricted page]")) named++;
      }
    // Everyone here is kept from some page.
    expect(named).toBeGreaterThan(3);
  });

  it("`list` finds, by each value there is, the pages that `read` shows it on", async () => {
    const s = service();
    for (const name of Object.keys(NOTES.fields)) {
      const values = [...new Set(seen.flatMap((p) => texts(p.values[name])))];
      for (const v of values.slice(0, 25)) {
        const want = seen.filter((p) => texts(p.values[name]).includes(v));
        const got = (await s.list({ fields: { [name]: v } })) as { pages: (Row & { citable: boolean })[] };
        expect(got.pages.map((p) => p.id).sort(), `${name}: ${v}`).toEqual(want.map((p) => p.id).sort());
        for (const row of got.pages) expect(row.fields === undefined, row.id).toBe(!row.citable);
      }
    }
  }, 60_000);

  it("`list` finds nothing by a value as it's written where they're shown another", async () => {
    let tried = 0;
    for (const p of repo.pages.filter((p) => p.path.startsWith("knowledge/notes/") && p.fields)) {
      const about = p.fields!.about;
      if (typeof about !== "string" || (canSee(p, who) && seen.find((q) => q.id === p.id)!.values.about === about)) continue;
      if (seen.some((q) => q.values.about === about)) continue;
      expect((await service().list({ fields: { about } })) as object, about).toMatchObject({ pages: [] });
      tried++;
    }
    expect(tried).toBeGreaterThan(3);
  }, 60_000);

  it("`ui_folder` orders, narrows, groups and counts by them", async () => {
    const r = rng(9);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    const [collection] = repo.config.collections;
    const s = service();
    for (let i = 0; i < 60; i++) {
      const all = r() < 0.6;
      const [by, down, group] = [pick(SORTS), r() < 0.5, r() < 0.4 ? "state" : null];
      const narrowed: Record<string, string> = r() < 0.4 ? { state: pick(["open", "closed", "on hold"]) } : r() < 0.3 ? { done: pick(["true", "false"]) } : {};
      const [name, on] = [pick(["about", "pages", "size", "day"]), pick(seen)];
      const value = pick([...texts(on.values[name]), "the queue", "knowledge/security/rotate-db-credentials.md"]);
      const where: Record<string, string> = r() < 0.4 ? { [name]: value } : {};
      const answer = await s.uiFolder({ path: "notes", all, limit: 1000, view: viewText(collection!, { group, sort: { by, down }, where: narrowed }), where });
      if (!("view" in answer)) throw new Error("not shown as a collection");
      const listed = all ? seen : seen.filter((p) => repo.byId.get(p.id)!.acl === "internal" && !p.teams.length);
      const want = listed.filter((p) => Object.entries({ ...narrowed, ...where }).every(([n, v]) => texts(p.values[n]).includes(v)));
      const what = JSON.stringify({ all, by, down, group, narrowed, where });
      expect(answer.pages.map((p) => p.id).sort(), what).toEqual(want.map((p) => p.id).sort());
      expect([answer.total, answer.others], what).toEqual([want.length, seen.length - listed.length]);
      const rows = answer.pages.map((p) => want.find((q) => q.id === p.id)!);
      if (group) {
        expect(answer.groups, what).toEqual([...["open", "closed", "on hold"].map((option) => ({ option, total: want.filter((p) => p.values.state === option).length })), ...(want.some((p) => p.values.state === undefined) ? [{ option: null, total: want.filter((p) => p.values.state === undefined).length }] : [])]);
        const place = (p: Seen) => ["open", "closed", "on hold", undefined].indexOf(p.values.state as string | undefined);
        expect(rows.map(place), what).toEqual(rows.map(place).sort());
      } else if (Object.hasOwn(NOTES.fields, by)) {
        // Those that say nothing of it are last, either way; the rest never go back, by the type's own order.
        const its = rows.map((p) => p.values[by]);
        const said = its.filter((v) => v !== undefined);
        expect(its.slice(0, said.length), what).toEqual(said);
        if (by === "size" || by === "day") expect(said, what).toEqual([...said].sort((a, b) => (down ? -1 : 1) * (a! < b! ? -1 : a! > b! ? 1 : 0)));
      } else if (by === "title") expect(rows.map((p) => p.title), what).toEqual(rows.map((p) => p.title).sort((a, b) => (down ? -1 : 1) * a.localeCompare(b)));
      for (const [n, offered] of Object.entries(answer.values ?? {})) expect(offered.every((v) => listed.some((p) => texts(p.values[n]).includes(v))), what).toBe(true);
    }
  }, 60_000);

  it("without `all`, that notes no team, whatever is asked; with it, every team the order and the counts come from", async () => {
    const quiet = service();
    for (const where of [{}, { about: "the queue" }, { pages: "ledger" }] as Record<string, string>[]) await quiet.uiFolder({ path: "notes", where, view: "view--board-state" });
    expect(taintOf(quiet)).toEqual([]);
    const loud = service();
    // Not one row comes back, and that none does was learned from them all.
    expect(await loud.uiFolder({ path: "notes", all: true, where: { about: "nothing says this" } })).toMatchObject({ pages: [], total: 0 });
    expect(taintOf(loud)).toEqual([...new Set(seen.flatMap((p) => [repo.byId.get(p.id)!.acl, ...p.teams]))].filter((t) => t !== "internal").sort());
  });
});

it("the pages say what they were written to", () => {
  expect(repo.pages.filter((p) => p.path.startsWith("knowledge/notes/"))).toHaveLength(N + 1);
  expect(readFileSync(`${repo.root}/.knowledge/config.yaml`, "utf8")).toContain("folder: notes");
});
