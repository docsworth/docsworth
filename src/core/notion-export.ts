import { posix } from "node:path";
import { firstHeading } from "./adopt.js";
import { assetsDir, type AttachmentType, MAX_ATTACHMENT_BYTES } from "./attachments.js";
import { Parser } from "./commonmark.js";
import { isTableCell, parseGfm, textIn } from "./gfm.js";
import { MAX_PAGE_BYTES } from "./draft-taken.js";
import { applyEdits, type Edit } from "./edits.js";
import { asAttachment, attachmentName, inline, linkable, namer, nfc, type Pick, picker, relativeTo, stemFor } from "./import-pages.js";
import { EXTERNAL, linkPath, linkSpans, pageLinks, readDestination } from "./links.js";
import { browserTarget } from "./move.js";
import { type Column, fitColumns } from "./notion-tables.js";
import type { FieldDef, Written, WrittenFields } from "./page-fields.js";

// A Notion "Markdown & CSV" export as Docsworth pages: files in, pages and their attachments out.
// It touches no disk and knows no command, so whatever holds an export's files can call it.
//
// What an export holds: a page is `<title> <32 hex>.md` (the title cut, and some characters
// replaced), its subpages and files in a folder of the same name, with the id or without. A
// database is a CSV, with `_all` in its name when it has every row and column, and a page per row
// in its folder, the row's properties as lines under the title. A callout is an `<aside>`. Each is
// read where it's there and none is needed: a name with no id is a page all the same.

export type { Pick };

export interface ExportFile {
  /** From the export's top, `/`-separated. */
  path: string;
  size: number;
  read: () => Buffer;
}

/** What the repo has already: page ids, page paths, and the page each Notion id came in as. Paths are the repo's. */
export interface KnownPages {
  ids: ReadonlySet<string>;
  paths: ReadonlySet<string>;
  notion: ReadonlyMap<string, string>;
}

export interface ConvertedPage {
  /** Where it goes, from the repo's top; its file's name is its id, but for a folder's own first page. */
  path: string;
  id: string;
  title: string;
  notionId: string | null;
  labels: string[];
  /** Its values for the fields of the collection it's in (`Conversion.tables`). */
  fields?: WrittenFields;
  body: string;
  /** Its file in the export. */
  from: string;
  attachments: { path: string; read: () => Buffer }[];
}

export interface Conversion {
  pages: ConvertedPage[];
  /** Pages the repo has already, by their Notion id, and where. */
  skipped: { from: string; path: string }[];
  /** Files of the export that aren't in the result, and why. */
  left: { from: string; reason: string }[];
  /** Links that lead nowhere in the export, by the page they're on: their text stays, unless `why` says otherwise. */
  linksLeft: { path: string; link: string; why: string }[];
  /** Links that still go to Notion, by page. */
  notionLinks: { path: string; urls: string[] }[];
  /** How many of the export's pages weren't picked (`Pick`). */
  notPicked: number;
  /** Databases that are collections now: each one's folder, from the repo's top, and the fields its rows have. */
  tables: { path: string; fields: FieldDef[] }[];
  /** Databases with rows that keep their table on their page, and why. */
  flat: { path: string; why: string }[];
}

/** The collections a config has room for, and the folders, from the repo's top, that have one. */
export interface Room {
  max: number;
  taken: ReadonlySet<string>;
}

/** A page of the result to be: a Markdown file, or a database's CSV. */
interface Item {
  file: ExportFile;
  /** Its path in the export, the folders it's wrapped in taken off. */
  at: string;
  dir: string;
  /** The title in its file's name, cut as Notion cut it. */
  name: string;
  title: string;
  notionId: string | null;
  /** A database's CSV, its header first; null for a page. */
  rows: string[][] | null;
  /** The page's text; a database's, that of the page exported beside its CSV, or "". */
  text: string;
  id: string;
  path: string;
}

const HEX = "[0-9a-f]{32}";
const NAMED = new RegExp(`^(.*?)\\s*(${HEX})$`, "is");

/** The export's files as pages under `base` (from the repo's top), beside those the repo has. With `room`, a database is a collection where it can be. */
export function convertNotionExport(files: readonly ExportFile[], base: string, known: KnownPages, pick: Pick = {}, room: Room | null = null): Conversion {
  const out: Conversion = { pages: [], skipped: [], left: [], linksLeft: [], notionLinks: [], notPicked: 0, tables: [], flat: [] };
  const wrap = wrapper(files.map((f) => f.path));
  const byPath = new Map(files.map((f) => [nfc(f.path.slice(wrap)), f]));
  const { items: all, itemAt, notImported } = readItems(byPath, out);
  const { picked, under } = pickItems(all, pick);
  const items = all.filter(picked);
  out.notPicked = all.length - items.length;

  place(items, base, known, under);
  const byNotionId = new Map(items.flatMap((i) => (i.notionId ? [[i.notionId, i.path] as const] : [])));
  /** Each page's title, by where a link to it goes: in the repo, or in Notion. */
  const titles = new Map(all.map((i) => [i.path || (i.notionId ? notionUrl(i.notionId) : ""), i.title]));
  /** The page a Notion id names, here or in the repo already. */
  const pageOf = (id: string | null) => (id ? (byNotionId.get(id) ?? known.notion.get(id) ?? null) : null);

  const used = new Set<ExportFile>();
  /** What each file linked is, or why it isn't taken: read once, however many links go to it. */
  const checks = new Map<ExportFile, { type: AttachmentType } | { refused: string }>();
  const check = (file: ExportFile) => {
    let c = checks.get(file);
    if (!c) {
      const r = attachment(file);
      c = "refused" in r ? r : { type: r.type };
      checks.set(file, c);
      if ("refused" in c) out.left.push({ from: file.path, reason: c.refused });
    }
    return c;
  };

  /** Where a page of the export is now: in the repo; or, not picked, in Notion still. */
  const pageTarget = (item: Item): Target => {
    const path = item.path || pageOf(item.notionId);
    if (path) return linkable(path) ? { page: path } : { gone: "page", why: `${path} has a \`#\` or \`?\` in its name, which no link can hold: rename it, then link it` };
    return item.notionId ? { url: notionUrl(item.notionId) } : { gone: "page", why: null };
  };
  const itemById = new Map(all.flatMap((i) => (i.notionId ? [[i.notionId, i] as const] : [])));
  /** What a relative link's path names in the export, or null. */
  const named = (item: Item, path: string): Target | null => {
    // The item's own path encoded, since a name in it can hold a `%`; a link that isn't valid encoding, as written.
    const at = nfc(browserTarget(item.at.split("/").map(encodeURIComponent).join("/"), path) ?? posix.normalize(posix.join(item.dir, decoded(path))));
    const found = itemAt.get(at) ?? itemById.get(PAGE_FILE.exec(at)?.[1]?.toLowerCase() ?? "");
    if (found) return pageTarget(found);
    if (notImported.has(at)) return { gone: "page", why: null };
    const page = pageOf(PAGE_FILE.exec(at)?.[1]?.toLowerCase() ?? null);
    if (page && linkable(page)) return { page };
    const file = byPath.get(at);
    return file ? { file } : null;
  };
  /** Where a link on `item` leads. */
  const resolve = (item: Item, dest: string): Target => {
    if (EXTERNAL.test(dest)) {
      const page = pageOf(notionPageId(dest));
      return page && linkable(page) ? { page } : { keep: true };
    }
    const path = linkPath(dest);
    if (!path) return { keep: true }; // a link with no address, or a place on its own page
    // Notion writes a `#` in a name as it is, where a link's path ends: then the whole is the name.
    const target = named(item, path) ?? (path === dest ? null : named(item, dest.replace(/(\.(?:md|csv))#[^/]*$/i, "$1")));
    if (target) return target;
    const ext = posix.extname(path).toLowerCase();
    if (ext === ".md" || ext === ".csv") return { gone: "page", why: NO_FILE };
    return path.startsWith("/") || ext.length < 2 ? { gone: "link", why: "it isn't in the export" } : { gone: "file", why: NO_FILE };
  };

  // A database's rows: the pages in its folder. One picked without its database has its properties still.
  const { databaseOf, columnsOf, rowsOf } = databases(all);
  const parts = (value: string, item: Item) => valueParts(value, item, resolve, titles);

  /** The values that are fields now, by the page they're of. */
  const fieldsOf = new Map<Item, Map<string, { name: string; written: Written }>>();
  const isTable = new Set<Item>();
  for (const db of room ? items : []) {
    if (!db.rows || db.rows.length < 2 || (db.notionId && known.notion.has(db.notionId))) continue;
    const rows = rowsOf(db);
    const folder = db.path.replace(/\.md$/, "");
    // A Mac's disk takes `Tasks/` and `tasks/` for one folder.
    const inside = (path: string) => path.toLowerCase().startsWith(`${folder}/`.toLowerCase());
    const t = ((): { why: string } | { fits: ReturnType<typeof fitColumns> } => {
      if (rows.length !== db.rows!.length - 1 || rows.some((r) => !r.path || (r.notionId && known.notion.has(r.notionId)))) return { why: "not every row came in now as a page of its own" };
      if (rows.some((r) => posix.dirname(r.path) !== folder)) return { why: "its rows aren't in a folder of their own" };
      if (items.filter((i) => inside(i.path)).length !== rows.length || [...known.paths].some(inside)) return { why: "there are pages under its rows, or beside them, that would be rows with nothing in them" };
      if (rows.some((r) => FIRST_PAGE.test(r.path))) return { why: "a row's page would be taken for its folder's first page" };
      if (room!.taken.has(folder)) return { why: "the config already has a collection there" };
      const read = readRows(db, rows, columnsOf(db), parts);
      if ("why" in read) return read;
      // A field is one line of text, and never a link: a URL stays on the page, and what's too long to read in a table.
      const fits = fitColumns(read.columns.filter((c) => c.values.every((v) => v.length <= MAX_CELL && !/[\r\n]|<br>|\]\(/.test(v) && !URLS.test(v))));
      if (!fits.length) return { why: "no column of it is one a field can hold" };
      return isTable.size < room!.max ? { fits } : { why: "the config has as many collections as it can" };
    })();
    if ("why" in t) {
      out.flat.push({ path: db.path, why: t.why });
      continue;
    }
    isTable.add(db);
    out.tables.push({ path: folder, fields: t.fits.map((f) => f.def) });
    rows.forEach((row, i) => fieldsOf.set(row, new Map(t.fits.flatMap((f) => (f.written[i] === "" ? [] : [[f.column, { name: f.def.name, written: f.written[i]! }] as const])))));
    // Its page is what the folder opens with.
    db.path = `${folder}/index.md`;
    if (db.notionId) byNotionId.set(db.notionId, db.path);
    titles.set(db.path, db.title);
  }

  for (const item of items) {
    const quoted = (lines: readonly string[]) => quoteAsides(fillBullets(lines)).join("\n");
    if (item.notionId && known.notion.has(item.notionId)) {
      out.skipped.push({ from: item.file.path, path: item.path });
      // Its files came in with it, or were named then: not ones no page links.
      const lines = item.text.split("\n");
      const db = databaseOf(item);
      const props = db && properties(lines, columnsOf(db), (value) => parts(value, item));
      for (const dest of pageLinks(quoted(props?.lines ?? lines))) {
        const t = resolve(item, dest);
        if ("file" in t) used.add(t.file);
      }
      for (const cell of item.rows?.flat() ?? []) for (const v of parts(cell, item)) if (typeof v !== "string" && "file" in v) used.add(v.file);
      continue;
    }
    const page: ConvertedPage = { path: item.path, id: item.id, title: item.title, notionId: item.notionId, labels: [], body: "", from: item.file.path, attachments: [] };
    const names = new Map<ExportFile, string>();
    /** The file beside the page, as a link writes it; null for one that isn't taken. */
    const attach = (file: ExportFile): string | null => {
      used.add(file);
      let name = names.get(file);
      if (!name) {
        const checked = check(file);
        if ("refused" in checked) return null;
        name = attachmentName(file.path, checked.type, new Set(names.values()));
        names.set(file, name);
        page.attachments.push({ path: posix.join(assetsDir(item.path), name), read: () => bytesOf(file) });
      }
      return relativeTo(item.path, posix.join(assetsDir(item.path), name));
    };
    const convert = (lines: readonly string[]): string => {
      const r = rewriteLinks(quoted(lines), (dest) => {
        const t = resolve(item, dest);
        if ("page" in t) return { to: relativeTo(item.path, t.page) };
        if ("url" in t) return { to: t.url };
        if ("keep" in t) return null;
        if ("gone" in t) {
          if (t.why) out.linksLeft.push({ path: item.path, link: decoded(dest), why: t.why });
          return { text: `(${t.gone} not imported)` };
        }
        const to = attach(t.file);
        return to ? { to } : { text: "(file not imported)" };
      });
      for (const l of r.left) out.linksLeft.push({ path: item.path, link: decoded(l.link), why: l.why });
      return r.body;
    };

    if (item.rows) page.body = databasePage(item, item.rows, rowsOf(item), item.text ? convert(item.text.split("\n")) : "", isTable.has(item), (value) => parts(value, item), attach);
    else {
      const db = databaseOf(item);
      const lines = item.text.split("\n");
      const fields = fieldsOf.get(item);
      const props = db ? properties(lines, columnsOf(db), (value) => parts(value, item), fields) : null;
      page.labels = props?.labels ?? [];
      if (fields?.size) page.fields = Object.fromEntries([...fields.values()].map((f) => [f.name, f.written]));
      page.body = convert(props?.lines ?? lines);
    }
    const urls = [...new Set([...page.body.matchAll(NOTION_URL)].map((m) => m[0]).filter((u) => notionPageId(u)))];
    if (urls.length) out.notionLinks.push({ path: item.path, urls });
    out.pages.push(page);
  }
  // With sections picked, a file no page links may be one of a page that wasn't.
  if (!out.notPicked) for (const [at, f] of byPath) if (!used.has(f) && !itemAt.has(at) && !notImported.has(at)) out.left.push({ from: f.path, reason: "no page links it" });
  return out;
}

/** The page a folder opens with, which is no row of a collection there. */
const FIRST_PAGE = /\/(?:index|readme)\.md$/i;
/** The longest text a table's cell is for. */
const MAX_CELL = 120;

/**
 * A database's columns as its rows' pages have them, a value for each of `rows`, where nothing its CSV says is in the CSV alone: its
 * table goes. Each page is read beside its own row. A column that a page doesn't say once, as the CSV does, is left out: it stays in
 * the page's list, or under it. Notion writes a value of several lines as it is, so one of them can start as another property does.
 * So is one with a relation or a file in it, which leads somewhere.
 */
function readRows(db: Item, rows: readonly Item[], names: ReadonlySet<string>, parts: (value: string, item: Item) => Part[]): { columns: Column[] } | { why: string } {
  const [header, ...listed] = db.rows!;
  if (listed.some((r) => r.slice(header!.length).some((c) => c.trim()))) return { why: "its table has cells past its last column" };
  const titled = (of: string[]) => of.map(rowTitle).sort().join("\n");
  if (titled(listed.map((r) => r[0]!)) !== titled(rows.map((r) => r.title))) return { why: "the pages in its folder aren't the ones its table lists" };
  // A value by what it says and where it leads: a link is written from where its file is.
  const key = (v: string, item: Item) =>
    parts(nfc(v.replace(/<br>/g, " ").replace(/\s+/g, " ").trim()), item)
      .map((p) => (typeof p === "string" ? p : "file" in p ? `\0${p.file.path}` : `\0${p.title}\0${JSON.stringify(p.to)}`))
      .join("");
  const columns = header!.slice(1).map((c) => c.trim());
  const cells = listed.map((r) => columns.map((_, c) => (r[c + 1] ?? "").trim()));
  const keys = cells.map((r) => r.map((v) => v && key(v, db)));
  const said = rows.map((row) => {
    const found = (propertiesOf(row.text.split("\n"), names)?.found ?? []).filter((p) => p.value);
    return columns.map((name) => found.filter((p) => (p.name || "Property") === name).map((p) => ({ value: p.value, key: key(p.value, row) })));
  });
  // The CSV leaves people out, and only it: what such a column holds is what the pages say. An empty column looks the same, so
  // what a page says there is names, or it may be the first words of its own text.
  const listedAt = columns.map((_, c) => cells.some((r) => r[c]));
  const agrees = (page: number, row: number, c: number) => {
    const [its, v] = [said[page]![c]!, keys[row]![c]!];
    return listedAt[c] ? its.length === (v ? 1 : 0) && (!v || its[0]!.key === v) : its.length < 2 && its.every((p) => areNames(p.value));
  };
  // Columns whose name starts a line in some value: a page's line of that name may be a part of it.
  const inValues = new Set(cells.flat().flatMap((v) => v.split(/\r?\n/).slice(1).flatMap((l) => ((p) => (p ? [p.name || "Property"] : []))(property(l, names)))));
  // Said on the page all the same: in its list as it is, or from its first line on, where several paragraphs end the properties.
  const texts = new Map<string, string>();
  const wordsOf = (s: string) => texts.get(s) ?? texts.set(s, unmarked(s)).get(s)!;
  const keeps = (page: number, row: number, c: number) => {
    const [v, its] = [cells[row]![c]!, said[page]![c]!];
    if (!v || its.some((p) => p.key === keys[row]![c])) return true;
    const text = wordsOf(v);
    return its.some((p) => wordsOf(p.value) && text.startsWith(wordsOf(p.value))) && wordsOf(rows[page]!.text).includes(text);
  };
  const byTitle = new Map<string, number[]>();
  for (const [n, r] of listed.entries()) byTitle.set(rowTitle(r[0]), [...(byTitle.get(rowTitle(r[0])) ?? []), n]);
  const alone = new Set([...byTitle].filter(([, ns]) => ns.length === 1).map(([title]) => title));
  const rowOf: number[] = [];
  for (const [page, item] of rows.entries()) {
    const title = rowTitle(item.title);
    const left = byTitle.get(title)!;
    // Of rows with one name, the one it says the most of, and all of.
    const most = (n: number) => columns.filter((_, c) => agrees(page, n, c)).length;
    const n = alone.has(title) ? left[0]! : left.filter((n) => columns.every((_, c) => agrees(page, n, c) || keeps(page, n, c))).sort((a, b) => most(b) - most(a))[0];
    if (n === undefined) return { why: "two of its rows have one name, and which page is whose can't be told" };
    left.splice(left.indexOf(n), 1);
    rowOf.push(n);
  }
  const out: Column[] = [];
  for (const [c, name] of columns.entries()) {
    const apart = [...rows.keys()].filter((page) => !agrees(page, rowOf[page]!, c));
    if (apart.some((page) => !keeps(page, rowOf[page]!, c))) return { why: `its table says something of \`${name}\` that no page of it does` };
    const once = name !== "" && columns.indexOf(name) === columns.lastIndexOf(name) && !inValues.has(name) && !apart.length && !said.some((row) => row[c]!.some((p) => p.key.includes("\0")));
    if (once) out.push({ name, values: rows.map((_, page) => cells[rowOf[page]!]![c]! || (said[page]![c]![0]?.value ?? "")), unlisted: !listedAt[c] });
  }
  return { columns: out };
}
/** What a text says, however its lines are broken and its words marked in Markdown, and wherever a path in it starts from. A sign stays: `-5` isn't `5`. */
const unmarked = (s: string) => nfc(s.replace(/<br>/g, " ").replace(/(?:\.\.\/)+/g, "")).replace(/[\s*_`~\\[\]()]+/g, "");
/** Could `v` be people, as Notion writes them: `Ana Lee, Bo`? */
const areNames = (v: string) => !/[.!?:;]$/.test(v) && v.split(", ").every((p) => /^\p{L}/u.test(p) && p.split(/\s+/).length <= 4);

/** An export's file that is a page's, by the Notion id its name ends in. */
const PAGE_FILE = new RegExp(`(${HEX})(?:_all)?\\.(?:md|csv)$`, "i");
/** Where a workspace's export keeps what was uploaded to it: a CSV or Markdown file there is a file, not a page. */
const UPLOADS = "attachments/";

/** The export's pages and databases, outermost first; each path a link can name one by; and those that can't be read. */
function readItems(byPath: ReadonlyMap<string, ExportFile>, out: Conversion): { items: Item[]; itemAt: Map<string, Item>; notImported: Set<string> } {
  const items: Item[] = [];
  const itemAt = new Map<string, Item>();
  const notImported = new Set<string>(); // pages left out, by path: a link to one says so
  const read = (file: ExportFile) => file.read().toString("utf8").replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
  const readable = (file: ExportFile, paths: string[]): boolean => {
    if (file.size <= MAX_PAGE_BYTES) return true;
    out.left.push({ from: file.path, reason: `over ${MAX_PAGE_BYTES / 1024 / 1024} MiB` });
    for (const p of paths) notImported.add(p);
    return false;
  };
  const add = (file: ExportFile, at: string, whole: string, rows: string[][] | null, text: string, paths: string[]) => {
    const m = NAMED.exec(whole);
    const name = (m ? m[1]! : whole).trim();
    // The page's own heading has the title whole; a file's name, cut.
    const heading = text.startsWith("#") ? firstHeading(text.slice(0, text.indexOf("\n") + 1 || undefined)) : null;
    const item: Item = { file, at, dir: dirOf(at), name, title: heading ?? (name || "Untitled"), notionId: m ? m[2]!.toLowerCase() : null, rows, text, id: "", path: "" };
    items.push(item);
    for (const p of paths) itemAt.set(p, item);
  };
  const isPage = (at: string, ext: string) => at.toLowerCase().endsWith(ext) && !(at.startsWith(UPLOADS) && !PAGE_FILE.test(at));

  // Databases first. A database is up to three files of one name: `<name>_all.csv`, with every row and
  // column; `<name>.csv`, a view's; and its page, a `.md` with the same id, which links the CSV and may
  // be named otherwise (as a view of it is). The page's name is the one its folder has.
  const pageWith = new Map([...byPath.keys()].flatMap((at) => (isPage(at, ".md") && PAGE_FILE.test(at) ? [[`${dirOf(at)}\0${PAGE_FILE.exec(at)![1]!.toLowerCase()}`, at] as const] : [])));
  for (const [at, file] of byPath) {
    if (!isPage(at, ".csv") || byPath.has(`${at.slice(0, -4)}_all.csv`)) continue;
    const whole = posix.basename(at).slice(0, -4).replace(/_all$/, "");
    const beside = posix.join(posix.dirname(at), whole);
    const csvs = [...new Set([at, `${beside}.csv`])];
    if (!readable(file, csvs)) continue;
    const rows = readCsv(read(file));
    if (!rows[0]?.some((c) => c.trim())) {
      out.left.push({ from: file.path, reason: "it has no columns" });
      for (const p of csvs) notImported.add(p);
      continue;
    }
    const pageAt = pageWith.get(`${dirOf(at)}\0${NAMED.exec(whole)?.[2]?.toLowerCase() ?? ""}`);
    const page = pageAt === undefined ? undefined : byPath.get(pageAt)!;
    add(file, at, pageAt ? posix.basename(pageAt).slice(0, -3) : whole, rows, page && readable(page, []) ? read(page) : "", [...csvs, ...(pageAt ? [pageAt] : [])]);
  }
  for (const [at, file] of byPath) if (isPage(at, ".md") && !itemAt.has(at) && readable(file, [at])) add(file, at, posix.basename(at).slice(0, -3), null, read(file), [at]);
  items.sort((a, b) => depth(a.at) - depth(b.at) || (a.at < b.at ? -1 : 1));
  return { items, itemAt, notImported };
}

/** A folder's name as a person reads it: no id, long or short; "" for one that is only an id. */
const shownName = (name: string) => (NAMED.exec(name)?.[1] ?? name).replace(/ [0-9a-f]{4}-[0-9a-f]{4}$/, "").trim();
/** A folder of the export as a person reads its path. */
const shownDir = (dir: string) => dir.split("/").map(shownName).filter(Boolean).join("/");

/** Which items to take, and, where `only` names some, whether a folder is in one of those. */
function pickItems(items: readonly Item[], pick: Pick): { picked: (i: Item) => boolean; under: ((dir: string) => boolean) | null } {
  const trail = (path: string) => path.split("/").filter(Boolean);
  const shown = new Map(items.map((i) => [i, trail([shownDir(i.dir), i.name].filter(Boolean).join("/"))]));
  const { picked, under } = picker(shown.values(), pick, "the export");
  return { picked: (i) => picked(shown.get(i)!), under: under && ((dir) => under(trail(shownDir(dir)))) };
}

/** Which database each page is a row of, and each database's rows and columns. */
function databases(items: readonly Item[]) {
  const owner = ownerOf(items);
  const about = new Map<Item, { columns: Set<string>; titles: Set<string>; rows: Item[] }>();
  const beside = new Map<string, Item[]>(); // by the folder a database is in
  for (const i of items) {
    if (!i.rows) continue;
    about.set(i, { columns: new Set(i.rows[0]!.map((c) => c.trim())), titles: new Set(i.rows.slice(1).map((r) => rowTitle(r[0]))), rows: [] });
    beside.set(i.dir, [...(beside.get(i.dir) ?? []), i]);
  }
  // A folder's name says which, but for untitled databases, which share one, and a view named otherwise
  // than its database: there, the one that lists the page's title and has its first property.
  const find = (i: Item): Item | null => {
    if (i.rows || !i.dir) return null;
    const named = owner(i.dir);
    if (named?.rows) return named;
    const first = i.text.split("\n").slice(1).find((l) => l.trim());
    const could = (beside.get(dirOf(i.dir)) ?? []).filter((d) => about.get(d)!.titles.has(rowTitle(i.title)) && first !== undefined && property(first, about.get(d)!.columns));
    return could.length === 1 ? could[0]! : null;
  };
  const of = new Map(items.map((i) => [i, find(i)]));
  for (const [i, db] of of) if (db) about.get(db)!.rows.push(i);
  return { databaseOf: (i: Item) => of.get(i) ?? null, columnsOf: (db: Item) => about.get(db)!.columns, rowsOf: (db: Item) => about.get(db)!.rows };
}

/** A row's title, as its page has it. */
const rowTitle = (s: string | undefined) => nfc((s ?? "").trim()) || "Untitled";

type PageTarget = { page: string } | { url: string } | { gone: "page" | "file" | "link"; why: string | null };
type Target = PageTarget | { file: ExportFile } | { keep: true };
const NO_FILE = "no such file in the export";
const notionUrl = (id: string) => `https://www.notion.so/${id}`;

const depth = (path: string) => path.split("/").length;
const dirOf = (path: string) => (path.includes("/") ? posix.dirname(path) : "");

/** How much of every path is folders the export is wrapped in: each the only thing beside it. */
function wrapper(paths: readonly string[]): number {
  let at = 0;
  while (paths.length) {
    const next = paths[0]!.indexOf("/", at) + 1;
    if (!next || !paths.every((p) => p.startsWith(paths[0]!.slice(0, next)))) break;
    at = next;
  }
  return at;
}

/** A path or link with its percent-encoding read, segment by segment; one that doesn't read stays. */
function decoded(path: string): string {
  return path
    .split("/")
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    })
    .join("/");
}

/** Which of `items` a folder of the export belongs to. */
function ownerOf(items: readonly Item[]): (dir: string) => Item | undefined {
  // A folder is named as its page's file is, with the id or without; of two with one title, one has the
  // id's ends (`Notes 2b09-2e3e`).
  const folders = new Map<string, Item>();
  const key = (dir: string, name: string) => `${dir}\0${name}`;
  for (const i of items) if (i.notionId) for (const id of [i.notionId, `${i.notionId.slice(0, 4)}-${i.notionId.slice(-4)}`]) folders.set(key(i.dir, `${i.name} ${id}`), i);
  for (const i of items) if (!folders.has(key(i.dir, i.name))) folders.set(key(i.dir, i.name), i);
  return (dir) => (dir ? folders.get(key(dirOf(dir), posix.basename(dir))) : undefined);
}

/** Gives each item its id and path, outermost first. */
function place(items: readonly Item[], base: string, known: KnownPages, under: ((dir: string) => boolean) | null): void {
  const owner = ownerOf(items);
  const dirs = new Map<string, string>([["", base]]);
  const dirFor = (dir: string): string => {
    let to = dirs.get(dir);
    if (to === undefined) {
      const page = owner(dir);
      const name = shownName(posix.basename(dir));
      if (page) to = page.path.replace(/\/index\.md$|\.md$/, ""); // beside a database's page, where an import before this made it a collection
      else if (under && !under(dir)) to = base; // what's around a section picked isn't
      else to = name ? posix.join(dirFor(dirOf(dir)), stemFor(name, null)) : dirFor(dirOf(dir));
      dirs.set(dir, to);
    }
    return to;
  };

  const name = namer(known);
  for (const i of items) {
    const there = i.notionId ? known.notion.get(i.notionId) : undefined;
    if (there) i.path = there;
    else Object.assign(i, name(dirFor(i.dir), stemFor(i.title, unnamed(i.notionId))));
  }
}

/** What a page whose title has no Latin letter or digit is named by: its Notion id. */
const unnamed = (notionId: string | null) => notionId && `page-${notionId.slice(0, 8).toLowerCase()}`;

/** Notion's URLs in a page, but one that is a link's text: the link itself says where it goes. */
const NOTION_URL = /(?<!\[)https?:\/\/(?:[\w-]+\.)*notion\.(?:so|site|com)\/[^\s)>\]|"]*[^\s)>\]|".,;:!?]/gi;

/** The page a Notion URL names: `p`, a page open over a database, else the id its path ends in. Null for any other URL. */
function notionPageId(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || !/(?:^|\.)notion\.(?:so|site|com)$/i.test(u.hostname)) return null;
  for (const s of [u.searchParams.get("p") ?? "", u.pathname.split("/").at(-1)!]) {
    const m = new RegExp(`${HEX}$`, "i").exec(s.replace(/-/g, ""));
    if (m) return m[0].toLowerCase();
  }
  return null;
}

// Attachments.

function attachment(file: ExportFile): { type: AttachmentType; bytes: Buffer } | { refused: string } {
  // Its size first: a video isn't read to be refused.
  if (file.size > MAX_ATTACHMENT_BYTES) return { refused: `is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB` };
  return asAttachment(file.read());
}

function bytesOf(file: ExportFile): Buffer {
  const r = attachment(file);
  if ("refused" in r) throw new Error(`${file.path} changed while it was imported: it ${r.refused}`);
  return r.bytes;
}

// Databases.

/** RFC 4180, as Notion writes it: quoted fields hold commas, line breaks and doubled quotes. Blank lines are no rows. */
export function readCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  const end = () => {
    if (row.length > 1 || row[0]) rows.push(row);
    row = [];
  };
  // One field and what ends it, from where the last one ended.
  const FIELD = /(?:"([^"]*(?:""[^"]*)*)"|([^,\r\n]*))(,|\r?\n|\r|$)/y;
  const s = text.replace(/^\ufeff/, "");
  while (FIELD.lastIndex < s.length) {
    const at = FIELD.lastIndex;
    const m = FIELD.exec(s);
    if (!m) {
      // A quote that never closes, or text after one: the rest of the line, as written.
      const stop = s.indexOf("\n", at);
      row.push(s.slice(at, stop < 0 ? undefined : stop));
      end();
      if (stop < 0) return rows;
      FIELD.lastIndex = stop + 1;
      continue;
    }
    row.push(m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2]!);
    if (m[3] !== ",") end();
    else if (FIELD.lastIndex === s.length) row.push(""); // the comma was the file's last character
  }
  if (row.length) end();
  return rows;
}

/** Where a relation leads, as an export writes one after its page's title: `Title (<the page's file or URL>)`. */
const LEADS = / \((https?:\/\/[^\s()]+|[^\s()]+\.md)\)/g;

/** A property's value, cut at what it names: text, a page (and the link to it, as the export writes it), or a file. */
type Part = string | { title: string; to: PageTarget; dest: string } | { file: ExportFile; dest: string };

/**
 * A property's value cut at its relations and files. A title can hold a comma or parentheses, so it's
 * the page's own that says where it starts; a page whose title isn't what stands there (one the repo
 * has already) starts after the last comma. Files are their paths, with commas between.
 */
function valueParts(value: string, item: Item, resolve: (item: Item, dest: string) => Target, titles: ReadonlyMap<string, string>): Part[] {
  const out: Part[] = [];
  let at = 0;
  for (const m of value.matchAll(LEADS)) {
    const t = resolve(item, m[1]!);
    // `(notes.md)` in a person's own words names no page of the export: it's text.
    if ("keep" in t || "file" in t || ("gone" in t && t.why === NO_FILE)) continue;
    const before = value.slice(at, m.index);
    const own = titles.get("page" in t ? t.page : "url" in t ? t.url : "");
    const title = own && before.endsWith(own) ? own : before.slice(before.lastIndexOf(", ") + 1).trim();
    if (!title) continue;
    out.push(before.slice(0, before.length - title.length), { title, to: t, dest: m[1]! });
    at = m.index + m[0].length;
  }
  const rest = value.slice(at);
  if (!rest.includes("/")) return [...out, rest];
  // A file's name can hold a comma too: the most of what follows that names a file is one.
  const words = rest.split(", ");
  let text: string[] = [];
  const flush = (last: boolean) => {
    if (text.length) out.push(text.join(", ") + (last ? "" : ", "));
    text = [];
  };
  for (let i = 0; i < words.length; ) {
    let taken = 0;
    for (let n = Math.min(MAX_COMMAS, words.length - i); n > 0 && !taken && words[i]!.includes("/"); n--) {
      const dest = words.slice(i, i + n).join(", ").trim();
      const t = EXTERNAL.test(dest) ? null : resolve(item, dest);
      if (!t || !("file" in t)) continue;
      flush(false);
      out.push({ file: t.file, dest }, ...(i + n < words.length ? [", "] : []));
      taken = n;
    }
    if (!taken) text.push(words[i]!);
    i += taken || 1;
  }
  flush(true);
  return out;
}
/** How many pieces a file's name is looked for in, cut at its commas. */
const MAX_COMMAS = 6;

/** A file's name in the export, as a person reads it. */
const fileName = (file: ExportFile) => posix.basename(file.path);

const URLS = /((?:https?:\/\/|www\.)[^\s<>]+)/i;

/**
 * Plain text as Markdown in a table's cell. A URL is written as it is, so it's a link; where one runs
 * into something the escapes would show in (`www.x.com*`), it's text like the rest.
 */
function cell(text: string): string {
  const br = (s: string) => s.replace(/\r?\n|\r/g, "<br>");
  if (!URLS.test(text)) return br(inline(text));
  const links = br(text.split(URLS).map((part, i) => (i % 2 ? part.replace(/\|/g, "\\|") : inline(part))).join(""));
  let shown = "";
  const walker = parseGfm(`| x |\n| --- |\n| ${links} |`).walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering && isTableCell(e.node)) shown = textIn(e.node);
  if (shown === text.replace(/[\r\n]/g, "").trim()) return links;
  return br(inline(text).replace(/(https?):(?=\/\/)/gi, "$1\\:").replace(/www\./gi, (w) => `${w.slice(0, -1)}\\.`));
}

/**
 * A database as a page: its title and its whole table, each row's title a link to its page where one
 * page has it. `intro` is the page exported beside its CSV, converted: the table goes where that page
 * links the CSV, else after it.
 */
function databasePage(item: Item, csv: readonly string[][], rows: readonly Item[], intro: string, isTable: boolean, parts: (value: string) => Part[], attach: (file: ExportFile) => string | null): string {
  const [header, ...data] = csv as [string[], ...string[][]];
  const count = (titles: string[]) => titles.reduce((m, t) => m.set(t, (m.get(t) ?? 0) + 1), new Map<string, number>());
  const pages = count(rows.map((r) => rowTitle(r.title)));
  const named = count(data.map((r) => rowTitle(r[0])));
  const pageFor = new Map(rows.map((r) => [rowTitle(r.title), r.path]));
  // A row is written as wide as it is, since a table shows a short one's missing cells empty; the
  // header, as wide as the widest, or a table drops the rest.
  const width = csv.reduce((n, r) => Math.max(n, r.length), 0);
  const names = Array.from({ length: width }, (_, i) => cell((header[i] ?? "").trim()));
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  // One that's a collection has its rows in its folder, where they're shown as a table: said for whoever reads the file.
  const body = (isTable ? [] : data).map((r) => {
    const t = rowTitle(r[0]);
    // The row's page, where it's plain which; one that isn't picked has no path.
    const own = pages.get(t) === 1 && named.get(t) === 1 ? pageFor.get(t)! : null;
    return line(
      r.map((value, i) => {
        if (i === 0 && own) return `[${cell(value.trim() || t)}](${relativeTo(item.path, own)})`;
        return parts(value.trim())
          .map((v) => {
            if (typeof v === "string") return cell(v);
            if ("title" in v) return "gone" in v.to ? `${cell(v.title)} (page not imported)` : `[${cell(v.title)}](${"url" in v.to ? v.to.url : relativeTo(item.path, v.to.page)})`;
            // A row's files are on its page, linked there: here, their names.
            const to = own ? null : attach(v.file);
            return to ? `[${cell(fileName(v.file))}](${to})` : `${cell(fileName(v.file))}${own ? "" : " (file not imported)"}`;
          })
          .join("");
      }),
    );
  });
  const table = isTable ? ["Each page in this folder is a row of it."] : [line(names), line(names.map(() => "---")), ...body];
  if (!intro) return [`# ${cell(item.title)}`, "", ...table, ""].join("\n");
  const lines = intro.trimEnd().split("\n");
  const self = `](${relativeTo(item.path, item.path)})`;
  // The link alone on its line: one among words keeps them.
  const at = lines.findIndex((l) => l.trimEnd().endsWith(self) && /^\[(?:[^[\]\\]|\\.)*$/.test(l.trimEnd().slice(0, -self.length)));
  return [...(at < 0 ? [...lines, "", ...table] : [...lines.slice(0, at), ...table, ...lines.slice(at + 1)]), ""].join("\n");
}

const LABELS = /^(?:tags?|labels?)$/i;

/**
 * A row's page with its properties as a list: an export writes them as lines under the title, which
 * Markdown reads as one paragraph. Only the lines that name a column of its database are
 * properties, up to the first blank one; a line among them that names none is the last value's next line.
 * `fields`: the columns that aren't in the list, since the page has their values as fields.
 */
function properties(lines: readonly string[], columns: ReadonlySet<string>, parts: (value: string) => Part[], fields?: ReadonlyMap<string, unknown>): { lines: string[]; labels: string[] } | null {
  const { found, rest } = propertiesOf(lines, columns) ?? { found: [], rest: [] };
  if (!found.length) return null;
  const shown = (v: Part) => {
    if (typeof v === "string") return v;
    const title = "title" in v ? v.title : fileName(v.file);
    return `[${inline(title)}](${v.dest.replace(/[\s()<>\\]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`)})`;
  };
  const list = found.filter((p) => !fields?.has(p.name || "Property")).map(({ name, value }) => `- ${name ? `**${inline(name)}:** ` : ""}${parts(value).map(shown).join("")}`.trimEnd());
  const labels = found.filter((p) => LABELS.test(p.name)).flatMap((p) => p.value.split(",").map((t) => t.trim()).filter(Boolean));
  return { lines: [lines[0]!, ...(list.length ? ["", ...list] : []), ...rest], labels: [...new Set(labels)] };
}

/** The properties under a page's title, and the lines after them. */
function propertiesOf(lines: readonly string[], columns: ReadonlySet<string>): { found: { name: string; value: string }[]; rest: readonly string[] } | null {
  if (!lines[0]?.startsWith("#")) return null;
  let i = 1;
  while (i < lines.length && !lines[i]!.trim()) i++;
  const found: { name: string; value: string }[] = [];
  for (; i < lines.length && lines[i]!.trim(); i++) {
    const p = property(lines[i]!, columns);
    if (p) found.push(p);
    else if (found.length) found.at(-1)!.value += `<br>${lines[i]!.trim()}`;
    else return null;
  }
  return { found, rest: lines.slice(i) };
}

/** `Name: value`, where `Name` (which can hold a colon) is a column. One with no name is `: value`, and the CSV calls it `Property`. */
function property(line: string, columns: ReadonlySet<string>): { name: string; value: string } | null {
  for (let at = line.indexOf(":"); at >= 0 && at <= MAX_NAME; at = line.indexOf(":", at + 1)) {
    const name = line.slice(0, at).trim();
    if (columns.has(name || "Property") && /^(?:\s|$)/.test(line.slice(at + 1, at + 2))) return { name, value: line.slice(at + 1).trim() };
  }
  return null;
}
/** The longest property name looked for. */
const MAX_NAME = 500;

// Callouts.

/** Callouts in callouts an export is read to; deeper ones stay as they are. Each level is written on every line in it. */
const MAX_ASIDES = 10;

const ASIDE = /^\s*<aside>\s*$/;

/**
 * The lines in a code block, fenced or indented, by index. Read with an empty heading where each callout
 * starts or ends: CommonMark takes the lines right under an `<aside>`, a fence too, for its HTML, and an
 * empty list item right under a word for more of its paragraph.
 */
function codeLines(lines: readonly string[]): Set<number> {
  const out = new Set<number>();
  const walker = new Parser().parse(lines.map((l) => (/^\s*<\/?aside>\s*$/.test(l) ? l.replace(/<.*>/, "#") : l)).join("\n")).walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (e.node.type !== "code_block") continue;
    const [[from], [to]] = e.node.sourcepos;
    for (let n = from; n <= to; n++) out.add(n - 1);
  }
  return out;
}

/**
 * Each `<aside>` … `</aside>` as a block quote. A page shows no `<aside>`, and CommonMark reads the
 * lines right under one as HTML, so a link or bold there wouldn't be read. Not in code, as CommonMark
 * reads code, and not one that never ends.
 */
function quoteAsides(lines: readonly string[]): string[] {
  const ends = new Map<number, number>(); // the line of each `<aside>` → its `</aside>`'s
  const open: number[] = [];
  const code = lines.some((l) => ASIDE.test(l)) ? codeLines(lines) : new Set<number>();
  lines.forEach((line, i) => {
    if (code.has(i)) return;
    if (ASIDE.test(line)) open.push(i);
    else if (/^\s*<\/aside>\s*$/.test(line) && open.length) ends.set(open.pop()!, i);
  });
  if (!ends.size) return [...lines];

  const quote = (from: readonly string[], offset: number, level: number): string[] => {
    const out: string[] = [];
    for (let i = 0; i < from.length; i++) {
      const end = level < MAX_ASIDES ? ends.get(offset + i) : undefined;
      if (end === undefined) {
        out.push(from[i]!);
        continue;
      }
      const indent = /^\s*/.exec(from[i]!)![0];
      const close = end - offset;
      const inner = from.slice(i + 1, close).map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l.trimStart()));
      const text = quote(inner, offset + i + 1, level + 1);
      while (text.length && !text.at(-1)!.trim()) text.pop();
      text.splice(0, text.findIndex((l) => l.trim()));
      for (const l of text) out.push(`${indent}>${l.trim() ? ` ${l}` : ""}`);
      // Text right under a quote would go on it.
      if (from[close + 1]?.trim()) out.push("");
      i = close;
    }
    return out;
  };
  return quote(lines, 0, 0);
}

// Bullets.

const EMPTY_ITEM = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s*$/;

/**
 * An empty list item with its text right under it. Notion leaves a blank line between them, and then
 * the text isn't the item's: CommonMark reads it, indented as it is, as code. An empty item or a callout
 * in that text is code too until it's filled, so the page is read again after each level, and before its callouts.
 */
function fillBullets(lines: readonly string[]): string[] {
  let out = [...lines];
  for (let pass = 0; pass < MAX_EMPTY_ITEMS; pass++) {
    const next = fillLevel(out);
    if (next.length === out.length) break;
    out = next;
  }
  return out;
}

/** Empty items in empty items a page is read to; deeper ones stay as they are. Each level is one more read of the page. */
const MAX_EMPTY_ITEMS = 10;

function fillLevel(lines: string[]): string[] {
  if (!lines.some((l, i) => EMPTY_ITEM.test(l) && lines[i + 1]?.trim() === "")) return lines;
  const code = codeLines(lines);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]!);
    const item = code.has(i) ? null : EMPTY_ITEM.exec(lines[i]!);
    if (!item) continue;
    let next = i + 1;
    while (next < lines.length && !lines[next]!.trim()) next++;
    if (next < lines.length && lines[next]!.startsWith(`${item[1]}    `)) i = next - 1;
  }
  return out;
}

// Links.

type Rewrite = { to: string } | { text: string } | null;

/**
 * `body` with each link and image CommonMark reads sent where `ask` says: another destination, or,
 * where there's none, its own text with a note after it. Checked by reading the result: the links
 * must be the ones asked for and no others, or the page keeps those it had.
 */
function rewriteLinks(body: string, ask: (dest: string) => Rewrite): { body: string; left: { link: string; why: string }[] } {
  const spans = linkSpans(body);
  const left: { link: string; why: string }[] = [];
  const before = pageLinks(body);
  // Links that were read but not found in the text: said, since nothing here can follow them.
  // A reference's definition is written once, for however many links use it.
  const located = tally(spans.map((s) => s.dest));
  const defined = new Set(spans.filter((s) => !/\]\(\s*<?$/.test(body.slice(Math.max(0, s.start - 200), s.start))).map((s) => s.dest));
  for (const [dest, n] of tally(before)) if (n > (located.get(dest) ?? 0) && !defined.has(dest) && !EXTERNAL.test(dest) && linkPath(dest)) left.push({ link: dest, why: "it couldn't be found in the text: fix it by hand" });

  const moves: Edit[] = [];
  const moved = new Map<string, string>();
  const outs: { edit: Edit; text: string; dest: string }[] = [];
  const changed = new Set<number>(); // spans rewritten or taken out, by index
  const stays = (link: string) => left.push({ link, why: "it leads nowhere, and couldn't be taken out: fix it by hand" });
  spans.forEach((s, i) => {
    const to = ask(s.dest);
    if (!to) return;
    if ("to" in to) {
      moves.push({ start: s.start, end: s.end, insert: to.to });
      moved.set(s.dest, moved.get(s.dest) ?? readDestination(to.to, false));
    } else {
      const whole = linkAround(body, s.start, s.end);
      // An image in the link's text comes before its destination: one just changed can't be changed twice.
      let within = i - 1;
      while (whole && within >= 0 && spans[within]!.start > whole.start && !changed.has(within)) within--;
      if (!whole || (within >= 0 && spans[within]!.start > whole.start)) return void stays(s.dest);
      outs.push({ edit: { start: whole.start, end: whole.end, insert: `${whole.text} ${to.text}`.trim() }, text: whole.text, dest: s.dest });
    }
    changed.add(i);
  });

  // With the links that lead nowhere taken out; or, where that changes what the page says, left in.
  for (const taken of outs.length ? [outs, []] : [outs]) {
    const next = applyEdits(body, [...moves, ...taken.map((o) => o.edit)]);
    const want = tally(before);
    const add = (dest: string, by: number) => want.set(dest, (want.get(dest) ?? 0) + by);
    for (const o of taken) add(o.dest, -1);
    // One destination always goes to one place, so every link that had it moves. Counted from what
    // was there: one may go where another came from, or stay where it is.
    const had = new Map(want);
    for (const [dest, to] of moved) {
      add(dest, -(had.get(dest) ?? 0));
      add(to, had.get(dest) ?? 0);
    }
    const got = tally(pageLinks(next));
    if ([...want.keys(), ...got.keys()].some((d) => (want.get(d) ?? 0) !== (got.get(d) ?? 0))) continue;
    // Where a link's text starts is read from the text around it, so the page must say just what it did.
    if (taken.length && words(applyEdits(body, [...moves, ...taken.map((o) => ({ ...o.edit, insert: o.text }))])) !== words(body)) continue;
    if (!taken.length) for (const o of outs) stays(o.dest);
    return { body: next, left };
  }
  return { body, left: before.filter((b) => !EXTERNAL.test(b) && linkPath(b)).map((link) => ({ link, why: "changing this page's links would change what else it says: fix them by hand" })) };
}

/** Everything `body` shows, as text, its spaces aside: a line that ended in a link with no text ends in a space without it. */
function words(body: string): string {
  let out = "";
  const walker = parseGfm(body).walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering) out += e.node.literal ?? "";
  return out.replace(/\s+/g, "");
}

const tally = (items: readonly string[]) => items.reduce((m, d) => m.set(d, (m.get(d) ?? 0) + 1), new Map<string, number>());

/** What can follow a destination in an inline link: a title, and the end. */
const LINK_END = />?(?:\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?\s*\)/y;

/** The whole inline link or image whose destination is at `start`–`end`, and its text; null for a reference's definition. */
function linkAround(body: string, start: number, end: number): { start: number; end: number; text: string } | null {
  const before = /\]\(\s*<?$/.exec(body.slice(Math.max(0, start - 200), start));
  LINK_END.lastIndex = end;
  if (!before || !LINK_END.test(body)) return null;
  const close = start - before[0].length;
  let level = 0;
  for (let i = close - 1; i >= 0; i--) {
    if (body[i - 1] === "\\") continue;
    if (body[i] === "]") level++;
    else if (body[i] === "[" && level-- === 0) return { start: body[i - 1] === "!" ? i - 1 : i, end: LINK_END.lastIndex, text: body.slice(i + 1, close) };
  }
  return null;
}
