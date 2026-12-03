import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isAlias, isMap, isNode, isScalar, type Node, parseDocument, type Scalar, visit } from "yaml";
import { DURATION_RE } from "./duration.js";
import { type Edit as OffsetEdit, applyEdits as applyOffsets } from "./edits.js";
import { FRONTMATTER_MAX, frontmatterSpan, splitFrontmatter, yamlScalar } from "./frontmatter.js";
import { decodeContent, type GitHubClient, GitHubError } from "./github.js";
import { EDITABLE_FIELDS, OPTIONAL_FIELDS, PAGE_TYPES, REQUIRED_FIELDS, STATUSES, validateFrontmatter } from "./schema.js";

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
/** Checked by `checkFields`: values for any of the five, and `description: null` to remove it. */
export interface FieldChanges {
  title?: string;
  type?: string;
  status?: string;
  review_every?: string;
  description?: string | null;
}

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
 * `frontmatter` as `propose_edit` was given it, checked: only the five fields, each a value the
 * schema takes. The protected four are refused by name, as a text change to them is.
 */
export function checkFields(raw: unknown): FieldChanges {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new WriteError("`frontmatter` must be an object of fields");
  const given = raw as Record<string, unknown>;
  const keys = Object.keys(given);
  if (!keys.length) throw new WriteError("`frontmatter` is empty");
  for (const k of keys) {
    if ((PROTECTED_FIELDS as readonly string[]).includes(k)) throw protectedRefusal(k);
    if (!(EDITABLE_FIELDS as readonly string[]).includes(k))
      throw new WriteError(KNOWN_FIELDS.has(k) ? `\`frontmatter\` can't change \`${k}\`; edit the page's text with \`edits\` instead` : "`frontmatter` takes only title, type, status, review_every and description");
  }
  const has = (k: EditableField) => Object.hasOwn(given, k);
  if (has("title") && !isOneLine(given.title, 200)) throw new WriteError("`title` must be one line of 1 to 200 characters");
  if (has("type") && !isOneOf(given.type, PAGE_TYPES)) throw new WriteError(`\`type\` must be ${PAGE_TYPES.slice(0, -1).join(", ")} or ${PAGE_TYPES.at(-1)}`);
  if (has("status") && !isOneOf(given.status, STATUSES)) throw new WriteError(`\`status\` must be ${STATUSES.slice(0, -1).join(", ")} or ${STATUSES.at(-1)}`);
  if (has("review_every") && !(typeof given.review_every === "string" && DURATION_RE.test(given.review_every)))
    throw new WriteError("`review_every` must be a period like 30d, 12w, 6m or 1y");
  if (has("description") && given.description !== null && !isOneLine(given.description, 280))
    throw new WriteError("`description` must be one line of 1 to 280 characters, or null to remove it");
  return Object.fromEntries(EDITABLE_FIELDS.filter(has).map((k) => [k, given[k]])) as FieldChanges;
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
 * - A missing field is added as the block's last line; `description: null` removes its lines,
 *   an empty `description:` included.
 * - The result is read back before it's returned (`serialize` is a parameter so a test can
 *   prove that check): each field must read as given, under YAML 1.2's core schema and under
 *   YAML 1.1; every other field as it was; the body unchanged; the frontmatter valid.
 *
 * Refusals name fields, never values or YAML: a parser's message quotes the source, and the
 * source can name pages the caller can't see (`supersedes`). `from` says whose text it is: the
 * default branch's, or the caller's after their own `edits` changed the frontmatter.
 */
export function setFields(text: string, fields: FieldChanges, serialize = (v: string) => yamlScalar(v, true), from: "main" | "edits" = "main"): string {
  const span = frontmatterSpan(text);
  if (!span) throw new WriteError("page has no frontmatter block");
  const src = text.slice(span.start, span.end);
  const tooBig = (s: string) => Buffer.byteLength(s, "utf8") > FRONTMATTER_MAX;
  if (tooBig(src)) throw new WriteError(`frontmatter is over ${FRONTMATTER_MAX / 1024} KB`);
  const doc = parseDocument(src, { schema: "core" });
  if (doc.errors.length || !isMap(doc.contents) || doc.contents.flow) throw new WriteError(CANT_BY_FIELD[from]);
  // Only plain keys, and no anchors or aliases: a value another key repeats can't change alone.
  let plain = doc.contents.items.every((p) => isScalar(p.key) && p.key.type === "PLAIN" && typeof p.key.value === "string");
  visit(doc, (_, node) => {
    if (isAlias(node) || (isNode(node) && node.anchor)) plain = false;
  });
  if (!plain) throw new WriteError(CANT_BY_FIELD[from]);
  const items = doc.contents.items;
  const before = doc.toJS() as Record<string, unknown>;

  const edits: OffsetEdit[] = [];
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
      const lineStart = src.lastIndexOf("\n", key.range![0] - 1) + 1;
      // Its own lines only: to the end of the line its value ends on, comment included (a block
      // scalar's value already ends after a line break). Not the node's range[2], which takes in
      // a comment line after an empty value (Codex branch review). On the block's last line, the
      // line break before it goes instead.
      const stop = isNode(pair.value) ? Math.max(pair.value.range![1], key.range![1]) : key.range![1];
      const nl = src.indexOf("\n", stop);
      const end = src[stop - 1] === "\n" ? stop : nl === -1 ? src.length : nl + 1;
      const lastLine = !src.slice(lineStart, end).endsWith("\n");
      const start = lastLine && lineStart > 0 ? lineStart - (src[lineStart - 2] === "\r" ? 2 : 1) : lineStart;
      edits.push({ start, end, insert: "" });
    } else {
      if (before[k] === want) continue;
      const value = serialize(want);
      if (!pair) {
        edits.push({ start: src.length, end: src.length, insert: `${span.eol}${k}: ${value}` });
      } else {
        const node = pair.value;
        if (!isScalar(node) || !node.range) throw new WriteError(CANT_BY_FIELD[from]); // a list or a map where a value goes
        const [a, b] = node.range;
        if (a === b) {
          // An empty value sits just after the colon, or on its comment: keep them apart.
          edits.push({ start: a, end: a, insert: `${/[ \t]$/.test(src.slice(0, a)) ? "" : " "}${value}${src[a] === "#" ? " " : ""}` });
        } else {
          // A block scalar's range takes in its header (`> # comment`) and the line breaks that
          // end it: keep the header's comment on the key's line, and the breaks.
          const block = node.type === "BLOCK_FOLDED" || node.type === "BLOCK_LITERAL" ? src.slice(a, b) : "";
          const tail = /(?:\r?\n)+$/.exec(block)?.[0].length ?? 0;
          const comment = /^[|>][1-9+-]{0,2}([ \t]+#[^\r\n]*)?/.exec(block)?.[1] ?? "";
          edits.push({ start: a, end: b - tail, insert: value + comment });
        }
      }
    }
    changed.push(k);
  }
  if (!changed.length) return text;

  const out = applyOffsets(src, edits);
  if (tooBig(out)) throw new WriteError(`frontmatter is over ${FRONTMATTER_MAX / 1024} KB`);
  const next = text.slice(0, span.start) + out + text.slice(span.end);
  checkSet(next, text.slice(span.bodyStart), before, fields, changed, from);
  return next;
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

/** Set last_verified in the frontmatter block, leaving every other byte alone. */
export function setLastVerified(text: string, date: string): string {
  const m = /^(---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(text);
  if (!m) throw new WriteError("page has no frontmatter block");
  const fm = /^last_verified:.*$/m.test(m[2]!)
    ? m[2]!.replace(/^last_verified:.*$/m, `last_verified: ${date}`)
    : `${m[2]}\nlast_verified: ${date}`;
  return m[1] + fm + m[3] + text.slice(m[0].length);
}

/** openPagePr's refusal of a transform that leaves the file as it is. */
export const EMPTY_CHANGE = "the change is empty";

export interface PrRequest {
  repo: string;
  baseBranch: string;
  verb: "propose" | "verify" | "draft";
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
export const DOCSWORTH_BRANCH = /^docsworth\/(propose|verify|draft)\/.+-\d{8}T\d{6}-[0-9a-f]{6}$/;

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
  try {
    const text = (v: string | (() => string)) => (typeof v === "function" ? v() : v);
    await gh.putFile(req.repo, req.path, { message: text(req.commitMessage), content: after, sha: file.sha, branch });
    const pr = await gh.createPull(req.repo, { title: text(req.title), head: branch, base: req.baseBranch, body: text(req.body), draft: req.draft });
    return { number: pr.number, url: pr.html_url, branch };
  } catch (err) {
    // The PR may exist even though its response was lost (timeout, reset): never delete
    // the head branch of a live PR. Only clean up when GitHub confirms there is none.
    const existing = await gh.findPull(req.repo, branch, req.baseBranch).catch(() => undefined);
    if (existing) return { number: existing.number, url: existing.html_url, branch };
    if (existing === undefined) throw new WriteError(`${(err as Error).message}; branch ${branch} was kept because its PR state is unknown`);
    const cleanup = await gh.deleteBranch(req.repo, branch).then(() => null, (e: unknown) => e as Error);
    if (cleanup) throw new WriteError(`${(err as Error).message}; also failed to delete branch ${branch}: ${cleanup.message}`);
    throw err;
  }
}
