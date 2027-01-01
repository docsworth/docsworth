import { describe, expect, it } from "vitest";
import { convertNotionExport, type ExportFile, readCsv } from "../src/core/notion-export.js";

// A database's table goes only where its pages say all it did. So, on random exports: with tables on, each page is the page it is with
// them off, less the lines that are its fields now, and every cell of a CSV whose table went is on that row's own page.

const COLUMNS = ["Status", "Tags", "Owner", "Due date", "Done?", "Notes", "Note", "Status ", "Cost ($)", "A: b", "", "type"];
const VALUES = [
  ["Open", "Done", "Open", ""],
  ["October 1, 2026", "March 30, 2025", "February 30, 2026", ""],
  ["October 1, 2026 9:00 AM", "October 1, 2026 \u2192 October 3, 2026", ""],
  ["Yes", "No"],
  ["1", "-5", "5", "007", "1.10", ">10", ""],
  ["ops", "db", "ops, db", "db, web", ""],
  ["plain words", "- dash", "---", "...", "yes", "null", "*bold*", "`code`", "a_b", "\u2705 Done", "Done", "CI/CD", "Austin, TX", "tail\\", "x".repeat(130), "https://x.example/a", "[a](b)", ""],
  ["First\nStatus: no", "First\nOwner: Ana\nlast", "One\n\ntwo", "see a/b\n\nthen c/d", ""],
];
const PEOPLE = ["Ana", "Bo Li, Ana", ""];
const TITLES = ["Deploy", "Sync", "Sync", "Untitled", "a, b", "Notes", "Caf\u00e9", "Readme"];

function exports(seed: number) {
  let state = seed;
  const int = (n: number) => (state = (state * 48271) % 2147483647) % n;
  const pick = <T>(a: readonly T[]) => a[int(a.length)]!;
  const id = () => Array.from({ length: 32 }, () => "0123456789abcdef"[int(16)]).join("");
  const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
  return () => {
    const files: Record<string, string> = {};
    const [db, other] = [id(), id()];
    files[`Other ${other}.md`] = "# Other\n";
    const from = int(COLUMNS.length);
    const columns = Array.from({ length: 1 + int(4) }, (_, i) => ({ name: COLUMNS[(from + i * 5) % COLUMNS.length]!, people: int(8) === 0, values: pick(VALUES), relation: int(8) === 0 }));
    const rows = Array.from({ length: 1 + int(5) }, () => ({ title: pick(TITLES), id: id(), values: columns.map((c) => (c.people ? pick(PEOPLE) : c.relation ? pick(["", "Other"]) : pick(c.values))) }));
    const at = (c: number, v: string, up: string) => (v && columns[c]!.relation && !columns[c]!.people ? `${v} (${up}Other%20${other}.md)` : v);
    // Now and then the two don't say the same, or the page has words of its own that look like a property.
    const csv = [["Name", ...columns.map((c) => c.name || "Property")], ...rows.map((r) => [r.title, ...r.values.map((v, c) => (columns[c]!.people ? "" : int(40) === 0 ? pick(VALUES[6]!) : at(c, v, "")))])];
    files[`DB ${db}_all.csv`] = csv.map((r) => r.map(q).join(",")).join("\n");
    for (const r of rows) {
      const said = r.values.flatMap((v, c) => (v && int(40) ? [`${columns[c]!.name.trim()}: ${at(c, v, "../")}`] : []));
      files[`DB/${r.title} ${r.id}.md`] = [`# ${r.title}`, "", ...(said.length ? [...said, ""] : []), ...(int(12) === 0 ? [`${pick(columns).name.trim()}: our own words 5.`, ""] : []), "Body.", ""].join("\n");
    }
    return files;
  };
}

const convert = (files: Record<string, string>, tables: boolean) => {
  const all = Object.entries(files).map(([path, t]): ExportFile => ({ path, size: Buffer.byteLength(t), read: () => Buffer.from(t) }));
  return convertNotionExport(all, "knowledge/notion", { ids: new Set(), paths: new Set(), notion: new Map() }, {}, tables ? { max: 50, taken: new Set() } : null);
};
/** Words, signs and all, however they're marked. */
const bare = (s: string) => s.normalize("NFC").replace(/<br>/g, " ").replace(/[\s*_`~\\[\]()]+/g, "");
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

describe("random databases", () => {
  it.each([1, 2, 3, 4])("say with tables all they say without, seed %i", (seed) => {
    const next = exports(seed * 7919);
    const seen = new Set<string>();
    let [made, fields] = [0, 0];
    for (let n = 0; n < 500; n++) {
      const files = next();
      seen.add(JSON.stringify(files));
      const [on, off] = [convert(files, true), convert(files, false)];
      expect(on.pages.map((p) => p.from)).toEqual(off.pages.map((p) => p.from));
      const table = on.tables[0];
      made += on.tables.length;
      for (const [i, page] of on.pages.entries()) {
        if (!page.path.startsWith(`${table?.path ?? "-"}/`)) expect(page).toEqual({ ...off.pages[i]!, attachments: [] });
        else if (!page.path.endsWith("/index.md")) {
          const now = page.body.split("\n");
          const gone = off.pages[i]!.body.split("\n").filter((l) => !(now[0] === l && now.shift() !== undefined));
          expect(now.join("")).toBe("");
          // Each line that's gone is a field, saying what it said.
          const said = Object.entries(page.fields ?? {}).map(([name, v]) => {
            const { type } = table!.fields.find((f) => f.name === name)!;
            return bare(String(type === "date" ? day(v as string) : type === "checkbox" ? (v === "true" ? "Yes" : "No") : Array.isArray(v) ? v.join(", ") : v));
          });
          fields += said.length;
          const lines = gone.filter(Boolean).map((l) => bare(l.replace(/^- (?:\*\*.*?:\*\* ?)?/, "")));
          expect(lines.sort(), JSON.stringify(files, null, 1)).toEqual(said.sort());
        }
      }
      if (!table) continue;
      // And every cell of the CSV is said by some page of that row's name.
      for (const [title, ...cells] of readCsv(files[Object.keys(files).find((f) => f.endsWith("_all.csv"))!]!).slice(1)) {
        const pages = on.pages.filter((p) => p.title === title).map((p) => bare(`${p.body.replace(/^- /gm, "")} ${JSON.stringify(p.fields ?? {})} ${Object.values(p.fields ?? {}).map((v) => (/^\d{4}-\d\d-\d\d$/.test(String(v)) ? day(String(v)) : v === "true" ? "Yes" : v === "false" ? "No" : String(v).replace(/,/g, ", "))).join("\n")}`));
        for (const c of cells) if (c && !/\.md\)|\]\(/.test(c)) expect(pages.some((p) => p.includes(bare(c))), `${title}: ${c}\n${JSON.stringify(files, null, 1)}`).toBe(true);
      }
    }
    expect(seen.size).toBe(500);
    expect(made).toBeGreaterThan(50);
    expect(fields).toBeGreaterThan(100);
  });
});
