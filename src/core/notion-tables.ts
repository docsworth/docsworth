import { parseDate } from "./duration.js";
import { type FieldDef, MAX_FIELDS, nameProblem, optionProblem, valueOf, type Written } from "./page-fields.js";

// A Notion database's columns as a collection's fields (docs/format-spec.md, "Collections"). An export says what a column holds, never
// its type, so that's read from its values: a type is given only where every value is one, and text is what's left.

/** A column: its name, and each row's value, "" for none. */
export interface Column {
  name: string;
  values: readonly string[];
  /** The CSV leaves it out, as it does a column of people. */
  unlisted?: boolean;
}

/** A column that's a field: which, and each row's value as a page has it, "" for none. */
export interface Fit {
  column: string;
  def: FieldDef;
  written: readonly Written[];
}

/** As many values as a board has columns to look at. */
const MAX_CHOICES = 12;
/** Columns whose few values are a choice, however seldom one repeats. */
const CHOICE = /^(?:status|state|stage|priority|severity|type|category|tier|environment)$/i;
/** Columns of people. As text: a choice would name them in the config, and a new colleague would need a change to it. */
const PEOPLE = /\b(?:assign(?:ees?|ed)?|owners?|persons?|people|authors?|report(?:ers?|ed)|by|dri|lead|members?|dev|developers?|engineers?|reviewers?|approvers?|managers?|contacts?|request(?:ers?|ors?)|who|on[- ]?call)\b/i;
const LABELS = /^(?:tags?|labels?)$/i;

/** The columns that are fields, in their order; the first of two whose names come out alike. */
export function fitColumns(columns: readonly Column[]): Fit[] {
  const out: Fit[] = [];
  for (const { name: column, values, unlisted = false } of columns) {
    const name = fieldName(column);
    // A sign in a name is a part of what it says (`Cost ($)`), and would be gone with the table.
    if (out.length === MAX_FIELDS || /[\p{Sc}\p{Sm}%#@*]/u.test(column) || nameProblem(name) || out.some((f) => f.def.name === name)) continue;
    const said = values.filter(Boolean);
    if (!said.length) continue;
    for (const { def, write } of typesOf(name, column, values, said, unlisted || PEOPLE.test(column))) {
      const written = values.map((v) => (v ? write(v) : ""));
      // The field's own rule, for every value: a type one fails isn't the column's.
      if (!written.every((w) => w === "" || holds(def, w))) continue;
      out.push({ column, def, written });
      break;
    }
  }
  return out;
}

const holds = (def: FieldDef, w: Written): boolean => {
  const r = valueOf(def, w);
  return r !== null && "value" in r;
};

/** `Due date` as `due_date`: its letters without their accents, and a `_` for whatever is between. */
const fieldName = (column: string): string =>
  column
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_|_$/g, "");

type Candidate = { def: FieldDef; write: (v: string) => Written };

/** The types a column's values could be, the closest first; text is always the last. */
function* typesOf(name: string, column: string, values: readonly string[], said: readonly string[], people: boolean): Generator<Candidate> {
  if (LABELS.test(column.trim())) yield { def: { name, type: "list" }, write: partsOf };
  // Notion says one or the other in every row.
  if (said.length === values.length && said.every((v) => v === "Yes" || v === "No")) yield { def: { name, type: "checkbox" }, write: (v) => String(v === "Yes") };
  // Written as a number is: `007` and `1.10` say more than one.
  if (said.every((v) => String(Number(v)) === v)) yield { def: { name, type: "number" }, write: (v) => v };
  if (said.every((v) => isoDate(v))) yield { def: { name, type: "date" }, write: (v) => isoDate(v)! };
  if (!people && isList(said)) yield { def: { name, type: "list" }, write: partsOf };
  const choices = [...new Set(said)];
  const few = choices.length <= MAX_CHOICES && (CHOICE.test(column.trim()) || choices.length * 2 <= said.length);
  if (few && !people && choices.every((o) => optionProblem(o) === null)) yield { def: { name, type: "select", options: choices }, write: (v) => v };
  yield { def: { name, type: "text" }, write: (v) => v };
}

const partsOf = (v: string): string[] => v.split(/,\s+/).map((p) => p.trim()).filter(Boolean);

/**
 * Values with commas in them, each part of which is a part of another value too, and some part a value by itself: `Doe, Jane` isn't
 * two however often it's said, nor is a day with its year, or a town with its state, whose parts are never alone.
 */
function isList(said: readonly string[]): boolean {
  if (!said.some((v) => v.includes(", "))) return false;
  const sets = new Set([...new Set(said)].map((v) => JSON.stringify([...new Set(partsOf(v))].sort())));
  const values = new Map<string, number>();
  for (const s of sets) for (const p of JSON.parse(s) as string[]) values.set(p, (values.get(p) ?? 0) + 1);
  return said.some((v) => !v.includes(", ") && values.get(v)! > 1) && said.every((v) => !v.includes(", ") || partsOf(v).every((p) => values.get(p)! > 1));
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** `October 12, 2026`, as Notion writes a day, or one written as it's kept here; null for any other, with a time or whose month could be its day. */
function isoDate(v: string): string | null {
  const m = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(v);
  const month = m ? MONTHS.indexOf(m[1]!.toLowerCase()) + 1 : 0;
  const day = month ? `${m![3]}-${String(month).padStart(2, "0")}-${m![2]!.padStart(2, "0")}` : v;
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && parseDate(day) ? day : null;
}
