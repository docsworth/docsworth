import { describe, expect, it } from "vitest";
import { type Column, fitColumns } from "../src/core/notion-tables.js";
import { nameProblem, valueOf } from "../src/core/page-fields.js";

const fit = (...columns: [string, ...string[]][]) => fitColumns(columns.map(([name, ...values]): Column => ({ name, values })));
const types = (...columns: [string, ...string[]][]) => Object.fromEntries(fit(...columns).map((f) => [f.def.name, f.def.options ? [f.def.type, ...f.def.options] : f.def.type]));

describe("the fields a database's columns make", () => {
  it("reads each type by its values, and writes them as a page has them", () => {
    const f = fit(
      ["Severity", "sev1", "sev2", "", "sev1"],
      ["Started", "October 12, 2026", "", "March 3, 2026", "January 31, 2025"],
      ["Reviewed", "Yes", "No", "No", "Yes"],
      ["Minutes", "47", "7.5", "", "-3"],
      ["Tags", "ops, db", "ops", "", ""],
      ["Cause", "A poison message", "A full disk", "Nobody knows", ""],
    );
    expect(f.map((x) => [x.column, x.def, x.written])).toEqual([
      ["Severity", { name: "severity", type: "select", options: ["sev1", "sev2"] }, ["sev1", "sev2", "", "sev1"]],
      ["Started", { name: "started", type: "date" }, ["2026-10-12", "", "2026-03-03", "2025-01-31"]],
      ["Reviewed", { name: "reviewed", type: "checkbox" }, ["true", "false", "false", "true"]],
      ["Minutes", { name: "minutes", type: "number" }, ["47", "7.5", "", "-3"]],
      ["Tags", { name: "tags", type: "list" }, [["ops", "db"], ["ops"], "", ""]],
      ["Cause", { name: "cause", type: "text" }, ["A poison message", "A full disk", "Nobody knows", ""]],
    ]);
  });

  it("is a select where a few values repeat, or by its name, and never for people", () => {
    expect(types(["Status", "Done", "To do", "Doing"])).toEqual({ status: ["select", "Done", "To do", "Doing"] });
    expect(types(["Area", "Web", "Web", "API", "API"])).toEqual({ area: ["select", "Web", "API"] });
    expect(types(["Area", "Web", "API", "Mail"])).toEqual({ area: "text" });
    for (const people of ["Assignee", "Owner", "Reported by", "Created by", "Author", "DRI", "Reviewer", "Manager", "On-call", "Approver", "Engineer", "Contact", "Requester", "Who"]) expect(Object.values(types([people, "Ana", "Ana", "Bo", "Bo"]))).toEqual(["text"]);
    // Nor a list, though one can be with another: whoever is assigned would say which it is.
    expect(types(["Assignee", "Ana", "Bo", "Bo, Ana"])).toEqual({ assignee: "text" });
    // Nor for a column the CSV leaves out, as it does people.
    expect(fitColumns([{ name: "Area", values: ["Ana", "Ana"], unlisted: true }])[0]!.def).toEqual({ name: "area", type: "text" });
    // A value no option can be, and more of them than a board is for.
    expect(types(["Status", "a/b.md", "a/b.md"])).toEqual({ status: "text" });
    expect(types(["Status", ...Array.from({ length: 13 }, (_, i) => `s${i}`)])).toEqual({ status: "text" });
  });

  it("is a list only where the parts of a value are values elsewhere", () => {
    expect(types(["Services", "web, db", "db", "web"])).toEqual({ services: "list" });
    expect(types(["Who", "Doe, Jane", "Roe, Rick", "Poe, Pat"])).toEqual({ who: "text" });
    expect(types(["Note", "yes, but later", "no"])).toEqual({ note: "text" });
    // Nor where no part is ever a value by itself, however often each turns up: a day with its time, a town with its state.
    const days = ["October 12, 2026 9:00 AM", "October 12, 2026 5:00 PM", "October 13, 2026 9:00 AM", "October 13, 2026 5:00 PM"];
    expect(types(["Starts", ...days], ["Town", "Austin, TX", "Dallas, TX", "Austin, MN", "Dallas, MN"])).toEqual({ starts: "text", town: "text" });
    // Tags are, whatever they look like.
    expect(fit(["Tags", "2025", "2026", "2026"])[0]).toMatchObject({ def: { type: "list" }, written: [["2025"], ["2026"], ["2026"]] });
    // The same words again are no second value: a place, a person or an amount with a comma in it, said twice.
    for (const [a, b] of [["Austin, TX", "Berlin, DE"], ["Doe, Jane", "Roe, Rick"], ["1,000, 2,000", "2,000, 1,000"]] as const) expect(types(["Who", a, a, b, b])).not.toEqual({ who: "list" });
  });

  it("is a date, a number or a checkbox only where every value is one, else what was written", () => {
    expect(types(["When", "October 12, 2026", "October 12, 2026 3:00 PM"])).toEqual({ when: "text" });
    expect(types(["When", "February 30, 2026", "March 1, 2026"])).toEqual({ when: "text" });
    expect(types(["When", "10/12/2026", "03/04/2026"])).toEqual({ when: "text" }); // whose month?
    expect(types(["No.", "x", "y"])).toEqual({}); // `no` is a word some YAML readers take for false
    expect(fit(["Code", "007", "12", "1.10"])[0]).toMatchObject({ def: { type: "text" }, written: ["007", "12", "1.10"] });
    // One past what a number is kept as, and one no line of text can hold.
    expect(types(["Big", "1e+21", "3"], ["Tab", "a\tb", "c"])).toEqual({ big: "text" });
    expect(types(["Works", "Yes", "", "No"])).toEqual({ works: "text" }); // a checkbox always says one
  });

  it("leaves out a column that's empty, whose name no field can have, or that another already has", () => {
    expect(types(["Empty", "", ""], ["负责人", "a", "b"], ["Title", "x", "y"], ["Constructor", "x", "y"], ["Due date", "x", "y"], ["Due-Date", "z", "w"])).toEqual({ due_date: "text" });
    expect(fit(["Due date", "x"], ["Due-Date", "z"]).map((f) => f.column)).toEqual(["Due date"]);
    // A sign in a name says what the values are in, and no field's name can have one.
    expect(types(["Cost ($)", "5", "6"], ["Reliability %", "99", "98"], ["C++", "x", "y"], ["Issue #", "1", "2"], ["Size (GB)", "5", "6"])).toEqual({ size_gb: "number" });
    expect(types(["Área de café", "x", "y"], ["Works? (yes/no)", "x", "y"], [`${"long ".repeat(9)}name`, "x", "y"])).toEqual({ area_de_cafe: "text", works_yes_no: "text" });
  });

  it("gives only what the field's own rule takes, at most 30 of them", () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const V = ["", "Yes", "No", "1", "1.10", "x", "a, b", "a", "b", "October 1, 2026", "yes", "null", "~", "- x", "a: b", "#", "*x*", "a/b.md", "https://x.example", "\u00e9", "x".repeat(120), "2026-01-01"];
    const N = ["Status", "Tags", "Owner", "A", "B c", "D?", "type", "on", "", "1st"];
    const seen = new Set<string>();
    for (let i = 0; i < 4000; i++) {
      const rows = 1 + rnd(6);
      const from = rnd(N.length);
      const columns = Array.from({ length: 1 + rnd(5) }, (_, c) => ({ name: N[(from + c) % N.length]!, values: Array.from({ length: rows }, () => V[rnd(V.length)]!) }));
      seen.add(JSON.stringify(columns));
      for (const f of fitColumns(columns)) {
        expect(nameProblem(f.def.name)).toBeNull();
        const given = columns.find((c) => c.name === f.column)!.values;
        f.written.forEach((w, r) => {
          expect(w === "").toBe(given[r] === "");
          if (w !== "") expect(valueOf(f.def, w)).toHaveProperty("value");
        });
      }
    }
    expect(seen.size).toBeGreaterThan(3900);
    expect(fitColumns(Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, values: ["x"] })))).toHaveLength(30);
  });
});
