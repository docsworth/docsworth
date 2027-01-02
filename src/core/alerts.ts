import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Document, isAlias, isMap, isScalar, isSeq, parseAllDocuments, visit } from "yaml";
import { Parser } from "./commonmark.js";
import { UserError } from "./errors.js";
import { type GoneFile, goneInFiles } from "./freshness.js";
import { pageStatus, sinceThen } from "./gate.js";
import { linkReader, TEMPLATE } from "./link-reader.js";
import { printable } from "./printable.js";
import { listProblems } from "./problems.js";
import { readRegular } from "./regular-file.js";
import type { Page, Repo } from "./repo.js";
import { daysAgo } from "./stale.js";
import { replacedBy } from "./superseded.js";

// `docsworth alerts`: which alerts have a runbook you can trust. It reads rule files, finds the page
// of this knowledge repo each alert's `runbook_url` names, and says how that page stands. An address
// is compared with what's here and never opened, so it runs offline.

export class AlertsError extends UserError {}

// ---- The rule files

/** An alert as a rule file has it. */
export interface AlertRule {
  alert: string;
  severity: string | null;
  group: string;
  /** Its `runbook_url`, else its `runbook`, with the alert's name where the template asks for it; null with neither. */
  link: string | null;
  /** The template asks for the alert's name, and Prometheus gives it none: what's sent has a hole there. */
  nameless: boolean;
  /** A hash of all the rule says, the same however it's laid out: only where it's asked for (`alertsIn`'s `digests`). */
  digest?: string;
}

const MB = 1024 * 1024;
/** The most of one file, or of standard input, that's read. */
export const FILE_MAX = 20 * MB;
export const TOO_BIG = `is over ${FILE_MAX / MB} MB`;
/** The most of one YAML document that's parsed: 2 MB of `[` takes the parser 2 GB of memory. */
export const DOCUMENT_MAX = 2 * MB;
/**
 * The most keys and items read from one document: with aliases, a short one can name a long list from each item of
 * another. 2 MB of rules as people write them has about 130,000.
 */
const WORK_MAX = 500_000;

const RENDER_IT = "render it first: `helm template … | docsworth alerts -`";

/** Whether a YAML document may hold alerts. Most don't, and parsing is slow: a Helm release's dashboards alone are megabytes. */
const mayHoldAlerts = (text: string) => (/\bgroups\b/.test(text) && /\brules\b/.test(text)) || text.includes("PrometheusRule");

/**
 * The alerts in a rule file's text: Prometheus's and Loki's (`groups[].rules[]` with `alert`), the same in Kubernetes
 * objects (under `spec`, and in a list's `items`), and Grafana's provisioned ones (`title`, with `data`). `held`: it has
 * rules, of alerts or not. `problem`: a document in it can't be read, the first that can't; the others' alerts are given.
 * `named`: someone named this very file, so one that isn't YAML at all is a problem too, as an unrendered template is.
 * `digests`: give each alert its `digest`, to tell whether a change touched it.
 */
export function alertsIn(text: string, named = false, digests = false): { rules: AlertRule[]; held: boolean; problem: string | null } {
  const rules: AlertRule[] = [];
  let held = false;
  let problem: string | null = null;
  let start = 0;
  const read = (part: string): string | null => {
    const big = Buffer.byteLength(part) > DOCUMENT_MAX;
    if (!mayHoldAlerts(part) && (!named || big)) return null;
    if (big) return `has a YAML document over ${DOCUMENT_MAX / MB} MB: give it in smaller ones, such as a namespace at a time`;
    // Every scalar a string (`failsafe`): an alert can be called 404. Repeated keys aren't looked for, which is quadratic.
    for (const doc of parseAllDocuments(part, { schema: "failsafe", uniqueKeys: false, prettyErrors: false })) {
      const error = doc.errors[0];
      if (error?.code === "RESOURCE_EXHAUSTION") throw new RangeError(error.message);
      if (error) {
        const line = text.slice(0, start + error.pos[0]).split("\n").length;
        return `isn't valid YAML at line ${line}${part.includes("{{") ? `. If it's a Helm template, ${RENDER_IT}` : ""}`;
      }
      const found = readDocument(doc, digests);
      for (const rule of found.rules) rules.push(rule);
      held ||= found.held;
    }
    return null;
  };
  // `---` at a line's start ends a document wherever it stands, inside a block of text too.
  for (const part of text.split(/^(?=---(?:\s|$))/m)) {
    try {
      const why = read(part);
      problem ??= why;
    } catch (err) {
      if (!(err instanceof RangeError)) throw err; // the stack's end, or `count`'s
      problem ??= "is nested too deep, or repeats itself too often, to read";
    }
    start += part.length;
  }
  // `{{ include … }}` alone is YAML of a kind: braces in braces.
  if (named && !held && /^\s*\{\{/m.test(text)) problem ??= `is a template: ${RENDER_IT}`;
  return { rules, held, problem };
}

/** A text of a rule as what it says, however it's laid out. A label's is all of it. */
const exactly = (text: string) => text;
const prose = (text: string) => text.trim().replace(/\s+/g, " ");
/** A query's words, in PromQL or LogQL: spaces between them are for its reader, and so is a comment. One in quotes is whole, to the end where they aren't closed (so it's read once). */
const query = (text: string) => (text.match(QUERY_WORD) ?? []).filter((word) => word[0] !== "#").join(" ");
const QUERY_WORD = /"(?:\\[^]|[^"\\])*(?:"|\\?$)|'(?:\\[^]|[^'\\])*(?:'|\\?$)|`[^`]*(?:`|$)|#[^\n]*|[\w.:$]+|\S/g;

/** A document's alerts, and whether it has rules at all. */
function readDocument(doc: Document, digests: boolean): { rules: AlertRule[]; held: boolean } {
  // Each alias's node, found in one pass: the parser's own lookup goes through the whole document for each.
  const targets = new Map<unknown, unknown>();
  const anchors = new Map<string, unknown>();
  visit(doc, {
    Node: (_, node) => {
      if (isAlias(node)) targets.set(node, anchors.get(node.source));
      else if (node.anchor) anchors.set(node.anchor, node);
    },
  });
  let work = 0;
  const count = (n: number) => {
    if ((work += n) > WORK_MAX) throw new RangeError("too much to read");
  };
  const at = (node: unknown) => (isAlias(node) ? targets.get(node) : node);
  const list = (node: unknown): unknown[] => {
    const seq = at(node);
    if (!isSeq(seq)) return [];
    count(seq.items.length);
    return seq.items;
  };
  /** A string, or null where there's none: a map, a list, nothing, or YAML's null. */
  const string = (node: unknown): string | null => {
    const scalar = at(node);
    if (!isScalar(scalar) || typeof scalar.value !== "string") return null;
    count(scalar.value.length >> 8); // a long one, named again and again, is work too
    const value = scalar.value.trim();
    return !value || (scalar.type === "PLAIN" && /^(?:~|null|Null|NULL)$/.test(value)) ? null : value;
  };
  /** A map's values by key, with what `<<` merges in: its own keys first, then the earliest merged. */
  const fields = (node: unknown): Map<string, unknown> => {
    const out = new Map<string, unknown>();
    const map = at(node);
    if (!isMap(map)) return out;
    count(map.items.length);
    for (const { key, value } of map.items) out.set(string(key) ?? "", value);
    const merged = out.get("<<");
    for (const from of isSeq(at(merged)) ? list(merged) : [merged]) for (const [key, value] of fields(from)) if (!out.has(key)) out.set(key, value);
    return out;
  };
  /** All a node says, but how: a map's keys in order, with what they merge in, and each text by `words`. */
  const said = (node: unknown, words = exactly): unknown => {
    if (isMap(at(node))) return { map: saidIn(fields(node), words) };
    if (isSeq(at(node))) return list(node).map((item) => said(item, words));
    return string(node) === null ? null : words((at(node) as { value: string }).value);
  };
  const saidIn = (map: Map<string, unknown>, words = exactly) => [...map.keys()].filter((key) => key !== "<<").sort().map((key) => [key, said(map.get(key), key === "annotations" ? prose : key === "expr" ? query : words)]);

  const rules: AlertRule[] = [];
  let held = false;
  const top = fields(doc.contents);
  for (const root of [top, ...list(top.get("items")).map(fields)])
    for (const group of [...list(root.get("groups")), ...list(fields(root.get("spec")).get("groups"))].map(fields))
      for (const rule of list(group.get("rules")).map(fields)) {
        const name = string(rule.get("alert"));
        const records = isMap(at(rule.get("record"))) || string(rule.get("record")) !== null;
        // Grafana needs `data` of every rule; other YAML whose rules have a title has none.
        const title = !records && rule.has("data") ? string(rule.get("title")) : null;
        const alert = name ?? title;
        if (alert !== null || records) held = true;
        if (alert === null) continue;
        const notes = fields(rule.get("annotations"));
        const link = string(notes.get("runbook_url")) ?? string(notes.get("runbook"));
        const severity = string(fields(rule.get("labels")).get("severity")) ?? string(fields(group.get("labels")).get("severity"));
        const fills = name === null || string(root.get("kind")) === "VMRule";
        // With the labels its group gives it: a severity can be one of them.
        const digest = digests ? { digest: createHash("sha256").update(JSON.stringify([saidIn(rule), said(group.get("labels"))])).digest("hex") } : {};
        rules.push({ alert, severity, group: string(group.get("name")) ?? "", ...withName(link, alert, fills, string(rule.get("expr")) ?? ""), ...digest });
      }
  return { rules, held };
}

/** `{{ $labels.alertname }}`, or `.Labels`; `$$` is how Grafana's provisioning files write a `$`. */
const NAME = /\{\{-?\s*(?:\${1,2}labels|\.Labels)\.alertname\s*-?\}\}/g;

/**
 * A rule's link with the alert's name put where it asks for it, as Grafana and vmalert put it (`fills`). Prometheus fills
 * a rule's templates from the labels of the query's result (its rules/alerting.go), which don't have it: the name comes
 * out empty. Unless the query is of series with an `alertname` of their own, as `ALERTS` has: that's another alert's, so
 * the link is left as it is. A query that comes out empty leads to the page all the same.
 */
function withName(link: string | null, alert: string, fills: boolean, expr: string): Pick<AlertRule, "link" | "nameless"> {
  if (link === null) return { link, nameless: false };
  const fill = (text: string) => text.replace(NAME, () => alert);
  if (!fills && /\b(?:alertname|ALERTS)\b/.test(expr)) return { link, nameless: false };
  const leads = link.replace(/^([^?#]*)\?[^#]*/, "$1");
  return { link: fill(link), nameless: !fills && fill(leads) !== leads };
}

/** A rule file's bytes as text: UTF-16 too, by its mark, since PowerShell's `>` writes it. The mark is taken off. */
export const rulesText = (bytes: Uint8Array): string => new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : "utf-8").decode(bytes);

export interface RulesRead {
  rules: (AlertRule & { file: string })[];
  /** What couldn't be read, and may hold alerts: never counted as fine. */
  unread: { file: string; why: string }[];
  /** What was read and holds no alert, or was left out on purpose. */
  notes: string[];
}

/** Standard input, as an argument, and as it's called in a report. */
export const STDIN = "-";
const IN = "(standard input)";

/**
 * The alerts of the files named, of every `.yml` and `.yaml` file under the folders named, and of `stdin` for `-`. In a
 * folder, YAML that holds none is passed over without a word. `node_modules` and folders whose name starts with a dot are
 * skipped, and a link to a folder isn't followed, since it can lead back to where it is.
 */
export function readRules(paths: string[], stdin: Buffer | null = null): RulesRead {
  const out: RulesRead = { rules: [], unread: [], notes: [] };
  const seen = new Set<string>();
  const take = (file: string, bytes: Buffer | null, named: boolean) => {
    if (!bytes || bytes.length > FILE_MAX) return void out.unread.push({ file, why: TOO_BIG });
    const { rules, held, problem } = alertsIn(rulesText(bytes), named && file !== IN);
    for (const rule of rules) out.rules.push({ ...rule, file });
    if (problem) out.unread.push({ file, why: problem });
    else if (named && !held) out.notes.push(`${file} holds no alert`);
  };
  /** `run`, or why the system refused it. */
  const attempt = (file: string, run: () => void) => {
    try {
      run();
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (!code) throw err;
      out.unread.push({ file, why: `can't be read (${code})` });
    }
  };
  const read = (file: string, named: boolean) =>
    attempt(file, () => {
      const real = realpathSync(file);
      if (seen.has(real)) return;
      seen.add(real);
      const f = readRegular(real, { cap: FILE_MAX });
      if (f) take(file, f.bytes, named);
      else out.unread.push({ file, why: "isn't a regular file: pipe it in, with `-` in its place" });
    });
  const walk = (dir: string) =>
    attempt(dir, () => {
      for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const path = join(dir, e.name);
        const skipped = e.name.startsWith(".") || e.name === "node_modules";
        if (e.isDirectory()) skipped || walk(path);
        else if (/\.ya?ml$/i.test(e.name)) read(path, false);
        else if (e.isSymbolicLink() && !skipped && isFolder(path)) out.notes.push(`${path} is a link to a folder, so it isn't followed: name it to read it`);
      }
    });
  for (const path of paths) {
    if (path === STDIN) {
      if (!seen.has(STDIN)) take(IN, stdin, true);
      seen.add(STDIN);
    } else if (isFolder(path)) walk(path);
    else if (existsSync(path)) read(path, true);
    else throw new AlertsError(`no file or folder at ${path}`);
  }
  return out;
}

const isFolder = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

// ---- Where a link leads

/** Letters and digits alone, with no accents: what every way of making a heading's id keeps. MkDocs's keeps only the ASCII ones. */
const plain = (text: string) => text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const ascii = (text: string) => plain(text).replace(/[^a-z0-9]+/g, "");

/**
 * Whether `page` may have what `fragment` names. GitHub, Docusaurus, MkDocs and the web app each make a heading's id in
 * their own way, so it's no only where no heading is alike: the same letters and digits, or those and the number a
 * repeated heading's id ends with. What isn't a heading's isn't judged: a line of the file, words to find, a comment, an
 * id the page's own HTML gives.
 */
export function mayHaveHeading(page: Page, fragment: string): boolean {
  const id = fragment.replace(/^user-content-/, "");
  if (!plain(id) || /^(?:L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?$|:~:|comment-)/.test(id)) return true;
  const own = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `{#id}`, as Docusaurus and MkDocs read it at a heading's end, or `id="…"`, or an anchor's `name="…"`.
  if (new RegExp(`\\{[^{}\\n]*#${own}[\\s}]|\\b(?:id|name)\\s*=\\s*["']?${own}["'\\s>]`, "i").test(page.body)) return true;
  return [page.title, ...headingTexts(page)].some((text) =>
    [plain, ascii].some((read) => {
      const [asked, heading] = [read(id), read(text)];
      return asked !== "" && asked.startsWith(heading) && /^\d*$/.test(asked.slice(heading.length));
    }),
  );
}

const HEADINGS = new WeakMap<Page, string[]>();

/** The text of each heading in a page. */
function headingTexts(page: Page): string[] {
  let out = HEADINGS.get(page);
  if (out) return out;
  HEADINGS.set(page, (out = []));
  const walker = new Parser().parse(page.body).walker();
  let inside = false;
  for (let e = walker.next(); e; e = walker.next()) {
    if (e.node.type === "heading") {
      inside = e.entering;
      if (inside) out.push("");
    } else if (inside && e.entering && (e.node.type === "text" || e.node.type === "code")) out[out.length - 1] += e.node.literal ?? "";
  }
  return out;
}

// ---- The report

/** Worst first, as they're listed. */
const STATES = ["dead", "none", "invalid", "deprecated", "draft", "unverified", "unowned", "overdue", "elsewhere", "ok"] as const;
/**
 * - `ok`: its page may be cited: canonical, inside its review date, and owned by a team.
 * - `overdue`, `unverified`, `unowned`, `draft`, `deprecated`: its page is there, and the citation gate refuses it.
 * - `invalid`: the page's file is there, and its frontmatter isn't valid.
 * - `dead`: the link leads into this repo, and there's no such page, or no such heading on it.
 * - `none`: it has no link.
 * - `elsewhere`: the link leads out of this repo, or is a template: not checked.
 */
export type AlertState = (typeof STATES)[number];

export interface AlertEntry {
  state: AlertState;
  alert: string;
  link: string | null;
  page: { id: string; path: string; owner_team: string } | null;
  /** For a deprecated page, the pages that replace it. */
  replaced_by: string[];
  /** With no link, a page that has the alert's name in it. */
  mentioned_in: string | null;
  detail: string;
  /** Files its page names that the repository no longer has. Absent where git found none, and where it couldn't look. */
  names_gone?: GoneFile[];
  /** How many problems reported with its page are open, and the day of the first, as an agent's `read` is told. Absent where none is known. */
  problem_reported?: { count: number; since: string };
  /** Each rule with this name and this link. */
  rules: { file: string; group: string; severity: string | null }[];
}

export interface AlertReport {
  alerts: AlertEntry[];
  totals: Partial<Record<AlertState, number>>;
}

/** Whether `--fail` fails on it: a runbook that isn't there, or isn't one to trust. One that wasn't checked doesn't count. */
export const isBad = (state: AlertState) => state !== "ok" && state !== "elsewhere";

/** Whether a rule's severity is one of `wanted`, in any case. One that a template gives may be, so it's kept. */
export const hasSeverity = ({ severity }: AlertRule, wanted: string[]) => severity !== null && (TEMPLATE.test(severity) || wanted.some((w) => w.toLowerCase() === severity.toLowerCase()));

/** How each alert's runbook stands on `now`, worst first. The same alert in several rules, one for each severity say, is one entry where its link is the same. */
export function alertReport(repo: Repo, rules: RulesRead["rules"], now: Date): AlertReport {
  const read = linkReader(repo);
  const same = new Map<string, RulesRead["rules"]>();
  for (const rule of rules) {
    const key = JSON.stringify([rule.alert, rule.link, rule.nameless]);
    const others = same.get(key);
    if (others) others.push(rule);
    else same.set(key, [rule]);
  }
  const naming = pagesNaming(repo, now, new Set(rules.filter((r) => r.link === null).map((r) => r.alert)));
  const alerts = [...same.values()].map((of): AlertEntry => {
    const { alert, link, nameless } = of[0]!;
    const base = { alert, link, page: null, replaced_by: [], mentioned_in: null, rules: of.map(({ file, group, severity }) => ({ file, group, severity })) };
    if (link === null) {
      const path = naming.get(alert)?.path ?? null;
      return { ...base, state: "none", mentioned_in: path, detail: path ? `no runbook; ${path} has its name in it` : "no runbook" };
    }
    const target = read(link);
    if ("elsewhere" in target) return { ...base, state: "elsewhere", detail: target.elsewhere ? `${link}: ${target.elsewhere}` : link };
    // It leads here only with the name in it, and what's sent has none.
    if (nameless) return { ...base, state: "dead", detail: `Prometheus leaves {{ $labels.alertname }} empty in a rule: write the name in, as in ${link}${"gone" in target ? ` (${target.gone})` : ""}` };
    if ("gone" in target) return { ...base, state: "dead", detail: target.gone };
    if ("invalid" in target) return { ...base, state: "invalid", detail: `${target.invalid}: its frontmatter isn't valid, and \`docsworth lint\` says why` };
    const { page, fragment } = target;
    const { id, path, owner_team } = page;
    const found = { ...base, page: { id, path, owner_team } };
    if (fragment !== null && !mayHaveHeading(page, fragment)) return { ...found, state: "dead", detail: `${path} has no heading #${fragment}` };
    return { ...found, ...standing(repo, page, now) };
  });
  alerts.sort((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || (a.alert < b.alert ? -1 : a.alert > b.alert ? 1 : 0));
  const totals: AlertReport["totals"] = {};
  for (const { state } of alerts) totals[state] = (totals[state] ?? 0) + 1;
  return { alerts, totals };
}

/**
 * `report`, saying of each alert whose page names files that are gone which they are. How the page stands doesn't change,
 * nor what `--fail` does: someone verified it. A step that runs such a file fails all the same.
 */
export async function withGone(root: string, { alerts, totals }: AlertReport): Promise<AlertReport> {
  const gone = await goneInFiles(root, alerts.flatMap((a) => a.page?.path ?? []));
  return {
    alerts: alerts.map((a) => {
      const files = a.page && gone.get(a.page.path);
      if (!files) return a;
      const what = files.length === 1 ? "names a file that's gone" : `names ${files.length} files that are gone`;
      return { ...a, detail: `${a.detail}; ${what}: ${files.slice(0, 2).map((f) => f.path).join(", ")}${files.length > 2 ? ` and ${files.length - 2} more` : ""}`, names_gone: files };
    }),
    totals,
  };
}

/**
 * `report`, saying of each alert whose page has a problem reported with it how many and since when, as `stale` lists it: never who by, or
 * what. How the page stands doesn't change. `unread`: how many pages have comments that can't be read.
 */
export function withProblems(repo: Repo, { alerts, totals }: AlertReport, now: Date): { report: AlertReport; unread: number } {
  const pages = [...new Set(alerts.flatMap((a) => (a.page && repo.byPath.get(a.page.path)) ?? []))];
  const { entries, unread } = listProblems(pages, repo, now);
  const by = new Map(entries.map((e) => [e.path, { count: e.problems.length, since: e.problems[0]!.at.slice(0, 10) }]));
  const said = alerts.map((a) => {
    const problem = a.page && by.get(a.page.path);
    if (!problem) return a;
    const { count, since } = problem;
    return { ...a, detail: `${a.detail}; ${count === 1 ? `a problem with it was reported on ${since}` : `${count} problems with it were reported, the first on ${since}`}`, problem_reported: problem };
  });
  return { report: { alerts: said, totals }, unread };
}

/** How a page stands by the citation gate, in the gate's own order. It's judged by its file, as `stale` and `drafts` judge it. */
function standing(repo: Repo, page: Page, now: Date): Pick<AlertEntry, "state" | "detail" | "replaced_by"> {
  const { citable, sla, ownership_problem } = pageStatus(page, repo, now);
  if (citable) return { state: "ok", detail: page.path, replaced_by: [] };
  const say = (state: AlertState, what: string, replaced_by: string[] = []) => ({ state, detail: `${page.path}: ${what}, @${page.owner_team}`, replaced_by });
  if (page.status === "deprecated") {
    const by = replacedBy(repo, page).pages.map((p) => p.path);
    return say("deprecated", by.length ? `deprecated, replaced by ${by.join(", ")}` : "deprecated, and no page says it replaces it", by);
  }
  // Local mode: a verified page that someone changed is a draft until its team verifies the change.
  if (page.status === "draft") return say("draft", repo.verified?.has(page) ? "a draft, with a change waiting to be verified" : "a draft");
  if (sla.state === "overdue") return say("overdue", `due ${sla.due}, ${daysAgo(-(sla.days_until_due ?? 0))}`);
  if (sla.state === "unverified") return say("unverified", sinceThen(page) ?? "never verified");
  return say("unowned", ownership_problem ?? "no team owns it");
}

const WORD = /[\p{L}\p{N}_]+/gu;

/** Whether a name can be looked for in prose: `DiskFull` or `High CPU`, and not `Down` or `Watchdog`, words a page may just use. */
const isDistinct = (name: string) => /[\p{Ll}\p{N}]\p{Lu}|\p{Lu}{2}\p{Ll}|\p{L}[^\p{L}]+\p{L}/u.test(name);

/**
 * For each of `names`, the page to offer: one with it as a word in its title, else in its text; a runbook before another
 * page, and one agents may cite before one they may not. Never a deprecated page.
 */
function pagesNaming(repo: Repo, now: Date, names: Set<string>): Map<string, Page> {
  // By each name's first word, so a page is read once however many names there are.
  const byWord = new Map<string, { name: string; lead: number }[]>();
  for (const name of names) {
    const first = isDistinct(name) ? [...name.matchAll(WORD)][0] : undefined;
    if (!first) continue;
    const others = byWord.get(first[0]);
    if (others) others.push({ name, lead: first.index });
    else byWord.set(first[0], [{ name, lead: first.index }]);
  }
  const best = new Map<string, { page: Page; rank: number }>();
  for (const page of byWord.size ? repo.pages : []) {
    if (page.status === "deprecated") continue;
    const rank = (page.type === "runbook" ? 0 : 2) + (pageStatus(page, repo, now).citable ? 0 : 1);
    for (const [text, less] of [[page.title, 0], [page.body, 4]] as const)
      for (const word of text.matchAll(WORD))
        for (const { name, lead } of byWord.get(word[0]) ?? []) {
          const [from, to] = [word.index - lead, word.index - lead + name.length];
          if (from < 0 || !text.startsWith(name, from) || /^[\p{L}\p{N}_]/u.test(text.slice(to, to + 2))) continue;
          if (rank + less < (best.get(name)?.rank ?? Infinity)) best.set(name, { page, rank: rank + less });
        }
  }
  return new Map([...best].map(([name, { page }]) => [name, page]));
}

/** A page that may be cited, with something against it that whoever follows it at an incident would want to know first. */
const isBut = (a: AlertEntry) => a.state === "ok" && Boolean(a.names_gone || a.problem_reported);

/** The report as text: a line an alert, then the totals. What a rule file or a page says is printed escaped. `ok, but` is said here alone, before what's `ok`: the state is `ok`. */
export function formatAlerts({ alerts, totals }: AlertReport): string {
  const but = alerts.filter(isBut);
  const rows = [...alerts.filter((a) => a.state !== "ok"), ...but, ...alerts.filter((a) => a.state === "ok" && !isBut(a))].map((a) => {
    const { alert, detail, rules } = a;
    const severities = [...new Set(rules.flatMap((r) => r.severity ?? []))];
    const files = [...new Set(rules.map((r) => r.file))];
    return [isBut(a) ? "ok, but" : a.state, severities.length ? `${alert} (${severities.join(", ")})` : alert, files.length > 1 ? `${files[0]} and ${files.length - 1} more` : files[0]!, detail].map(printable);
  });
  // A long name moves its own line's columns, not every line's.
  const widths = [0, 1, 2].map((i) => rows.reduce((w, r) => Math.max(w, Math.min(r[i]!.length, 48)), 0));
  const lines = rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  "));
  const counts = (["ok", ...STATES.slice(0, -1)] as AlertState[]).flatMap((s) => (totals[s] ? `${totals[s]} ${s === "none" ? "with no runbook" : s}${s === "ok" && but.length ? ` (${but.length} to check)` : ""}` : []));
  const total = `${alerts.length} ${alerts.length === 1 ? "alert" : "alerts"}${counts.length ? `: ${counts.join(", ")}` : ""}`;
  return lines.length ? [...lines, "", total].join("\n") : total;
}
