import type { Node } from "commonmark";
import { parseGfm } from "./gfm.js";
import { inline } from "./import-pages.js";
import { type Block, type Cell, type Doc, type Mark, type Ref, type Run, unescaped } from "./storage-blocks.js";
import { printing } from "./storage-format.js";

// Blocks (storage-blocks.ts) as a page's Markdown, which the page view must show saying the same
// words. So nothing is trusted to be escaped right: each paragraph, heading and cell is written as a
// person would, read back with the page view's own parser, and, where that says something else,
// written again with more escaped. The last way escapes every mark there is, which always reads as
// itself. Then the whole page is read back once (`same`).

/** What the names on a page stand for, for one page. Each answer is given for the page being written. */
export interface Names {
  /** Where a link goes; or, where it can't be one, what to say after its text. And what it says where it had no words of its own: the title of the page it names, or what stands for one. */
  link(ref: Ref): { to: string; title?: string } | { note: string; title?: string };
  /** An image: where it is, or null for one that isn't there, and what to say `instead` of its name where that's not for everyone to read. */
  image(ref: Ref): { to: string | null; instead?: string };
  user(id: string): string;
  /** The page's child pages that came in. */
  children(): { title: string; to: string }[];
}

/** A paragraph's parts once its names are known. `to` is the same object for all of one link. */
type Part = { text: string; marks: readonly Mark[]; code: boolean; to?: { to: string } } | { br: true } | { image: string; alt: string; to?: { to: string } };
/** Where a paragraph is written: each has its own line break, and its own way to be read back. */
type Place = "text" | "heading" | "cell";

const ALERT_WORDS = { NOTE: "Note", TIP: "Tip", IMPORTANT: "Important", WARNING: "Warning", CAUTION: "Caution" } as const;

const plain = (text: string, marks: readonly Mark[] = []): Part => ({ text, marks, code: false });

/** Reads runs' names, each link's once. */
function resolving(names: Names): (runs: readonly Run[]) => Part[] {
  const links = new Map<Ref, ReturnType<Names["link"]>>();
  const linkOf = (ref: Ref) => {
    let l = links.get(ref);
    if (!l) links.set(ref, (l = names.link(ref)));
    return l;
  };
  /** Each run with its names read. A link that can't be one keeps its text, with why after it. */
  return (runs) => {
    const out: Part[] = [];
    runs.forEach((r, i) => {
      if ("br" in r) return void out.push(r);
      const target = r.to && linkOf(r.to);
      const to = target && "to" in target ? target : undefined;
      if ("image" in r) {
        const at = names.image(r.image);
        if (at.to) out.push({ image: at.to, alt: r.alt, ...(to ? { to } : {}) });
        else out.push({ text: `(${at.instead ?? r.else ?? `image not imported${r.alt ? `: ${r.alt}` : ""}`})`, marks: ["em"], code: false, ...(to ? { to } : {}) });
      } else {
        const text = "user" in r ? `@${names.user(r.user)}` : r.named ? (target?.title || r.text || "a page") : r.text;
        out.push({ text, marks: r.marks, code: r.code, ...(to ? { to } : {}) });
      }
      // After the link's last run, since its text can be in several.
      const next = runs[i + 1];
      if (target && "note" in target && target.note && !(next && !("br" in next) && next.to === r.to)) out.push(plain(` (${target.note})`));
    });
    return out;
  };
}

/**
 * A page's Markdown, and whether it says the `same` as the page in Confluence: what was written is what
 * shows, and each text of the original is in it, in order.
 */
export function writePage(title: string, doc: Doc, names: Names): { body: string; same: boolean } {
  /** What the page is to say, as it's written: what it says is compared with this. */
  const said: string[] = [];
  const say = (parts: readonly Part[], place: Place) => {
    said.push(wordsOf(parts));
    return paragraph(parts, place);
  };
  const resolve = resolving(names);

  const blocksOf = (blocks: readonly Block[], top: boolean): string => {
    let out = "";
    let before: Block | undefined;
    let other = false; // two lists in a row would be read as one: every second one has the other marker
    for (const b of blocks) {
      other = b.k === "list" && before?.k === "list" && before.ordered === b.ordered && !other;
      const text = block(b, top, other);
      if (!text) continue;
      out += out ? `\n\n${text}` : text;
      before = b;
    }
    return out;
  };

  const block = (b: Block, top: boolean, other: boolean): string => {
    switch (b.k) {
      case "p":
        return say(resolve(b.runs), "text");
      case "h":
        return `${"#".repeat(Math.min(6, b.level + shift))} ${say(resolve(b.runs).filter((p) => !("br" in p)), "heading")}`;
      case "hr":
        return "***";
      case "code": {
        const longest = [...b.text.matchAll(/`+/g)].reduce((n, [t]) => Math.max(n, t.length), 2);
        const fence = "`".repeat(longest + 1);
        const titled = b.title ? `${say([plain(b.title, ["strong"])], "text")}\n\n` : "";
        said.push(b.text);
        return `${titled}${fence}${b.lang}\n${b.text}\n${fence}`;
      }
      case "list":
        return b.items
          .map((item, i) => {
            const marker = b.ordered ? `${b.start + i}${other ? ")" : "."}` : other ? "+" : "-";
            const [first, ...rest] = item.blocks;
            const box = item.done === undefined ? "" : first?.k === "p" ? `[${item.done ? "x" : " "}] ` : say([plain(item.done ? "\u2611" : "\u2610")], "text") + (first ? "\n\n" : "");
            // A list right under its item's text, with no blank line, as people write one, where CommonMark reads a list there.
            const under = rest.length === 1 && rest[0]!.k === "list" ? rest[0] : undefined;
            const tight = first?.k === "p" && under && under.items[0]!.blocks.length > 0 && (!under.ordered || under.start === 1);
            const text = box + (tight ? [blocksOf([first], false), blocksOf(rest, false)].filter(Boolean).join("\n") : blocksOf(item.blocks, false));
            const pad = " ".repeat(marker.length + 1);
            return text ? `${marker} ${text.replace(/\n(?!\n|$)/g, `\n${pad}`)}` : marker;
          })
          .join("\n");
      case "quote": {
        // GitHub draws an alert at the top of a page only, not in a list or a section: anywhere else its marker would show.
        const alert = b.alert && top && (b.blocks.length || b.title) ? b.alert : null;
        const word = b.alert && !alert ? ALERT_WORDS[b.alert] : "";
        if (alert) said.push(ALERT_WORDS[alert]); // the box's title, drawn for its marker
        const head = [word, b.title].filter(Boolean).join(": ");
        const text = [head && say([plain(head, ["strong"])], "text"), blocksOf(b.blocks, false)].filter(Boolean).join("\n\n");
        // A marker and a paragraph are one paragraph; a list or a code block under it takes a line of its own.
        const starts = head || b.blocks[0]?.k === "p" ? "\n" : "\n\n";
        // By `\n` alone: `^` starts a line after U+2028 too, which Markdown doesn't.
        return `${alert ? `[!${alert}]${starts}` : ""}${text}`.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");
      }
      case "fold": {
        const name = b.title || "Details";
        said.push(name);
        const summary = name.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        return `<details>\n<summary>${summary}</summary>\n\n${blocksOf(b.blocks, false)}\n\n</details>`;
      }
      case "children": {
        const pages = names.children();
        return pages.map((c) => `- ${say([{ text: c.title, marks: [], code: false, to: { to: c.to } }], "text")}`).join("\n");
      }
      case "table":
        return tableOf(b.rows);
    }
  };

  const tableOf = (rows: readonly Cell[][]): string => {
    const head = rows[0]!.every((c) => c.head || !c.blocks.length) && rows[0]!.some((c) => c.head) ? rows[0]! : null;
    // A table shows a short row's missing cells empty, and drops what's past its header.
    const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
    const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
    const cell = (c: Cell | undefined, top: boolean) => {
      const parts = c ? flat(c.blocks) : [];
      const bold = c?.head && !top;
      return say(
        parts.map((p): Part => ("marks" in p ? { ...p, marks: top ? p.marks.filter((m) => m !== "strong") : bold ? [...new Set<Mark>(["strong", ...p.marks])] : p.marks } : p)),
        "cell",
      );
    };
    const names = Array.from({ length: width }, (_, i) => cell(head?.[i], true));
    return [line(names), line(names.map(() => "---")), ...(head ? rows.slice(1) : rows).map((r) => line(r.map((c) => cell(c, false))))].join("\n");
  };

  /** Blocks as one cell's line: a table's cell holds no list, no code block and no other table. */
  const flat = (blocks: readonly Block[]): Part[] => {
    const lines: Part[][] = [];
    const strong = (parts: Part[]) => parts.map((p): Part => ("marks" in p ? { ...p, marks: [...new Set<Mark>(["strong", ...p.marks])] } : p));
    for (const b of blocks) {
      if (b.k === "p") lines.push(resolve(b.runs));
      else if (b.k === "h") lines.push(strong(resolve(b.runs)));
      else if (b.k === "code") {
        if (b.title) lines.push([plain(b.title, ["strong"])]);
        for (const l of b.text.split("\n")) if (l.trim()) lines.push([{ text: l, marks: [], code: true }]);
      }
      else if (b.k === "list")
        b.items.forEach((item, i) => {
          const mark = item.done === undefined ? (b.ordered ? `${b.start + i}.` : "\u2022") : item.done ? "\u2611" : "\u2610";
          lines.push([plain(`${mark} `), ...flat(item.blocks)]);
        });
      else if (b.k === "quote" || b.k === "fold") {
        const head = [b.k === "quote" && b.alert ? ALERT_WORDS[b.alert] : "", b.title].filter(Boolean).join(": ");
        if (head) lines.push([plain(head, ["strong"])]);
        lines.push(flat(b.blocks));
      } else if (b.k === "children") for (const c of names.children()) lines.push([{ text: c.title, marks: [], code: false, to: { to: c.to } }]);
      else if (b.k === "table") for (const r of b.rows) lines.push(r.flatMap((c, i): Part[] => [...(i ? [plain(" | ")] : []), ...flat(c.blocks)]));
    }
    return lines.filter((l) => l.length).flatMap((l, i): Part[] => [...(i ? [{ br: true } as const] : []), ...l]);
  };

  // A page's own h1s go one down: its title is the page's.
  const shift = headingsOf(doc.blocks).some((h) => h.level === 1) ? 1 : 0;
  const top = `# ${say([plain(title.replace(/\s+/g, " ").trim())], "heading")}`;
  const text = blocksOf(doc.blocks, true);
  const body = printing(`${text ? `${top}\n\n${text}` : top}\n`);
  const shows = shown(parseGfm(body));
  return { body, same: squeezed(shows) === squeezed(said.join("")) && holds(shows, doc.words) };
}

/** As texts are compared: raised digits as digits, and nothing that has no width. */
const compared = (s: string) => squeezed(s.normalize("NFKC").replace(/[\u00ad\u200b\u2060\ufeff]/g, ""));

/** Whether a page shows each of `words`, in order, whatever's between them. */
function holds(shows: string, words: readonly string[]): boolean {
  const have = compared(shows);
  /** Where `text` has been read to, from `at`; -1 where it isn't there. */
  const past = (text: string, at: number): number => {
    for (const word of text.split(/\s+/)) {
      const w = compared(word);
      if (!w) continue;
      const next = have.indexOf(w, at);
      if (next < 0) return -1;
      at = next + w.length;
    }
    return at;
  };
  let at = 0;
  for (const text of words) {
    // One typed as a task can have a box for its mark, so that isn't looked for: it would be to the page's end, for each.
    at = past(text.replace(/^\s*\[[ x]\](?=\s)/i, ""), at);
    if (at < 0) return false;
  }
  return true;
}

/** A page's headings, in order. */
export function headingsOf(blocks: readonly Block[]): Extract<Block, { k: "h" }>[] {
  return blocks.flatMap((b) => (b.k === "h" ? [b] : b.k === "list" ? b.items.flatMap((i) => headingsOf(i.blocks)) : "blocks" in b ? headingsOf(b.blocks) : []));
}

/**
 * The id the page view gives each heading (packages/ui/src/headings.ts: Docusaurus's), for links to
 * one: null for one that has none. The title counts, since the page's first line is a heading too.
 */
export function headingIds(title: string, doc: Doc, names: Names): (string | null)[] {
  const slug = slugger();
  slug(title);
  const resolve = resolving(names);
  return headingsOf(doc.blocks).map((h) => slug(wordsOf(resolve(h.runs).filter((p) => !("br" in p)))) || null);
}

/** The same for a page that's Markdown already: each heading's text and id, and not the title's. */
export function headingsIn(markdown: string): { text: string; id: string }[] {
  const slug = slugger();
  const out: { text: string; id: string }[] = [];
  const walker = parseGfm(markdown).walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (!e.entering || e.node.type !== "heading") continue;
    const text = shown(e.node);
    const id = slug(text);
    if (id && e.node.level > 1) out.push({ text, id });
  }
  return out;
}

function slugger(): (text: string) => string {
  const taken = new Map<string, number>();
  return (text) => {
    const base = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "").replace(/ /g, "-");
    let id = base;
    for (let n = taken.get(base) ?? 0; taken.has(id); ) id = `${base}-${++n}`;
    if (id !== base) taken.set(base, Number(id.slice(base.length + 1)));
    taken.set(id, 0);
    return id;
  };
}

/** What a page shows, as the page view reads it: its text and code, and no markup. */
function shown(page: Node): string {
  let out = "";
  const walker = page.walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering && /^(?:text|code|code_block)$/.test(e.node.type)) out += e.node.literal ?? "";
  return out;
}

/** Where links and images go, in order, as text: but not a link whose text is an address, since any address in text is one. */
const ADDRESS = /^\s*(?:https?:\/\/|www\.|mailto:)/i;
const target = (kind: "link" | "image", to: string) => `${kind} ${unescaped(to)}\n`;
function targetsIn(page: Node): string {
  let out = "";
  const walker = page.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (e.entering && (e.node.type === "image" || (e.node.type === "link" && !ADDRESS.test(shown(e.node))))) out += target(e.node.type as "link" | "image", e.node.destination ?? "");
  }
  return out;
}
function targetsOf(parts: readonly Part[]): string {
  let out = "";
  parts.forEach((p, i) => {
    if ("br" in p) return;
    const before = parts[i - 1];
    if (p.to && !(before && !("br" in before) && before.to === p.to)) {
      let label = "";
      for (let n = i, q = parts[n]; q && !("br" in q) && q.to === p.to; q = parts[++n]) label += wordsOf([q]);
      if (!ADDRESS.test(label) && (label.trim() || "image" in p)) out += target("link", p.to.to);
    }
    if ("image" in p) out += target("image", p.image);
  });
  return out;
}
const squeezed = (s: string) => s.replace(/\s+/g, "");
const wordsOf = (parts: readonly Part[]) => parts.map((p) => ("text" in p ? p.text : "image" in p ? p.alt : "")).join("");

/** Text that reads as itself whatever's around it: most of it, so most isn't read back. */
const SIMPLE = /^\p{L}[\p{L}\p{N} ,.;'"()?%]*$/u;
const LOOSE_URL = /www\.|mailto/i;

/** A paragraph's Markdown, which reads as `parts` say: the least escaped that does. */
function paragraph(parts: readonly Part[], place: Place): string {
  const only = parts.length === 1 ? parts[0]! : undefined;
  if (only && "text" in only && !only.marks.length && !only.code && !only.to && SIMPLE.test(only.text) && !LOOSE_URL.test(only.text)) return only.text;
  const want = squeezed(wordsOf(parts));
  const to = targetsOf(parts);
  for (const how of WAYS) {
    const text = write(parts, place, how);
    const read = parseGfm(place === "cell" ? `| |\n| --- |\n| ${text} |` : place === "heading" ? `## ${text}` : text);
    if (squeezed(shown(read)) === want && targetsIn(read) === to) return text;
  }
  return write(parts.map((p) => ("code" in p ? { ...p, code: false } : p)), place, { escape: everyMark, marks: false });
}

interface Way {
  escape: (text: string) => string;
  marks: boolean;
}
/** What starts a list, a heading or a quote at a line's start. */
const STARTS = /^(?:[-+]|#{1,6})(?= |$)|^(?=>|:{3})|^(\d{1,9})(?=[.)](?: |$))/gm;
/** Only what a person would: `a_b`, `[x]` and `~5` read as themselves nearly always. */
const lightly = (text: string) => text.replace(/[\\`*]|<(?=[a-z/!?])|&(?=#?\w+;)|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/giu, "\\$&");
const everyMark = (text: string) => text.replace(/[!-/:-@[-`{-~]/g, "\\$&");
/** A URL in text is a link as it stands, and an escape in it would be one of its characters. */
const URLS = /((?:https?:\/\/|www\.)[^\s<>]+)/i;
const around = (escape: (text: string) => string) => (text: string) => (URLS.test(text) ? text.split(URLS).map((t, i) => (i % 2 ? t : escape(t))).join("") : escape(text));
const WAYS: readonly Way[] = [
  { escape: around(lightly), marks: true },
  { escape: around(inline), marks: true },
  { escape: around(inline), marks: false },
  { escape: inline, marks: false },
];

const DELIMITER: Record<Mark, string> = { strong: "**", em: "*", del: "~~" };
const PUNCTUATION = /[\p{P}\p{S}]/u;

/** Code right after code, marked the same, as one span: two would share their backticks. */
function joined(parts: readonly Part[], marks: readonly (readonly Mark[])[]): { part: Part; marks: readonly Mark[] }[] {
  const out: { part: Part; marks: readonly Mark[] }[] = [];
  parts.forEach((part, i) => {
    const last = out.at(-1);
    const own = marks[i]!;
    if (last && "code" in part && "code" in last.part && part.code && last.part.code && part.to === last.part.to && own.length === last.marks.length && own.every((m) => last.marks.includes(m))) last.part = { ...last.part, text: last.part.text + part.text };
    else out.push({ part, marks: own });
  });
  return out;
}

function write(all: readonly Part[], place: Place, how: Way): string {
  const out: string[] = [];
  let last = ""; // what was written last
  const emit = (text: string) => {
    out.push(text);
    last = text;
  };
  const open: Mark[] = [];
  let space = false; // one read, not written yet: it goes outside a mark that ends or starts there
  const pieces = joined(all, how.marks ? marksOf(all) : all.map(() => []));
  const parts = pieces.map((p) => p.part);
  const close = (keep: readonly Mark[]) => {
    const from = open.findIndex((m) => !keep.includes(m));
    if (from < 0) return;
    for (const m of open.splice(from).reverse()) emit(DELIMITER[m]);
  };
  const put = (text: string, of: readonly Mark[]) => {
    close(of);
    if (space && last && !last.endsWith("\n") && !last.endsWith("<br>")) emit(" ");
    space = false;
    for (const m of of) {
      if (open.includes(m)) continue;
      open.push(m);
      emit(DELIMITER[m]);
    }
    // A `!` before a link's `[` would make it an image.
    if (text.startsWith("[") && last.endsWith("!") && !last.endsWith("\\!")) out[out.length - 1] = `${last.slice(0, -1)}\\!`;
    emit(text);
  };
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if ("br" in p) {
      close([]);
      space = false;
      emit(place === "cell" ? "<br>" : place === "heading" ? " " : "\\\n");
      continue;
    }
    if (p.to) {
      // All of one link: its text is written on its own, and its marks are inside it.
      let end = i + 1;
      for (let next = parts[end]; next && !("br" in next) && next.to === p.to; next = parts[++end]);
      const label = parts.slice(i, end).map((x) => ({ ...x, to: undefined }) as Part);
      const words = wordsOf(label);
      if (/^\s/.test(words)) space = true;
      const url = urlText(p.to.to);
      const text = write(label, place, how).trim();
      if (words.trim() === p.to.to && url === p.to.to && /^https?:/i.test(url)) put(`<${url}>`, []);
      else if (text) put(`[${text}](${url})`, []);
      if (/\s$/.test(words)) space = true;
      i = end - 1;
      continue;
    }
    if ("image" in p) {
      put(`![${piped(how.escape(p.alt), place)}](${urlText(p.image)})`, []);
      continue;
    }
    if (/^\s/.test(p.text)) space = true;
    const text = p.text.trim();
    if (text) put(p.code ? codeSpan(text, place) : piped(how.escape(text), place), pieces[i]!.marks);
    if (/\s$/.test(p.text)) space = true;
  }
  close([]);
  const text = out.join("");
  if (place === "cell") return text;
  // A heading can end in `#`s that are none of it.
  return place === "heading" ? text.replace(/(?<![#\\])#+$/, (m) => `\\${m}`) : text.replace(STARTS, (m, digits?: string) => (digits ? `${digits}\\` : `\\${m}`));
}

/**
 * The marks each part can have: a mark holds only where it starts before text and ends after it, and
 * beside a letter it can't start or end at punctuation (`a**(b)**c` is no bold). One that can't is
 * dropped for as far as it goes, and the text stays.
 */
function marksOf(parts: readonly Part[]): readonly (readonly Mark[])[] {
  const out = parts.map((): Mark[] => []);
  const edge = (p: Part | undefined, last: boolean): string => {
    if (!p || "br" in p) return " ";
    if ("image" in p || p.to || p.code) return p && "text" in p && !p.text.trim() ? " " : "`";
    return (last ? p.text.at(-1) : p.text[0]) ?? " ";
  };
  const has = (p: Part | undefined, m: Mark) => p !== undefined && "marks" in p && !p.to && p.marks.includes(m);
  const ranges: { m: Mark; from: number; to: number }[] = [];
  for (const m of ["strong", "em", "del"] as const) {
    for (let from = 0; from < parts.length; from++) {
      if (!has(parts[from], m)) continue;
      let to = from;
      while (has(parts[to + 1], m)) to++;
      const inner = parts.slice(from, to + 1).map((p) => ("text" in p ? (p.code ? "`" : p.text) : ""));
      const words = inner.join("");
      const first = words.trimStart()[0] ?? "";
      const last = words.trimEnd().at(-1) ?? "";
      const before = /^\s/.test(words) ? " " : edge(parts[from - 1], true);
      const after = /\s$/.test(words) ? " " : edge(parts[to + 1], false);
      const ok = (side: string, at: string) => !PUNCTUATION.test(at) || /\s/.test(side) || PUNCTUATION.test(side);
      if (first && ok(before, first) && ok(after, last)) ranges.push({ m, from, to });
      from = to;
    }
  }
  // The longest first, so each is opened before those inside it and closed after.
  for (const { m, from, to } of ranges.sort((a, b) => b.to - b.from - (a.to - a.from))) for (let i = from; i <= to; i++) out[i]!.push(m);
  return out;
}

/** Escaped text as its place takes it: in a cell, a `|` not escaped yet ends the cell. */
const piped = (text: string, place: Place) => (place === "cell" ? text.replace(/(?<!\\)((?:\\\\)*)\|/g, "$1\\|") : text);

/**
 * Text in a code span: a fence longer than any run of backticks in it, and a space where it starts or
 * ends with one. A cell takes a `\|` as a `|` before it's code, so each one is written so.
 */
function codeSpan(code: string, place: Place): string {
  const text = place === "cell" ? code.replace(/\|/g, "\\|") : code;
  const longest = [...text.matchAll(/`+/g)].reduce((n, [t]) => Math.max(n, t.length), 0);
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** An address as a link's destination holds it: what would end it, or be read as something else, encoded. */
function urlText(url: string): string {
  return url.replace(/[\s()<>\\|[\]`"*]/g, (c) => (c < "\x80" ? `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}` : encodeURIComponent(c))).replace(/&(?=#?\w+;)/g, "\\&");
}
