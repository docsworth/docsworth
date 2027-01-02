import { parseDate } from "./duration.js";

// Fields on pages (docs/format-spec.md, "Collections"): what a collection declares, what a value may be, and which
// collection a page is in. Pure, for the web app to read them by the rules the server does. How one is shown, as an
// address holds it, is collection-view.ts.

export const FIELD_TYPES = ["text", "number", "date", "checkbox", "select", "list"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/** A field a collection's pages have. `options`: what a `select` may be, and no other type's. */
export interface FieldDef {
  name: string;
  type: FieldType;
  options?: readonly string[];
}

/** A folder whose pages have fields. */
export interface Collection {
  /** Its path under the knowledge root. */
  folder: string;
  /** In the order they're shown. */
  fields: readonly FieldDef[];
  /** What its table is sorted by: a field or one of COLUMNS, after a `-` for the other way round. */
  sort?: string;
  /** A `select` field: it opens as a board of that field's options. */
  group?: string;
}

/** The columns every collection's table has, so no field's name. */
export const COLUMNS = ["title", "owner_team", "last_verified"] as const;
export const MAX_COLLECTIONS = 50;
export const MAX_FIELDS = 30;
export const MAX_OPTIONS = 50;
export const MAX_OPTION = 100;
export const MAX_TEXT = 500;
const MAX_ENTRIES = 50;
const MAX_ENTRY = 200;

/** Lowercase letters and digits, with a `-` or `_` between two of them: `on_call`. Never two marks together, which a view's text parts by. */
const NAME = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
/** Words a YAML 1.1 reader takes for something else than a key's name. */
const YAML_WORDS = new Set(["y", "n", "yes", "no", "on", "off", "true", "false", "null"]);
/** Why `name` can't be a field's, or null. */
export const nameProblem = (name: string): string | null =>
  name.length > 40 || !NAME.test(name)
    ? "a field's name is lowercase letters and digits, with `-` or `_` between them, starting with a letter, and at most 40 characters"
    : (COLUMNS as readonly string[]).includes(name)
      ? `\`${name}\` is a column of every collection's table, so no field can have that name`
      : YAML_WORDS.has(name)
        ? `\`${name}\` is a word some YAML readers take for true, false or nothing: name the field something else`
        : name in {} // `constructor`: every object has one, whatever a page says
          ? `\`${name}\` can't be a field's name: name it something else`
          : null;

const BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** One line of 1 to `max` characters. */
export const isLine = (v: string, max: number): boolean => v.trim() !== "" && v.length <= max && !BREAKS.test(v);

/** What a link, a tag or an escape is written with, a `.md` file, a wiki page's id or address, a URL, and a path to a file (a dot and a slash both, or two slashes). */
const LIKE_A_LINK = /[[\]<>\\*~`|]|%[0-9a-f]{2}|&#|&\w+;|\._*m_*d|[0-9a-f](?:-?[0-9a-f]){31}|https?:|pages?\/\S*\d|pageid|\/.*[./]|\..*\//i;
/**
 * Why `option` can't be a `select`'s, or null. Everyone who is told of the collection is told its options, so one can't be what
 * redaction could take for a page: left out while such a page is there, it would say that it is. So this reads its shape alone, and without
 * the characters redaction can read past: one that shows as nothing, or stands for a slash.
 *
 * One form has no shape: the letters of an old wiki address, run together (`addressKey`), which any words could be. As an option it's shown
 * as the config has it, to everyone told of the collection, on a page as in the list of options. So it's the same whether or not there's such
 * a page, and says nothing of one.
 */
export const optionProblem = (option: string): string | null =>
  !isLine(option, MAX_OPTION) || option !== option.trim()
    ? `an option is one line of at most ${MAX_OPTION} characters, with no space around it`
    : LIKE_A_LINK.test(option) || LIKE_A_LINK.test(option.replace(/[^ -~]/g, ""))
      ? `\`${option}\` can't be an option: it reads as a link, an address or a file. Leave out \`[ ] < > \\ * ~ |\` and backticks, and write no path or URL`
      : null;

/**
 * Can `text` name a page, in any form redaction reads? A page's file ends in `.md`, a wiki page's address has a `/` or an `=`, or is a
 * long run of hex digits, and either can be written in an escape. And a wiki page whose address has no id is known by that address's
 * letters alone, whatever stands between them: `addresses` are those, of the pages served (`addressKey`). A text with none of these is
 * shown to everyone as it is, so a list of three thousand pages needn't have each `payments` read once for every team.
 */
export function couldName(text: string, addresses: readonly string[]): boolean {
  if (/[./\\[\]<>&%=]|[0-9a-f](?:[^0-9a-f]*[0-9a-f]){31}/i.test(text)) return true;
  if (!addresses.length) return false;
  // Past one line of ASCII, redaction takes characters out, or for others.
  if (/[^ -~]/.test(text)) return true;
  const letters = text.toLowerCase().replace(/[^a-z0-9]/g, "");
  return addresses.some((a) => letters.includes(a));
}

/** A value as a page has it: its text, or a list's. `odd`: neither, as text. */
export type Written = string | readonly string[] | { readonly odd: string };
/** A page's `fields`, by name, as written. */
export type WrittenFields = Readonly<Record<string, Written>>;
/** A value of its field's type. */
export type FieldValue = string | number | boolean | readonly string[];

const NUMBER = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;
const quoted = (options: readonly string[]) => `${options.slice(0, 10).map((o) => `\`${o}\``).join(", ")}${options.length > 10 ? ` and ${options.length - 10} more` : ""}`;

/**
 * `written` as a value of the field `def`, or what's wrong with it, to follow the field's name; null where nothing is
 * filled in. The one rule for what a page has, what a tool is given and what a form holds.
 */
export function valueOf(def: FieldDef, written: Written): { value: FieldValue } | { problem: string } | null {
  if (written === "" || (Array.isArray(written) && !written.length)) return null;
  const text = typeof written === "string" ? written : null;
  switch (def.type) {
    case "text":
      return text !== null && isLine(text, MAX_TEXT) ? { value: text } : { problem: `must be one line of text, at most ${MAX_TEXT} characters` };
    case "number": {
      const n = text !== null && NUMBER.test(text.trim()) ? Number(text) + 0 : NaN; // and `-0` is 0
      return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? { value: n } : { problem: "must be a number" };
    }
    case "date":
      return text !== null && parseDate(text) ? { value: text.trim() } : { problem: "must be a date, as YYYY-MM-DD" };
    case "checkbox": {
      const word = text?.trim().toLowerCase();
      return word === "true" || word === "false" ? { value: word === "true" } : { problem: "must be `true` or `false`" };
    }
    case "select":
      return text !== null && def.options?.includes(text) ? { value: text } : { problem: `must be one of ${quoted(def.options ?? [])}` };
    case "list":
      return Array.isArray(written) && written.length <= MAX_ENTRIES && written.every((v: string) => isLine(v, MAX_ENTRY))
        ? { value: written as readonly string[] }
        : { problem: `must be a list of at most ${MAX_ENTRIES} entries, each one line of at most ${MAX_ENTRY} characters` };
  }
}

/** A value a tool was given, as a page would have it; null for one no page could. */
export function writtenAs(v: unknown): Written | null {
  if (typeof v === "string") return v;
  if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return String(v);
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
}

const names = (c: Pick<Collection, "fields">) => c.fields.map((f) => `\`${f.name}\``).join(", ");
/** Said of a field `name` that a collection hasn't. */
export const noSuchField = (c: Pick<Collection, "folder" | "fields">, name: string): string => `\`${c.folder}\` has no field \`${name.slice(0, 100)}\`: its fields are ${names(c)}`;

/** The texts `written` is made of, as they're written: a list's entries apart. What redaction reads. */
export const textsOf = (written: Written): readonly string[] => (typeof written === "string" ? [written] : Array.isArray(written) ? written : [(written as { odd: string }).odd]);
/** What `written` says, as one line. For a reader, only of what they may see: closed up, a text can name another page. */
export const asLine = (written: Written): string => textsOf(written).join(", ").replace(/\s+/g, " ").trim();
/** A value as a person reads it. */
export const valueText = (v: FieldValue): string => (typeof v === "boolean" ? (v ? "Yes" : "No") : Array.isArray(v) ? v.join(", ") : String(v));
/** A field's name as a person reads it: `on_call` is "On call". */
export const fieldLabel = (name: string): string => {
  const words = name.replace(/[-_]/g, " ");
  return words[0]!.toUpperCase() + words.slice(1);
};

/** Is `under` the page the folder `folder` opens with: its own index, which is no row of its table? By its name alone. */
const opens = (under: string, folder: string) => /^(?:index|readme)\.md$/i.test(under.slice(folder.length + 1));

/** The nearest collection above the page at `under`, a path under the knowledge root; undefined for none, or for that folder's own index page. */
export function collectionAt<C extends Pick<Collection, "folder">>(collections: readonly C[], under: string): C | undefined {
  let nearest: C | undefined;
  for (const c of collections) if (under.startsWith(`${c.folder}/`) && c.folder.length > (nearest?.folder.length ?? -1)) nearest = c;
  return nearest && !opens(under, nearest.folder) ? nearest : undefined;
}

export const defOf = (c: Pick<Collection, "fields">, name: string): FieldDef | undefined => c.fields.find((f) => f.name === name);
/** What the pages can be narrowed to by a field, of those whose values the config declares; none for the others. */
export const choicesOf = (def: FieldDef): readonly string[] => (def.type === "select" ? (def.options ?? []) : def.type === "checkbox" ? ["true", "false"] : []);
export const sortable = (c: Pick<Collection, "fields">, by: string): boolean => (COLUMNS as readonly string[]).includes(by) || defOf(c, by) !== undefined;

/** Is a page's value of a field what was asked for: the same or, of a list, among it? */
export const isValue = (v: FieldValue | undefined, asked: FieldValue): boolean => (Array.isArray(v) ? (Array.isArray(asked) ? asked : [asked]).every((a) => v.includes(String(a))) : v !== undefined && v === asked);

/** How two values of the field `def` compare: a `select`'s by the order its options are declared in, digits in a text by value. */
export function compareValues(def: FieldDef, a: FieldValue, b: FieldValue): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  if (def.type === "select") return def.options!.indexOf(String(a)) - def.options!.indexOf(String(b));
  if (def.type === "date") return String(a) < String(b) ? -1 : a === b ? 0 : 1;
  return valueText(a).localeCompare(valueText(b), undefined, { numeric: true });
}
