import { lstatSync, readFileSync, realpathSync, type Stats, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, isSeq, parseDocument, Scalar, type YAMLMap } from "yaml";
import { hardLinked, repoPaths, symlinkReason, walk, within } from "./adopt.js";
import { formatDate, utcToday } from "./duration.js";
import { applyEdits, type Edit } from "./edits.js";
import { UserError } from "./errors.js";
import { frontmatterSpan, splitFrontmatter, yamlScalar } from "./frontmatter.js";
import { isPage, parsePage, servedCopy } from "./repo.js";
import { sourcesToPin, type ToPin, validateFrontmatter } from "./schema.js";
import type { Pin } from "./sources.js";
import { copyNow, removeCopy } from "./verified-copies.js";

// `docsworth verify <path…>`: a team's verification of its pages, in the working tree. A draft
// or canonical page becomes canonical with today's `last_verified`, each value replaced where
// it's written, so nothing else on the page moves. The PR the team reviews is the safeguard,
// as with editing `last_verified` by hand.

export class VerifyError extends UserError {}

export interface VerifyResult {
  dryRun: boolean;
  /** Pages verify changed (or would, on a dry run). */
  verified: string[];
  /** Pages already canonical and verified today. */
  unchanged: string[];
  /** Pages, and symbolic links, it left as they are, and why. */
  left: { path: string; reason: string }[];
  /** When it was given pins: the ones it wrote, and the ones that stay, each with its page. */
  sources?: {
    moved: (Pin & { page: string })[];
    left: { page: string; repo: string; path: string; from: string | null; reason: string }[];
    /** Pages whose `sources` isn't valid, so none of it was read, and what's wrong with it. */
    unread?: { page: string; reason: string }[];
  };
  /**
   * Local mode: pages whose change was waiting, which verify accepts unseen (`since`: the date of
   * the version agents were answered from), each copy removed (or, on a dry run, that would be).
   */
  accepted?: { path: string; since: string }[];
  /** Local mode: any other copy of a verified page, left from before, removed (or that would be). */
  cleaned?: string[];
}

/** What a page's sources may be pinned to (`resolvePins`), and those that stay, with why. */
export interface PinPlan {
  pins: Pin[];
  left: { repo: string; path: string; from: string | null; reason: string }[];
  /** The page's `sources` isn't valid: then no pin was looked for. */
  problem?: string;
}

/** The pages under `paths` that verify would read, by real path, and the symbolic links it leaves. */
function findPages(root: string, paths: string[]) {
  if (!paths.length) throw new VerifyError("name the pages to verify: a page, or a directory of them");
  const { repo, config, knowledge } = repoPaths(root, VerifyError, "verify");
  const rel = (abs: string) => relative(repo, abs).split(sep).join("/");

  // R9: each path, by real path, under the knowledge root; a directory walked as adopt walks it.
  const found = { files: [] as string[], symlinks: [] as string[] };
  for (const p of paths) {
    const abs = resolve(root, p);
    // The entry itself, not where a link leads: a dangling link is still a link.
    let entry: Stats;
    try {
      entry = lstatSync(abs);
    } catch {
      throw new VerifyError(`${p}: no such file or directory`);
    }
    const located = join(realpathSync(dirname(abs)), basename(abs));
    if (!within(knowledge, located)) throw new VerifyError(`${p} is outside the knowledge root (${config.knowledge_root}); verify changes only pages there`);
    if (entry.isSymbolicLink()) {
      found.symlinks.push(located);
      continue;
    }
    const real = realpathSync(abs);
    if (!within(knowledge, real)) throw new VerifyError(`${p} is outside the knowledge root (${config.knowledge_root}); verify changes only pages there`);
    if (statSync(real).isDirectory()) walk(real, found);
    else if (real.endsWith(".md")) found.files.push(real);
    else throw new VerifyError(`${p} isn't a page (a .md file) or a directory of them`);
  }
  return { rel, knowledge, found, repo, local: !config.github.repo };
}

/** The sources of each page verify would read under `paths`, by repo-relative path: the pins to resolve before verifying. Or what's wrong with them. */
export function sourcesOf(root: string, paths: string[]): { path: string; sources: ToPin[]; problem?: string }[] {
  const { rel, found } = findPages(root, paths);
  const out: { path: string; sources: ToPin[]; problem?: string }[] = [];
  for (const abs of [...new Set(found.files)].sort()) {
    const path = rel(abs);
    const text = readFileSync(abs, "utf8");
    const page = parsePage(path, text);
    // Not a deprecated page: verify leaves it, so its sources would only spend the run's budget.
    if (!isPage(page) || page.status === "deprecated" || !page.sources) continue;
    // Read again from the file: a page that loads has no source without a commit, and this is where one gets it.
    const read = sourcesToPin(splitFrontmatter(text, { quiet: true }).data!.sources);
    if ("problem" in read) out.push({ path, sources: [], problem: read.problem });
    else if (read.sources.length) out.push({ path, ...read });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export function verifyPages(root: string, paths: string[], opts: { now: Date; dryRun?: boolean; pins?: Map<string, PinPlan> }): VerifyResult {
  const { rel, knowledge, found, repo, local } = findPages(root, paths);
  const today = formatDate(utcToday(opts.now));
  const result: VerifyResult = { dryRun: opts.dryRun === true, verified: [], unchanged: [], left: [] };
  if (opts.pins?.size) result.sources = { moved: [], left: [] };
  for (const abs of new Set(found.symlinks)) result.left.push({ path: rel(abs), reason: symlinkReason("verify") });
  const writes: { abs: string; text: string }[] = [];
  /** The ids whose verified copies go, after the pages are written. */
  const removals: string[] = [];
  for (const abs of [...new Set(found.files)].sort((a, b) => rel(a).localeCompare(rel(b)))) {
    const path = rel(abs);
    const shared = hardLinked(abs, "verify");
    const text = readFileSync(abs, "utf8");
    const plan = opts.pins?.get(path);
    const out = shared ? { reason: shared } : verified(text, today, plan?.pins ?? []);
    if ("reason" in out) {
      result.left.push({ path, reason: out.reason });
      continue;
    }
    // The pins written; those `resolvePins` left, then those it was given and couldn't place.
    result.sources?.moved.push(...out.moved.map((p) => ({ page: path, ...p })));
    result.sources?.left.push(...(plan?.left ?? []).map((l) => ({ page: path, ...l })), ...out.left.map((l) => ({ page: path, repo: l.pin.repo, path: l.pin.path, from: l.pin.from, reason: l.reason })));
    if (plan?.problem) (result.sources!.unread ??= []).push({ page: path, reason: plan.problem });
    if (out.text === text) result.unchanged.push(path);
    else {
      writes.push({ abs, text: out.text });
      result.verified.push(path);
    }
    // The page's verified copy goes with this verify, whether or not the page was rewritten: the
    // change it held back is the one being accepted.
    const page = local ? parsePage(path, text) : null;
    const copy = page && isPage(page) ? copyNow(repo, page.id) : null;
    if (page && isPage(page) && copy && "bytes" in copy) {
      const served = servedCopy(page, copy.bytes);
      if ("page" in served) (result.accepted ??= []).push({ path, since: served.page.last_verified });
      else (result.cleaned ??= []).push(path);
      removals.push(page.id);
    }
  }

  if (!opts.dryRun) {
    // Each was found by real path; checked again before the first write. (Defense in depth.)
    for (const w of writes) {
      if (!lstatSync(w.abs).isFile() || lstatSync(w.abs).nlink > 1 || !within(knowledge, realpathSync(w.abs))) throw new VerifyError(`${rel(w.abs)} changed while verify ran; nothing written`);
    }
    for (const w of writes) writeFileSync(w.abs, w.text);
    for (const id of removals) removeCopy(repo, id);
  }
  return result;
}

/** The page's text with `status: canonical`, `last_verified: today` and the pins, each written over its value; or why not. */
/** A page made canonical and verified today, its pins moved: `docsworth verify`'s rewrite, and a folder's verify (local mode). */
export function verified(text: string, today: string, pins: Pin[]): Rewritten | { reason: string } {
  const doc = splitFrontmatter(text);
  const span = frontmatterSpan(text);
  if (!doc.data || !span) return { reason: `its frontmatter doesn't parse: ${doc.error}` };
  const yaml = parseDocument(text.slice(span.start, span.end));
  if (!isMap(yaml.contents) || yaml.contents.flow) return { reason: FLOW };
  const valid = validateFrontmatter(doc.data);
  if (!valid.ok) return { reason: `it isn't a valid page (${valid.issues.map((i) => i.message).join("; ")}): run \`docsworth adopt\`, or fix it by hand` };
  if (valid.value.status === "deprecated") return { reason: "it's deprecated: verify doesn't make it citable again" };
  return rewriteFrontmatter(text, { status: "canonical", last_verified: today }, pins);
}

const FLOW = "its frontmatter is a flow mapping (`{…}`); verify edits a block mapping only";
const PIN_CANT = "`sources` can't be rewritten in place: re-pin it by hand";
const FIRST_PIN_CANT = "verify can't write its commit in place: put its `repo` and `path` on lines of their own and verify again";
export const PIN_CHANGED = "the source changed since it was read: verify again";

export interface Rewritten {
  text: string;
  /** The pins written. */
  moved: Pin[];
  /** The pins given that stay as they are, and why. */
  left: { pin: Pin; reason: string }[];
}

/**
 * `text` with each of `values` (top-level scalars) and each pin written over its value where
 * YAML has it, so nothing else on the page moves. Shared by `docsworth verify` and the MCP
 * `verify` tool.
 *
 * A pin is written only where an entry still has its repo, path *and* the commit it was read
 * at (`from`): one that changed since, a concurrent verify say, stays. A `sources` it can't
 * write in place (flow style, an alias, a commit that isn't a plain value) leaves every pin,
 * and the values are still written: sources never stop a verify. Refused only when a value
 * can't be written, or the result wouldn't read as the original but for what was written.
 */
export function rewriteFrontmatter(text: string, values: Record<string, string>, pins: Pin[]): Rewritten | { reason: string } {
  const doc = splitFrontmatter(text);
  const span = frontmatterSpan(text);
  if (!doc.data || !span) return { reason: `its frontmatter doesn't parse: ${doc.error}` };
  const yaml = parseDocument(text.slice(span.start, span.end));
  if (!isMap(yaml.contents) || yaml.contents.flow) return { reason: FLOW };
  const keys = Object.keys(values);
  const what = keys.length === 1 ? `\`${keys[0]}\`` : "the two values";
  const valueEdits: Edit[] = [];
  for (const [key, value] of Object.entries(values)) {
    const node: unknown = yaml.contents.get(key, true);
    if (!isScalar(node) || !node.range) return { reason: `its \`${key}\` isn't a plain value verify can write over: set it by hand` };
    if (node.value !== value) valueEdits.push({ start: span.start + node.range[0], end: span.start + node.range[1], insert: value });
  }

  const moved: Pin[] = [];
  const left: { pin: Pin; reason: string }[] = [];
  const pinEdits: Edit[] = [];
  const seq: unknown = yaml.contents.get("sources", true);
  const inPlace = isSeq(seq) && !seq.flow && seq.items.every((it) => isMap(it) && !it.flow);
  const cant = (pin: Pin) => ({ pin, reason: pin.from === null ? FIRST_PIN_CANT : PIN_CANT });
  const str = (m: YAMLMap, k: string) => {
    const n: unknown = m.get(k, true);
    return isScalar(n) && typeof n.value === "string" ? n.value : null;
  };
  for (const pin of pins) {
    if (!inPlace) {
      left.push(cant(pin));
      continue;
    }
    const entry = (seq.items as YAMLMap[]).find((m) => str(m, "repo")?.toLowerCase() === pin.repo.toLowerCase() && str(m, "path") === pin.path);
    const commit: unknown = entry?.get("commit", true);
    if (!entry) left.push({ pin, reason: PIN_CHANGED });
    else if (pin.from === null && !entry.has("commit")) {
      pinEdits.push(newLine(text, span.start, entry, `commit: ${yamlScalar(pin.to, false)}`));
      moved.push(pin);
    }
    else if (!isScalar(commit) || !commit.range) left.push({ pin, reason: PIN_CANT });
    else if (commit.value !== pin.from) left.push({ pin, reason: PIN_CHANGED });
    else {
      // The quotes it had, and quotes wherever YAML would read the id as something else (all digits).
      const insert = commit.type === Scalar.QUOTE_DOUBLE ? JSON.stringify(pin.to) : commit.type === Scalar.QUOTE_SINGLE ? `'${pin.to}'` : yamlScalar(pin.to, false);
      pinEdits.push({ start: span.start + commit.range[0], end: span.start + commit.range[1], insert });
      moved.push(pin);
    }
  }

  // The page must read as it did, but for what was written.
  const expect = (withPins: Pin[]) => {
    const data: Record<string, unknown> = { ...doc.data, ...values };
    if (withPins.length && Array.isArray(doc.data!.sources))
      data.sources = (doc.data!.sources as Record<string, unknown>[]).map((e) => {
        const p = withPins.find((x) => typeof e.repo === "string" && x.repo.toLowerCase() === e.repo.toLowerCase() && x.path === e.path);
        return p ? { ...e, commit: p.to } : e;
      });
    return data;
  };
  const reads = (next: string, withPins: Pin[]) => {
    const after = splitFrontmatter(next);
    return Boolean(after.data) && after.body === doc.body && isDeepStrictEqual(after.data, expect(withPins));
  };
  const all = applyEdits(text, [...valueEdits, ...pinEdits]);
  if (reads(all, moved)) return { text: all, moved, left };
  const valuesOnly = applyEdits(text, valueEdits);
  if (!reads(valuesOnly, [])) return { reason: `writing ${what} would change what the page's other keys say: set ${keys.length === 1 ? "it" : "them"} by hand` };
  return { text: valuesOnly, moved: [], left: [...left, ...moved.map(cant)] };
}

/** `line` put after `entry`'s last, under its first key. `at`: where the YAML starts in `text`. */
function newLine(text: string, at: number, entry: YAMLMap, line: string): Edit {
  const [first, last] = [entry.items[0]!.key, entry.items.at(-1)!.value] as [Scalar, Scalar];
  const start = at + first.range![0];
  const end = text.indexOf("\n", at + last.range![1]); // past a comment beside it; the frontmatter's own end has one too
  const crlf = text[end - 1] === "\r";
  const indent = " ".repeat(start - text.lastIndexOf("\n", start - 1) - 1);
  const here = crlf ? end - 1 : end;
  return { start: here, end: here, insert: `${crlf ? "\r\n" : "\n"}${indent}${line}` };
}
