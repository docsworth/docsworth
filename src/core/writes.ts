import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isAlias, isMap, isNode, isScalar, type Node, parseDocument, type Scalar, visit } from "yaml";
import { DURATION_RE } from "./duration.js";
import { type Edit as OffsetEdit, applyEdits as applyOffsets } from "./edits.js";
import { FRONTMATTER_MAX, frontmatterSpan, splitFrontmatter, yamlScalar } from "./frontmatter.js";
import { decodeContent, type GitHubClient, GitHubError, type TreeEntry } from "./github.js";
import { EDITABLE_FIELDS, OPTIONAL_FIELDS, PAGE_TYPES, REQUIRED_FIELDS, STATUSES, validateFrontmatter } from "./schema.js";
import { COMMENTS_BRANCH, commentsPath } from "./comments.js";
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
 * A write names which of the two it's for, never a branch or a path.
 */
// Read when a write asks, not as this module loads: comments.js and this one are in one import
// cycle (through acl.js), so either may load first.
const ownBranch = (kind: BranchFileRequest["kind"]) => (kind === "records" ? { branch: RECORDS_BRANCH, path: recordPath } : { branch: COMMENTS_BRANCH, path: commentsPath });

export interface BranchFileRequest {
  repo: string;
  /** Every name the default branch goes by: the configured one and GitHub's own, read just before. */
  defaults: readonly string[];
  kind: "records" | "comments";
  /** The page whose file it is: `pages/<id>.json`, the one file the commit changes. */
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
