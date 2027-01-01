import { parse as parseYaml, stringify } from "yaml";
import { textsOf, type Written, type WrittenFields } from "./page-fields.js";
import type { Source } from "./schema.js";

export interface SplitDoc {
  /** Parsed frontmatter mapping, or null when absent/unparseable (see `error`). */
  data: Record<string, unknown> | null;
  body: string;
  error?: string;
}

const OPEN = /^---\r?\n/;
export const FRONTMATTER_MAX = 16 * 1024;
const CLOSE = /\r?\n---[ \t]*(\r?\n|$)/;

/**
 * Split `---` frontmatter from a markdown file and parse it as YAML.
 *
 * The YAML "core" schema is used on purpose: under YAML 1.1 rules `2026-10-15` would
 * become a Date and `review_every: 90d` could be coerced oddly. Here every scalar that
 * isn't a plain number/bool/null stays a string, so dates round-trip exactly.
 *
 * `quiet` keeps the YAML parser's warnings off stderr: each quotes the line it's about, and
 * a memory note's line can be the secret it's held back for.
 */
export function splitFrontmatter(text: string, opts: { quiet?: boolean } = {}): SplitDoc {
  if (!OPEN.test(text)) return { data: null, body: text, error: "missing frontmatter block" };
  const span = frontmatterSpan(text);
  if (!span) return { data: null, body: text, error: "unterminated frontmatter block" };

  const yamlSrc = text.slice(span.start, span.end);
  const body = text.slice(span.bodyStart);
  // A page's frontmatter is a few hundred bytes; YAML parsing slows past linear on
  // hostile input (64 KB of `}&`: 650 ms, paid on every reload).
  if (Buffer.byteLength(yamlSrc, "utf8") > FRONTMATTER_MAX) return { data: null, body, error: `frontmatter is over ${FRONTMATTER_MAX / 1024} KB` };
  try {
    const data = parseYaml(yamlSrc, { schema: "core", ...(opts.quiet ? { logLevel: "error" as const } : {}) }) as unknown;
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      return { data: null, body, error: "frontmatter is not a mapping" };
    }
    return { data: data as Record<string, unknown>, body };
  } catch (err) {
    return { data: null, body, error: `invalid YAML: ${(err as Error).message.split("\n")[0]}` };
  }
}

/**
 * A page's `fields`, each value by its text: the core schema makes the version `1.10` the number 1.1, and `007` seven, before
 * anything knows what type the field is. So its frontmatter is parsed once more, with every scalar as its own text. An empty
 * value, or one YAML reads as null, isn't there. `data` is what `splitFrontmatter` read of `text`. That it parsed then doesn't say
 * that it can be told by texts: `1:` and `"1":` are two keys, and one text, and an alias can put a value in itself, or a long one in
 * a hundred places. A page never fails to load for that.
 */
export function writtenFields(text: string, data: Record<string, unknown>): { fields?: WrittenFields; fieldsProblem?: string } {
  const core = data.fields;
  if (core === undefined || core === null) return {};
  if (typeof core !== "object" || Array.isArray(core)) return { fieldsProblem: "`fields` must be a map of names to values" };
  const span = frontmatterSpan(text)!;
  try {
    const { fields } = parseYaml(text.slice(span.start, span.end), { schema: "failsafe", logLevel: "error" }) as { fields: Record<string, unknown> };
    const there = Object.entries(fields).filter(([name]) => (core as Record<string, unknown>)[name] !== null);
    const values = there.map(([name, v]) => [name, asWritten(v)] as const);
    if (values.reduce((n, [, v]) => n + textsOf(v).join().length, 0) > 2 * FRONTMATTER_MAX) throw new Error("longer than what it's written in");
    return { fields: Object.fromEntries(values) };
  } catch {
    return { fieldsProblem: "`fields` can't be read: two keys are the same text, or an alias (`*`) puts a value in itself or makes it too long" };
  }
}

/** A value the failsafe schema read: text, a list of texts, or neither. */
const asWritten = (v: unknown): Written => (typeof v === "string" ? v : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : { odd: onALine(v) });

/** Maps and lists as YAML has them on a line, each text in them as it is: an escape in one could hide what it names from what hides it. */
function onALine(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(onALine).join(", ")}]`;
  return v !== null && typeof v === "object" ? `{ ${Object.entries(v).map(([k, x]) => `${k}: ${onALine(x)}`).join(", ")} }` : String(v ?? "");
}

export interface FrontmatterSpan {
  /** Where the YAML starts: just after the opening `---` line. */
  start: number;
  /** Where it ends, before the closing `---` line's own line break. */
  end: number;
  /** Where the body starts, after the closing `---` line. */
  bodyStart: number;
  /** The opening line's line ending. */
  eol: "\n" | "\r\n";
}

/** Where a page's frontmatter sits in `text`, by offset; null without a terminated block. */
export function frontmatterSpan(text: string): FrontmatterSpan | null {
  const open = OPEN.exec(text);
  if (!open) return null;
  const start = open[0].length;
  const close = CLOSE.exec(text.slice(start));
  if (!close) return null;
  return { start, end: start + close.index, bodyStart: start + close.index + close[0].length, eol: open[0].length === 5 ? "\r\n" : "\n" };
}

/** Serialize frontmatter + body back to a markdown file (used by writes and promote). */
export function joinFrontmatter(yaml: string, body: string): string {
  return `---\n${yaml.trimEnd()}\n---\n${body.startsWith("\n") ? body : `\n${body}`}`;
}

/**
 * A string as a YAML scalar on one line, quoted only where YAML needs it. With `yaml11`, also
 * where YAML 1.1 would read something else: a date (`2026-01-01`) or a boolean (`yes`, `no`).
 * Docusaurus and Jekyll read frontmatter as 1.1, while Docsworth's core schema reads both as
 * strings, so the library writes them plain. Never ends with a line break: `stringify` does,
 * and a splice that kept it would push the rest of the line (a comment) onto the next. Nor is it
 * ever a block, which `stringify` makes of a text of several lines, and of one that starts as a
 * document's marker does (`---`, `...`).
 */
export function yamlScalar(value: string, yaml11: boolean): string {
  const plain = stringify(value, { lineWidth: 0 }).trimEnd();
  if (plain.includes("\n") || (yaml11 && parseYaml(plain, { schema: "yaml-1.1" }) !== value)) return JSON.stringify(value);
  return plain;
}

/** A `supersedes` field holding `ids`, as lines ending in `eol`; an id YAML would read as other than its text (`123`, `no`) is quoted. */
export function supersedesLines(ids: readonly string[], eol: string): string {
  return `supersedes:${eol}${ids.map((id) => `  - ${yamlScalar(id, true)}${eol}`).join("")}`;
}

/** A `sources` field holding `entries`, as lines ending in `eol`; a value YAML would read as other than its text (a commit of digits) is quoted. */
export function sourcesLines(entries: readonly Source[], eol: string): string {
  const v = (s: string) => yamlScalar(s, true);
  return `sources:${eol}${entries.map((e) => `  - repo: ${v(e.repo)}${eol}    path: ${v(e.path)}${eol}    commit: ${v(e.commit)}${eol}`).join("")}`;
}
