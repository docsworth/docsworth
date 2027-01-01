import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { splitFrontmatter } from "../src/core/frontmatter.js";
import { type Collection, type FieldDef, valueOf, type Written } from "../src/core/page-fields.js";
import { isPage, parsePage } from "../src/core/repo.js";
import { checkFields, checkPageFields, setPageFields } from "../src/core/writes.js";
import { rng } from "./acl-oracle.js";

// setPageFields: one value of a page's `fields` changed, and every other byte as it was.

const INCIDENTS: Collection = {
  folder: "incidents",
  fields: [
    { name: "severity", type: "select", options: ["sev1", "sev2", "1", "yes"] },
    { name: "started", type: "date" },
    { name: "services", type: "list" },
    { name: "minutes", type: "number" },
    { name: "reviewed", type: "checkbox" },
    { name: "cause", type: "text" },
  ],
};
const HEAD = "title: T\nid: in-t\ntype: guide\nstatus: canonical\nowner_team: devex\nlast_verified: 2026-10-15\nreview_every: 90d\n";
const file = (fields: string, tail = "") => `---\n${HEAD}${fields}${tail}---\n# T\n\nfields:\n  severity: sev1\n`;
const set = (text: string, changes: Record<string, Written | null>) => setPageFields(text, changes, INCIDENTS);

describe("setPageFields", () => {
  it.each<[string, string, Record<string, Written | null>, string]>([
    ["adds `fields` with the first, in the collection's order", "", { cause: "A cable", severity: "sev1", services: ["a", "b, c"], minutes: "7.5", reviewed: "true", started: "2026-10-12" }, 'fields:\n  severity: sev1\n  started: 2026-10-12\n  services: [a, "b, c"]\n  minutes: 7.5\n  reviewed: true\n  cause: A cable\n'],
    ["changes a value alone, its comment kept", "fields:\n  severity: sev2   # for now\n  cause: 'x'\n", { severity: "sev1" }, "fields:\n  severity: sev1   # for now\n  cause: 'x'\n"],
    ["fills one that's empty", "fields:\n  severity:\n  cause: # to do\n", { severity: "sev1", cause: "A cable" }, "fields:\n  severity: sev1\n  cause: A cable # to do\n"],
    ["adds after the last, at the others' indent", "fields:\n    severity: sev1 # x\n    # a note\nsidebar_position: 3\n", { minutes: "3" }, "fields:\n    severity: sev1 # x\n    minutes: 3\n    # a note\nsidebar_position: 3\n"],
    ["adds after a list on lines of its own", "fields:\n  services:\n    - a\n    - b\n", { minutes: "3" }, "fields:\n  services:\n    - a\n    - b\n  minutes: 3\n"],
    ["writes a list on one line, whichever way it was", "fields:\n  services:\n  - a\n  - b\n  minutes: 3\n", { services: ["c"] }, "fields:\n  services: [c]\n  minutes: 3\n"],
    ["changes a list on one line, its comment kept", "fields:\n  services: [a, b] # both\n", { services: ["a"] }, "fields:\n  services: [a] # both\n"],
    ["changes one on one line whose value has a `#`, its comment kept", "fields:\n  services: [C#, b] # the owner's\n", { services: ["a"] }, "fields:\n  services: [a] # the owner's\n"],
    ["changes one on several lines in brackets", "fields:\n  services: [a,\n    b] # both\n  minutes: 3\n", { services: ["c"] }, "fields:\n  services: [c] # both\n  minutes: 3\n"],
    ["makes a list of what was text", "fields:\n  services: payments # one\n", { services: ["payments"] }, "fields:\n  services: [payments] # one\n"],
    ["takes one away", "fields:\n  severity: sev1\n  services:\n    - a\n  minutes: 3\n", { services: null }, "fields:\n  severity: sev1\n  minutes: 3\n"],
    ["takes `fields` away with the last", "fields:\n  severity: sev1\n  minutes: 3\nsidebar_position: 3\n", { severity: null, minutes: null }, "sidebar_position: 3\n"],
    ["but not from around a comment", "fields:\n  # why\n  severity: sev1\n", { severity: null }, "fields:\n  # why\n"],
    ["fills a `fields:` with nothing in it", "fields: # soon\nsidebar_position: 3\n", { severity: "sev1" }, "fields: # soon\n  severity: sev1\nsidebar_position: 3\n"],
    ["leaves one that says the same as it's written", 'fields:\n  severity: "sev1"\n  minutes: 3.0\n  reviewed: TRUE\n', { severity: "sev1", minutes: "3", reviewed: "true" }, 'fields:\n  severity: "sev1"\n  minutes: 3.0\n  reviewed: TRUE\n'],
    ["leaves a value of the collection's that doesn't fit, and one it hasn't", "fields:\n  severity: sev9\n  colour: { r: 1 }\n", { minutes: "3" }, "fields:\n  severity: sev9\n  colour: { r: 1 }\n  minutes: 3\n"],
    ["quotes what a YAML 1.1 reader takes for something else", "", { severity: "yes", cause: "2026-10-12", services: ["1", "no", "[x]"] }, 'fields:\n  severity: "yes"\n  services: ["1", "no", "[x]"]\n  cause: "2026-10-12"\n'],
    ["replaces a text over several lines", "fields:\n  cause: >\n    folded\n    twice\n  minutes: 3\n", { cause: "A cable" }, "fields:\n  cause: A cable\n  minutes: 3\n"],
  ])("%s", (_, before, changes, after) => {
    expect(set(file(before), changes)).toBe(file(after));
    // And in a file whose lines end as Windows ends them.
    const crlf = (s: string) => s.replace(/\n/g, "\r\n");
    expect(set(crlf(file(before)), changes)).toBe(crlf(file(after)));
  });

  it.each<[string, string, Record<string, Written | null>, RegExp]>([
    ["a field there isn't", "", { colour: "red" }, /`incidents` has no field `colour`: its fields are `severity`, /],
    ["a value that doesn't fit", "", { severity: "sev9" }, /`fields.severity` must be one of `sev1`/],
    ["an empty one", "", { cause: "" }, /`fields.cause` is empty: give null/],
    ["fields on one line", "fields: { severity: sev1 }\n", { severity: "sev2" }, /can't be changed one by one/],
    ["fields that aren't a map", "fields: [a]\n", { severity: "sev2" }, /can't be changed one by one/],
    ["fields that are a word", "fields: none\n", { severity: "sev2" }, /can't be changed one by one/],
    ["a list with a comment in it", "fields:\n  services:\n    - a # first\n    - b\n", { services: ["c"] }, /can't be changed one by one/],
    ["a list with one beside its last entry", "fields:\n  services:\n    - a\n    - b # until May\n  minutes: 3\n", { services: ["c"] }, /can't be changed one by one/],
    ["a list in brackets with one in it", "fields:\n  services: [a, # first\n    b]\n", { services: ["c"] }, /can't be changed one by one/],
    ["an anchor", "fields:\n  severity: &s sev1\n", { minutes: "3" }, /can't be changed field by field/],
    ["another field that isn't valid", "supersedes: 3\n", { severity: "sev1" }, /`supersedes` isn't valid on the default branch/],
  ])("refuses %s", (_, before, changes, why) => expect(() => set(file(before), changes)).toThrow(why));

  it("refuses what it wrote if it doesn't read back as it was given", () => {
    const wrong = (yaml: string) => () => setPageFields(file("fields:\n  minutes: 3\n"), { cause: "A cable" }, INCIDENTS, "main", () => yaml);
    expect(wrong("Another")).toThrow(/couldn't set `fields.cause` exactly/);
    expect(wrong("A cable\n  minutes: 4")).toThrow(/couldn't set|isn't valid/);
    expect(wrong("A cable\nsidebar_position: 4")).toThrow(/couldn't set/);
    expect(wrong("A cable\n---\n")).toThrow(/couldn't set/);
  });

  it("keeps every other line, over random fields and changes, and undone gives the file back", () => {
    const r = rng(11);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    const texts = ["A cable", "yes", "#1", "a: b", "- x", "it's", '"q"', "[x]", "{a, b}", "a # b", "1.10", "~", "null", "*x", "&x", "trailing ", "ü 🔥", "%x", "@x", "?", "b, c"];
    const some = (def: FieldDef): string | string[] => (def.type === "select" ? pick(def.options!) : def.type === "date" ? pick(["2026-10-12", "2025-01-31"]) : def.type === "number" ? pick(["3", "-7.5", "1000000", "0.001"]) : def.type === "checkbox" ? pick(["true", "false"]) : def.type === "list" ? Array.from({ length: 1 + Math.floor(r() * 3) }, () => pick(texts)) : pick(texts));
    const quote = (s: string) => (r() < 0.5 ? JSON.stringify(s) : `'${s.replace(/'/g, "''")}'`);
    let changed = 0;
    for (let i = 0; i < 800; i++) {
      const eol = r() < 0.3 ? "\r\n" : "\n";
      const indent = pick(["  ", "    ", " "]);
      /** Each field's lines, as the generator wrote them. */
      const parts = new Map<string, string[]>();
      for (const def of [...INCIDENTS.fields].sort(() => r() - 0.5)) {
        if (r() < 0.4) continue;
        const v = some(def);
        const after = r() < 0.3 ? "  # c" : "";
        if (typeof v !== "string" && r() < 0.5) parts.set(def.name, [`${indent}${def.name}:`, ...v.map((x) => `${indent}  - ${quote(x)}`)]);
        else parts.set(def.name, [`${indent}${def.name}: ${typeof v === "string" ? (def.type === "text" || def.type === "select" ? quote(v) : v) : `[${v.map(quote).join(", ")}]`}${after}`]);
      }
      const tail = r() < 0.5 ? ["sidebar_position: 3"] : [];
      const block = [...HEAD.trimEnd().split("\n"), ...(parts.size ? ["fields:", ...[...parts.values()].flat()] : []), ...tail];
      const text = `---${eol}${block.join(eol)}${eol}---${eol}# T${eol}`;
      const changes = Object.fromEntries(INCIDENTS.fields.filter(() => r() < 0.4).map((def): [string, Written | null] => [def.name, r() < 0.3 ? null : some(def)]));
      if (!Object.keys(changes).length) continue;
      const out = set(text, changes);
      const was = splitFrontmatter(text).data!.fields as Record<string, unknown> | undefined;
      // Each reads as it was given; and every line of a field that wasn't changed, or of anything else, is there, in its order.
      const now = parsePage("knowledge/incidents/t.md", out);
      if (!isPage(now)) throw new Error(JSON.stringify(now));
      const value = (def: FieldDef, w: Written | undefined) => (w === undefined ? null : valueOf(def, w));
      const before = parsePage("knowledge/incidents/t.md", text) as { fields?: Record<string, Written> };
      for (const def of INCIDENTS.fields) expect(value(def, now.fields?.[def.name]), `${text}\n${JSON.stringify(changes)}\n${out}`).toEqual(def.name in changes ? value(def, changes[def.name] ?? undefined) : value(def, before.fields?.[def.name]));
      const kept = [...HEAD.trimEnd().split("\n"), ...[...parts].filter(([name]) => !(name in changes)).flatMap(([, lines]) => lines), ...tail, "---", "# T"];
      let from = 0;
      const lines = out.split(eol);
      for (const line of kept) expect((from = lines.indexOf(line, from) + 1), `${line}\n${out}`).toBeGreaterThan(0);
      expect(lines.length - kept.length, out).toBeLessThanOrEqual(3 + Object.keys(changes).length * 4);
      parseYaml(out.split("---")[1]!, { version: "1.1" });
      if (out !== text) changed++;
      // Set back to what it was, it says what it said.
      const back = Object.fromEntries(Object.keys(changes).map((name) => [name, before.fields?.[name] ?? null]));
      expect(splitFrontmatter(set(out, back)).data!.fields ?? {}).toEqual(was ?? {});
    }
    expect(changed).toBeGreaterThan(400);
  }, 60_000);
});

describe("what a tool is given", () => {
  it("is each value as a page would have it, and `fields` is a key only to someone told of a collection", () => {
    expect(checkPageFields({ a: 1, b: true, c: ["x"], d: null, e: "1.10" }, "fields")).toEqual({ a: "1", b: "true", c: ["x"], d: null, e: "1.10" });
    for (const bad of [{ a: { b: 1 } }, { a: [1] }, { a: undefined }, {}, [], "x", null]) expect(() => checkPageFields(bad, "fields")).toThrow(/^`fields/);
    expect(checkFields({ fields: { a: 1 } }, undefined, true)).toEqual({ fields: { a: "1" } });
    expect(() => checkFields({ fields: { a: 1 } })).toThrow("`frontmatter` takes only title, type, status, review_every, description, source_of_truth, sources and supersedes");
  });
});
