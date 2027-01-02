import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isAlias, isMap, isNode, isScalar, isSeq, type Node, type Pair, parseDocument, type Scalar, visit } from "yaml";
import { DURATION_RE } from "./duration.js";
import { type Edit as OffsetEdit, applyEdits as applyOffsets } from "./edits.js";
import { FRONTMATTER_MAX, type FrontmatterSpan, frontmatterSpan, sourcesLines, splitFrontmatter, supersedesLines, writtenFields, yamlScalar } from "./frontmatter.js";
import { decodeContent, type GitHubClient, GitHubError, type TreeEntry } from "./github.js";
import { type Collection, defOf, type FieldDef, type FieldValue, noSuchField, valueOf, type Written, writtenAs, type WrittenFields } from "./page-fields.js";
import { EDITABLE_FIELDS, ID_RE, MAX_SOURCES, MAX_SUPERSEDES, OPTIONAL_FIELDS, PAGE_TYPES, parseSourceFiles, parseSources, REQUIRED_FIELDS, sameSource, type Source, type SourceFile, type SourceFileGiven, STATUSES, truthProblem, validateFrontmatter } from "./schema.js";
import { COMMENTS_BRANCH, commentsPath } from "./comments.js";
import { followedPath } from "./followed.js";
import { RECORDS_BRANCH, recordPath } from "./verifications.js";

export interface Edit {
  old: string;
  new: string;
}

export class WriteError extends Error {}

/**
 * Fields an agent may not change through propose_edit. last_verified goes through the
 * owner-only `verify`; changing owner_team, id or acl through an agent PR would let a
 * page change hands or widen its audience in a diff reviewers may skim.
 */
export const PROTECTED_FIELDS = ["id", "owner_team", "acl", "last_verified"] as const;

/** Apply exact replacements in order; each `old` must occur exactly once. */
export function applyEdits(text: string, edits: Edit[]): string {
  if (edits.length === 0) throw new WriteError("no edits given");
  return edits.reduce((acc, e, i) => {
    if (!e.old) throw new WriteError(`edit ${i + 1}: \`old\` is empty`);
    const first = acc.indexOf(e.old);
    if (first === -1) throw new WriteError(`edit ${i + 1}: \`old\` text not found in the current page`);
    if (acc.indexOf(e.old, first + 1) !== -1) throw new WriteError(`edit ${i + 1}: \`old\` text matches more than once; include more context`);
    return acc.slice(0, first) + e.new + acc.slice(first + e.old.length);
  }, text);
}

const protectedRefusal = (f: string) => new WriteError(`propose_edit may not change \`${f}\`${f === "last_verified" ? "; owners bump it with the verify tool" : ""}`);

export function assertProtectedFieldsUnchanged(before: string, after: string): void {
  const a = splitFrontmatter(before).data ?? {};
  const b = splitFrontmatter(after).data;
  if (!b) throw new WriteError("the edited page no longer has valid frontmatter");
  for (const f of PROTECTED_FIELDS) if (JSON.stringify(a[f]) !== JSON.stringify(b[f])) throw protectedRefusal(f);
}

export { EDITABLE_FIELDS };
export type EditableField = (typeof EDITABLE_FIELDS)[number];
/** Checked by `checkFields`: values for any of these, and null to remove `description` or `source_of_truth`. */
export interface FieldChanges {
  title?: string;
  type?: string;
  status?: string;
  review_every?: string;
  description?: string | null;
  /** Where the page's truth lives: `page`, `code` or a link. */
  source_of_truth?: string | null;
  /** Files the page names or stops naming (`setSources`), never the whole list: it can hold one its caller isn't shown. */
  sources?: { add?: SourceFile[]; remove?: SourceFile[] };
  /** Pages it replaces, by id, to list or to stop listing (`setSupersedes`): never the whole list, for the same reason. */
  supersedes?: { add?: string[]; remove?: string[] };
  /** Its collection's fields, by name, as a page would have each (`setPageFields`); null takes one away. */
  fields?: Record<string, Written | null>;
}
/** The same as `propose_edit` is given them, before `checkFields`. */
export type FieldsGiven = Omit<FieldChanges, "sources" | "fields"> & { fields?: unknown; sources?: { add?: SourceFileGiven[]; remove?: SourceFileGiven[] } };

/**
 * One line of 1 to `max` characters: what `draft_page` takes for a title or a description, and
 * `frontmatter` too. No control character, C1 included: YAML 1.1 readers break lines at NEL
 * (U+0085), as everyone does at U+2028 and U+2029.
 */
export const isOneLine = (v: unknown, max: number): v is string =>
  typeof v === "string" && Boolean(v.trim()) && v.length <= max && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v);

const KNOWN_FIELDS = new Set<string>([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS]);
const isOneOf = (v: unknown, xs: readonly string[]) => typeof v === "string" && xs.includes(v);

/**
 * `frontmatter` as `propose_edit` was given it, checked: only the editable fields, `sources` and
 * `supersedes`, each a value the schema takes. The protected four are refused by name, as a text change to them is.
 * `own`: the knowledge repository, which a file given without its repository is in. `collections`: whether the caller
 * is told of any; for one who isn't, `fields` is a key like any other there isn't.
 */
export function checkFields(raw: unknown, own?: string, collections = false): FieldChanges {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new WriteError("`frontmatter` must be an object of fields");
  const given = raw as Record<string, unknown>;
  const keys = Object.keys(given);
  if (!keys.length) throw new WriteError("`frontmatter` is empty");
  for (const k of keys) {
    if ((PROTECTED_FIELDS as readonly string[]).includes(k)) throw protectedRefusal(k);
    if (k !== "sources" && k !== "supersedes" && !(k === "fields" && collections) && !(EDITABLE_FIELDS as readonly string[]).includes(k))
      throw new WriteError(KNOWN_FIELDS.has(k) && k !== "fields" ? `\`frontmatter\` can't change \`${k}\`; edit the page's text with \`edits\` instead` : "`frontmatter` takes only title, type, status, review_every, description, source_of_truth, sources and supersedes");
  }
  const has = (k: EditableField) => Object.hasOwn(given, k);
  if (has("title") && !isOneLine(given.title, 200)) throw new WriteError("`title` must be one line of 1 to 200 characters");
  if (has("type") && !isOneOf(given.type, PAGE_TYPES)) throw new WriteError(`\`type\` must be ${PAGE_TYPES.slice(0, -1).join(", ")} or ${PAGE_TYPES.at(-1)}`);
  if (has("status") && !isOneOf(given.status, STATUSES)) throw new WriteError(`\`status\` must be ${STATUSES.slice(0, -1).join(", ")} or ${STATUSES.at(-1)}`);
  if (has("review_every") && !(typeof given.review_every === "string" && DURATION_RE.test(given.review_every)))
    throw new WriteError("`review_every` must be a period like 30d, 12w, 6m or 1y");
  if (has("description") && given.description !== null && !isOneLine(given.description, 280))
    throw new WriteError("`description` must be one line of 1 to 280 characters, or null to remove it");
  if (has("source_of_truth") && given.source_of_truth !== null) {
    const problem = truthProblem(given.source_of_truth);
    if (problem) throw new WriteError(`\`source_of_truth\` ${problem}${problem.startsWith("must") ? ", or null to remove it" : ""}`);
  }
  const sources = Object.hasOwn(given, "sources") ? { sources: checkSourceChange(given.sources, own) } : {};
  const supersedes = Object.hasOwn(given, "supersedes") ? { supersedes: checkSupersedesChange(given.supersedes) } : {};
  const fields = Object.hasOwn(given, "fields") ? { fields: checkPageFields(given.fields, "fields") } : {};
  return { ...Object.fromEntries(EDITABLE_FIELDS.filter(has).map((k) => [k, given[k]])), ...sources, ...supersedes, ...fields } as FieldChanges;
}

/** `raw`, a map of a collection's fields as a tool is given it, each as a page would have it. Whether they're its fields, and fit, is `fitFields`' to say. */
export function checkPageFields(raw: unknown, what: string): Record<string, Written | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Object.keys(raw).length) throw new WriteError(`\`${what}\` must be an object of the collection's fields, each a value or null to remove it`);
  return Object.fromEntries(
    Object.entries(raw).map(([name, v]) => {
      const written = v === null ? null : writtenAs(v);
      if (written === null && v !== null) throw new WriteError(`\`${what}.${name.slice(0, 100)}\` must be text, a number, true or false, or a list of texts`);
      return [name, written];
    }),
  );
}

/** Refuses what of `fields` the collection `c` hasn't, or what doesn't fit it. An empty value is refused: null is how one is taken away. */
export function fitFields(fields: Record<string, Written | null>, c: Pick<Collection, "folder" | "fields">): void {
  for (const [name, written] of Object.entries(fields)) {
    const def = defOf(c, name);
    if (!def) throw new WriteError(noSuchField(c, name));
    if (written === null) continue;
    const read = valueOf(def, written);
    if (!read) throw new WriteError(`\`fields.${name}\` is empty: give null to remove it`);
    if ("problem" in read) throw new WriteError(`\`fields.${name}\` ${read.problem}`);
  }
}

function checkSupersedesChange(raw: unknown): NonNullable<FieldChanges["supersedes"]> {
  const shape = new WriteError("`supersedes` must be `{ add, remove }`, each a list of page ids");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw shape;
  const given = raw as Record<string, unknown>;
  if (!Object.keys(given).length || Object.keys(given).some((k) => k !== "add" && k !== "remove")) throw shape;
  const [add, remove] = [given.add ?? [], given.remove ?? []].map((ids) => {
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && ID_RE.test(id))) throw shape;
    return [...new Set(ids as string[])];
  }) as [string[], string[]];
  if (!add.length && !remove.length) throw new WriteError("`supersedes` names no page to add or remove");
  if (add.length > MAX_SUPERSEDES || remove.length > MAX_SUPERSEDES) throw new WriteError(`\`supersedes\` takes at most ${MAX_SUPERSEDES} page ids in \`add\`, and in \`remove\``);
  if (add.some((id) => remove.includes(id))) throw new WriteError("`supersedes` has one page in both `add` and `remove`");
  return { add, remove };
}

function checkSourceChange(raw: unknown, own?: string): NonNullable<FieldChanges["sources"]> {
  const shape = "`sources` must be `{ add, remove }`, each a list of files as `path`, and `repo` where it isn't the knowledge repository";
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new WriteError(shape);
  const given = raw as Record<string, unknown>;
  if (!Object.keys(given).length || Object.keys(given).some((k) => k !== "add" && k !== "remove")) throw new WriteError(shape);
  const [add, remove] = (["add", "remove"] as const).map((k) => {
    if (given[k] === undefined) return [];
    const r = parseSourceFiles(given[k], `sources.${k}`, own);
    if ("problem" in r) throw new WriteError(r.problem);
    return r.files;
  }) as [SourceFile[], SourceFile[]];
  if (!add.length && !remove.length) throw new WriteError("`sources` names no file to add or remove");
  if (add.some((a) => remove.some((r) => sameSource(a, r)))) throw new WriteError("`sources` has one file in both `add` and `remove`");
  return { add, remove };
}

/** Where the frontmatter setFields reads came from, for its refusals: what to fix differs. */
const CANT_BY_FIELD = {
  main: "this page's frontmatter on the default branch can't be changed field by field; edit the page's text with `edits` instead",
  edits: "this page's frontmatter after your `edits` can't be changed field by field; make the field changes in your `edits` too",
};
const INVALID = {
  main: (field: string) => `\`${field}\` isn't valid on the default branch, so this page needs its owners to fix that first`,
  edits: (field: string) => `\`${field}\` isn't valid after your \`edits\`; fix it there`,
};

/**
 * `text` with the given fields set in its frontmatter, and every other byte kept: other fields,
 * comments (a changed value keeps its line's), quoting, order, line endings and the body. Each
 * value goes where YAML says the old one is (its node's range), so a field's line is found by
 * the parser, never by a pattern that a body or a comment could also match.
 *
 * - A field already holding the value is left alone, so a `status: "deprecated"` isn't requoted.
 * - A missing field is added as the block's last line; null removes a field's lines, an empty
 *   `description:` included.
 * - The result is read back before it's returned (`serialize` is a parameter so a test can
 *   prove that check): each field must read as given, under YAML 1.2's core schema and under
 *   YAML 1.1; every other field as it was; the body unchanged; the frontmatter valid.
 *
 * Refusals name fields, never values or YAML: a parser's message quotes the source, and the
 * source can name pages the caller can't see (`supersedes`). `from` says whose text it is: the
 * default branch's, or the caller's after their own `edits` changed the frontmatter.
 */
export function setFields(text: string, fields: FieldChanges, serialize = (v: string) => yamlScalar(v, true), from: "main" | "edits" = "main"): string {
  const { span, src, items, before } = fieldsOf(text, from);
  const edits: OffsetEdit[] = [];
  const gone: Lines[] = [];
  const changed: EditableField[] = [];
  for (const k of EDITABLE_FIELDS) {
    if (!Object.hasOwn(fields, k)) continue;
    const want = fields[k];
    const pair = items.find((p) => (p.key as Scalar).value === k);
    if (want === null || want === undefined) {
      // Nothing to remove; but an empty `description:` (null, which the schema refuses) goes, so
      // removing it is how such a page is fixed field by field.
      if (!pair) continue;
      const key = pair.key as Scalar;
      // Its value's end, not the node's range[2], which takes in a comment line after an empty value
      // (Codex branch review).
      gone.push(ownLines(src, key, isNode(pair.value) ? Math.max(pair.value.range![1], key.range![1]) : key.range![1]));
    } else {
      if (before[k] === want) continue;
      const value = serialize(want);
      if (!pair) {
        edits.push({ start: src.length, end: src.length, insert: `${span.eol}${k}: ${value}` });
      } else {
        if (!isScalar(pair.value) || !pair.value.range) throw new WriteError(CANT_BY_FIELD[from]); // a list or a map where a value goes
        edits.push(scalarEdit(src, pair.value, value));
      }
    }
    changed.push(k);
  }
  if (!changed.length) return text;

  const next = withEdits(text, span, src, [...edits, ...removals(src, gone)]);
  checkSet(next, text.slice(span.bodyStart), before, fields, changed, from);
  return next;
}

/** The edit that puts `value`, one line of YAML, where the value `node` is. */
function scalarEdit(src: string, node: Scalar, value: string): OffsetEdit {
  const [a, b] = node.range!;
  // An empty value sits just after the colon, or on its comment: keep them apart.
  if (a === b) return { start: a, end: a, insert: `${/[ \t]$/.test(src.slice(0, a)) ? "" : " "}${value}${src[a] === "#" ? " " : ""}` };
  // A block scalar's range takes in its header (`> # comment`) and the line breaks that
  // end it: keep the header's comment on the key's line, and the breaks.
  const block = node.type === "BLOCK_FOLDED" || node.type === "BLOCK_LITERAL" ? src.slice(a, b) : "";
  const tail = /(?:\r?\n)+$/.exec(block)?.[0].length ?? 0;
  const comment = /^[|>][1-9+-]{0,2}([ \t]+#[^\r\n]*)?/.exec(block)?.[1] ?? "";
  return { start: a, end: b - tail, insert: value + comment };
}

const tooBig = (yaml: string) => Buffer.byteLength(yaml, "utf8") > FRONTMATTER_MAX;
const TOO_BIG = `frontmatter is over ${FRONTMATTER_MAX / 1024} KB`;

/** A page's frontmatter as fields that can be changed one by one, or a refusal. */
function fieldsOf(text: string, from: "main" | "edits"): { span: FrontmatterSpan; src: string; items: Pair<unknown, unknown>[]; before: Record<string, unknown> } {
  const span = frontmatterSpan(text);
  if (!span) throw new WriteError("page has no frontmatter block");
  const src = text.slice(span.start, span.end);
  if (tooBig(src)) throw new WriteError(TOO_BIG);
  const doc = parseDocument(src, { schema: "core" });
  if (doc.errors.length || !isMap(doc.contents) || doc.contents.flow) throw new WriteError(CANT_BY_FIELD[from]);
  // Only plain keys, and no anchors or aliases: a value another key repeats can't change alone.
  let plain = doc.contents.items.every((p) => isScalar(p.key) && p.key.type === "PLAIN" && typeof p.key.value === "string");
  visit(doc, (_, node) => {
    if (isAlias(node) || (isNode(node) && node.anchor)) plain = false;
  });
  if (!plain) throw new WriteError(CANT_BY_FIELD[from]);
  return { span, src, items: doc.contents.items, before: doc.toJS() as Record<string, unknown> };
}

/** Whole lines of the block, the last one's line break included where it has one. */
interface Lines {
  start: number;
  end: number;
}

/** The lines a field holds alone: from its key's to the one it ends on (`stop`, already past a line break for a block scalar), comment included. */
function ownLines(src: string, key: Scalar, stop: number): Lines {
  const nl = src.indexOf("\n", stop);
  return { start: src.lastIndexOf("\n", key.range![0] - 1) + 1, end: src[stop - 1] === "\n" ? stop : nl === -1 ? src.length : nl + 1 };
}

/** The edits that take `gone` away. Lines that follow each other go as one; where that's to the block's end, the line break before them goes instead of theirs. */
function removals(src: string, gone: readonly Lines[]): OffsetEdit[] {
  const runs: Lines[] = [];
  for (const g of [...gone].sort((a, b) => a.start - b.start)) {
    const last = runs.at(-1);
    if (last?.end === g.start) last.end = g.end;
    else runs.push({ ...g });
  }
  return runs.map(({ start, end }) => ({ start: src[end - 1] !== "\n" && start > 0 ? start - (src[start - 2] === "\r" ? 2 : 1) : start, end, insert: "" }));
}

function withEdits(text: string, span: FrontmatterSpan, src: string, edits: OffsetEdit[]): string {
  const out = applyOffsets(src, edits);
  if (tooBig(out)) throw new WriteError(TOO_BIG);
  return text.slice(0, span.start) + out + text.slice(span.end);
}

/**
 * `text` with `add` named in its `sources` and `remove` no longer, and every other byte kept. The
 * list is written again whole, as `adopt` writes one: a file that stays keeps its commit, one named
 * already is left as it is, and an empty list takes the field away. Refused where writing it again
 * would lose something it holds beside its files (a comment, a tag), or it isn't a list of files as it is.
 *
 * `remove` holds only files the caller may be told of: another is refused in the same words as one
 * that isn't there. The result is read back, as `setFields` reads its own (`write` is a parameter so a
 * test can prove that check).
 */
export function setSources(text: string, { add, remove }: { add: readonly Source[]; remove: readonly SourceFile[] }, from: "main" | "edits" = "main", write = sourcesLines): string {
  const { span, src, items, before } = fieldsOf(text, from);
  const pair = items.find((p) => (p.key as Scalar).value === "sources");
  const byHand = new WriteError(`the list of files this page names${from === "edits" ? ", after your `edits`," : ""} can't be changed file by file; change it in the page's text with \`edits\` instead`);
  const read = pair ? parseSources(before.sources) : { sources: [] };
  if ("problem" in read) throw byHand;
  if (remove.some((r) => !read.sources.some((s) => sameSource(s, r)))) throw new WriteError(NOT_NAMED);
  const want = [...read.sources.filter((s) => !remove.some((r) => sameSource(s, r))), ...add.filter((a) => !read.sources.some((s) => sameSource(s, a))).map(({ repo, path, commit }) => ({ repo, path, commit }))];
  if (want.length > MAX_SOURCES) throw new WriteError(`a page names at most ${MAX_SOURCES} files, and this one would name ${want.length}`);
  if (isDeepStrictEqual(want, read.sources)) return text;

  return withList(text, "sources", { span, src, pair, before }, want, want.length ? write(want, span.eol) : "", byHand);
}

/**
 * `text` with `add` listed in its `supersedes` and `remove` no longer, written as `setSources` writes its
 * list and refused where that would be. `kept`: ids on it that the caller isn't shown. One to remove is refused
 * in the same words, at the same point, as one that isn't there.
 */
export function setSupersedes(text: string, { add = [], remove = [] }: NonNullable<FieldChanges["supersedes"]>, from: "main" | "edits" = "main", write = supersedesLines, kept: readonly unknown[] = []): string {
  const { span, src, items, before } = fieldsOf(text, from);
  const pair = items.find((p) => (p.key as Scalar).value === "supersedes");
  const byHand = new WriteError(`the list of pages this page replaces${from === "edits" ? ", after your `edits`," : ""} can't be changed one by one; change it in the page's text with \`edits\` instead`);
  const listed = pair ? before.supersedes : [];
  if (!Array.isArray(listed) || !listed.every((id) => typeof id === "string")) throw byHand;
  if (remove.some((id) => !listed.includes(id) || kept.includes(id))) throw new WriteError(NOT_LISTED);
  const want = [...new Set([...listed.filter((id) => !remove.includes(id)), ...add])];
  if (isDeepStrictEqual(want, listed)) return text;
  return withList(text, "supersedes", { span, src, pair, before }, want, want.length ? write(want, span.eol) : "", byHand);
}

/** setSupersedes' refusal of an id to stop listing: the page doesn't list it, or its caller isn't shown that it does. */
export const NOT_LISTED = "the page doesn't list a page of that id that you're shown among those it replaces";

/**
 * `text` with its list field `key` (`pair`, where it has one) written again as `lines`, or taken away
 * where there are none; `byHand` where that would lose something, or what's written doesn't read as `want`.
 */
function withList(text: string, key: "sources" | "supersedes", field: Pick<ReturnType<typeof fieldsOf>, "span" | "src" | "before"> & { pair: Pair<unknown, unknown> | undefined }, want: readonly unknown[], lines: string, byHand: WriteError): string {
  const { span, src, pair, before } = field;
  const insert = lines && lines.slice(0, -span.eol.length);
  let next: string;
  if (!pair) next = withEdits(text, span, src, [{ start: src.length, end: src.length, insert: `${span.eol}${insert}` }]);
  else {
    const name = pair.key as Scalar;
    // What the list is made of but its keys and values: only YAML's own marks may be there, or something
    // would be lost. Its last value ends it, or its closing bracket: what follows on that line is looked at too.
    const value = pair.value;
    if (!isNode(value) || !value.range) throw byHand;
    const parts: [number, number][] = [[name.range![0], name.range![1]]];
    visit(value, { Scalar: (_, n) => void parts.push([n.range![0], n.range![1]]) });
    const stop = Math.max(...parts.map(([, b]) => b), "flow" in value && value.flow ? value.range[1] : 0);
    const own = ownLines(src, name, stop);
    let marks = "";
    let at = name.range![0];
    for (const [a, b] of [...parts].sort((x, y) => x[0] - y[0])) {
      marks += src.slice(at, a);
      at = b;
    }
    marks += src.slice(at, own.end);
    if (/[^\s\-:,[\]{}]/.test(marks)) throw byHand;
    const lineStart = src.lastIndexOf("\n", name.range![0] - 1) + 1;
    const ends = /\r?\n$/.exec(src.slice(lineStart, own.end))?.[0].length ?? 0;
    next = withEdits(text, span, src, want.length ? [{ start: lineStart, end: own.end - ends, insert }] : removals(src, [own]));
  }
  checkList(next, text.slice(span.bodyStart), before, key, want, byHand);
  return next;
}

/** A value of a field as YAML, on one line: a date, a number and a checkbox plainly, as people write them; text quoted where YAML would read it as something else. */
function fieldYaml(def: FieldDef, v: FieldValue): string {
  if (typeof v === "number" || typeof v === "boolean" || def.type === "date") return String(v);
  // In a list on one line, a comma or a bracket is YAML's own.
  const item = (s: string) => ((yaml) => (/^["']/.test(yaml) || !/[,[\]{}]/.test(yaml) ? yaml : JSON.stringify(s)))(yamlScalar(s, true));
  return typeof v === "string" ? yamlScalar(v, true) : `[${v.map(item).join(", ")}]`;
}

/**
 * `text` with its collection's `fields` set as `changes` says, null taking one away, and every other byte kept, as `setFields`
 * keeps them: another field's line, a comment, the order. One already of that value is left as it's written. A new one goes
 * after the last; `fields:` itself comes with the first and goes with the last. Refused where it isn't a map with each field on
 * lines of its own. The result is read back (`write` is a parameter so a test can prove that check).
 */
export function setPageFields(text: string, changes: Record<string, Written | null>, c: Pick<Collection, "folder" | "fields">, from: "main" | "edits" = "main", write = fieldYaml): string {
  fitFields(changes, c);
  const { span, src, items, before } = fieldsOf(text, from);
  const byHand = new WriteError(`this page's \`fields\`${from === "edits" ? ", after your `edits`," : ""} can't be changed one by one; change them in the page's text with \`edits\` instead`);
  const was = writtenFields(text, before);
  if (was.fieldsProblem) throw byHand;
  const valueIn = (written: WrittenFields | undefined, def: FieldDef) => {
    const read = written && Object.hasOwn(written, def.name) ? valueOf(def, written[def.name]!) : null;
    return read && "value" in read ? read.value : read;
  };
  const pair = items.find((p) => (p.key as Scalar).value === "fields");
  const map = isMap(pair?.value) ? pair.value : null;
  if (pair && (map ? map.flow || !map.items.every((i) => isScalar(i.key)) : !isScalar(pair.value) || pair.value.range![0] !== pair.value.range![1])) throw byHand;
  const its = map?.items ?? [];
  const at = (name: string) => its.find((i) => String((i.key as Scalar).value) === name);

  const wanted = c.fields.flatMap((def) => {
    if (!Object.hasOwn(changes, def.name)) return [];
    const read = changes[def.name] === null ? null : (valueOf(def, changes[def.name]!) as { value: FieldValue });
    const same = read ? isDeepStrictEqual(valueIn(was.fields, def), read.value) : !at(def.name);
    return same ? [] : [{ def, value: read && read.value }];
  });
  if (!wanted.length) return text;

  const edits: OffsetEdit[] = [];
  const gone: Lines[] = [];
  const added: string[] = [];
  for (const { def, value } of wanted) {
    const item = at(def.name);
    const yaml = value === null ? "" : write(def, value);
    if (!item) added.push(`${def.name}: ${yaml}`);
    else if (value === null) gone.push(wholeOf(src, item, byHand));
    else if (isScalar(item.value)) edits.push(scalarEdit(src, item.value, yaml));
    else {
      const own = wholeOf(src, item, byHand);
      const node = item.value as Node;
      if ((isSeq(node) || isMap(node)) && node.flow) edits.push({ start: node.range![0], end: node.range![1], insert: yaml });
      else {
        // Each entry's line goes, and what's beside the last with it.
        const ends = /\r?\n$/.exec(src.slice(own.start, own.end))?.[0].length ?? 0;
        if (src.slice(own.stop, own.end).includes("#")) throw byHand;
        edits.push({ start: (item.key as Scalar).range![1], end: own.end - ends, insert: `: ${yaml}` });
      }
    }
  }
  if (added.length) {
    const last = its.at(-1);
    if (last) {
      const key = (its[0]!.key as Scalar).range![0];
      const indent = src.slice(src.lastIndexOf("\n", key - 1) + 1, key);
      const { end } = wholeOf(src, last, byHand, false);
      const lines = added.map((l) => indent + l);
      edits.push({ start: end, end, insert: src[end - 1] === "\n" ? lines.map((l) => l + span.eol).join("") : lines.map((l) => span.eol + l).join("") });
    } else {
      // After `fields:` and what's beside it, or a new one at the block's end.
      const nl = pair ? src.indexOf("\n", (pair.key as Scalar).range![1]) : -1;
      const end = nl === -1 ? src.length : nl - (src[nl - 1] === "\r" ? 1 : 0);
      edits.push({ start: end, end, insert: [...(pair ? [] : ["fields:"]), ...added.map((l) => `  ${l}`)].map((l) => span.eol + l).join("") });
    }
  } else if (pair && gone.length === its.length) {
    // Its last field gone, `fields:` goes too, unless a comment under it would.
    const all = { start: src.lastIndexOf("\n", (pair.key as Scalar).range![0] - 1) + 1, end: Math.max(...gone.map((g) => g.end)) };
    if (gone.reduce((n, g) => n + g.end - g.start, 0) === all.end - src.indexOf("\n", all.start) - 1 && /^fields:[ \t]*\r?\n/.test(src.slice(all.start))) gone.splice(0, gone.length, all);
  }
  const next = withEdits(text, span, src, [...edits, ...removals(src, gone)]);

  // Read back: each as given, every other field and key as it was, and the body.
  const fail = new WriteError(`couldn't set ${wanted.map((w) => `\`fields.${w.def.name}\``).join(", ")} exactly; edit the page's text with \`edits\` instead`);
  const now = frontmatterSpan(next);
  if (!now || next.slice(now.bodyStart) !== text.slice(span.bodyStart)) throw fail;
  const [core, v11] = ([{ schema: "core" }, { version: "1.1" }] as const).map((how) => parseDocument(next.slice(now.start, now.end), how)) as [ReturnType<typeof parseDocument>, ReturnType<typeof parseDocument>];
  if (core.errors.length || v11.errors.length || !isMap(core.contents)) throw fail;
  const [{ fields: _, ...rest }, { fields: __, ...others }] = [core.toJS() as Record<string, unknown>, before];
  const is = writtenFields(next, core.toJS() as Record<string, unknown>).fields ?? {};
  const read11 = ((v11.toJS() as Record<string, unknown> | null)?.fields ?? {}) as Record<string, unknown>;
  const touched = new Set(wanted.map((w) => w.def.name));
  const kept = (w: WrittenFields | undefined) => Object.fromEntries(Object.entries(w ?? {}).filter(([name]) => !touched.has(name)));
  if (!isDeepStrictEqual(rest, others) || !isDeepStrictEqual(kept(is), kept(was.fields))) throw fail;
  for (const { def, value } of wanted) {
    if (!isDeepStrictEqual(valueIn(is, def), value) || (value === null && Object.hasOwn(is, def.name))) throw fail;
    if ((typeof value === "string" && def.type !== "date") || Array.isArray(value)) if (!isDeepStrictEqual(read11[def.name], value)) throw fail;
  }
  const valid = validateFrontmatter(core.toJS() as Record<string, unknown>);
  if (!valid.ok) throw new WriteError(INVALID[from](valid.issues[0]!.field));
  return next;
}

/** The lines a field holds: from its key's to its last value's. With `alone`, refused where a comment is among them that isn't at its end, since they'd go with it. */
function wholeOf(src: string, item: Pair<unknown, unknown>, byHand: WriteError, alone = true): Lines & { /** Where its last value ends, before a comment beside it. */ stop: number } {
  const key = item.key as Scalar;
  const parts: [number, number][] = [[key.range![0], key.range![1]]];
  const value = item.value;
  if (isNode(value)) visit(value, { Scalar: (_, n) => void parts.push([n.range![0], n.range![1]]) });
  const stop = Math.max(...parts.map(([, b]) => b), isNode(value) && "flow" in value && value.flow ? value.range![1] : 0);
  if (alone && !isScalar(value)) {
    let [marks, from] = ["", key.range![0]];
    for (const [a, b] of parts.sort((x, y) => x[0] - y[0])) [marks, from] = [marks + src.slice(from, a), b];
    if (/[^\s\-:,[\]{}]/.test(marks + src.slice(from, stop))) throw byHand;
  }
  return { ...ownLines(src, key, stop), stop };
}

/** setSources' refusal of a file to stop naming: the page doesn't name it, or its caller isn't shown that it does. */
export const NOT_NAMED = "the page names no such file that you're shown; one whose repository can't be confirmed is changed in the page's text, with `edits`";

/** withList's self-check: `next` lists `want` under `key`, everything else is as `before`, and `body` comes after its frontmatter. */
function checkList(next: string, body: string, before: Record<string, unknown>, key: "sources" | "supersedes", want: readonly unknown[], refusal: WriteError): void {
  const span = frontmatterSpan(next);
  if (!span || next.slice(span.bodyStart) !== body) throw refusal;
  const { [key]: _, ...rest } = before;
  for (const how of [{ schema: "core" }, { version: "1.1" }] as const) {
    const doc = parseDocument(next.slice(span.start, span.end), how);
    if (doc.errors.length) throw refusal;
    const { [key]: list, ...others } = doc.toJS() as Record<string, unknown>;
    if (!isDeepStrictEqual(list, want.length ? want : undefined) || ("schema" in how && !isDeepStrictEqual(others, rest))) throw refusal;
  }
}

/** setFields' self-check: `next` holds the fields as given, everything else as `before`, and `body` after its frontmatter. */
function checkSet(next: string, body: string, before: Record<string, unknown>, fields: FieldChanges, changed: EditableField[], from: "main" | "edits"): void {
  const fail = (ks: readonly string[]) => new WriteError(`couldn't set ${ks.map((k) => `\`${k}\``).join(", ")} exactly; edit the page's text with \`edits\` instead`);
  const span = frontmatterSpan(next);
  if (!span || next.slice(span.bodyStart) !== body) throw fail(changed);
  const src = next.slice(span.start, span.end);
  const core = parseDocument(src, { schema: "core" });
  const v11 = parseDocument(src, { version: "1.1" });
  if (core.errors.length || v11.errors.length || !isMap(core.contents)) throw fail(changed);
  const after = core.toJS() as Record<string, unknown>;
  const after11 = v11.toJS() as Record<string, unknown> | null;
  for (const k of changed) {
    const want = fields[k] ?? undefined;
    if (after[k] !== want || (want !== undefined && after11?.[k] !== want)) throw fail([k]);
  }
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)]))
    if (!(changed as string[]).includes(k) && !isDeepStrictEqual(before[k], after[k])) throw fail(changed);
  const valid = validateFrontmatter(after);
  if (!valid.ok) {
    const field = valid.issues.map((i) => i.field).find((f) => !(changed as string[]).includes(f));
    if (!field) throw fail(changed);
    throw new WriteError(INVALID[from](field));
  }
}

/**
 * Replace everything after the frontmatter block, keeping the block byte for byte. `read`
 * returns a page's body without its frontmatter, so an agent edits the body and the
 * frontmatter (owner, ACL, review date) never passes through it.
 */
export function replaceBody(text: string, body: string): string {
  const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) throw new WriteError("page has no frontmatter block");
  // The body as given. Only a block that ends the file needs a line break before it.
  return m[0] + (m[0].endsWith("\n") || body === "" ? "" : "\n") + body;
}

/** openPagePr's refusal of a transform that leaves the file as it is. */
export const EMPTY_CHANGE = "the change is empty";

export interface PrRequest {
  repo: string;
  baseBranch: string;
  verb: "propose" | "verify" | "draft" | "discard";
  pageId: string;
  path: string;
  transform: (current: string) => string;
  /** Functions when they depend on what the transform found, as `body` may. */
  commitMessage: string | (() => string);
  title: string | (() => string);
  /** A function when the body depends on what the transform found. */
  body: string | (() => string);
  draft?: boolean;
  /** Injected for tests; defaults to now. */
  timestamp?: Date;
  /** Create a new file (promote): refuse if it already exists, PUT without a sha. */
  create?: boolean;
}

export interface PrResult {
  number: number;
  url: string;
  branch: string;
}

/**
 * A fresh branch for one proposal. The second-resolution timestamp alone collided when
 * two agents proposed on the same page in the same second (GitHub: "Reference already
 * exists"), so a random suffix follows it.
 */
export function branchName(verb: string, pageId: string, at: Date, nonce = randomBytes(3).toString("hex")): string {
  const ts = at.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  return `docsworth/${verb}/${pageId}-${ts}-${nonce}`;
}

/**
 * What `branchName` builds, for `check_pr` to recognize a Docsworth PR by. Only the shape:
 * anyone with push can name a branch this way, so it never says which page a PR touches.
 */
export const DOCSWORTH_BRANCH = /^docsworth\/(propose|verify|draft|move)\/.+-\d{8}T\d{6}-[0-9a-f]{6}$/;

/** Is `branch` exactly the shape `branchName("propose", pageId, …)` gives: this page's, not one whose id starts the same? */
export function isProposeBranch(branch: string, pageId: string): boolean {
  const rest = branch.startsWith(`docsworth/propose/${pageId}-`) ? branch.slice(`docsworth/propose/${pageId}-`.length) : null;
  return rest !== null && /^\d{8}T\d{6}-[0-9a-f]{6}$/.test(rest);
}

/**
 * Is `branch` the shape `branchName("draft", …)` gives? A draft PR's branch names its first page,
 * and later pages are added to it (`draft_page` with `pr_number`), so it's matched by shape alone:
 * which PR it is, and whose, is checked by the caller before it's moved.
 */
export const isDraftBranch = (branch: string): boolean => /^docsworth\/draft\/[^/]+-\d{8}T\d{6}-[0-9a-f]{6}$/.test(branch);

/**
 * The only write path: read the file at the default branch, transform it, create a new
 * branch, commit to that branch (explicitly), open a PR. Nothing ever targets the
 * default branch; if a step after branch creation fails, the branch is removed.
 */
export async function openPagePr(gh: GitHubClient, req: PrRequest): Promise<PrResult> {
  const branch = branchName(req.verb, req.pageId, req.timestamp ?? new Date());
  if (branch === req.baseBranch || !branch.startsWith("docsworth/")) throw new WriteError(`refusing to write to ${branch}`);

  let file: { sha: string | undefined; before: string };
  if (req.create) {
    const exists = await gh.getFile(req.repo, req.path, req.baseBranch).then(
      () => true,
      (err: unknown) => (err instanceof GitHubError && err.status === 404 ? false : Promise.reject(err)),
    );
    if (exists) throw new WriteError(`${req.path} already exists on ${req.baseBranch}`);
    file = { sha: undefined, before: "" };
  } else {
    const current = await gh.getFile(req.repo, req.path, req.baseBranch);
    file = { sha: current.sha, before: decodeContent(current) };
  }
  const after = req.transform(file.before);
  if (after === file.before) throw new WriteError(EMPTY_CHANGE);

  const baseSha = await gh.getBranchSha(req.repo, req.baseBranch);
  await gh.createBranch(req.repo, branch, baseSha);
  return withCleanup(gh, req.repo, branch, req.baseBranch, async () => {
    await gh.putFile(req.repo, req.path, { message: textOf(req.commitMessage), content: after, sha: file.sha, branch });
    const pr = await gh.createPull(req.repo, { title: textOf(req.title), head: branch, base: req.baseBranch, body: textOf(req.body), draft: req.draft });
    return { number: pr.number, url: pr.html_url, branch };
  });
}

const textOf = (v: string | (() => string)) => (typeof v === "function" ? v() : v);

/**
 * Run `steps` on a branch just created; if they fail, delete the branch, but only once GitHub
 * confirms no PR has it as its head. The PR may exist even though its response was lost (a
 * timeout, a reset): never delete the head branch of a live PR.
 */
async function withCleanup(gh: GitHubClient, repo: string, branch: string, base: string, steps: () => Promise<PrResult>): Promise<PrResult> {
  try {
    return await steps();
  } catch (err) {
    const existing = await gh.findPull(repo, branch, base).catch(() => undefined);
    if (existing) return { number: existing.number, url: existing.html_url, branch };
    if (existing === undefined) throw new WriteError(`${(err as Error).message}; branch ${branch} was kept because its PR state is unknown`);
    const cleanup = await gh.deleteBranch(repo, branch).then(() => null, (e: unknown) => e as Error);
    if (cleanup) throw new WriteError(`${(err as Error).message}; also failed to delete branch ${branch}: ${cleanup.message}`);
    throw err;
  }
}

/**
 * One file of a change of several: its new bytes, a blob already in the repo (a file moved as it is),
 * or its removal. `from`: the file a moved one was, whose permissions a folder keeps (git keeps none
 * but the executable bit).
 */
export type FileChange = { path: string; bytes: Buffer; mode?: "100644" | "100755"; from?: string } | { path: string; blob: string; mode?: "100644" | "100755"; from?: string } | { path: string; delete: true };

/** A blob's id as git computes it: GitHub reports a file's this way, so the same bytes are known without reading them. */
export function gitBlobSha(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** One entry of a git tree: its own name, not a path. */
export interface TreeItem {
  name: string;
  mode: string;
  sha: string;
}

/** A tree's id as git computes it: its entries by name, a directory's sorted as if it ended with `/`. */
export function gitTreeSha(items: readonly TreeItem[]): string {
  const dir = (i: TreeItem) => /^0?40000$/.test(i.mode);
  const sorted = items.map((i) => ({ ...i, key: Buffer.from(dir(i) ? `${i.name}/` : i.name, "utf8") })).sort((a, b) => Buffer.compare(a.key, b.key));
  const body = Buffer.concat(sorted.flatMap((i) => [Buffer.from(`${i.mode.replace(/^0/, "")} ${i.name}\0`, "utf8"), Buffer.from(i.sha, "hex")]));
  return createHash("sha1").update(`tree ${body.length}\0`).update(body).digest("hex");
}

/** The id of the tree holding `files` (by path, each a blob, a link or a submodule), and nothing else. */
export function gitTreeOf(files: ReadonlyMap<string, { mode: string; sha: string }>): string {
  type Dir = Map<string, Dir | { mode: string; sha: string }>;
  const root: Dir = new Map();
  for (const [path, f] of files) {
    const parts = path.split("/");
    const name = parts.pop()!;
    let at = root;
    for (const p of parts) {
      const next = at.get(p);
      if (next instanceof Map) at = next;
      else at.set(p, (at = new Map()));
    }
    at.set(name, f);
  }
  const idOf = (d: Dir): string => gitTreeSha([...d].map(([name, v]) => (v instanceof Map ? { name, mode: "40000", sha: idOf(v) } : { name, ...v })));
  return idOf(root);
}

/** How a change's commit is made, where it isn't as an edit's. */
export interface CommitHow {
  /** Send each changed text with the tree, not as a blob of its own: one request, however many. */
  inline?: boolean;
  /**
   * The id the commit's tree must have, asked for once the change is built. Git makes a tree's id
   * from everything in it, so one that differs holds something this change didn't mean, and no
   * commit is made of it.
   */
  tree?: () => string;
}

/** The tree GitHub made isn't the change that was asked for. */
export const TREE_DIFFERS = "GitHub didn't store the change as it was sent, so nothing was opened; try again";

/**
 * One commit of `changes` on commit `parent`, through the Git Data API: a blob per file (bytes,
 * so binary survives), one tree on the parent's tree (a removal is an entry with no blob), one
 * commit. It creates objects only: no ref reaches them until `openChangePr` creates one or
 * `updatePr` moves one, so a failure part-way changes no branch.
 */
export async function commitFiles(gh: GitHubClient, repo: string, parent: string, changes: readonly FileChange[], message: string, how: CommitHow = {}): Promise<string> {
  if (!changes.length) throw new WriteError(EMPTY_CHANGE);
  if (new Set(changes.map((c) => c.path)).size !== changes.length) throw new WriteError("a change names one path twice");
  const { tree } = await gh.getCommit(repo, parent);
  const entries: TreeEntry[] = [];
  for (const c of changes) {
    const mode = !("delete" in c) && c.mode ? { mode: c.mode } : {};
    const text = how.inline && "bytes" in c ? c.bytes.toString("utf8") : null;
    // Text only where it's the file's very bytes: anything else is a blob.
    if (text !== null && Buffer.from(text, "utf8").equals((c as { bytes: Buffer }).bytes)) entries.push({ path: c.path, content: text, ...mode });
    else entries.push({ path: c.path, sha: "delete" in c ? null : "blob" in c ? c.blob : await gh.createBlob(repo, c.bytes), ...mode });
  }
  const made = await gh.createTree(repo, tree.sha, entries);
  if (how.tree && made !== how.tree()) throw new WriteError(TREE_DIFFERS);
  return gh.createCommit(repo, message, made, parent);
}

export interface ChangeRequest {
  repo: string;
  baseBranch: string;
  verb: "propose" | "move";
  /** What the branch is named for: the page's id, or the folder's new path in letters, digits and dashes. */
  pageId: string;
  /** The files to commit, from the default branch's head commit (`base`), which every read is pinned to. */
  changes: (base: string) => Promise<FileChange[]>;
  /** Functions when they depend on what `changes` found. */
  commitMessage: string | (() => string);
  title: string | (() => string);
  body: string | (() => string);
  draft?: boolean;
  how?: CommitHow;
  /** Injected for tests; defaults to now. */
  timestamp?: Date;
}

/**
 * A PR of several files: the default branch's head, the change built from it, one commit on it
 * (`commitFiles`), then the only ref this changes, a fresh `docsworth/` branch created at that
 * commit, then the PR, with `openPagePr`'s cleanup if the PR fails.
 */
export async function openChangePr(gh: GitHubClient, req: ChangeRequest): Promise<PrResult> {
  const branch = branchName(req.verb, req.pageId, req.timestamp ?? new Date());
  if (branch === req.baseBranch || !branch.startsWith("docsworth/")) throw new WriteError(`refusing to write to ${branch}`);
  const base = await gh.getBranchSha(req.repo, req.baseBranch);
  const commit = await commitFiles(gh, req.repo, base, await req.changes(base), textOf(req.commitMessage), req.how);
  await gh.createBranch(req.repo, branch, commit);
  return withCleanup(gh, req.repo, branch, req.baseBranch, async () => {
    const pr = await gh.createPull(req.repo, { title: textOf(req.title), head: branch, base: req.baseBranch, body: textOf(req.body), draft: req.draft });
    return { number: pr.number, url: pr.html_url, branch };
  });
}

/** updatePr's refusal when the PR's head moved: `unavailable` to the caller. */
export const prMoved = (n: number) => `PR #${n} changed while this was written; try again`;
/** updatePr's answer when it can't tell whether the head moved to its commit. */
export const prUncertain = (n: number) => `PR #${n} may or may not have the change; check it before trying again`;

export class PrUpdateError extends WriteError {}

export interface UpdateRequest {
  repo: string;
  baseBranch: string;
  prNumber: number;
  /** The PR's head branch, and the head commit every read was pinned to. */
  branch: string;
  head: string;
  pageId: string;
  /** A propose PR (the default): the branch must be `pageId`'s. A draft PR: any draft branch. */
  kind?: "propose" | "draft";
  changes: readonly FileChange[];
  commitMessage: string;
}

/**
 * Add one commit to an open PR: the commit on the head that was read, then the head moved to it,
 * fast-forward only (`updateRef`). Only a `docsworth/propose/<id>-…` branch, or a
 * `docsworth/draft/…` one for a draft PR, never the base. The
 * head is read again just before the move, which narrows, but can't close, the window in which a
 * head rewound to an ancestor would be fast-forwarded past (GitHub takes no expected head).
 *
 * Only a 4xx proves the move was refused. After no answer or a 5xx the ref is read again, and only
 * this commit there proves it moved: anything else, the old head included (a request that timed
 * out can still land after the read), is `prUncertain`.
 */
export async function updatePr(gh: GitHubClient, req: UpdateRequest): Promise<{ commit: string }> {
  const shaped = req.kind === "draft" ? isDraftBranch(req.branch) : isProposeBranch(req.branch, req.pageId);
  if (req.branch === req.baseBranch || !shaped) throw new WriteError(`refusing to write to ${req.branch}`);
  const commit = await commitFiles(gh, req.repo, req.head, req.changes, req.commitMessage);
  if ((await gh.getBranchSha(req.repo, req.branch)) !== req.head) throw new PrUpdateError(prMoved(req.prNumber));
  try {
    await gh.updateRef(req.repo, req.branch, commit);
    return { commit };
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
    if (err.status === 422) throw new PrUpdateError(prMoved(req.prNumber));
    if (err.status >= 400 && err.status < 500) throw err;
    const now = await gh.getBranchSha(req.repo, req.branch).catch(() => null);
    if (now === commit) return { commit };
    throw new PrUpdateError(prUncertain(req.prNumber));
  }
}

/** The bytes of `path` at commit `head`, or null where it isn't there. */
async function fileAt(gh: GitHubClient, repo: string, path: string, head: string): Promise<Buffer | null> {
  return gh.getFile(repo, path, head).then(
    (f) => Buffer.from(f.content, "base64"),
    (err: unknown) => (err instanceof GitHubError && err.status === 404 ? null : Promise.reject(err)),
  );
}

/** writeBranchFile's answer when the branch moved under every try: `unavailable` to the caller. */
export class RecordRaceError extends WriteError {}

/** writeBranchFile's answer when GitHub never said whether the branch moved: the write may have landed. */
export class UncertainWriteError extends WriteError {}

/**
 * The branches Docsworth writes to with no PR, each a history of its own with one file per page.
 * A write names what it's for, never a branch or a path.
 */
// Read when a write asks, not as this module loads: comments.js and this one are in one import
// cycle (through acl.js), so either may load first.
const ownBranch = (kind: BranchFileRequest["kind"]) => (kind === "records" ? { branch: RECORDS_BRANCH, path: recordPath } : { branch: COMMENTS_BRANCH, path: kind === "followed" ? followedPath : commentsPath });

export interface BranchFileRequest {
  repo: string;
  /** Every name the default branch goes by: the configured one and GitHub's own, read just before. */
  defaults: readonly string[];
  kind: "records" | "comments" | "followed";
  /** The page whose file it is: `pages/<id>.json`, or `followed/<id>.json` beside them, the one file the commit changes. */
  id: string;
  /**
   * The file's text, or how to make it from the file on the branch's head as it is at each try
   * (its bytes, or null where there's none, and the head it was read at): so a write keeps what that
   * one carried. What it throws ends the write, with nothing created for that try.
   */
  content: string | ((existing: Buffer | null, head: string | null) => string);
  message: string;
  /** Tries before a moving branch is given up on (3). */
  tries?: number;
  /** What its refusals say: the branch is the default one, it kept moving, or no one knows whether it moved. */
  says: { isDefault: string; moving: string; uncertain: string };
}

/**
 * Write one file on one of Docsworth's own branches: the only writes that land without a PR.
 * Refused before anything is created when that branch is the default branch, by either name, or
 * would read as a PR's branch. Then: the branch's head (none the first time), one blob, a tree on
 * the head's tree (or of the file alone), one commit on the head (or a root commit, so the branch
 * shares no history with the default branch), and the one ref this changes: created at that
 * commit, or moved to it fast-forward only. GitHub refuses (422) a move the head no longer allows,
 * or a branch someone created first: then it's all built again on the head as it is, up to `tries`
 * times. Returns the commit the branch now names.
 */
export async function writeBranchFile(gh: GitHubClient, req: BranchFileRequest): Promise<{ commit: string }> {
  const { repo } = req;
  const { branch, path: pathOf } = ownBranch(req.kind);
  const path = pathOf(req.id);
  if (req.defaults.includes(branch)) throw new WriteError(req.says.isDefault);
  if (DOCSWORTH_BRANCH.test(branch) || !branch.startsWith("docsworth/")) throw new WriteError(`refusing to write to ${branch}`);
  const headNow = () => gh.getBranchSha(repo, branch).catch((err: unknown) => (err instanceof GitHubError && err.status === 404 ? null : Promise.reject(err)));
  const tries = req.tries ?? 3;
  for (let i = 0; i < tries; i++) {
    const head = await headNow();
    const base = head === null ? null : (await gh.getCommit(repo, head)).tree.sha;
    const content = typeof req.content === "string" ? req.content : req.content(head === null ? null : await fileAt(gh, repo, path, head), head);
    const blob = await gh.createBlob(repo, Buffer.from(content, "utf8"));
    const commit = await gh.createCommit(repo, req.message, await gh.createTree(repo, base, [{ path, sha: blob }]), head);
    try {
      if (head === null) await gh.createBranch(repo, branch, commit);
      else await gh.updateRef(repo, branch, commit);
      return { commit };
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      // No answer, or a 5xx: the move may have landed. Only this commit there proves it did, and
      // anything else may still be a request that lands later (as updatePr's prUncertain).
      if (err.status === 0 || err.status >= 500) {
        if ((await headNow().catch(() => null)) === commit) return { commit };
        throw new UncertainWriteError(req.says.uncertain);
      }
      if (err.status !== 422) throw err;
      // A race only if the branch moved off the head this was built on (or was created meanwhile).
      // Else GitHub refused the move itself: a ruleset, say. Trying again won't change that.
      if ((await headNow()) === head) throw new WriteError(`GitHub refused to move ${branch}, which hadn't moved (a ruleset on the branch may not let you update it): ${err.message}`);
    }
  }
  throw new RecordRaceError(req.says.moving);
}

/** recordVerification's refusal when the records branch is the default branch. */
export const recordsAreDefault = `${RECORDS_BRANCH} is this repository's default branch: verify writes records only on a branch of their own`;

export type RecordRequest = Omit<BranchFileRequest, "kind" | "says">;

/** Write one verification record, on RECORDS_BRANCH (`writeBranchFile`). */
export function recordVerification(gh: GitHubClient, req: RecordRequest): Promise<{ commit: string }> {
  return writeBranchFile(gh, {
    ...req,
    kind: "records",
    says: {
      isDefault: recordsAreDefault,
      moving: `${RECORDS_BRANCH} kept moving while the record was written; try again`,
      uncertain: `the record of \`${req.id}\` may or may not be on ${RECORDS_BRANCH}: GitHub didn't say it moved the branch; check the branch before verifying again`,
    },
  });
}
