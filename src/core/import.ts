import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, type Stats, statSync, unlinkSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { stringify } from "yaml";
import { codeownersLine, ownerFor, type RepoPaths, repoPaths, typeFor, walk, withExtraFields, within, withListed } from "./adopt.js";
import { writeAtomically } from "./atomic-write.js";
import { type Codeowners, loadCodeowners } from "./codeowners.js";
import { CONFIG_PATH } from "./config.js";
import { type ConfluenceConversion, convertSpace, type Space } from "./confluence-space.js";
import { DURATION_RE, formatDate, utcToday } from "./duration.js";
import { splitFrontmatter } from "./frontmatter.js";
import { ImportError, type Pick as Sections } from "./import-pages.js";
import { type Conversion, convertNotionExport, type ExportFile } from "./notion-export.js";
import { type FieldDef, MAX_COLLECTIONS, type WrittenFields } from "./page-fields.js";
import { isPage, parsePage } from "./repo.js";
import { ACL_INTERNAL, SLUG_RE } from "./schema.js";
import { type SecretLine, secretLines } from "./secret-lines.js";
import { setPageFields } from "./writes.js";

// `docsworth import`: an unzipped Notion export (Markdown & CSV), or a Confluence space, as draft
// pages, in the working tree only. The conversions are notion-export.ts's and confluence-space.ts's;
// here is what an export's folder holds, what each page says of itself, and the writing. Everything is
// checked before the first write, no file that's there is changed but the config (one field listed, and a database's fields),
// and a write that fails takes back the others.

export { ImportError };

/** The page's field that keeps its Notion id, so a later import knows it and can link to it. */
export const NOTION_ID = "notion_id";

/** The same for its Confluence id. */
export const CONFLUENCE_ID = "confluence_id";

export interface ImportOptions extends Sections {
  now: Date;
  /** The directory under the knowledge root the pages go in (default `notion`, or `confluence`). */
  into?: string;
  /** The owning team where CODEOWNERS doesn't name exactly one. */
  team?: string;
  /** Who can read the pages (default: everyone who can read the repo). Where they come from, other people could. */
  acl?: string;
  /** `review_every` (default 90d). */
  reviewEvery?: string;
  /** Make a database a collection where it can be one (default true): its rows' values as fields, in a config a Docsworth before 0.10.1 refuses. */
  tables?: boolean;
  /** Report, and write nothing. */
  dryRun?: boolean;
}

/** What an import did, or would do, whatever it's from. */
interface Landed {
  dryRun: boolean;
  imported: { path: string; title: string; from: string }[];
  /** Images and PDFs put beside their pages. */
  attachments: number;
  /** Lines of the pages, as written, that look like they hold a password, a key or a token: where, and never the value. They came in all the same. */
  secrets: ({ path: string } & SecretLine)[];
  /** What the team still has to do: a CODEOWNERS line, say. */
  hints: string[];
  /** Keys added to the config's `frontmatter.extra_fields`. */
  extraFields: string[];
}
export interface ImportResult extends Omit<Conversion, "pages">, Landed {}
export interface ConfluenceResult extends Omit<ConfluenceConversion, "pages">, Landed {}

/** A page to write: what a conversion makes, and the id it's known by where it comes from. */
interface Arriving {
  path: string;
  id: string;
  title: string;
  sourceId: string | null;
  labels: string[];
  /** Its values for the fields of the collection it's in. */
  fields?: WrittenFields;
  body: string;
  from: string;
  attachments: { path: string; read: () => Buffer }[];
}

export function importNotion(from: string, root: string, opts: ImportOptions): ImportResult {
  const target = prepare(root, opts, "notion", NOTION_ID);
  const exported = readExport(from, target.knowledge, target.config.knowledge_root);
  const { top, base, config, configPath } = target;
  const { ids, paths, arrived } = target.known;
  const known = { ids, paths, notion: new Map([...arrived].map(([id, p]) => [id, p.path])) };
  const room = { max: MAX_COLLECTIONS - config.collections.length, taken: new Set(config.collections.map((c) => top + c.folder)) };
  const convert = (tables: boolean) => convertNotionExport(exported.files, base, known, { only: opts.only, skip: opts.skip }, tables ? room : null);
  const collectionsOf = (c: Conversion) => c.tables.map((t) => ({ folder: t.path.slice(top.length), fields: Object.fromEntries(t.fields.map(({ name, ...def }: FieldDef) => [name, def])) }));
  /** The config with the collections of `c`. */
  const configWith = (c: Conversion) => (c.tables.length ? (shared(configPath) ?? withListed(readFileSync(configPath, "utf8"), ["collections"], collectionsOf(c), "import")) : null);
  let converted = convert(opts.tables !== false);
  let withTables = configWith(converted);
  // Fields in no collection would show nowhere: with no way to declare them, each table stays on its page.
  const problem = withTables && "why" in withTables ? withTables.why : null;
  if (problem !== null) [converted, withTables] = [convert(false), null];
  const { pages, ...report } = converted;
  const made = { tables: report.tables, config: withTables && "text" in withTables ? withTables.text : null, problem };
  return { ...report, left: [...exported.left, ...report.left], ...land(target, pages.map((p) => ({ ...p, sourceId: p.notionId })), NOTION_ID, opts, made) };
}

/** The pages of a Confluence space that the repo at `root` has already, by id. Refuses what the import would, before Confluence is asked anything. */
export function confluencePagesIn(root: string, opts: ImportOptions): ReadonlySet<string> {
  return new Set(prepare(root, opts, "confluence", CONFLUENCE_ID).known.arrived.keys());
}

/** A space as `readSpace` read it, into the repo: what's there now is what counts, so it can have changed since. */
export function importConfluence(space: Space, root: string, opts: ImportOptions): ConfluenceResult {
  const target = prepare(root, opts, "confluence", CONFLUENCE_ID);
  const { ids, paths, arrived } = target.known;
  // A page that fewer people can read than those coming in isn't named on them by more than its address.
  const confluence = new Map([...arrived].map(([id, p]) => [id, { ...p, title: p.acl === ACL_INTERNAL || p.acl === opts.acl ? p.title : null }]));
  const { pages, ...report } = convertSpace(space, target.base, { ids, paths, confluence });
  return { ...report, ...land(target, pages.map((p) => ({ ...p, sourceId: p.confluenceId })), CONFLUENCE_ID, opts) };
}

/** The collections an import makes: the config with them, or what kept them out of it. */
interface Collections {
  tables: Conversion["tables"];
  config: string | null;
  problem: string | null;
}

/** Why import leaves the config alone, where it does whatever's in it. */
function shared(configPath: string): { why: string } | null {
  return existsSync(configPath) && lstatSync(configPath).nlink > 1 ? { why: "it has other hard links, and import writes no file another path shares" } : null;
}

/** Where an import goes, and what's there. */
interface Target extends RepoPaths {
  codeowners: Codeowners;
  /** The knowledge root, from the repo's top, with its `/`. */
  top: string;
  /** The pages' directory, from the repo's top. */
  base: string;
  reviewEvery: string;
  /** Page ids, page paths, and, by the id it came in with, each page this kind of import brought. Paths are the repo's. */
  known: { ids: Set<string>; paths: Set<string>; arrived: Map<string, { path: string; title: string | null; acl: string; text: () => string }> };
}

/** Checks the options and the repo, and reads what's there. */
function prepare(root: string, opts: ImportOptions, usual: string, field: string): Target {
  const into = opts.into ?? usual;
  if (!into.split("/").every((seg) => /^[a-z0-9][a-z0-9_-]*$/i.test(seg)))
    throw new ImportError(`--into \`${into}\` isn't a directory under the knowledge root, like \`${usual}\` or \`guides/ops\` (letters, digits, \`-\` and \`_\`)`);
  if (opts.team !== undefined && !SLUG_RE.test(opts.team)) throw new ImportError(`--team \`${opts.team}\` isn't a team slug (like \`platform\`: no @, no org)`);
  if (opts.acl !== undefined && !SLUG_RE.test(opts.acl)) throw new ImportError(`--acl \`${opts.acl}\` isn't \`internal\` or a team slug`);
  const reviewEvery = opts.reviewEvery ?? "90d";
  if (!DURATION_RE.test(reviewEvery)) throw new ImportError(`--review-every \`${reviewEvery}\` isn't a period like 30d, 12w, 6m or 1y`);
  const paths = repoPaths(root, ImportError, "import");
  const { repo, knowledge } = paths;
  // A Mac's disk takes `Notion` for the `notion` that's there, and the config would name a folder that isn't.
  const parts = into.split("/");
  let real = parts.length;
  while (real && !existsSync(join(knowledge, ...parts.slice(0, real)))) real--;
  const named = [...relative(realpathSync.native(knowledge), realpathSync.native(join(knowledge, ...parts.slice(0, real)))).split(sep).filter(Boolean), ...parts.slice(real)].join("/");
  if (named !== into && named.toLowerCase() === into.toLowerCase())
    throw new ImportError(`--into \`${into}\` is \`${named}\` on this disk: write it so, or ${field === NOTION_ID ? "the config's collections" : "CODEOWNERS"} would name a folder that isn't there`);
  const codeowners = loadCodeowners(repo);

  const rel = (abs: string) => relative(repo, abs).split(sep).join("/");
  const known: Target["known"] = { ids: new Set(), paths: new Set(), arrived: new Map() };
  const there = { files: [] as string[], symlinks: [] as string[] };
  walk(knowledge, there);
  for (const abs of there.files.sort()) {
    known.paths.add(rel(abs));
    const { data } = splitFrontmatter(readFileSync(abs, "utf8"));
    if (typeof data?.id === "string") known.ids.add(data.id);
    // Someone can have taken its quotes off, and an id that's all digits is then a number.
    const arrived = Number.isSafeInteger(data?.[field]) ? String(data![field]) : data?.[field];
    if (typeof arrived !== "string") continue;
    known.arrived.set(arrived, { path: rel(abs), title: typeof data!.title === "string" ? data!.title : null, acl: data!.acl === undefined ? ACL_INTERNAL : String(data!.acl), text: () => splitFrontmatter(readFileSync(abs, "utf8")).body });
  }
  const top = `${rel(knowledge)}/`;
  return { ...paths, codeowners, top, base: top + into, reviewEvery, known };
}

/** Gives each page its frontmatter and writes them all, with their files; or, on a dry run, only says what that would do. */
function land({ repo, config, configPath, codeowners, top, base, reviewEvery }: Target, pages: readonly Arriving[], field: string, opts: ImportOptions, made: Collections = { tables: [], config: null, problem: null }): Landed {
  const result: Landed = {
    dryRun: opts.dryRun === true,
    imported: pages.map((p) => ({ path: p.path, title: p.title, from: p.from })),
    attachments: pages.reduce((n, p) => n + p.attachments.length, 0),
    secrets: [],
    hints: [],
    extraFields: [],
  };

  const today = formatDate(utcToday(opts.now));
  const unowned = new Map<string, string[]>(); // CODEOWNERS problem → pages --team owns despite it
  const writes: { path: string; read: () => Buffer }[] = [];
  for (const p of pages) {
    const owner = ownerFor(p.path, codeowners, config, opts.team);
    if (!("team" in owner)) throw new ImportError(`${p.path} would have ${owner.problem}`);
    if (owner.problem) unowned.set(owner.problem, [...(unowned.get(owner.problem) ?? []), p.path]);
    const fields = {
      title: p.title,
      id: p.id,
      type: typeFor(p.path.split("/").slice(0, -1)),
      status: "draft",
      owner_team: owner.team,
      last_verified: today,
      review_every: reviewEvery,
      ...(p.labels.length ? { applies_to: p.labels } : {}),
      ...(opts.acl && opts.acl !== ACL_INTERNAL ? { acl: opts.acl } : {}),
      ...(p.sourceId ? { [field]: p.sourceId } : {}),
    };
    const bare = `---\n${stringify(fields, { lineWidth: 0 })}---\n${p.body}`;
    // Its fields as `propose_edit` would write them, by their collection's rules.
    const table = p.fields && made.tables.find((t) => p.path.startsWith(`${t.path}/`));
    const text = table ? setPageFields(bare, { ...p.fields }, { folder: table.path.slice(top.length), fields: table.fields }) : bare;
    // As the loader will read it: a page it can't is a defect here, never a file to leave behind.
    const page = parsePage(p.path, text);
    if (!isPage(page)) throw new ImportError(`${p.from} can't be a page: ${page.issues.map((i) => i.message).join("; ")}`);
    for (const s of secretLines(text, opts.now)) result.secrets.push({ path: p.path, ...s });
    writes.push({ path: p.path, read: () => Buffer.from(text) }, ...p.attachments);
  }
  for (const [problem, paths] of unowned) {
    const line = problem === "no_rule" ? codeownersLine(base, config.github.org, opts.team!, paths) : null;
    result.hints.push(
      line
        ? `add \`${line}\` to ${codeowners.path ?? "CODEOWNERS"}: no rule there covers the imported pages, and lint needs one team for each`
        : `${problem === "no_rule" ? "no rule in CODEOWNERS covers them" : problem}: lint fails on ${paths.length} imported ${paths.length === 1 ? "page" : "pages"} until CODEOWNERS names one team of \`${config.github.org}\` for them`,
    );
  }

  if (made.problem !== null) result.hints.push(`each database keeps its table on its page: \`collections\` couldn't be added to ${CONFIG_PATH}: ${made.problem}`);
  let nextConfig = made.config;
  if (pages.some((p) => p.sourceId) && !config.frontmatter.extra_fields.includes(field)) {
    const next = shared(configPath) ?? withExtraFields(nextConfig ?? readFileSync(configPath, "utf8"), [field], "import");
    if ("why" in next) result.hints.push(`add \`${field}\` to frontmatter.extra_fields in ${CONFIG_PATH} by hand: ${next.why}`);
    else {
      nextConfig = next.text;
      result.extraFields = [field];
    }
  }

  // Checked on a dry run too, so it refuses what the real one would.
  for (const w of writes) assertFree(repo, w.path);
  if (!opts.dryRun) writeAll(repo, writes, nextConfig === null ? null : { abs: configPath, text: nextConfig });
  return result;
}

/** An export's files, and the links in it, which aren't followed. Names starting with a dot, and macOS's `__MACOSX`, aren't Notion's. */
function readExport(from: string, knowledge: string, knowledgeRoot: string): { files: ExportFile[]; left: { from: string; reason: string }[] } {
  let stat: Stats;
  try {
    stat = statSync(from);
  } catch {
    throw new ImportError(`no directory at ${from}: name the folder a Notion export was unzipped to`);
  }
  if (!stat.isDirectory()) throw new ImportError(/\.zip$/i.test(from) ? `${from} is a zip file: unzip it, then name the folder it makes` : `${from} isn't a directory: name the folder a Notion export was unzipped to`);
  const top = realpathSync(from);
  if (within(knowledge, top)) throw new ImportError(`${from} is inside the knowledge root (${knowledgeRoot}), which reads every .md file in it as a page: move the export out`);
  const files: ExportFile[] = [];
  const left: { from: string; reason: string }[] = [];
  const visit = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "__MACOSX") continue;
      const abs = join(dir, e.name);
      const path = relative(top, abs).split(sep).join("/");
      if (e.isSymbolicLink()) left.push({ from: path, reason: "a symbolic link, which import doesn't follow" });
      else if (e.isDirectory()) visit(abs);
      else if (e.isFile()) files.push({ path, size: lstatSync(abs).size, read: () => readable(abs, path) });
    }
  };
  visit(top);
  if (!files.some((f) => /\.(?:md|csv)$/i.test(f.path))) {
    const zips = files.filter((f) => /\.zip$/i.test(f.path)).map((f) => f.path);
    if (zips.length) throw new ImportError(`${from} holds zip files (${zips.slice(0, 3).join(", ")}${zips.length > 3 ? ", …" : ""}): unzip them there, then run import again`);
    if (files.some((f) => /\.html?$/i.test(f.path))) throw new ImportError(`${from} looks like an HTML export: export it again as Markdown & CSV`);
    throw new ImportError(`${from} holds no .md or .csv file: name the folder a Notion Markdown & CSV export was unzipped to`);
  }
  const byPath = (a: { from: string }, b: { from: string }) => (a.from < b.from ? -1 : 1);
  return { files, left: left.sort(byPath) };
}

/** A file of the export, or a refusal that names it: a permission, or a file gone since. */
function readable(abs: string, path: string): Buffer {
  try {
    return readFileSync(abs);
  } catch (err) {
    throw new ImportError(`couldn't read ${path} in the export: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
  }
}

/** Refuses a file that would land on another, or go through a link: `path` is the repo's. */
function assertFree(repo: string, path: string): void {
  const parts = path.split("/");
  let abs = repo;
  for (const [i, part] of parts.entries()) {
    abs = join(abs, part);
    let s: Stats;
    try {
      s = lstatSync(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return; // nothing there, nor under it
      throw new ImportError(`${path} can't be written: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    }
    const at = parts.slice(0, i + 1).join("/");
    if (s.isSymbolicLink()) throw new ImportError(`${at} is a symbolic link: import writes through none`);
    if (i === parts.length - 1) throw new ImportError(`${at} is there already, and import changes no file; move it, or name another directory with --into`);
    if (!s.isDirectory()) throw new ImportError(`${at} is a file, where import needs a directory; name another with --into`);
  }
}

/** Writes every file, new ones only, then the config; if one fails, what this wrote is taken back. */
function writeAll(repo: string, writes: readonly { path: string; read: () => Buffer }[], config: { abs: string; text: string } | null): void {
  const files: string[] = [];
  const dirs: string[] = [];
  const makeDir = (abs: string) => {
    if (existsSync(abs)) return;
    makeDir(dirname(abs));
    mkdirSync(abs);
    dirs.push(abs);
  };
  try {
    for (const w of writes) {
      const abs = join(repo, w.path);
      const bytes = w.read();
      makeDir(dirname(abs));
      writeAtomically(abs, bytes, null, true); // whole or not at all, and never over a file that came since
      files.push(abs);
    }
    if (config) writeAtomically(config.abs, Buffer.from(config.text), statSync(config.abs).mode, false);
  } catch (err) {
    for (const f of files.reverse()) unlinkSync(f);
    for (const d of dirs.reverse()) {
      try {
        rmdirSync(d); // only an empty one: this made it, but something else may have filled it
      } catch {
        /* left, with what's in it */
      }
    }
    throw new ImportError(`nothing imported: ${(err as Error).message}`);
  }
}
