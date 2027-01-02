import { describe, expect, it } from "vitest";
import { splitFrontmatter } from "../src/core/frontmatter.js";
import type { Source } from "../src/core/schema.js";
import { checkFields, NOT_NAMED, setSources, WriteError } from "../src/core/writes.js";

// `propose_edit`'s `frontmatter.sources`: files named or no longer, every other byte of the page kept.

const C1 = "a".repeat(40);
const C2 = "b".repeat(40);
const DIGITS = "1".repeat(40);
const src = (path: string, commit = C1, repo = "acme/infra"): Source => ({ repo, path, commit });
const HEAD = "title: T\nid: t\ntype: runbook\nstatus: canonical\nowner_team: platform\nlast_verified: 2026-10-14 # by hand\nreview_every: 90d";
const LIST = `sources:\n  - repo: acme/infra\n    path: a.sh\n    commit: ${C1}\n  - repo: acme/infra\n    path: b.sh\n    commit: ${C2}`;
const pageOf = (yaml: string, eol = "\n") => `---\n${yaml}\n---\n\n# Body\n\nsources: none\n`.replace(/\n/g, eol);
const sourcesOf = (text: string) => splitFrontmatter(text).data!.sources;
const said = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    if (err instanceof WriteError) return err.message;
    throw err;
  }
  return null;
};

describe("setSources", () => {
  it("adds the field as the last lines of the block, and to a list that's there", () => {
    expect(setSources(pageOf(HEAD), { add: [src("a.sh"), src("b.sh", C2)], remove: [] })).toBe(pageOf(`${HEAD}\n${LIST}`));
    expect(setSources(pageOf(`${HEAD}\n${LIST}\nacl: internal`), { add: [src("c d.sh", DIGITS)], remove: [] })).toBe(pageOf(`${HEAD}\n${LIST}\n  - repo: acme/infra\n    path: c d.sh\n    commit: "${DIGITS}"\nacl: internal`));
  });

  it("stops naming a file, keeps the others' commits, and takes the field away with its last", () => {
    const text = pageOf(`${HEAD}\n${LIST}\nacl: internal # everyone`);
    expect(sourcesOf(setSources(text, { add: [], remove: [{ repo: "ACME/infra", path: "a.sh" }] }))).toEqual([src("b.sh", C2)]);
    expect(setSources(text, { add: [], remove: [src("a.sh"), src("b.sh")] })).toBe(pageOf(`${HEAD}\nacl: internal # everyone`));
    expect(setSources(pageOf(`${HEAD}\n${LIST}`), { add: [], remove: [src("a.sh"), src("b.sh")] })).toBe(pageOf(HEAD));
    expect(sourcesOf(setSources(text, { add: [src("c.sh")], remove: [src("a.sh")] }))).toEqual([src("b.sh", C2), src("c.sh")]);
  });

  it("changes nothing for a file named already, whatever commit it was looked up at", () => {
    const text = pageOf(`${HEAD}\n${LIST}`);
    expect(setSources(text, { add: [src("a.sh", C2), src("b.sh", C1, "Acme/Infra")], remove: [] })).toBe(text);
  });

  it("keeps Windows line endings, and writes a list in brackets again as lines", () => {
    expect(setSources(pageOf(`${HEAD}\nacl: internal`, "\r\n"), { add: [src("a.sh"), src("b.sh", C2)], remove: [] })).toBe(pageOf(`${HEAD}\nacl: internal\n${LIST}`, "\r\n"));
    const flow = `sources: [{ repo: acme/infra, path: a.sh, commit: ${C1} },\n  { "repo": 'acme/infra', path: b.sh, commit: ${C2} }]`;
    expect(setSources(pageOf(`${HEAD}\n${flow}\nacl: internal`), { add: [src("c.sh")], remove: [] })).toBe(pageOf(`${HEAD}\n${LIST}\n  - repo: acme/infra\n    path: c.sh\n    commit: ${C1}\nacl: internal`));
    expect(sourcesOf(setSources(pageOf(`${HEAD}\nsources: []`), { add: [src("a.sh")], remove: [] }))).toEqual([src("a.sh")]);
  });

  it("refuses a list it would lose something of, saying where to change it instead", () => {
    const refused = /can't be changed file by file; change it in the page's text with `edits` instead/;
    const lists = {
      "a comment between": `sources:\n  # the script\n  - repo: acme/infra\n    path: a.sh\n    commit: ${C1}`,
      "a comment on a line": `sources:\n  - repo: acme/infra\n    path: a.sh # the script\n    commit: ${C1}`,
      "a comment on the last line": `sources:\n  - repo: acme/infra\n    path: a.sh\n    commit: ${C1} # pinned`,
      "a comment on the key's line": `sources: # files\n  - repo: acme/infra\n    path: a.sh\n    commit: ${C1}`,
      "a comment after the bracket": `sources: [{ repo: acme/infra, path: a.sh, commit: ${C1} }] # one`,
      "a tag": `sources: !!seq\n  - repo: acme/infra\n    path: a.sh\n    commit: ${C1}`,
      "not a list": "sources: a.sh",
      "an empty field": "sources:",
      "a short commit": "sources:\n  - repo: acme/infra\n    path: a.sh\n    commit: abc1234",
    };
    for (const [what, list] of Object.entries(lists)) expect(said(() => setSources(pageOf(`${HEAD}\n${list}\nacl: internal`), { add: [src("c.sh")], remove: [] })), what).toMatch(refused);
    // One that belongs to the field after it isn't the list's.
    const next = pageOf(`${HEAD}\n${LIST}\n# who sees it\nacl: internal`);
    expect(setSources(next, { add: [], remove: [src("a.sh"), src("b.sh")] })).toBe(pageOf(`${HEAD}\n# who sees it\nacl: internal`));
    // Whose text it is, after the caller's own `edits`; and an anchor, refused as any field by field change is.
    expect(said(() => setSources(pageOf(`${HEAD}\nsources: x`), { add: [src("c.sh")], remove: [] }, "edits"))).toMatch(/after your `edits`, can't be changed/);
    expect(said(() => setSources(pageOf(`${HEAD}\nsources: &s\n  - repo: acme/infra\n    path: a.sh\n    commit: ${C1}`), { add: [src("c.sh")], remove: [] }))).toMatch(/can't be changed field by field/);
  });

  it("refuses a file the page doesn't name, more than 20, and a block over its limit", () => {
    expect(said(() => setSources(pageOf(HEAD), { add: [], remove: [src("a.sh")] }))).toBe(NOT_NAMED);
    expect(said(() => setSources(pageOf(`${HEAD}\n${LIST}`), { add: [], remove: [src("a.sh", C1, "acme/other")] }))).toBe(NOT_NAMED);
    const many = Array.from({ length: 19 }, (_, i) => src(`f${i}.sh`));
    expect(said(() => setSources(pageOf(`${HEAD}\n${LIST}`), { add: many, remove: [] }))).toBe("a page names at most 20 files, and this one would name 21");
    expect(sourcesOf(setSources(pageOf(`${HEAD}\n${LIST}`), { add: many, remove: [src("a.sh")] }))).toHaveLength(20);
    const long = Array.from({ length: 20 }, (_, i) => src(`${i}/${"x".repeat(1000)}`));
    expect(said(() => setSources(pageOf(HEAD), { add: long, remove: [] }))).toBe("frontmatter is over 16 KB");
  });

  it("reads back what it wrote, and refuses a list that doesn't read as asked, or that changes another field", () => {
    const { add, remove } = { add: [src("a.sh")], remove: [] };
    const wrote = (lines: string) => said(() => setSources(pageOf(`${HEAD}\nacl: internal`), { add, remove }, "main", () => `${lines}\n`));
    const good = `sources:\n  - repo: acme/infra\n    path: a.sh\n    commit: ${C1}`;
    expect(wrote(good)).toBeNull();
    for (const bad of [good.replace("a.sh", "b.sh"), good.replace(C1, C2), `${good}\nextra: 1`, `${good}\nacl: security`, "sources: [", `${good}\n---\nmore`, "sources: []"]) expect(wrote(bad), bad).toMatch(/can't be changed file by file/);
    // As a site generator reads it too: `yes` is true in YAML 1.1.
    expect(said(() => setSources(pageOf(HEAD), { add: [src("yes")], remove }, "main", () => `${good.replace("a.sh", "yes")}\n`))).toMatch(/can't be changed file by file/);
  });

  it("on random frontmatter, changes the list as asked and no other byte, or refuses", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
    const paths = ["a.sh", "b c.sh", "- d", "#e", "f: g", "yes", "1e3", "'q'", '"r"', "h#i", "j k: l", "\u00e9/\u{1f600}.md", "[m]", "{n}", "&o", "*p", "!s", "%t", "@u", "`v`", "~", "null", "2026-01-01", "0x1f", "a,b"];
    const others = ["supersedes: [x, y]", "applies_to:\n  - api # one\n  - web", "description: >-\n  two\n  lines", "acl: internal", "# a comment", "  # an indented one", "", "extra: { a: 1 }", 'quoted: "x # y"'];
    const seen = { changed: 0, refused: 0 };
    const cases = new Set<string>();
    for (let n = 0; n < 3000; n++) {
      const eol = pick(["\n", "\n", "\r\n"]);
      const q = (s: string) => (rnd() < 0.5 ? JSON.stringify(s) : `'${s.replace(/'/g, "''")}'`);
      const had = [...new Set(Array.from({ length: Math.floor(rnd() * 4) }, () => pick(paths)))].map((p) => src(p, pick([C1, C2, DIGITS])));
      const note = () => (rnd() < 0.06 ? pick([" # note", "\n  # note"]) : "");
      const flow = rnd() < 0.3;
      // After its last value, on the same line: a line of its own there isn't the list's.
      const end = () => (rnd() < 0.06 ? " # note" : "");
      const indent = pick(["  ", "", "    "]);
      const list = flow
        ? `sources: [${had.map((s) => `{ repo: ${s.repo}, path: ${q(s.path)}, commit: ${q(s.commit)} }`).join(pick([", ", ",\n  "]))}]${end()}`
        : `sources:\n${had.map((s, i) => `${indent}- repo: ${s.repo}${note()}\n${indent}  path: ${q(s.path)}\n${indent}  commit: ${q(s.commit)}${i === had.length - 1 ? end() : note()}`).join("\n")}`;
      const rest = [...HEAD.split("\n"), ...others.filter(() => rnd() < 0.4)];
      const at = Math.floor(rnd() * (rest.length + 1));
      const lines = had.length || flow ? [...rest.slice(0, at), list, ...rest.slice(at)] : rest;
      const text = pageOf(lines.join("\n"), eol);
      const add = [...new Set(Array.from({ length: Math.floor(rnd() * 3) }, () => pick(paths)))].map((p) => src(p, C2));
      const remove = had.filter((h) => rnd() < 0.3 && !add.some((a) => a.path === h.path));
      cases.add(text);
      let out: string;
      try {
        out = setSources(text, { add, remove });
      } catch (err) {
        if (!(err instanceof WriteError)) throw err;
        // Only ever for a comment in the list, which it would lose.
        expect(list, text).toMatch(/# note/);
        seen.refused++;
        continue;
      }
      const want = [...had.filter((h) => !remove.includes(h)), ...add.filter((a) => !had.some((h) => h.path === a.path))];
      expect(sourcesOf(out) ?? [], text).toEqual(want);
      // The rest of the page, line for line: what's left with the list taken out of each.
      const without = (t: string, l: string) => (l ? t.replace(`${l.replace(/\n/g, eol)}${eol}`, "") : t);
      const written = want.length && out !== text ? out.slice(out.indexOf(`sources:${eol}`), out.indexOf(eol, out.lastIndexOf("    commit: ")) + eol.length) : "";
      if (out !== text) {
        seen.changed++;
        expect(written ? out.replace(written, "") : out, text).toBe(without(text, had.length || flow ? list : ""));
      }
    }
    expect(cases.size).toBeGreaterThan(2500);
    expect(seen.changed).toBeGreaterThan(1500);
    expect(seen.refused).toBeGreaterThan(50);
  });
});

describe("checkFields: `sources`", () => {
  const check = (sources: unknown) => said(() => checkFields({ sources }));
  it("takes files to add and to remove, alone or with the other fields", () => {
    const f = { repo: "acme/infra", path: "a.sh" };
    expect(checkFields({ sources: { add: [f] } })).toEqual({ sources: { add: [f], remove: [] } });
    expect(checkFields({ title: "T", sources: { remove: [f] } })).toEqual({ title: "T", sources: { add: [], remove: [f] } });
  });

  it("refuses any other shape, by name, and a commit someone gives", () => {
    const f = { repo: "acme/infra", path: "a.sh" };
    const shape = "`sources` must be `{ add, remove }`, each a list of files as `path`, and `repo` where it isn't the knowledge repository";
    for (const bad of [null, [], [f], "a.sh", {}, { set: [f] }, { add: [f], commit: C1 }]) expect(check(bad), JSON.stringify(bad)).toBe(shape);
    expect(check({ add: [] })).toBe("`sources` names no file to add or remove");
    expect(check({ add: [{ ...f, commit: C1 }] })).toBe("`sources.add[0]` has an unknown key `commit`");
    expect(check({ add: ["a.sh"] })).toBe("`sources.add[0]` must be a mapping with `path`, and `repo` where it isn't the knowledge repository");
    expect(check({ remove: "a.sh" })).toBe("`sources.remove` must be a list of entries, each with `path`, and `repo` where it isn't the knowledge repository");
    expect(check({ add: [{ repo: "infra", path: "a.sh" }] })).toBe("`sources.add[0].repo` must be a repository as `owner/name`");
    expect(check({ add: [f, { repo: "ACME/infra", path: "a.sh" }] })).toBe("`sources.add[1]` names the same file as `sources.add[0]`");
    expect(check({ add: [f], remove: [{ repo: "ACME/infra", path: "a.sh" }] })).toBe("`sources` has one file in both `add` and `remove`");
    expect(check({ add: Array.from({ length: 21 }, (_, i) => ({ ...f, path: `${i}` })) })).toBe("`sources.add` lists more than 20 files");
  });
});
