import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/core/config.js";
import { lintRepo } from "../src/core/lint.js";
import { loadRepo, type Page } from "../src/core/repo.js";
import { acmeWithIncidents, addFiles, type Declared, declare, INCIDENTS } from "./collections-fixture.js";
import { copyAcme, NOW, page } from "./helpers.js";

// Fields on pages, as they're read and linted.

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));
const incidents = (o?: Parameters<typeof acmeWithIncidents>[0]) => {
  const w = acmeWithIncidents(o);
  cleanups.push(w.cleanup);
  return w.root;
};
const warnings = (root: string) => lintRepo(loadRepo(root), NOW).diagnostics.filter((d) => d.rule === "fields" || d.rule === "collections" || d.message.includes("`fields`")).map((d) => `${d.severity} ${d.path.replace(/^knowledge\//, "")} [${d.rule}] ${d.message}`);

describe("a page's fields", () => {
  it("are read as they're written, so that a version stays one, and an empty one isn't there", () => {
    const { root, cleanup } = copyAcme();
    cleanups.push(cleanup);
    addFiles(root, { "knowledge/incidents/a.md": page({ id: "in-a" }).replace("---\n#", 'fields:\n  version: 1.10\n  code: 007\n  "on": yes\n  day: 2026-10-12\n  none:\n  nil: null\n  tilde: ~\n  empty: ""\n  tags: [1.0, two]\n  odd: { a: 1 }\n  nested: [[x]]\n  __proto__: mine\n---\n#') });
    const { fields, unknownFields, fieldsProblem } = loadRepo(root).byId.get("in-a") as Page;
    expect(fields).toEqual(Object.fromEntries([["version", "1.10"], ["code", "007"], ["on", "yes"], ["day", "2026-10-12"], ["empty", ""], ["tags", ["1.0", "two"]], ["odd", { odd: "{ a: 1 }" }], ["nested", { odd: "[[x]]" }], ["__proto__", "mine"]]));
    expect([unknownFields, fieldsProblem]).toEqual([[], undefined]);
  });

  it("that aren't a map leave the page as it is, and lint says so", () => {
    const root = incidents({ files: { "knowledge/incidents/list.md": page({ id: "in-list", owner_team: "devex", fields: ["a"] }), "knowledge/incidents/none.md": page({ id: "in-none", owner_team: "devex" }).replace("---\n#", "fields:\n---\n#") } });
    const { byId } = loadRepo(root);
    expect([byId.get("in-list")!.fields, byId.get("in-none")!.fields]).toEqual([undefined, undefined]);
    expect(warnings(root).filter((w) => /(?:list|none)\.md/.test(w))).toEqual(["warning incidents/list.md [fields] `fields` must be a map of names to values"]);
  });
});

describe("a page whose frontmatter is two things to YAML's two schemas", () => {
  it("loads as it did, with no fields, and lint says why", () => {
    const twice = page({ id: "in-twice", owner_team: "devex" }).replace("---\n#", 'fields:\n  1: a\n  "1": b\n---\n#');
    for (const collections of [[], [INCIDENTS]]) {
      const root = incidents({ files: { "knowledge/incidents/twice.md": twice }, collections });
      const p = loadRepo(root).byId.get("in-twice")!;
      expect([p.title, p.fields, p.fieldsProblem]).toEqual(["A page", undefined, "`fields` can't be read: two keys are the same text, or an alias (`*`) puts a value in itself or makes it too long"]);
      expect(warnings(root).filter((w) => w.includes("twice.md"))).toEqual(["warning incidents/twice.md [fields] `fields` can't be read: two keys are the same text, or an alias (`*`) puts a value in itself or makes it too long"]);
    }
  });
});

describe("a page whose fields hold themselves", () => {
  it("loads as it did, with no fields, and lint says why", () => {
    for (const written of ["fields:\n  a: &x [1, *x]", "fields: &x\n  a: *x", "fields:\n  a: &x { b: *x }", `fields:\n  a: &x "${"x".repeat(9000)}"\n  b: [*x, *x, *x]`]) {
      const looped = page({ id: "in-looped", owner_team: "devex" }).replace("---\n#", `${written}\n---\n#`);
      for (const collections of [[], [INCIDENTS]]) {
        const root = incidents({ files: { "knowledge/incidents/looped.md": looped }, collections });
        const p = loadRepo(root).byId.get("in-looped")!;
        expect([p.title, p.fields]).toEqual(["A page", undefined]);
        expect(warnings(root).filter((w) => w.includes("looped.md"))).toEqual(["warning incidents/looped.md [fields] `fields` can't be read: two keys are the same text, or an alias (`*`) puts a value in itself or makes it too long"]);
      }
    }
  });
});

describe("the config's file", () => {
  it("has its options as they're written, as a page has its values", () => {
    const parse = (options: string) => parseConfig(`github: { org: acme }\ncollections:\n  - folder: x\n    fields:\n      v: { type: select, options: ${options} }\n`).collections[0]!.fields[0]!.options;
    expect(parse("[1.0, 2, 007, 1e3, yes, true]")).toEqual(["1.0", "2", "007", "1e3", "yes", "true"]);
    expect(() => parse("[1.0, 1.0]")).toThrow(/`1.0` is listed twice/);
    expect(() => parse("[[a]]")).toThrow(/invalid \.knowledge\/config\.yaml: collections\.0/);
    expect(() => parseConfig('github: { org: acme }\nx: { 1: a, "1": b }\ncollections: []\n')).toThrow(/invalid \.knowledge\/config\.yaml/);
  });
});

describe("lint", () => {
  it("warns of each value that doesn't fit, a field there isn't, and nothing else", () => {
    expect(warnings(incidents())).toEqual([
      "warning incidents/odd.md [fields] `fields.severity` is `sev9`, and must be one of `sev1`, `sev2`, `sev3`",
      "warning incidents/odd.md [fields] `fields.started` is `last week`, and must be a date, as YYYY-MM-DD",
      "warning incidents/odd.md [fields] `fields.services` is `payments`, and must be a list of at most 50 entries, each one line of at most 200 characters",
      "warning incidents/odd.md [fields] `fields.minutes` is `an hour`, and must be a number",
      "warning incidents/odd.md [fields] `fields.reviewed` is `maybe`, and must be `true` or `false`",
      "warning incidents/odd.md [fields] `fields.cause` is `a, b`, and must be one line of text, at most 500 characters",
      "warning incidents/odd.md [fields] `incidents` has no field `colour`: its fields are `severity`, `started`, `services`, `minutes`, `reviewed`, `cause`",
    ]);
  });

  it("warns of fields no collection shows, unless the config keeps the key for a site generator", () => {
    const files = { "knowledge/runbooks/x.md": page({ id: "rb-x", type: "runbook", fields: { severity: "sev1" } }), "knowledge/incidents/index.md": page({ id: "incidents", owner_team: "devex", fields: { severity: "sev1" } }) };
    const root = incidents({ files });
    const said = "[fields] no collection in .knowledge/config.yaml has this page, so its `fields` aren't shown";
    expect(warnings(root).filter((w) => !w.includes("odd.md"))).toEqual([`warning incidents/index.md ${said}`, `warning runbooks/x.md ${said}`]);
    declare(root, []);
    addFiles(root, { ".knowledge/config.yaml": "format: 1\ngithub: { org: acme }\nfrontmatter: { extra_fields: [fields] }\n" });
    // Nor of what a generator keeps there that isn't a map: no collection reads it.
    addFiles(root, { "knowledge/runbooks/y.md": page({ id: "rb-y", type: "runbook", fields: ["a"] }) });
    expect(warnings(root)).toEqual([]);
  });

  it("warns of a collection with no page in it", () => {
    const other: Declared = { ...INCIDENTS, folder: "knowledge/incidents" };
    expect(warnings(incidents({ collections: [other] })).filter((w) => w.includes("[collections]"))).toEqual(["warning .knowledge/config.yaml [collections] collections names `knowledge/incidents`, where there's no page: a folder is given by its path under knowledge/"]);
  });
});
