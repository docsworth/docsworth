import { child, childrenOf, type El, findIn, parseStorage, printing, textOf } from "./storage-format.js";

// A Confluence page as blocks: paragraphs, lists, tables, boxes. What a page names (another page, a
// file, a person) is still a name here, since finding those takes more of Confluence; page-markdown.ts
// writes the blocks once they're known.
//
// Real pages put anything anywhere (a code block in a `<strong>` in a `<p>`), so there's one walk:
// text and marks go to the paragraph being read, and a block ends it, wherever it stands.

export type Mark = "strong" | "em" | "del";

/** What a link, an image or a macro names. */
export type Ref =
  | { url: string }
  /** A page: by id, or by title in this space or another. */
  | { page: { id: string } | { title: string; space?: string }; anchor?: string }
  /** A place on the page itself. */
  | { anchor: string }
  /** An attachment, of the page itself or of another; of something that isn't a page, by the id "". */
  | { file: string; on?: { id: string } | { title: string; space?: string } }
  | { space: string }
  /** A card for something Confluence didn't say: the title it shows. */
  | { card: string }
  | { blog: string; space?: string; day: string }
  | { issue: string };

export interface Style {
  marks: readonly Mark[];
  code: boolean;
  to?: Ref;
}
export type Run =
  /** `named`: the text isn't the author's own, but what names the thing it links (an address, a title, a file), or nothing. So it can be said otherwise, and has to be where it isn't for everyone. */
  | ({ text: string; named?: boolean } & Style)
  | ({ user: string } & Style)
  | { br: true }
  /** `else`: what to say where the file isn't there. */
  | { image: Ref; alt: string; to?: Ref; else?: string };

export interface Item {
  blocks: Block[];
  done?: boolean;
}
export interface Cell {
  blocks: Block[];
  head: boolean;
}
/** GitHub's alerts, by what Confluence Cloud shows each box as. */
export type Alert = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";
export type Block =
  | { k: "p"; runs: Run[] }
  | { k: "h"; level: number; runs: Run[] }
  | { k: "code"; lang: string; text: string; title: string }
  | { k: "list"; ordered: boolean; start: number; items: Item[] }
  | { k: "quote"; alert: Alert | null; title: string; blocks: Block[] }
  | { k: "fold"; title: string; blocks: Block[] }
  | { k: "table"; rows: Cell[][] }
  | { k: "children" }
  | { k: "hr" };

export interface Doc {
  blocks: Block[];
  /** Each anchor, by `anchorKey`, and the heading it's at or under: its place among the page's, or -1. */
  anchors: Map<string, number>;
  refs: Ref[];
  users: Set<string>;
  /** Each text of the page that a reader sees, in order, read from it with none of the blocks' rules: what the page's Markdown is held against. */
  words: string[];
  /** Macros that didn't come over as they were: those whose text was kept, those the page names instead, and those with nothing to say. */
  macros: Map<string, "text" | "named" | "nothing" | "listed">;
}

/**
 * An anchor as Confluence finds one: a heading's own is its text without its spaces, in an older page, or with
 * dashes for them in a newer one, where an emoji can be its name (`:plus:`). Letters and digits alone are the same in both.
 */
export const anchorKey = (s: string) => s.normalize("NFKC").toLowerCase().replace(/:[a-z0-9_+-]{1,50}:|[^\p{L}\p{N}]+/gu, "");

/** Lists, quotes and cells in each other that a page is read to; what's deeper stays at this level. Each level is written on every line in it. */
const MAX_LEVEL = 12;
/** Empty cells written for merged ones, in all of a page: a span is a number anyone can type. */
const MAX_FILL = 10_000;

/** A table by names someone else writes: `constructor` is in none, as it would be in an object. */
const named = <T>(of: Record<string, T>): ReadonlyMap<string, T> => new Map(Object.entries(of));

const BOXES = named<Alert>({ info: "NOTE", tip: "TIP", note: "WARNING", warning: "CAUTION" });
/** The editor's own names for its boxes, for the one that isn't a macro. */
const PANELS = named<Alert>({ info: "NOTE", note: "IMPORTANT", success: "TIP", tip: "TIP", warning: "WARNING", error: "CAUTION" });
const MARKS = named<Mark>({ strong: "strong", b: "strong", em: "em", i: "em", cite: "em", dfn: "em", s: "del", del: "del", strike: "del" });
const CODE = new Set(["code", "tt", "kbd", "samp", "var"]);
/** What a code block's text can have around it, and still be all it says. */
const IN_CODE = new Set([...MARKS.keys(), ...CODE, "span", "br", "u", "font", "big", "small", "ac:inline-comment-marker"]);
/** Elements that end a paragraph, and mean nothing else here: an item or a cell too, outside a list or a table. */
const BLOCKS = new Set(["p", "div", "section", "article", "center", "address", "dd", "figure", "figcaption", "fieldset", "li", "tr", "td", "th", "ac:task", "ac:task-body", "ac:layout", "ac:layout-section", "ac:layout-cell", "ac:rich-text-body"]);
/** Elements with nothing a reader sees: a template's hints to its author too. */
const UNSEEN = new Set(["ac:placeholder", "ac:parameter", "ac:default-parameter", "ac:adf-mark", "ac:adf-attribute", "ac:task-id", "ac:task-uuid", "ac:task-status", "colgroup", "col", "style", "script"]);
/** Macros that only lay out or name what's in them. */
const PLAIN = new Set(["details", "excerpt", "section", "column"]);
/** Macros that show one file. */
const FILES = new Set(["view-file", "viewpdf", "viewdoc", "viewxls", "viewppt", "multimedia"]);
/** Macros that keep a picture of a diagram beside it, by the parameter that names it. */
const DIAGRAMS = named<string>({ drawio: "diagramname", "drawio-sketch": "diagramname", "inc-drawio": "diagramname", gliffy: "name" });
const REFS = new Set(["ri:page", "ri:content-entity", "ri:blog-post", "ri:attachment", "ri:url", "ri:space"]);

const EMOTICONS = named<string>({
  smile: "\u{1f642}",
  sad: "\u{1f641}",
  cheeky: "\u{1f61b}",
  laugh: "\u{1f600}",
  wink: "\u{1f609}",
  "thumbs-up": "\u{1f44d}",
  "thumbs-down": "\u{1f44e}",
  information: "\u2139\ufe0f",
  tick: "\u2705",
  cross: "\u274c",
  error: "\u274c",
  warning: "\u26a0\ufe0f",
  plus: "\u2795",
  minus: "\u2796",
  question: "\u2753",
  "light-on": "\u{1f4a1}",
  "yellow-star": "\u2b50",
  heart: "\u2764\ufe0f",
  "broken-heart": "\u{1f494}",
});
const LANGS = named<string>({ none: "", text: "", plain: "", "c#": "csharp", "c++": "cpp", javafx: "java", actionscript3: "actionscript", shell: "sh" });
const SUPERS = "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾";
const SUBS = "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎";
const DIGITS = "0123456789+-=()";

/** One paragraph after another, and the blocks between them. */
class Builder {
  readonly blocks: Block[] = [];
  private runs: Run[] = [];
  /** Whether the paragraph being read says anything yet. */
  begun = false;

  run(r: Run): void {
    this.runs.push(r);
    this.begun ||= !("br" in r) && !blank(r);
  }

  /** Ends the paragraph being read: two line breaks in a row end one too. */
  end(): void {
    const runs = this.runs;
    this.runs = [];
    this.begun = false;
    let from = 0;
    const cut = (to: number) => {
      const p = tidy(runs.slice(from, to));
      if (p.length) this.blocks.push({ k: "p", runs: p });
    };
    for (let i = 0; i < runs.length; i++) {
      if (!("br" in runs[i]!)) continue;
      let next = i + 1;
      while (next < runs.length && ("br" in runs[next]! || blank(runs[next]!))) next++;
      if (runs.slice(i + 1, next).some((r) => "br" in r)) {
        cut(i);
        from = next;
      }
      i = next - 1;
    }
    cut(runs.length);
  }

  block(b: Block): void {
    this.end();
    if (b.k === "code" && !b.text && !b.title) return; // it would be there and say nothing
    this.blocks.push(b);
  }

  /** What was read, as one paragraph's runs, and, from the first block that can't be in one, the rest. */
  flat(): { runs: Run[]; rest: Block[] } {
    this.end();
    const runs: Run[] = [];
    const rest: Block[] = [];
    for (const b of this.blocks) {
      if (b.k !== "p" || rest.length) {
        rest.push(b);
        continue;
      }
      if (runs.length) runs.push({ text: " ", marks: [], code: false });
      for (const r of b.runs) runs.push("br" in r ? { text: " ", marks: [], code: false } : r);
    }
    return { runs: tidy(runs), rest };
  }
}

/** Characters with no width and no meaning here: a soft hyphen, zero-width spaces, a byte order mark. Not the joiners emoji are made with. */
const INVISIBLE = /[\u00ad\u200b\u2060\ufeff]+/g;
const blank = (r: Run) => "text" in r && !r.named && !r.text.replace(INVISIBLE, "").trim();
const sameStyle = (a: Style, b: Style) => a.code === b.code && a.to === b.to && a.marks.length === b.marks.length && a.marks.every((m) => b.marks.includes(m));

/** A paragraph's runs as HTML shows them: spaces as one and none at a line's ends, text of one style in one run. Empty if nothing shows. */
function tidy(runs: readonly Run[]): Run[] {
  const out: Run[] = [];
  let space = true; // whether a space here would be a line's first, or a second
  for (const r of runs) {
    if ("br" in r) {
      if (!out.length) continue;
      trimEnd(out);
      out.push(r);
      space = true;
      continue;
    }
    if (!("text" in r)) {
      out.push(r);
      space = false;
      continue;
    }
    let text = r.text.replace(INVISIBLE, "").replace(/\s+/g, " ");
    if (space && text.startsWith(" ")) text = text.slice(1);
    if (!text && !r.named) continue;
    // What's `named` says something, whatever its text here.
    if (text || r.named) space = text.endsWith(" ");
    const last = out.at(-1);
    if (last && "text" in last && !last.named && !r.named && sameStyle(last, r)) last.text += text;
    else out.push({ ...r, text });
  }
  trimEnd(out);
  while (out.length && "br" in out.at(-1)!) {
    out.pop();
    trimEnd(out);
  }
  return out;
}

function trimEnd(out: Run[]): void {
  for (let last = out.at(-1); last && "text" in last && !last.named; last = out.at(-1)) {
    last.text = last.text.trimEnd();
    if (last.text) return;
    out.pop();
  }
}

interface Ctx extends Style {
  level: number;
  /** In a table's cell, which holds no heading. */
  cell: boolean;
  /** In preformatted text, where a line's end is one. */
  lines?: boolean;
  shift?: "sup" | "sub";
}

export function readStorage(storage: string): Doc {
  const page = parseStorage(storage);
  const doc: Doc = { blocks: [], anchors: new Map(), refs: [], users: new Set(), words: wordsIn(page), macros: new Map() };
  let heading = -1; // the last one read
  let waiting: string[] = []; // anchors with nothing read since: the next heading's, if it comes next
  let inHeading: string[] | null = null;
  let fill = MAX_FILL;

  const ref = <R extends Ref>(r: R): R => {
    doc.refs.push(r);
    return r;
  };
  let listed = false; // whether the child pages have been
  const note = (name: string, how: "text" | "named" | "nothing" | "listed") => void doc.macros.set(name, doc.macros.get(name) ?? how);
  const styleOf = ({ marks, code, to }: Ctx): Style => ({ marks, code, ...(to ? { to } : {}) });
  const seen = () => void (waiting = []);

  const text = (b: Builder, s: string, ctx: Ctx) => {
    if (s.trim()) seen();
    b.run({ text: ctx.shift ? shifted(s, ctx.shift) : s, ...styleOf(ctx) });
  };
  /** A link with no words of its own, and the only way what names something is written. */
  const byName = (b: Builder, to: Ref, ctx: Ctx) => {
    seen();
    b.run({ text: nameOf(to), named: true, ...styleOf({ ...ctx, to }) });
  };
  const within = (kids: El["kids"], ctx: Ctx): Block[] => {
    const b = new Builder();
    walk(kids, b, ctx);
    b.end();
    return b.blocks;
  };
  const inside = (b: Builder, el: El, ctx: Ctx) => {
    b.end();
    walk(el.kids, b, ctx);
    b.end();
  };

  const walk = (kids: El["kids"], b: Builder, ctx: Ctx): void => {
    for (const k of kids) {
      if (typeof k !== "string") element(k, b, ctx);
      else if (!ctx.lines) text(b, k, ctx);
      else
        k.split(/\r\n?|\n/).forEach((line, i) => {
          if (i) b.run({ br: true });
          text(b, line, ctx);
        });
    }
  };

  const element = (el: El, b: Builder, ctx: Ctx): void => {
    const { name } = el;
    const mark = MARKS.get(name);
    if (mark) return walk(el.kids, b, ctx.marks.includes(mark) ? ctx : { ...ctx, marks: [...ctx.marks, mark] });
    if (CODE.has(name)) return walk(el.kids, b, { ...ctx, code: true });
    if (UNSEEN.has(name) || name.startsWith("ri:")) return;
    if (BLOCKS.has(name)) return inside(b, el, ctx);
    if (/^h[1-6]$/.test(name)) return head(el, Number(name[1]), b, ctx);
    switch (name) {
      case "br":
        return b.run({ br: true });
      case "hr":
        return b.block({ k: "hr" });
      case "a":
        return anchor(el, b, ctx);
      case "ul":
      case "ol":
      case "ac:task-list":
        return list(el, b, ctx);
      case "table":
        return table(el, b, ctx);
      case "pre":
        // A code block holds no link, image or name: text with one in it is read as any other, its lines kept.
        return onlyText(el) ? b.block({ k: "code", lang: "", title: "", text: codeText(el) }) : inside(b, el, { ...ctx, lines: true });
      case "blockquote":
        return box(b, ctx, null, "", el);
      case "dt":
        return inside(b, el, { ...ctx, marks: [...new Set([...ctx.marks, "strong" as const])] });
      case "time":
        return text(b, textOf(el).trim() || el.attrs.get("datetime") || "", ctx);
      case "sup":
      case "sub":
        return walk(el.kids, b, { ...ctx, shift: name });
      case "q":
        text(b, "\u201c", ctx);
        walk(el.kids, b, ctx);
        return text(b, "\u201d", ctx);
      case "img": {
        const src = el.attrs.get("src");
        if (src) image(b, ctx, ref({ url: src }), el.attrs.get("alt") || "");
        return;
      }
      case "ac:link":
        return link(el, b, ctx);
      case "ac:image":
        return picture(el, b, ctx);
      case "ac:emoticon":
        return text(b, emoji(el), { ...ctx, code: false });
      case "ac:structured-macro":
      case "ac:macro":
        return macro(el, b, ctx);
      case "ac:adf-extension":
        return extension(el, b, ctx);
    }
    walk(el.kids, b, ctx);
  };

  const head = (el: El, level: number, b: Builder, ctx: Ctx): void => {
    if (ctx.cell) return inside(b, el, { ...ctx, marks: [...new Set([...ctx.marks, "strong" as const])] });
    b.end();
    const before = waiting;
    const outer = inHeading;
    inHeading = [];
    const sub = new Builder();
    walk(el.kids, sub, ctx);
    const { runs, rest } = sub.flat();
    const here = [...before, ...inHeading];
    inHeading = outer;
    // A heading is bold as it is, and an image is no part of its text.
    const words = tidy(runs.filter((r) => !("image" in r)).map((r) => ("marks" in r ? { ...r, marks: r.marks.filter((m) => m !== "strong") } : r)));
    const images = runs.filter((r) => "image" in r);
    if (words.length) {
      heading++;
      b.block({ k: "h", level, runs: words });
    }
    for (const key of here) doc.anchors.set(key, heading);
    if (words.length) seen();
    if (images.length) b.block({ k: "p", runs: images });
    for (const r of rest) b.block(r);
  };

  const anchor = (el: El, b: Builder, ctx: Ctx): void => {
    const href = (el.attrs.get("href") ?? "").trim();
    if (!href) return walk(el.kids, b, ctx);
    const to = ref(href.startsWith("#") ? { anchor: fragment(href) } : { url: href });
    if (generatedAnchor(el)) {
      // A space at either end is between it and what's beside it.
      const said = textOf(el);
      if (/^\s/.test(said)) text(b, " ", ctx);
      byName(b, to, ctx);
      if (/\s$/.test(said)) text(b, " ", ctx);
      return;
    }
    walk(el.kids, b, { ...ctx, to });
  };

  const image = (b: Builder, ctx: Ctx, of: Ref, alt: string, otherwise?: string): void => {
    seen();
    b.run({ image: of, alt: alt.replace(/\s+/g, " ").trim(), ...(ctx.to ? { to: ctx.to } : {}), ...(otherwise ? { else: otherwise } : {}) });
  };

  const person = (b: Builder, ctx: Ctx, el: El): void => {
    // On Cloud a `userkey` holds an account id too.
    const id = el.attrs.get("ri:account-id") || el.attrs.get("ri:userkey") || el.attrs.get("ri:username") || "";
    if (id) doc.users.add(id);
    seen();
    b.run({ user: id, ...styleOf(ctx) });
  };

  const link = (el: El, b: Builder, ctx: Ctx): void => {
    const resource = childrenOf(el).find((k) => k.name.startsWith("ri:"));
    const at = el.attrs.get("ac:anchor");
    const body = child(el, "ac:link-body") ?? child(el, "ac:plain-text-link-body");
    const spoken = body && !generated(el) && (textOf(body).trim() || findIn(body, new Set(["ac:image", "ac:emoticon"]))) ? body : undefined;
    // A person's own name, unless the link has words: an old one can name someone Confluence no longer knows.
    if (resource?.name === "ri:user") return spoken ? walk(spoken.kids, b, ctx) : person(b, ctx, resource);
    const of = resource && refOf(resource);
    // A place on this page, unless it says it's on something else.
    const to: Ref | undefined = of ? ("page" in of && at ? { ...of, anchor: at } : of) : at && !resource ? { anchor: at } : undefined;
    if (to) ref(to);
    const inner = to ? { ...ctx, to } : ctx;
    if (spoken) return walk(spoken.kids, b, inner);
    const own = to ?? (body && generated(el) ? ref({ card: textOf(body).replace(/\s+/g, " ").trim() }) : undefined);
    if (own) {
      byName(b, own, ctx);
      // A space at a card's end is between it and what follows.
      if (body && /\s$/.test(textOf(body))) text(b, " ", ctx);
      return;
    }
    // A shortcut to another site says which, and what there. Anything else this doesn't know is only said to be there: what it names isn't known.
    if (!resource) return;
    note("link", "named");
    const shortcut = resource.name === "ri:shortcut" ? [resource.attrs.get("ri:key"), resource.attrs.get("ri:parameter")].filter(Boolean).join(" ") : "";
    text(b, `(link, not imported${shortcut ? `: ${shortcut}` : ""})`, { ...ctx, marks: [...new Set([...ctx.marks, "em" as const])] });
  };

  const picture = (el: El, b: Builder, ctx: Ctx): void => {
    const icon = /\bemoticon-([a-z-]+)/.exec(el.attrs.get("ac:class") ?? "");
    const drawn = icon && EMOTICONS.get(icon[1]!);
    if (drawn) return text(b, drawn, ctx);
    const resource = childrenOf(el).find((k) => k.name.startsWith("ri:"));
    const of = resource && refOf(resource);
    if (of && ("file" in of || "url" in of)) image(b, ctx, ref(of), el.attrs.get("ac:alt") || el.attrs.get("ac:title") || ("file" in of ? of.file.replace(/\.[a-z0-9]{1,5}$/i, "") : ""));
    else {
      note("image", "named");
      text(b, "(image not imported)", { ...ctx, marks: [...new Set([...ctx.marks, "em" as const])] });
    }
    const caption = child(el, "ac:caption");
    if (caption) inside(b, caption, { ...ctx, marks: [...new Set([...ctx.marks, "em" as const])] });
  };

  const list = (el: El, b: Builder, ctx: Ctx): void => {
    if (ctx.level >= MAX_LEVEL) return inside(b, el, ctx);
    const items: Item[] = [];
    const inner = { ...ctx, level: ctx.level + 1 };
    for (const k of el.kids) {
      if (typeof k === "string" ? !k.trim() : UNSEEN.has(k.name)) continue;
      if (typeof k !== "string" && k.name === "ac:task") {
        const body = child(k, "ac:task-body");
        const blocks = body ? within(body.kids, inner) : [];
        if (blocks.length) items.push({ blocks, done: textOf(child(k, "ac:task-status") ?? k).trim() === "complete" });
        continue;
      }
      const blocks = within(typeof k !== "string" && k.name === "li" ? k.kids : [k], inner);
      // A list straight in a list is its last item's. An empty item says nothing, but in a numbered list it's counted.
      const last = items.at(-1);
      const typed = typedTask(blocks[0]);
      if (typeof k !== "string" && /^(?:ul|ol|ac:task-list)$/.test(k.name) && last) for (const x of blocks) last.blocks.push(x);
      else if (blocks.length || el.name === "ol") items.push({ blocks, ...(typed === undefined ? {} : { done: typed }) });
    }
    while (items.length && !items.at(-1)!.blocks.length) items.pop();
    const start = el.attrs.get("start") ?? "";
    if (items.length) b.block({ k: "list", ordered: el.name === "ol", start: /^\d{1,8}$/.test(start) ? Number(start) : 1, items });
  };

  const table = (el: El, b: Builder, ctx: Ctx): void => {
    b.end();
    const inner = { ...ctx, level: ctx.level + 1, cell: true };
    // Its caption, and what stands in it outside a row, which HTML shows before it.
    const loose = el.kids.filter((k) => typeof k === "string" || !/^(?:tr|t(?:head|body|foot))$/.test(k.name));
    walk(loose, b, ctx);
    b.end();
    const rows: Cell[][] = [];
    const span = (c: El, name: string) => Math.max(1, Math.min(1000, Math.trunc(Number(c.attrs.get(name)) || 1)));
    const over: number[] = []; // by column: the rows a merged cell still covers
    const gap = (row: Cell[], head: boolean) => {
      fill--;
      row.push({ blocks: [], head });
    };
    for (const tr of rowsIn(el)) {
      const row: Cell[] = [];
      const covered = () => {
        while (over[row.length] && fill > 0) {
          over[row.length]!--;
          gap(row, false);
        }
      };
      for (const c of childrenOf(tr)) {
        if (c.name !== "td" && c.name !== "th") continue;
        covered();
        const head = c.name === "th";
        const down = fill > 0 ? span(c, "rowspan") - 1 : 0;
        const across = fill > 0 ? span(c, "colspan") : 1;
        for (let n = 0; n < across && (!n || fill > 0); n++) {
          over[row.length] = down;
          if (n) gap(row, head);
          else row.push({ blocks: within(c.kids, inner), head });
        }
      }
      covered();
      if (row.length) rows.push(row);
    }
    if (rows.some((r) => r.some((c) => c.blocks.length))) b.block({ k: "table", rows });
  };

  const box = (b: Builder, ctx: Ctx, alert: Alert | null, title: string, el: El | undefined): void => {
    const blocks = el ? within(el.kids, { ...ctx, level: ctx.level + 1 }) : [];
    if (!blocks.length && !title) return;
    if (title) seen();
    if (ctx.level < MAX_LEVEL) return b.block({ k: "quote", alert, title, blocks });
    b.end();
    if (title) text(b, title, { ...ctx, marks: ["strong"] });
    for (const x of blocks) b.block(x);
  };

  const extension = (el: El, b: Builder, ctx: Ctx): void => {
    const node = child(el, "ac:adf-node");
    const content = node && child(node, "ac:adf-content");
    if (node?.attrs.get("type") === "panel" && content) {
      const type = childrenOf(node).find((k) => k.name === "ac:adf-attribute" && k.attrs.get("key") === "panel-type");
      return box(b, ctx, PANELS.get(type ? textOf(type).trim() : "") ?? null, "", content);
    }
    // Anything else brings the same text written for an older reader.
    inside(b, child(el, "ac:adf-fallback") ?? node ?? el, ctx);
  };

  const macro = (el: El, b: Builder, ctx: Ctx): void => {
    const name = (el.attrs.get("ac:name") ?? "").toLowerCase();
    const params = new Map(childrenOf(el).flatMap((k) => (k.name === "ac:parameter" ? [[(k.attrs.get("ac:name") ?? "").toLowerCase(), k] as const] : [])));
    const param = (key: string) => {
      const p = params.get(key);
      return p ? textOf(p).replace(/\s+/g, " ").trim() : "";
    };
    const rich = child(el, "ac:rich-text-body");
    const plain = child(el, "ac:plain-text-body");

    if (name === "anchor") {
      const key = anchorKey(param(""));
      if (!key) return;
      if (inHeading) return void inHeading.push(key);
      doc.anchors.set(key, heading);
      if (!b.begun) waiting.push(key);
      return;
    }
    if (plain) {
      const known = name === "code" || name === "noformat";
      if (!known) note(name, "text");
      seen();
      if (!onlyText(plain)) return inside(b, plain, { ...ctx, lines: true });
      return b.block({ k: "code", lang: known ? language(param("language")) : /mermaid/.test(name) ? "mermaid" : language(name), title: param("title"), text: codeText(plain) });
    }
    const alert = BOXES.get(name);
    if (alert) return box(b, ctx, alert, param("title"), rich);
    if (name === "panel") return box(b, ctx, null, [param("panelicontext"), param("title")].filter(Boolean).join(" "), rich);
    if (name === "expand") {
      if (ctx.level >= MAX_LEVEL) return box(b, ctx, null, param("title"), rich);
      const blocks = rich ? within(rich.kids, { ...ctx, level: ctx.level + 1 }) : [];
      // With nothing in it, its title is all there is.
      return blocks.length ? b.block({ k: "fold", title: param("title"), blocks }) : box(b, ctx, null, param("title"), undefined);
    }
    if (name === "status") return text(b, param("title") || param("colour"), { ...ctx, marks: [...new Set([...ctx.marks, "strong" as const])] });
    if (name === "toc") return note(name, "nothing");
    if (name === "children" && !params.has("page")) {
      note(name, "listed");
      // Once: each more would be the whole list again.
      if (listed) return text(b, "(the child pages, listed above)", { ...ctx, marks: [...new Set([...ctx.marks, "em" as const])] });
      listed = true;
      return b.block({ k: "children" });
    }
    if (rich) {
      if (!PLAIN.has(name)) note(name, "text");
      return inside(b, rich, ctx);
    }

    const issue = param("key");
    if (name === "jira" && /^[a-z][a-z0-9_]*-\d+$/i.test(issue)) return /^(?:system jira)?$/i.test(param("server")) ? byName(b, ref({ issue }), ctx) : text(b, issue, ctx);
    const user = params.get("user");
    const face = name === "profile-picture" && user && findIn(user, new Set(["ri:user"]));
    if (face) return person(b, ctx, face);
    const diagram = DIAGRAMS.has(name) && param(DIAGRAMS.get(name)!);
    if (diagram) {
      note(name, "named");
      // One kept on another page says which.
      const on = param("pageid");
      return image(b, ctx, ref({ file: `${diagram}.png`, ...(on || name === "inc-drawio" ? { on: { id: on } } : {}) }), diagram, `${name} diagram, not imported: ${diagram}`);
    }

    const refs = [...params.values()].flatMap((p): Ref[] => {
      const resource = findIn(p, REFS);
      const value = textOf(p).trim();
      const r = resource ? refOf(resource) : /^https?:\/\/\S+$/i.test(value) ? { url: value } : undefined;
      return r ? [ref(r)] : [];
    });
    const file = FILES.has(name) && refs.find((r) => "file" in r);
    if (file) {
      // Another page's, where the macro names one.
      const page = refs.find((r) => "page" in r);
      return byName(b, page && "file" in file && !file.on ? ref({ ...file, on: page.page }) : file, ctx);
    }
    note(name || "unnamed", "named");
    const style = { ...ctx, marks: [...new Set([...ctx.marks, "em" as const])] };
    // What it asks Jira. What one asks Confluence isn't shown there, and can name a page.
    const query = param("jqlquery");
    text(b, `(${name || "unnamed"} macro, not imported${refs.length || query ? ": " : ""}`, style);
    if (query) text(b, query, { ...style, code: true });
    refs.forEach((r, i) => {
      if (i || query) text(b, ", ", style);
      byName(b, r, style);
    });
    text(b, ")", style);
  };

  doc.blocks = within(page.kids, { marks: [], code: false, level: 0, cell: false });
  return doc;
}

/** Macros whose title a reader sees. */
const TITLED = new Set([...BOXES.keys(), "panel", "expand", "code", "noformat", "status"]);
/** Elements with text only in what's in them: straight in one, it's no one's to see. */
const HOLDERS = /^(?:ri:.*|ac:(?:image|link|structured-macro|macro|task|adf-extension|adf-node))$/;

/** Every text of a parsed page that a reader sees, in order, each between two tags. */
export function wordsIn(page: El): string[] {
  const out: string[] = [];
  const walk: (El | { text: string })[] = [page];
  while (walk.length) {
    const n = walk.pop()!;
    if ("text" in n) {
      out.push(n.text);
      continue;
    }
    let kids = n.kids;
    if (/^ac:(?:structured-)?macro$/.test(n.name)) {
      const title = TITLED.has((n.attrs.get("ac:name") ?? "").toLowerCase()) && childrenOf(n).find((k) => k.name === "ac:parameter" && (k.attrs.get("ac:name") ?? "").toLowerCase() === "title");
      if (title) out.push(textOf(title));
    } else if (n.name === "ac:adf-extension") {
      // The same text twice: for the editor, and for an older reader.
      const node = child(n, "ac:adf-node");
      const one = (node?.attrs.get("type") === "panel" && child(node, "ac:adf-content")) || child(n, "ac:adf-fallback");
      if (one) kids = [one];
    } else if (n.name === "ac:link" && generated(n)) kids = [];
    else if (n.name === "a" && generatedAnchor(n)) kids = []; // an address alone, or a card, which a title can stand for
    for (let i = kids.length - 1; i >= 0; i--) {
      const k = kids[i]!;
      if (typeof k !== "string") {
        if (!UNSEEN.has(k.name)) walk.push(k);
      } else if (!HOLDERS.test(n.name)) walk.push({ text: k });
    }
  }
  return out;
}

/** A list item typed as a task, `[x] Done`, which the page view draws as one: its mark taken off it. Undefined for any other. */
function typedTask(first: Block | undefined): boolean | undefined {
  const run = first?.k === "p" ? first.runs[0] : undefined;
  const mark = run && "text" in run && !run.to && !run.code && !run.marks.length ? /^\[([ x])\] (?=.)/i.exec(run.text) : null;
  if (!mark) return undefined;
  (run as { text: string }).text = (run as { text: string }).text.slice(4);
  return mark[1] !== " ";
}

/** The rows of a table, and not those of a table inside it. */
function rowsIn(el: El): El[] {
  return childrenOf(el).flatMap((k) => (k.name === "tr" ? [k] : /^t(?:head|body|foot)$/.test(k.name) ? childrenOf(k).filter((r) => r.name === "tr") : []));
}

/** Whether there's nothing in `el` but text, and what only says how it looks. */
function onlyText(el: El): boolean {
  const walk = [el];
  for (let n = walk.pop(); n; n = walk.pop())
    for (const k of n.kids) {
      if (typeof k === "string") continue;
      if (!IN_CODE.has(k.name)) return false;
      walk.push(k);
    }
  return true;
}

/** Code as written: a line break can be a `<br/>`, and blank lines at its ends are none of it. */
function codeText(el: El): string {
  let out = "";
  const walk = [...el.kids].reverse();
  while (walk.length) {
    const n = walk.pop()!;
    if (typeof n === "string") out += n;
    else if (n.name === "br") out += "\n";
    else for (let i = n.kids.length - 1; i >= 0; i--) walk.push(n.kids[i]!);
  }
  const lines = out.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  const first = lines.findIndex((l) => l.trim());
  return lines.slice(Math.max(0, first)).join("\n");
}

/** A code block's language, as a fence can carry it; "" for one it can't. */
function language(name: string): string {
  const lang = name.toLowerCase().trim();
  return LANGS.get(lang) ?? (/^[a-z0-9+#_.-]{1,40}$/.test(lang) ? lang : "");
}

/** What a `ri:` element names; undefined for one this doesn't know. */
function refOf(el: El): Ref | undefined {
  const at = (name: string) => el.attrs.get(`ri:${name}`) || undefined;
  const title = at("content-title");
  const space = at("space-key");
  switch (el.name) {
    case "ri:page":
      return title ? { page: { title, ...(space ? { space } : {}) } } : undefined;
    case "ri:content-entity":
      // A number, or it's nothing this knows.
      return /^\d{1,20}$/.test(at("content-id") ?? "") ? { page: { id: at("content-id")! } } : undefined;
    case "ri:blog-post":
      return title ? { blog: title, day: at("posting-day") ?? "", ...(space ? { space } : {}) } : undefined;
    case "ri:attachment": {
      const file = at("filename");
      const owner = childrenOf(el).map(refOf).find((r) => r);
      if (!file) return undefined;
      const on = owner && "page" in owner ? owner.page : childrenOf(el).some((k) => k.name.startsWith("ri:")) ? { id: "" } : undefined;
      return { file, ...(on ? { on } : {}) };
    }
    case "ri:url":
      return at("value") ? { url: at("value")! } : undefined;
    case "ri:space":
      return space ? { space } : undefined;
  }
  return undefined;
}

/**
 * Whether a link's text is Confluence's own and not its author's: a card's, or the very title or file's name it links. A reader
 * who can't open what it links isn't shown a card's.
 */
function generated(link: El): boolean {
  const body = child(link, "ac:link-body") ?? child(link, "ac:plain-text-link-body");
  const text = body ? textOf(body).replace(/\s+/g, " ").trim() : "";
  if (!text) return false;
  const names = childrenOf(link).flatMap((k) => [k.attrs.get("ri:content-title"), k.attrs.get("ri:filename")]);
  return link.attrs.has("ac:card-appearance") || names.some((n) => n?.replace(/\s+/g, " ").trim() === text);
}

/**
 * The same of an `<a>`: a card's, or its own address, however each is encoded. Words that are the title in the
 * address are its author's here: they're what whoever opens the page reads, whatever the title is now.
 */
function generatedAnchor(a: El): boolean {
  const text = textOf(a).trim();
  const href = (a.attrs.get("href") ?? "").trim();
  return href !== "" && text !== "" && (a.attrs.has("data-card-appearance") || text === href || plainly(text) === plainly(href));
}

/** What a link with no text of its own says. */
export function nameOf(r: Ref): string {
  if ("url" in r) return r.url;
  if ("page" in r) return "title" in r.page ? r.page.title : "";
  if ("file" in r) return r.file;
  if ("space" in r && !("blog" in r)) return r.space!;
  if ("blog" in r) return r.blog;
  if ("issue" in r) return r.issue;
  if ("card" in r) return r.card;
  return r.anchor;
}

/** An emoji's character: the one it carries, the one its id or its old name stands for, else its name between colons. */
function emoji(el: El): string {
  const fallback = el.attrs.get("ac:emoji-fallback") ?? "";
  if (fallback && !/^[\x00-\x7f]*$/.test(fallback)) return fallback;
  const id = el.attrs.get("ac:emoji-id") ?? "";
  if (/^[0-9a-f]{4,6}(?:-[0-9a-f]{4,6}){0,9}$/i.test(id)) {
    const codes = id.split("-").map((h) => Number.parseInt(h, 16));
    if (codes.every((c) => c <= 0x10ffff && !(c >= 0xd800 && c <= 0xdfff))) return printing(String.fromCodePoint(...codes));
  }
  const name = el.attrs.get("ac:name") ?? "";
  return EMOTICONS.get(name) ?? (fallback || el.attrs.get("ac:emoji-shortname") || (name ? `:${name}:` : ""));
}

/** Raised or lowered text. Digits have characters of their own, and without them `10<sup>6</sup>` would say 106; anything else with one in it is marked. */
function shifted(s: string, to: "sup" | "sub"): string {
  if (!/\d/.test(s)) return s;
  const chars = to === "sup" ? SUPERS : SUBS;
  const t = s.trim();
  return [...t].every((c) => DIGITS.includes(c)) ? s.replace(t, [...t].map((c) => chars[DIGITS.indexOf(c)]).join("")) : s.replace(t, () => `${to === "sup" ? "^" : "_"}(${t})`);
}

/** The place an address's fragment (`#…`) names: encoded twice, sometimes, and without what a browser would look for in the text. */
export function fragment(hash: string): string {
  return decoded(decoded(hash.slice(1))).replace(/:~:.*$/s, "");
}

/**
 * An address as plainly as it can be read, whatever in it is broken: each run of escapes by itself, as
 * UTF-8 or else a byte at a time, until there are none left or it's been encoded more often than anyone does.
 */
export function plainly(address: string): string {
  let out = address;
  for (let n = 0; n < 5 && /%[0-9a-f]{2}/i.test(out); n++) out = unescaped(out);
  return out.replace(/\+/g, " ");
}

/** An address with its escapes read, once; a run of them that isn't UTF-8, each as the byte it is. */
export function unescaped(address: string): string {
  return address.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
    }
  });
}

export function decoded(s: string): string {
  try {
    return printing(decodeURIComponent(s));
  } catch {
    return s;
  }
}
