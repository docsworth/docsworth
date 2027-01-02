import { describe, expect, it } from "vitest";
import { openingView, type View, viewOf, viewText } from "../src/core/collection-view.js";
import { ConfigSchema } from "../src/core/config.js";
import { addressKey } from "../src/core/mirror-view.js";
import { textFor } from "../src/core/page-text.js";
import { ANYONE } from "../src/core/page-templates.js";
import { choicesOf, type Collection, collectionAt, compareValues, type FieldDef, fieldLabel, isValue, couldName, optionProblem, valueOf, type Written } from "../src/core/page-fields.js";
import type { Repo } from "../src/core/repo.js";
import { fuzzRepo, routeRepo } from "./acl-fuzz-fixture.js";
import { type Rng, rng } from "./acl-oracle.js";
import { mirrorPage } from "./mirror-helpers.js";

// What a field's value may be, which collection a page is in, and a view as an address holds it: one file, read by
// lint, the server and the web app.

const def = (type: FieldDef["type"], options?: string[]): FieldDef => ({ name: "f", type, ...(options ? { options } : {}) });

describe("a value", () => {
  it.each<[FieldDef, Written, unknown]>([
    [def("text"), "A cable", "A cable"],
    [def("text"), "1.10", "1.10"], // a version: as it's written, not the number YAML makes of it
    [def("text"), "", null],
    [def("text"), "two\nlines", "bad"],
    [def("text"), "x".repeat(501), "bad"],
    [def("text"), ["a"], "bad"],
    [def("number"), "95", 95],
    [def("number"), "-7.50", -7.5],
    [def("number"), "1e3", 1000],
    [def("number"), "-0", 0],
    [def("number"), "an hour", "bad"],
    [def("number"), "0x10", "bad"],
    [def("number"), "9007199254740993", "bad"], // it can't be told from its neighbours
    [def("number"), "1e999", "bad"],
    [def("date"), "2026-10-12", "2026-10-12"],
    [def("date"), "2026-02-30", "bad"],
    [def("date"), "last week", "bad"],
    [def("checkbox"), "true", true],
    [def("checkbox"), "False", false],
    [def("checkbox"), "yes", "bad"],
    [def("select", ["sev1", "1"]), "sev1", "sev1"],
    [def("select", ["sev1", "1"]), "1", "1"],
    [def("select", ["sev1"]), "Sev1", "bad"],
    [def("select", ["sev1"]), "constructor", "bad"],
    [def("list"), ["a", "b, c"], ["a", "b, c"]],
    [def("list"), [], null],
    [def("list"), "a", "bad"],
    [def("list"), ["a", ""], "bad"],
    [def("list"), Array.from({ length: 51 }, String), "bad"],
    [def("text"), { odd: '{"a":"b"}' }, "bad"],
    [def("list"), { odd: '[["a"]]' }, "bad"],
  ])("%o given %o is %o", (field, written, want) => {
    const read = valueOf(field, written);
    if (want === null) expect(read).toBeNull();
    else if (want === "bad") expect(read).toEqual({ problem: expect.stringMatching(/^must be /) });
    else expect(read).toEqual({ value: want });
  });

  it("compares by its type: options as they're declared, digits in a text by value", () => {
    const sorted = (field: FieldDef, xs: (string | number | boolean | string[])[]) => [...xs].sort((a, b) => compareValues(field, a, b));
    expect(sorted(def("select", ["high", "low"]), ["low", "high"])).toEqual(["high", "low"]);
    expect(sorted(def("number"), [10, 9, -1])).toEqual([-1, 9, 10]);
    expect(sorted(def("text"), ["step 10", "step 9"])).toEqual(["step 9", "step 10"]);
    expect(sorted(def("checkbox"), [true, false])).toEqual([false, true]);
    expect(sorted(def("date"), ["2026-10-02", "2025-12-30"])).toEqual(["2025-12-30", "2026-10-02"]);
  });

  it("is what was asked for: the same, or one of a list's", () => {
    expect([isValue("a", "a"), isValue(["a", "b"], "b"), isValue(["a", "b"], ["b", "a"]), isValue(["a"], "A"), isValue(undefined, "a"), isValue(1, "1")]).toEqual([true, true, true, false, false, false]);
  });

  it("names its field as a person reads it", () => {
    expect([fieldLabel("severity"), fieldLabel("on_call"), fieldLabel("first-seen")]).toEqual(["Severity", "On call", "First seen"]);
  });
});

describe("the collection a page is in", () => {
  const all = ["incidents", "ops", "ops/incidents", "services"].map((folder) => ({ folder }));
  it.each([
    ["incidents/queue.md", "incidents"],
    ["incidents/2026/queue.md", "incidents"],
    ["incidents/index.md", undefined],
    ["incidents/README.md", undefined],
    ["incidents/2026/index.md", "incidents"],
    // Where Docsworth keeps a service: the page of a folder below the collection's own.
    ["services/payments/index.md", "services"],
    ["ops/incidents/queue.md", "ops/incidents"],
    ["ops/incidents/index.md", undefined], // not the collection's above it either: it's what the folder opens with
    ["ops/notes.md", "ops"],
    ["incidents-old/queue.md", undefined],
    ["incidents.md", undefined],
    ["runbooks/deploy.md", undefined],
  ])("%s: %s", (under, folder) => expect(collectionAt(all, under)?.folder).toBe(folder));
});

const INCIDENTS: Collection = {
  folder: "incidents",
  fields: [
    { name: "severity", type: "select", options: ["sev1", "In progress", "in-progress", "R&D", "🔥", "50%"] },
    { name: "is_done", type: "checkbox" },
    { name: "up", type: "date" },
    { name: "board", type: "select", options: ["is-severity", "table"] },
    { name: "services", type: "list" },
  ],
  sort: "-up",
  group: "severity",
};

describe("a view in an address", () => {
  it("is nothing where it's how the collection opens, and says only what differs", () => {
    const opening = openingView(INCIDENTS);
    expect(opening).toEqual({ group: "severity", sort: { by: "up", down: true }, where: {} });
    expect(viewText(INCIDENTS, opening)).toBe("");
    expect(viewText(INCIDENTS, { ...opening, group: null, where: { severity: "In progress", is_done: "true" } })).toBe("view--table--is-severity--in-progress--is-is_done--true");
  });

  it("reads back as it was, whatever it is, in the letters an address may hold", () => {
    const r = rng(7);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    const seen = new Set<string>();
    for (let i = 0; i < 3000; i++) {
      const where = Object.fromEntries(INCIDENTS.fields.filter((f) => choicesOf(f).length && r() < 0.5).map((f) => [f.name, pick(choicesOf(f))]));
      const view: View = { group: pick([null, "severity", "board"]), sort: { by: pick(["title", "owner_team", "last_verified", ...INCIDENTS.fields.map((f) => f.name)]), down: r() < 0.5 }, where };
      const c = { ...INCIDENTS, ...(r() < 0.5 ? { sort: undefined, group: undefined } : {}) };
      const text = viewText(c, view);
      seen.add(text);
      expect(viewOf(c, text)).toEqual(view);
      // A heading's id has no others, which is what the web app writes after a `#` (packages/ui/test/fields.test.tsx tries it there).
      if (text) expect(text).toMatch(/^view--[\p{L}\p{M}\p{N}_-]+$/u);
    }
    expect(seen.size).toBeGreaterThan(1000);
  });

  it("passes over what the collection hasn't: another's names, an old option, a guess, a heading of the page", () => {
    const opening = openingView(INCIDENTS);
    for (const text of ["", "view", "what-happened", "view--board-colour", "view--board-services", "view--down-colour", "view--is-colour--red", "view--is-severity--sev9", "view--is-severity", "view--is-services--payments", "view--table-x", "view--__proto__--constructor", "t=abc"])
      expect(viewOf(INCIDENTS, text), text).toStrictEqual(opening);
    // What's beside it still counts.
    expect(viewOf(INCIDENTS, "view--is-colour--red--up-title")).toEqual({ ...opening, sort: { by: "title", down: false } });
  });
});

/** Characters that show as nothing, or as another: redaction reads past some, and takes others for what they stand for. */
const ODD = ["\u200b", "\u00ad", "\ufe0f", "\u2060", "\ufeff", "\u034f", "\u061c", "\u180e", "\u17b4", "\u3164", "\u202e", "\u{e0100}", "\u0301", "\u00a0", "\u3002", "\u2024", "\u2044", "\u2215", "\uff0e", "\uff0f", "\uff4d"];
/** One of `names` with an odd character or two put in it, or in place of one of its own. */
function oddly(r: Rng, names: readonly string[]): string {
  const name = [...names[Math.floor(r() * names.length)]!];
  for (let k = 1 + Math.floor(r() * 2); k > 0; k--) name.splice(Math.floor(r() * (name.length + 1)), r() < 0.4 ? 1 : 0, ODD[Math.floor(r() * ODD.length)]!);
  return name.join("");
}
/** The security team's pages by path, by its end, and by name. */
const namesOf = (repo: Repo) => repo.pages.filter((p) => p.acl === "security").flatMap(({ path }) => [path, path.slice(path.indexOf("/") + 1), path.slice(path.lastIndexOf("/") + 1)]);

describe("an option", () => {
  it.each(["sev1", "In progress", "in_progress", "Won't do", "N/A", "24/7", "R&D", "50%", "v1.2", "P1 (paged)", "🔥 now", "a, b", "10:30"])("can be %s", (o) => expect(optionProblem(o)).toBeNull());
  it.each(["security/keys.md", "keys.md", "keys._md", "a.b/c", "x/../y", "[a](b)", "<b>", "https://x.example/a", "http:x", "a&#46;md", "a&period;md", "a%2emd", "pages/900", "0123456789abcdef0123456789abcdef", " x", "", "a\nb", "`x`", "keys.\u200bmd", "k\u00adeys.m\u2060d", "pages\u2044/900"])("can't be %o", (o) => expect(optionProblem(o)).not.toBeNull());

  it("is never what redaction would take for a page, whatever pages are there", () => {
    const { repo, cleanup } = fuzzRepo({ "knowledge/N.md": "security", "knowledge/x/7.md": "security" });
    const mirror = [mirrorPage("SEC", "900", "Secret plan", "x", { acl: "security" }), mirrorPage("SEC", "7", "24", "x", { acl: "security" })];
    const r = rng(3);
    const parts = [...repo.pages.flatMap((p) => p.path.split("/").flatMap((s) => [s, s.replace(/\.md$/, "")])), ".md", "/", ".", "..", " ", "&", "#", "%", "_", "900", "pages", "x", "24", "(", ")", ":", "github.com", "https", "?", "=", "display", "SEC", "Secret plan"];
    let [taken, tried] = [0, 0];
    for (let i = 0; i < 20_000 && taken < 1500; i++) {
      const option = Array.from({ length: 1 + Math.floor(r() * 5) }, () => parts[Math.floor(r() * parts.length)]!).join("");
      tried++;
      if (optionProblem(option)) continue;
      taken++;
      for (const from of ["knowledge/index.md", "knowledge/security/x.md", "knowledge/x/index.md"]) expect(textFor(repo, mirror, from, ANYONE, option), option).toBe(option);
    }
    // And one of those names, with a character in it that doesn't show.
    let odd = 0;
    const names = [...namesOf(repo), "pages/900", "pageId=900", "display/SEC/Secret plan"];
    for (let i = 0; i < 8000; i++) {
      const option = oddly(r, names);
      if (optionProblem(option)) continue;
      odd++;
      expect(textFor(repo, mirror, "knowledge/index.md", ANYONE, option), JSON.stringify(option)).toBe(option);
    }
    cleanup();
    expect(taken).toBeGreaterThan(1000);
    expect(tried - taken).toBeGreaterThan(500);
    expect(odd).toBeGreaterThan(200);
  });
});

describe("a text that can name no page", () => {
  it("is one redaction leaves alone, whatever pages are there, a docs site's and a wiki's too", () => {
    const r = rng(17);
    const old = { acl: "security", url: "https://wiki.acme.example/display/SEC/Old+vault" };
    const mirror = [
      mirrorPage("SEC", "900", "Secret plan", "x", { acl: "security" }),
      { ...mirrorPage("SEC", "0123456789abcdef0123456789abcdef", "Notes", "x", { acl: "security" }), source: "notion" as const },
      mirrorPage("SEC", "7", "Old vault", "x", old),
    ];
    const addresses = mirror.flatMap((m) => addressKey(m) ?? []);
    expect(addresses).toEqual(["wikiacmeexampledisplaysecoldvault"]);
    // Its letters, with a mark or two between them, and one of them full-width, say.
    const marks = [...ODD, " ", "-", "_", "*", "~", "`", ":", "(", ")", ",", '"', "!", "?", "+", "#", "|"];
    const spelled = () => [...(r() < 0.5 ? addresses[0]! : "Wiki acme example display SEC Old vault")].map((c) => (r() < 0.06 ? `${c}${marks[Math.floor(r() * marks.length)]!}` : r() < 0.02 && c !== " " ? String.fromCodePoint(c.codePointAt(0)! + 0xfee0) : c)).join("");
    for (const { repo, cleanup } of [fuzzRepo({ "knowledge/N.md": "security", "knowledge/a.md": "security" }), routeRepo()]) {
      const names = [...new Set(repo.pages.flatMap((p) => p.path.split("/").flatMap((s) => [s, s.replace(/\.md$/, "")])))];
      const parts = [...names, "pages", "900", "x", "display", "SEC", "Secret plan", "Old vault", "wiki", "0123456789abcdef", "github", "http:", " ", "-", "_", "*", "`", "~", "#", ":", ",", "(", ")", '"', "|", "!", "@", "?", ";", "md"];
      for (const wiki of [[], mirror]) {
        const keys = wiki.length ? addresses : [];
        let [taken, redacted] = [0, 0];
        for (let i = 0; i < 6000; i++) {
          const text = i % 3 === 0 ? oddly(r, namesOf(repo)) : i % 3 === 1 ? spelled() : Array.from({ length: 1 + Math.floor(r() * 6) }, () => parts[Math.floor(r() * parts.length)]!).join("");
          const shown = textFor(repo, wiki, i % 2 ? "knowledge/index.md" : "knowledge/security/x.md", ANYONE, text);
          if (shown !== text) redacted++;
          if (couldName(text, keys)) continue;
          taken++;
          expect(shown, JSON.stringify(text)).toBe(text);
        }
        expect(taken).toBeGreaterThan(400);
        // Some of them did name one.
        expect(redacted).toBeGreaterThan(wiki.length ? 1000 : 50);
      }
      cleanup();
    }
    // And what it does leave alone is told from what it doesn't.
    for (const text of ["knowledge/security/x.md", "a.md", "a&#46;md", "a%2emd", "[x](a)", "pageId=900", "0123456789abcdef0123456789abcdef", "01234567-89ab-cdef-0123-456789abcdef"]) expect(couldName(text, []), text).toBe(true);
    for (const text of ["payments", "A retry with no key", "sev1, twice: \u00fc!", "x".repeat(400)]) expect(couldName(text, []), text).toBe(false);
  }, 60_000);
});

describe("the config", () => {
  const parse = (collections: unknown) => {
    const r = ConfigSchema.safeParse({ github: { org: "acme" }, collections });
    return r.success ? r.data.collections : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  };
  const one = (over: object) => parse([{ folder: "incidents", fields: { severity: { type: "select", options: ["sev1", "2"] }, started: { type: "date" } }, ...over }]);

  it("keeps the fields in their order", () => {
    expect(one({ sort: "-started", group: "severity" })).toEqual([{ folder: "incidents", fields: [{ name: "severity", type: "select", options: ["sev1", "2"] }, { name: "started", type: "date" }], sort: "-started", group: "severity" }]);
    expect(parse(undefined)).toEqual([]);
  });

  it.each<[string, object, RegExp]>([
    ["a key it doesn't know", { sorted: "title" }, /sorted/],
    ["a folder that isn't under the root", { folder: "../x" }, /folder: a folder under the knowledge root/],
    ["the root itself", { folder: "" }, /folder/],
    ["a dot folder", { folder: "ops/.git" }, /folder/],
    ["no field", { fields: {} }, /1 to 30 fields/],
    ["too many", { fields: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`f${i}`, { type: "text" }])) }, /1 to 30 fields/],
    ["a name with a capital", { fields: { Severity: { type: "text" } } }, /lowercase letters and digits/],
    ["a name with two marks", { fields: { "a--b": { type: "text" } } }, /lowercase letters and digits/],
    ["a long name", { fields: { ["a".repeat(41)]: { type: "text" } } }, /at most 40/],
    ["a column's name", { fields: { title: { type: "text" } } }, /`title` is a column/],
    ["a name every object has", { fields: { constructor: { type: "text" } } }, /`constructor` can't be a field's name/],
    ["a YAML word", { fields: { on: { type: "text" } } }, /`on` is a word some YAML readers/],
    ["a type there isn't", { fields: { a: { type: "person" } } }, /fields\.a\.type/],
    ["a select with no options", { fields: { a: { type: "select" } } }, /needs its `options`/],
    ["options on another type", { fields: { a: { type: "text", options: ["x"] } } }, /only a `select` field has `options`/],
    ["an option twice", { fields: { a: { type: "select", options: ["1", "1"] } } }, /`1` is listed twice/],
    ["an option that's a path", { fields: { a: { type: "select", options: ["security/keys.md"] } } }, /reads as a link, an address or a file/],
    ["too many options", { fields: { a: { type: "select", options: Array.from({ length: 51 }, String) } } }, /at most 50 options/],
    ["a sort by no field", { sort: "-colour" }, /`-colour` is neither a field here/],
    ["a group by a date", { group: "started" }, /`started` isn't a `select` field here/],
    ["a group by an object's own", { group: "constructor" }, /isn't a `select` field/],
  ])("refuses %s", (_, over, why) => expect(one(over)).toMatch(why));

  it("refuses a folder twice, and too many collections", () => {
    const c = (folder: string) => ({ folder, fields: { a: { type: "text" } } });
    expect(parse([c("a"), c("a")])).toMatch(/`a` is listed twice/);
    expect(parse(Array.from({ length: 51 }, (_, i) => c(`f${i}`)))).toMatch(/at most 50 collections/);
  });
});
