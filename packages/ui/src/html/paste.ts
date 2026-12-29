import type { Node as Markdown } from "commonmark";
import { asBlock, linesOf, onlyAdds, pageTree, reading, withWord } from "../blocks.js";
import { type Formatted, lineEnd, lineStart } from "../format.js";
import { tableAt } from "../tables.js";
import { CODE, copyVisible, type Shown } from "./clean.js";
import { cleanUrl } from "./links.js";
import { converter, rowsOf } from "./markdown.js";

// Formatted text pasted into the editor, as Markdown. The clipboard's HTML is anyone's: it's parsed in an inert
// document that's never attached, so nothing in it runs or is fetched; that's copied by clean.ts's list of what
// a page can hold; and only Markdown text made from the copy reaches the editor. It must say what the
// clipboard's plain text says, or that goes in alone: HTML can hold words nobody was shown. Only the edit
// chunk imports this.

/** More than this isn't read: it would hold the editor for seconds. Most of what a browser copies is each element's whole style, so a long page is known by its tags. */
export const MAX_HTML = 30_000_000;
export const MAX_TAGS = 120_000;
/** Nor is more text, which is four times the longest real document tried. */
export const MAX_TEXT = 2_000_000;
/** A longer address is no page's, and is left off; nor is there this much of them all, four times the most in a real page. */
const MAX_ADDRESS = 8_000;
const MAX_ADDRESSES = 2_000_000;
/** Nor is more of a table, each of its rows as wide as the widest; nor what's further in than this, by elements, and by lists and quotes. */
export const MAX_CELLS = 50_000;
export const MAX_DEEP = { elements: 80, lines: 20 }; // the deepest real page tried: 34
/**
 * Nor what has this many things side by side for its length, in all: Turndown joins them one by one, each time going through
 * all it has. And where code has a long run of spaces, it goes through the rest of the run from each of them.
 */
const MAX_JOINS = 2_000_000_000;
/** Nor what's this long, each text counted once for each element it's in: each goes over all that's in it. And each element or text is so many letters more: the most of a real page comes to a quarter of this. */
const MAX_WORK = 100_000_000;
const EACH = 40;
/** How much is tried of looks that start or end inside a word, in characters, each a few more; what's past it has none. */
const MAX_TRIED = 200_000;

// What an element's `style` says, by the browser's own reading of it: a comment in one, a value that's none, one that's
// `!important`. It's read on an element of ours that's never attached, as the app's CSP keeps a document it parses from
// applying one: nothing in it is asked for.
type Style = "display" | "position" | "float" | "visibility" | "white-space" | "font-family" | "font-weight" | "font-style" | "text-decoration" | "list-style-type";
const STYLES: Style[] = ["display", "position", "float", "visibility", "white-space", "font-family", "font-weight", "font-style", "text-decoration", "list-style-type"];
/** Whether a style may say any of those: one can be written with a backslash. */
const SAYS = new RegExp(`${STYLES.join("|")}|font|list-style|\\\\`, "i");
const styles = new WeakMap<Element, Map<Style, string>>();
let reader: HTMLElement | null = null;
function styleOf(el: Element, name: Style): string {
  let own = styles.get(el);
  if (!own) {
    styles.set(el, (own = new Map()));
    const text = el.getAttribute("style");
    if (text && SAYS.test(text)) {
      const { style } = (reader ??= document.createElement("div"));
      style.cssText = text;
      for (const name of STYLES) {
        const is = style.getPropertyValue(name);
        if (is) own.set(name, is.toLowerCase());
      }
    }
  }
  return own.get(name) ?? "";
}
const bold = (weight: string) => /^bold/.test(weight) || Number.parseInt(weight, 10) >= 600;
/** Whether `el` takes no room at all: a style of its own goes before what `hidden` says, but where it's only folded away (Wikipedia's rows). */
const isGone = (el: Element) => el.getAttribute("hidden")?.toLowerCase() === "until-found" || (styleOf(el, "display") ? styleOf(el, "display") === "none" : el.hasAttribute("hidden"));
/** Whether all that shows of `el` is the room it takes. */
const isGap = (el: Element) => !isGone(el) && /^(?:hidden|collapse)$/.test(styleOf(el, "visibility"));
const SHOWN: Shown = { element: (el) => !isGone(el) && !isGap(el), text: () => true };
const BLOCKISH = /^(?:block|flow-root|flex|grid|table|list-item|-webkit-box)/;
const INLINE = new Set(["button", "a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "del", "dfn", "em", "font", "i", "big", "img", "ins", "kbd", "label", "mark", "q", "s", "samp", "small", "span", "strike", "strong", "sub", "sup", "time", "tt", "u", "var"]);
const LIST = new Set(["ul", "ol"]);
/** Elements that are only a part of a line, or of the page: by themselves they say nothing. */
const PLAIN = new Set(["span", "div", "p", "section", "article", "main", "aside", "nav", "header", "footer", "figure", "figcaption", "address", "form", "fieldset", "center", "details", "summary", "legend", "dt", "dd", "dfn", "data", "bdi", "bdo", "button", "u", "font", "ins", "big"]);

/** Elements nothing closes, and those whose contents are only text. */
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW = new Set(["style", "script", "title", "textarea", "xmp", "iframe", "noembed", "noframes", "plaintext"]);
const SPACE = /[\t\n\f\r ]/;
/** More attributes than any tag has: each asked for goes through them all. The most a real one had was 29. */
const MAX_ATTRIBUTES = 200;
/** Where the tag whose name ends at `at` ends, read as a browser reads its attributes; -1 where it doesn't, or has too many. */
function tagEnd(html: string, at: number): number {
  const past = (what: (c: string) => boolean) => {
    while (at < html.length && what(html[at]!)) at++;
  };
  for (let n = 0; at < html.length && n <= MAX_ATTRIBUTES; n++) {
    past((c) => c === "/" || SPACE.test(c));
    if (html[at] === ">") return at + 1;
    at++; // a name's first letter may be anything
    past((c) => !/[\t\n\f\r />=]/.test(c));
    past((c) => SPACE.test(c));
    if (html[at] !== "=") continue;
    at++;
    past((c) => SPACE.test(c));
    if (html[at] === '"' || html[at] === "'") {
      at = html.indexOf(html[at]!, at + 1) + 1;
      if (!at) return -1;
    } else past((c) => c !== ">" && !SPACE.test(c));
  }
  return -1;
}
/**
 * Whether HTML has more tags than are read, or leaves more open at once than anything here is deep: what a browser copies
 * closes each in its turn, and its parser is seconds over thousands that aren't, or that are in one `<option>`. Asked
 * of the text, before it's parsed, so it's read as a parser reads it: a tag in an attribute or a comment is none.
 */
export function tooManyTags(html: string): boolean {
  const open: string[] = [];
  let [tags, inOption, at] = [0, 0, 0];
  while ((at = html.indexOf("<", at)) >= 0) {
    if (++tags > MAX_TAGS || open.length > MAX_DEEP.elements + 10 || inOption > 1000) return true;
    inOption = open.includes("option") ? inOption + 1 : 0;
    if (/^<(?:[!?]|\/[^a-z])/i.test(html.slice(at, at + 3))) {
      // A comment, or what's taken for one.
      if (html.startsWith("<![CDATA[", at)) return true;
      const end = html.startsWith("<!--", at) ? /--!?>/g : />/g;
      end.lastIndex = at + 2;
      if (!end.exec(html)) return false; // the rest is in it
      at = end.lastIndex;
      continue;
    }
    const name = /<\/?[a-z][^\t\n\f\r />]*/iy;
    name.lastIndex = at;
    const tag = name.exec(html)?.[0].slice(1).toLowerCase();
    if (!tag) {
      at++;
      continue;
    }
    at = tagEnd(html, name.lastIndex);
    if (at < 0) return true;
    if (open.length && `/${open.at(-1)}` === tag) open.pop();
    if (tag.startsWith("/") || VOID.has(tag)) continue;
    open.push(tag);
    if (!RAW.has(tag)) continue;
    // To its own end. Anything in it but a comment is only text, or, in a drawing, isn't: no copy has more.
    const ends = new RegExp(`</${tag}(?=[\\t\\n\\f\\r />])`, "gi");
    ends.lastIndex = at;
    const end = ends.exec(html);
    const text = html.slice(at, end?.index);
    if (!end || /<(?:[a-z/?]|!(?!--))/i.test(text) || text.lastIndexOf("<!--") > text.lastIndexOf("-->")) return true;
    at = end.index;
  }
  return false;
}

/** What's in `el`, out of it. (Not handed over one by one: a browser takes only so many at once.) */
function contentsOf(el: Element): DocumentFragment {
  const all = el.ownerDocument.createDocumentFragment();
  while (el.firstChild) all.append(el.firstChild);
  return all;
}
/** `el` as a `name`, with its contents, and what's read of it later. */
function renamed(el: Element, name: string): Element {
  const to = el.ownerDocument.createElement(name);
  for (const name of ["hidden", "class", "data-lang", "data-language", "data-indent"]) if (el.hasAttribute(name)) to.setAttribute(name, el.getAttribute(name)!);
  styles.set(to, styles.get(el) ?? new Map());
  if (indented.has(el)) indented.add(to);
  to.append(contentsOf(el));
  el.replaceWith(to);
  return to;
}

/** The `white-space` `el` has, its own or one it's in: nothing, where none says. */
function spacing(el: Element | null): string {
  for (; el; el = el.parentElement) {
    const own = el.localName === "pre" ? "pre" : styleOf(el, "white-space");
    if (own) return own;
  }
  return "";
}
/** Whether a line's end shows as one. */
const showsLines = (el: Element | null) => /^(?:pre|break)/.test(spacing(el));
/** `el`'s text, with a line's end only where it shows as one. */
function asShown(el: Element): string {
  if (!el.textContent!.includes("\n")) return el.textContent!;
  let text = "";
  const texts = el.ownerDocument.createTreeWalker(el, 4 /* text */);
  for (let t = texts.nextNode() as Text | null; t; t = texts.nextNode() as Text | null) text += t.data.includes("\n") && !showsLines(t.parentElement) ? t.data.replace(/\n/g, " ") : t.data;
  return text;
}
/** What makes a page of what's in a box, and not a listing. */
const STRUCTURE = "h1, h2, h3, h4, h5, h6, ul, ol, dl, table, blockquote, pre, hr, a[href], code";
/** What has a line in it that starts with an indent. */
let indented = new WeakSet<Element>();
/** Finds each of those, however a line is cut into looks: all is gone through once, and whatever a line starts in is marked. */
function findIndents(body: Element): void {
  indented = new WeakSet();
  let line: Text[] = []; // as many texts as are in a line, or in more, by a line's end in one
  const end = () => {
    let [starts, space] = [null as Text | null, ""]; // null once the line has a word
    const start = (t: Text) => ([starts, space] = [t, ""]);
    for (const [k, t] of line.entries()) {
      if (k === 0) start(t);
      for (const [i, part] of t.data.split("\n").entries()) {
        if (i > 0) start(t);
        if (!starts) continue;
        const word = part.trimStart();
        space += part.slice(0, part.length - word.length);
        if (!word) continue;
        if (space.length > 1 || space === "\t") for (let el = starts.parentElement; el && !indented.has(el); el = el.parentElement) indented.add(el);
        starts = null;
      }
    }
    line = [];
  };
  const walk = (box: Element) => {
    for (const n of box.childNodes) {
      if (n.nodeType === 3) line.push(n as Text);
      if (n.nodeType !== 1) continue;
      const apart = isApart(n as Element); // a break is too
      if (apart) end();
      walk(n as Element);
      if (apart) end();
    }
  };
  walk(body);
  end();
}
/** Whether any of `what` in `el` shows. */
const hasSeen = (el: Element, what: string) => [...el.querySelectorAll(what)].some((x) => !isGap(x));
/** Whether `el` is a box of code by how it looks: by its font, or, whatever that is, by never wrapping, with indents, which Markdown would lose, and nothing that makes a page. */
const looksLikeCode = (el: Element) =>
  (/mono|courier|consolas|menlo/.test(styleOf(el, "font-family")) && (el.localName === "pre" || /^pre(?!-line)/.test(styleOf(el, "white-space")))) ||
  (styleOf(el, "white-space") === "pre" && PLAIN.has(el.localName) && indented.has(el) && !hasSeen(el, STRUCTURE));
/** Whether `el`, which is all there is, is a code editor's: by that, or with nothing in it but lines and their colours, or, where its lines wrap, by its indents too. */
const isEditors = (el: Element) =>
  looksLikeCode(el) || (styleOf(el, "white-space") === "pre" && !hasSeen(el, FORMATTED)) || (/^(?:pre-wrap|break-spaces)$/.test(styleOf(el, "white-space")) && indented.has(el) && !hasSeen(el, STRUCTURE));

/** Code on more than a line is a block of it, whatever it's written as. */
function inLines(el: Element): void {
  if ((el.localName !== "code" && !(looksLikeCode(el) && isApart(el))) || el.closest("pre") || el.parentElement!.closest("code")) return;
  const text = asShown(el);
  if (el.querySelector("br") || [...el.querySelectorAll("*")].some(isApart) || text.trim().includes("\n")) return void renamed(el, "pre");
  // A line's end that it starts or ends with is beside it.
  if (text.slice(0, text.length - text.trimStart().length).includes("\n")) el.before(el.ownerDocument.createElement("br"));
  if (text.slice(text.trimEnd().length).includes("\n")) el.after(el.ownerDocument.createElement("br"));
}

/** Whether `el` floats, or is placed by itself, out of the lines round it. */
const isPlaced = (el: Element) => /^(?:absolute|fixed)/.test(styleOf(el, "position")) || /^(?:left|right|inline)/.test(styleOf(el, "float"));
/** Whether `el` stood apart from what's around it, by the style a browser copies with it: its plain text goes by the same, and what floats or is placed by itself parts nothing. */
function isApart(el: Element): boolean {
  if (el.localName === "br") return true;
  if (!el.namespaceURI?.endsWith("xhtml")) return false; // a drawing, or a part of one
  if (isPlaced(el)) return false;
  const display = styleOf(el, "display");
  return display ? BLOCKISH.test(display) : !INLINE.has(el.localName) && !el.localName.includes("-");
}

/** Goes once through `root`'s lines, told where each has words and where it ends, of each element that's `inLine`, before and after what's in it, and of each break. */
function lines(root: Element, inLine: (el: Element) => boolean, on: { words(): void; end(): void; before?(el: Element): void; after?(el: Element): void; br?(br: Element): void }): void {
  for (const n of [...root.childNodes]) {
    if (n.nodeType === 3 && (n as Text).data.trim()) on.words();
    if (n.nodeType !== 1) continue;
    const el = n as Element;
    if (el.localName === "br") on.br ? on.br(el) : on.end();
    else if (inLine(el)) {
      on.before?.(el);
      lines(el, inLine, on);
      on.after?.(el);
    } else {
      on.end();
      lines(el, inLine, on);
      on.end();
    }
  }
}

/** A part of a line that stood apart gets a line of its own; in a heading, which is one line, the space that makes. */
function onItsLine(el: Element): void {
  if (!INLINE.has(el.localName) || !isApart(el)) return;
  if (el.closest("h1, h2, h3, h4, h5, h6")) return void (el.before(" "), el.after(" "));
  const line = el.ownerDocument.createElement("div");
  el.replaceWith(line);
  line.append(el);
}
/** What says nothing by itself, as a part of a line or as a block, by how it stood on the page: no document lays this one out. */
function laidOut(body: Element): void {
  for (const list of [...body.querySelectorAll("ul, ol")]) {
    const items = [...list.children];
    if (!items.length || !items.every((li) => li.localName === "li" && !isApart(li))) continue;
    for (const li of items) renamed(li, "span");
    renamed(list, "div");
  }
  for (const el of [...body.querySelectorAll("*")]) {
    const [tag, apart] = [el.localName, isApart(el)];
    if (tag.includes("-") || PLAIN.has(tag)) tag !== (apart ? "div" : "span") && !(apart && tag === "p") && renamed(el, apart ? "div" : "span");
    else if (!el.closest("pre")) onItsLine(el);
  }
  // A heading in a line with something else is a part of that line.
  let words = false;
  let alone: Element[] = []; // so far, in this line
  const parts = new Set<Element>();
  const isHeading = (el: Element) => /^h[1-6]$/.test(el.localName);
  lines(body, (el) => INLINE.has(el.localName) || (isHeading(el) && !isApart(el)), {
    words() {
      words = true;
      for (const h of alone) parts.add(h);
      alone = [];
    },
    end: () => void ([words, alone] = [false, []]),
    before: (el) => void (words && isHeading(el) && parts.add(el)),
    after: (el) => void (isHeading(el) && alone.push(el)),
  });
  for (const h of parts) renamed(h, "span");
}

/** A number as HTML reads one from an attribute, or `or`. */
const whole = (text: string | null, or: number) => Number(/^[\t\n\f\r ]*([+-]?\d+)/.exec(text ?? "")?.[1] ?? or);
/** Gives each item of a numbered list the number the page showed, as its id, which the copy keeps. */
function numbered(body: Element): void {
  // Never the clipboard's own, which the Markdown would have in it.
  for (const li of body.querySelectorAll("li")) li.removeAttribute("id");
  // One further in than its list is counted as any other. (One with words has no number in the Markdown, so stays plain.)
  const itemsOf = new Map<Element, Element[]>();
  for (const li of body.querySelectorAll("li")) {
    const list = li.parentElement!.closest("ul, ol");
    if (list?.localName === "ol") itemsOf.has(list) ? itemsOf.get(list)!.push(li) : itemsOf.set(list, [li]);
  }
  for (const ol of body.querySelectorAll("ol")) {
    // One laid out as something else has no number, and isn't counted. But where none has, or the list's style takes them all
    // away, the page often draws its own, which no copy says: so they're numbered as the HTML has them.
    const all = itemsOf.get(ol) ?? [];
    const laid = all.filter((c) => /^(?:|list-item|revert)$/.test(styleOf(c, "display")));
    const items = laid.length && styleOf(ol, "list-style-type") !== "none" ? laid : all;
    const step = ol.hasAttribute("reversed") ? -1 : 1;
    let n = whole(ol.getAttribute("start"), step < 0 ? items.length : 1);
    for (const li of items) {
      n = whole(li.getAttribute("value"), n);
      li.id = `${n}`;
      n += step;
    }
  }
}
/** The steps a Markdown's lists show, in order: each one's number, its list, and the line it starts on. */
function stepsShown(tree: Markdown): { n: number; list: Markdown; line: number }[] {
  const [next, out] = [new Map<Markdown, number>(), [] as { n: number; list: Markdown; line: number }[]];
  const walker = tree.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const list = e.entering && e.node.type === "item" ? e.node.parent! : null;
    if (list?.listType?.toLowerCase() !== "ordered") continue;
    const n = next.get(list) ?? list.listStart ?? 1;
    next.set(list, n + 1);
    out.push({ n, list, line: linesOf(e.node)![0] });
  }
  return out;
}

/** What says how a text looks by its style, as Google Docs writes everything, said by its element instead. */
function named(body: Element): void {
  for (const el of [...body.querySelectorAll("*")].filter((el) => styles.get(el)?.size)) {
    const tag = el.localName;
    const [weight, slant, line] = [styleOf(el, "font-weight"), styleOf(el, "font-style"), styleOf(el, "text-decoration")];
    // Google Docs puts all it copies in a <b> that isn't bold; and a strike that doesn't show would say the opposite.
    if (/^(?:b|strong)$/.test(tag) ? weight && !bold(weight) : /^(?:i|em)$/.test(tag) ? slant === "normal" : /^(?:s|del|strike)$/.test(tag) && line && !line.includes("line-through")) renamed(el, "span");
    if (tag !== "span") continue;
    const looks = [
      ...(bold(weight) && !el.closest("b, strong, h1, h2, h3, h4, h5, h6, th") ? ["strong"] : []),
      ...(/^(?:italic|oblique)/.test(slant) && !el.closest("i, em") ? ["em"] : []),
      ...(line.includes("line-through") && !el.closest("s, del, strike") ? ["del"] : []),
    ];
    for (const look of looks) {
      const wrap = el.ownerDocument.createElement(look);
      wrap.append(contentsOf(el));
      el.append(wrap);
    }
  }
}

/** Lists nested as HTML has it: Google Docs puts one straight in another, and Slack one after another, by how far in each is. */
function nested(body: Element): void {
  for (const parent of new Set([...body.querySelectorAll("ul[data-indent], ol[data-indent]")].map((list) => list.parentElement!))) {
    let before: Element | null = null;
    const emptied: Element[] = []; // taken out together: one at a time makes Chrome's next `append` slow
    for (let list = parent.firstElementChild, next: Element | null; list; list = next) {
      next = list.nextElementSibling;
      const [own, its] = [list, before].map((l) => Number(/^\d\d?$/.exec(l?.getAttribute("data-indent") ?? "0")?.[0] ?? NaN)) as [number, number];
      const follows = before !== null && LIST.has(before.localName) && LIST.has(list.localName) && list.hasAttribute("data-indent") && own < MAX_DEEP.lines;
      let into: Element | null | undefined = null;
      if (follows && own > its) {
        into = before;
        for (let inner; (inner = into!.lastElementChild?.lastElementChild) && LIST.has(inner.localName) && Number(inner.getAttribute("data-indent")) < own; ) into = inner;
        into = into!.lastElementChild;
        if (into?.localName !== "li") into = null;
        into?.append(list);
      } else if (follows && own === its && before!.localName === list.localName) {
        into = before;
        into!.append(contentsOf(list));
        emptied.push(list);
      }
      if (!into) before = list;
    }
    for (const list of emptied) list.remove();
  }
  for (const list of [...body.querySelectorAll("ul, ol")]) {
    let li: Element | null = null;
    for (let el = list.firstElementChild, next: Element | null; el; el = next) {
      next = el.nextElementSibling;
      if (!LIST.has(el.localName)) li = el;
      else if (li?.localName === "li") li.append(el);
      else {
        // Under no item, it's the list itself.
        next = el.firstElementChild ?? next;
        el.replaceWith(contentsOf(el));
      }
    }
  }
}

/** An address's origin, with this computer's names for itself as one; null where it isn't an address written whole, for the web or mail. */
function originOf(href: string): string | null {
  const url = /^(?:https?:\/\/|mailto:)/i.test(href) ? cleanUrl(href) : null;
  return url && new URL(url).origin.replace(/\/\/(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?=:|$)/, "//localhost");
}

/** Whether `el` is where it would be by what's before it, for all its own style says. */
function isInPlace(el: Element): boolean {
  const { style } = (reader ??= document.createElement("div"));
  if (!el.hasAttribute("style")) return true;
  style.cssText = el.getAttribute("style")!;
  const says = (name: string) => style.getPropertyValue(name);
  const offset = says("position") === "relative" && ["left", "right", "top", "bottom", "inset-inline-start", "inset-inline-end"].some((name) => !/^(?:0(?:px)?|auto)?$/.test(says(name)));
  return !offset && /^(?:static|relative|sticky)?$/.test(says("position")) && ["float", "transform", "translate", "rotate", "scale", "offset-path", "writing-mode"].every((name) => /^(?:none|horizontal-tb)?$/.test(says(name)));
}
/** Where from side to side `el` stays as the rest goes by, if it does: "" for none, or, `first` in its row, for the edge it's at anyway. */
function heldAt(el: Element, first = false): string {
  const { style } = (reader ??= document.createElement("div"));
  style.cssText = el.getAttribute("style") ?? "";
  if (style.getPropertyValue("position") !== "sticky") return "";
  const at = ["left", "inset-inline-start", "right", "inset-inline-end"].map((name) => style.getPropertyValue(name).replace("auto", "")).join();
  return (first ? /^(?:0(?:px)?)?,(?:0(?:px)?)?,,$/ : /^,*$/).test(at) ? "" : at;
}
/** What each part of a table is drawn as: a head first, a foot last. */
const DRAWN: Record<string, string> = { thead: "table-header-group", tbody: "table-row-group", tfoot: "table-footer-group", tr: "table-row", td: "table-cell", th: "table-cell" };
/**
 * Whether each value of a table is under its own heading: the browser lays it out as one table, each part as what it is and in its
 * place. Laid out another way, by flex or in a grid, its columns are what its styles make them, and no copy says which was above what.
 */
function isInColumns(table: Element): boolean {
  const shown = (els: Iterable<Element>, name: RegExp) => [...els].filter((el) => name.test(el.localName) && !isGone(el));
  const groups = shown(table.children, /^t(?:head|body|foot)$/);
  const rows = [table, ...groups].flatMap((part) => shown(part.children, /^tr$/));
  if (rows.length < 2) return true; // nothing is under anything
  const cells = rows.map((tr) => shown(tr.children, /^t[dh]$/));
  const parts = [...groups, ...rows, ...cells.flat()];
  // A column that stays as the rest goes by has all its cells do so, its heading too.
  const headings = cells[0]!.map((cell, i) => heldAt(cell, i === 0));
  if (!cells.every((row) => row.every((cell, i) => heldAt(cell, i === 0) === (headings[i] ?? ""))) || [...groups, ...rows].some((el) => heldAt(el))) return false;
  return /^(?:|(?:inline-)?(?:table|block)|flow-root)$/.test(styleOf(table, "display")) && parts.every((el) => ["", DRAWN[el.localName]].includes(styleOf(el, "display")) && isInPlace(el));
}

/** Takes out what no one sees and nothing is made of: before a list, thousands of comments would each be gone past; a word may break at a `<wbr>`, but isn't two; and Chrome goes through every style there is each time one moves. */
function cleared(body: Element): void {
  const comments = body.ownerDocument.createTreeWalker(body, 128 /* comment */);
  for (let c = comments.nextNode(), next; c; c = next) {
    next = comments.nextNode();
    (c as Comment).remove();
  }
  for (const el of body.querySelectorAll("*")) {
    // What's hidden keeps the room it takes: a cell its column, and an item its number.
    if (isGone(el) || /^(?:wbr|style|script|link|meta|template|title|desc|metadata|datalist|noscript)$/.test(el.localName)) el.remove();
    else if (isGap(el) && !/^t[rdh]$/.test(el.localName)) el.replaceChildren();
  }
}
/** The clipboard's document readied for the copy. `app`: this app's own origin. */
function ready(body: Element, app: string): boolean {
  for (const el of [...body.querySelectorAll("*")]) {
    el.removeAttribute("data-gap"); // ours
    // A cell that's only a gap keeps its column, and a row what it merges into those below it (`unmerged`).
    const gap = isGap(el);
    if (gap && /^t[rdh]$/.test(el.localName)) {
      for (const cell of el.localName === "tr" ? el.children : [el]) {
        cell.replaceChildren();
        styleOf(cell, "visibility");
        styles.get(cell)!.delete("visibility");
      }
      if (el.localName === "tr") el.setAttribute("data-gap", "");
      styles.get(el)!.delete("visibility");
    }
    // Read again for each code block in it (clean.ts); and our own names are given below, never by the clipboard.
    const names = el.getAttribute("class");
    if (names !== null) el.setAttribute("class", names.startsWith("dw-") ? "" : names.slice(0, 200));
  }
  joined(body, true); // or each is gone past, like a comment
  for (const el of body.querySelectorAll([...CODE].join())) renamed(el, "code");
  const said = (text: string | null) => Object.assign(body.ownerDocument.createElement("span"), { className: ALT, textContent: text ?? "" });
  // What no page of Markdown holds, but whose words some plain text has (`matched`): a drawing's labels, each by itself; a
  // menu's choices; and an image's alt text, or where it has none its title, as a browser copies it.
  const inOther = (el: Element, name: string) => el.parentElement?.closest(name) != null;
  for (const el of [...body.querySelectorAll("svg, select, img")]) {
    if (!SHOWN.element(el) || inOther(el, "svg, select")) continue;
    if (el.localName === "img") el.replaceWith(" ", said(el.getAttribute("alt") ?? el.getAttribute("title")), " ");
    for (const part of el.querySelectorAll("text, foreignObject, option")) {
      const line = body.ownerDocument.createElement("div");
      line.append(said(part.textContent));
      el.before(line);
    }
  }
  // What's folded away in a closed section isn't shown.
  for (const closed of body.querySelectorAll("details:not([open])")) closed.replaceChildren(...closed.querySelectorAll(":scope > summary"));
  laidOut(body);
  for (const el of [...body.querySelectorAll("*")]) inLines(el);
  for (const pre of body.querySelectorAll("pre")) {
    if (inOther(pre, "pre")) continue;
    // What stands by the code in its box (its language, a button, a picture) isn't the code.
    const code = pre.querySelector(":scope > code");
    let last: Element | null = null; // the code, once it's been passed, or what's been put after it
    const out: Element[] = [];
    for (const el of code ? [...pre.children] : []) {
      if (el === code) last = pre;
      else if (el.localName !== "code" && (isApart(el) || isPlaced(el))) {
        last ? last.after((last = el)) : pre.before(el);
        out.push(el);
      }
    }
    for (const el of out) {
      // Lines show in it as they did in there.
      if (!styleOf(el, "white-space")) styles.get(el)!.set("white-space", styleOf(pre, "white-space") || "pre");
      for (const part of [el, ...el.querySelectorAll("*")]) onItsLine(part), inLines(part);
    }
    // What stands apart in it is a line of its own.
    const ends = (n: ChildNode | null) => n === null || /\n$/.test(n.textContent ?? "") || (n as Element).localName === "br" || (n as Element).lastElementChild?.localName === "br";
    for (const el of pre.querySelectorAll("*")) {
      if (!isApart(el) || el.localName === "br") continue;
      if (!ends(el.previousSibling)) el.before("\n");
      if (el.nextSibling && !ends(el) && !/^\r?\n/.test(el.nextSibling.textContent ?? "")) el.after("\n");
    }
  }
  // Outside code, a line's end shows as one only where the style says so.
  const texts = body.ownerDocument.createTreeWalker(body, 4 /* text */);
  let more = 0;
  for (let t = texts.nextNode() as Text | null, next: Text | null; t; t = next) {
    next = texts.nextNode() as Text | null;
    if (!t.data.includes("\n")) continue;
    if (!showsLines(t.parentElement) || t.parentElement!.closest("pre, code")) continue;
    // Each is an element more, as if it had come as a tag.
    if ((more += t.data.split("\n").length - 1) > MAX_TAGS) return false;
    // A line between two is a paragraph's end.
    const parts = body.ownerDocument.createDocumentFragment(); // more than can be handed over one by one
    for (const [i, part] of t.data.split(/(\n(?:[ \t\r]*\n)*)/).entries()) parts.append(i % 2 ? body.ownerDocument.createElement(part.lastIndexOf("\n") > 0 ? "div" : "br") : part);
    t.replaceWith(parts);
  }
  named(body);
  numbered(body); // as they came
  nested(body);
  for (const a of body.querySelectorAll("a[href]")) {
    // Only an address written whole: a relative one would be read from this app's. And none into this app, whose address
    // may be this computer's alone; `[[` links to a page. One written out as the text stays, and links as it does typed.
    const href = a.getAttribute("href")!.trim();
    const origin = href.length > MAX_ADDRESS || /^mailto:.*[\s"<>]/is.test(href) ? null : originOf(href);
    if (origin === null || origin === originOf(app)) a.removeAttribute("href");
  }
  for (const li of body.querySelectorAll("li")) {
    const box = li.matches("[role=checkbox]") ? li : li.querySelector(":scope > input[type=checkbox], :scope > p:first-child > input[type=checkbox], :scope > label:first-child > input[type=checkbox]");
    if (box) li.setAttribute("class", box.getAttribute("aria-checked") === "true" || box.hasAttribute("checked") ? "dw-done" : "dw-to-do");
    else li.removeAttribute("class");
    // A paragraph of its own only where the item has more than one.
    const [first, ...rest] = li.children;
    if (first?.localName === "p" && rest.every((el) => LIST.has(el.localName))) first.replaceWith(contentsOf(first));
  }
  return true;
}

/** The letter next to `el` in its line, through the inline elements round it and beside it: none at the line's end. */
function nextTo(el: Element, on: "nextSibling" | "previousSibling"): string {
  let n: Node = el;
  while (!n[on]) {
    if (!n.parentElement || !INLINE.has(n.parentElement.localName)) return "";
    n = n.parentElement;
  }
  n = n[on]!;
  while (n.nodeType === 1 && INLINE.has((n as Element).localName) && n.firstChild) n = on === "nextSibling" ? n.firstChild : n.lastChild!;
  return n.nodeType === 3 ? ((on === "nextSibling" ? /^\S/ : /\S$/).exec((n as Text).data)?.[0] ?? "") : "";
}

/** Each run of texts side by side as one, and any run of spaces as one, of whatever kind, but in code or `asIs`. (`normalize()` copies all it has so far for each.) */
function joined(root: Element, asIs = false): void {
  for (const el of [root, ...root.querySelectorAll("*")]) {
    for (let n = el.firstChild, next: ChildNode | null; n; n = next) {
      next = n.nextSibling;
      if (n.nodeType !== 3) continue;
      const parts = [(n as Text).data];
      for (; next?.nodeType === 3; next = n.nextSibling) {
        parts.push((next as Text).data);
        next.remove();
      }
      const text = parts.join("");
      (n as Text).data = asIs || el.localName === "pre" || el.localName === "code" ? text : text.replace(/\s+/g, " ");
    }
  }
}

/**
 * The space code starts or ends with, `own` in the HTML, where the plain text has `space` there: all of it, or none where
 * the page didn't show it. Null where they can't both be right. `last`: there's nothing past it on the line.
 */
function edge(own: string, space: string, last: boolean, on: "startsWith" | "endsWith"): string | null {
  if (!own || !space) return "";
  if (last ? space === own : space[on](own)) return own;
  return !last && space.length === 1 ? space : null;
}

/** Makes one of each run of the same element that touch. Those emptied are taken out together: one at a time makes Chrome's next `append` slow. */
function asOne(root: Element, which: string): void {
  const emptied = new Set<Element>();
  for (const el of root.querySelectorAll(which)) {
    if (emptied.has(el)) continue;
    for (let next = el.nextSibling; (next as Element | null)?.localName === el.localName; next = next!.nextSibling) {
      el.append(contentsOf(next as Element));
      emptied.add(next as Element);
    }
  }
  for (const el of emptied) el.remove();
}

/** The copy as Markdown has it: no more space than it shows, and runs of one look that touch as one (`**a****b**` isn't bold). */
function tidied(root: Element, onLine: Map<Element, Said>): void {
  for (const el of [...root.querySelectorAll("span")]) el.replaceWith(contentsOf(el));
  // One in a line with no words says nothing: a link round a break, say.
  for (const el of [...root.querySelectorAll("*")]) if (INLINE.has(el.localName) && !el.textContent?.trim()) el.replaceWith(contentsOf(el));
  // A break that a link or a look starts or ends with is outside it.
  for (const br of root.querySelectorAll("br")) {
    const out = (on: "nextSibling" | "previousSibling") => {
      let el: Element = br;
      while (!el[on] && el.parentElement && INLINE.has(el.parentElement.localName)) el = el.parentElement;
      return el;
    };
    const [end, start] = [out("nextSibling"), out("previousSibling")];
    if (end !== br) end.after(br);
    else if (start !== br) start.before(br);
  }
  // A break with no words on one side is the space between two blocks, and two together are one.
  let [words, last] = [false, null as Element | null];
  lines(root, (el) => INLINE.has(el.localName), {
    words: () => void ([words, last] = [true, null]),
    end() {
      last?.remove();
      [words, last] = [false, null];
    },
    br: (br) => (words && !last ? void (last = br) : br.remove()),
  });
  last?.remove();
  // An item with nothing but a list is that list.
  for (const li of [...root.querySelectorAll("li")]) if (li.children.length === 1 && LIST.has(li.children[0]!.localName) && ![...li.childNodes].some((n) => n.nodeType === 3 && (n as Text).data.trim())) li.replaceWith(contentsOf(li.children[0]!));
  // A table's cell is one line, whatever is in it, and so are its caption, a heading, and code in a line.
  for (const el of [...root.querySelectorAll(`:is(${ONE_LINE}, code) *`)]) if (!INLINE.has(el.localName)) el.replaceWith(" ", contentsOf(el), " ");
  // A language is a word, or two. More of one is something nobody saw.
  for (const pre of root.querySelectorAll("pre[data-lang]")) if (!/^[\w+#.]{1,16}(?:-[\w+#.]{1,10})?$/.test(pre.getAttribute("data-lang")!)) pre.removeAttribute("data-lang");
  // Code in a line is its text, whatever is in it; a link that's all of it goes round it.
  const used = new Map<number, number>(); // how far along each line, by how far down it is
  for (const code of root.querySelectorAll("code")) {
    const link = code.childNodes.length === 1 && code.firstElementChild?.localName === "a" ? code.firstElementChild : null;
    if (!root.contains(code)) continue; // in code that's been gone over
    // Exactly as the plain text has it there: its spaces, and whatever nobody can see. (Where that's on two lines, not
    // all of it is on the first, which the last check finds.)
    const [text, on] = [code.textContent!, onLine.get(code)];
    if (!on) {
      code.textContent = "";
      continue;
    }
    // The space it starts or ends with is the plain text's too, which one piece of code has at most.
    const [start, end] = [text.slice(0, text.length - text.trimStart().length), text.slice(text.trimEnd().length)];
    const [before, after] = [on.line.slice(used.get(on.down) ?? 0, on.from), on.line.slice(on.to)];
    const [gap, next] = [before.slice(before.trimEnd().length), after.slice(0, after.length - after.trimStart().length)];
    let lead = edge(start, gap, on.from <= on.first, "endsWith");
    let trail = edge(end, next, on.to >= on.last, "startsWith");
    // One space between it and something else is what's between them, whichever the HTML has it in.
    if (lead === " " && on.after) {
      code.before(" ");
      lead = "";
    }
    if (trail === " " && on.before !== undefined) {
      code.after(" ");
      trail = "";
    }
    used.set(on.down, on.to + (trail?.length ?? 0));
    // More spaces beside it than one, in no code, would be lost, and may be some of what it says.
    const lost = (space: string) => !/^[ \u00a0]?$/.test(space);
    // Turndown would write its spaces once more, outside a look or a link it's in.
    const twice = (lead || trail) && (link || code.closest(`${LOOKS}, a[href]`));
    const whole = lead !== null && trail !== null && !twice && !(on.after && lost(gap.slice(0, gap.length - lead.length))) && !(on.before && lost(next.slice(trail.length)));
    code.textContent = whole ? lead + on.line.slice(on.from, on.to) + trail : "";
    if (link) {
      code.replaceWith(link);
      link.replaceChildren(code);
    }
  }
  // Nor is there a link or a look for more than a line: round whole blocks, it's left off them.
  for (const el of [...root.querySelectorAll("a, strong, b, em, i, del, s, strike, code")]) if ([...el.querySelectorAll("*")].some((x) => !INLINE.has(x.localName) && x.localName !== "br")) el.replaceWith(contentsOf(el));
  asOne(root, "strong, b, em, i, del, s, strike, code");
  joined(root);
}

/** Whether Turndown would be seconds about it: see MAX_JOINS and MAX_WORK. */
function takesTooLong(root: Element): boolean {
  let [joins, work] = [0, 0];
  /** About how long `el` is as Markdown. */
  const walk = (el: Element): number => {
    let length = 10 + (el.getAttribute("href")?.length ?? 0);
    for (const n of el.childNodes) length += n.nodeType === 1 ? walk(n as Element) : (n as Text).length;
    joins += el.childNodes.length > 200 ? el.childNodes.length * length : 0;
    work += length;
    return length;
  };
  walk(root);
  for (const code of root.querySelectorAll("pre, code")) for (const [run] of code.textContent!.matchAll(/\s+/g)) joins += run.length ** 2;
  return joins > MAX_JOINS || work > MAX_WORK;
}

const LOOKS = "strong, b, em, i, del, s, strike";
/** A look that starts or ends inside a word stays only where its marks would be read as marks: beside a letter, `**(x)**` isn't bold, nor `_x_` italic. */
function drawable(root: Element): void {
  let left = MAX_TRIED;
  for (const el of root.querySelectorAll(LOOKS)) {
    const [before, after] = [nextTo(el, "previousSibling"), nextTo(el, "nextSibling")];
    if (!before && !after) continue;
    if (left > 0) left -= 50 + el.innerHTML.length;
    const alone = root.ownerDocument.createElement("div");
    if (left > 0) alone.append(before, el.cloneNode(true), after);
    if (left <= 0 || wordsOf(alone).map((w) => w.word).join(" ") !== wordsShown(pageTree(service.turndown(alone))).join(" ")) el.replaceWith(contentsOf(el));
  }
}

const service = converter();
service.options.preformattedCode = true; // its spaces are as `tidied` leaves them
const escapeText = service.escape.bind(service);
// An address as text stays one, which links; an underscore inside a word is only that; and a mark that would start a
// list or a heading does so with nothing after it too.
const inWord = /(?<=[\p{L}\p{N}])\\_(?=[\p{L}\p{N}])/gu;
service.escape = (s) =>
  s
    .split(/(https?:\/\/[^\s<>]+)/i)
    // One in angle brackets has its own inside those, or it would take the second in.
    .map((part, i, all) => (i % 2 ? (all[i - 1]!.endsWith("<") ? `<${part}>` : part) : escapeText(part).replace(inWord, "_").replace(/<$/, i + 1 < all.length ? "\\<" : "<")))
    .join("")
    .replace(/^(\d{1,9})([.)])$/, "$1\\$2")
    .replace(/^(\+|#{1,6})$/, "\\$1");
// Turndown's own goes through all of a long one again at each letter, where it starts with a space. (Nor is any blank here.)
service.addRule("piece of code", {
  filter: "code",
  replacement: (content) => {
    const runs = new Set(content.match(/`+/g));
    let mark = "`";
    while (runs.has(mark)) mark += "`";
    const apart = /^`|`$/.test(content) || (content.startsWith(" ") && content.endsWith(" ")) ? " " : "";
    return mark + apart + content + apart + mark;
  },
});
service.addRule("item", {
  filter: "li",
  replacement: (content, node) => {
    const li = node as HTMLElement;
    const marker = li.parentElement?.localName === "ol" ? `${li.id}. ` : "- "; // `numbered`
    const box = li.className === "dw-done" ? "[x] " : li.className === "dw-to-do" ? "[ ] " : "";
    // `[ ]` that starts one as text is a task all the same, as GitHub reads it.
    const text = content.trim().replace(/^\\\[([ xX])\\\](?= \S)/, "[$1]").replace(/\n(?!\n|$)/g, `\n${" ".repeat(marker.length)}`);
    return `${marker}${box}${text}${li.nextElementSibling ? "\n" : ""}`;
  },
});
service.addRule("address", {
  filter: (node) => node.nodeName === "A" && node.getAttribute("href") === node.textContent?.trim(),
  replacement: (_content, node) => `<${(node as HTMLElement).getAttribute("href")}>`,
});

/** Where the plain text says a piece of code: in which of its lines, and from where to where. */
interface Said {
  line: string;
  down: number;
  /** Where its first word starts, and its last ends. */
  first: number;
  last: number;
  /** Whether it's after something else in its block, and before something that isn't code. */
  after?: boolean;
  before?: boolean;
  from: number;
  to: number;
}
const ALT = "dw-alt";
/** Code in a line, by where it is in its block's text. */
interface Code {
  from: number;
  to: number;
  el: Element;
}
/** A word shown; the image it's of, if it's one's alt text; the list's item that starts with it; the line of a code block it's in, whether it's the first there, and how far down that is; the pieces of code in a line it's any of; and where it is in its block's text, with the text nodes that start there. */
interface Word {
  word: string;
  alt?: Element;
  item?: Element | null;
  line?: string;
  first?: boolean;
  down?: number;
  block?: Element;
  codes?: Code[];
  /** Which of those it's at: a word in many texts is gone through a text at a time. */
  c?: number;
  at?: number;
  seams?: Map<number, Text>;
}
/** A text as it's compared: whatever its case, without what can't be seen in it. */
const UNSEEN = /[\u00ad\u200b-\u200d\u2060\ufeff]/g;
const seen = (text: string) => text.toLowerCase().replace(UNSEEN, "");
const words = (text: string) => seen(text).split(/\s+/).filter(Boolean);
/** The words of a text with whatever nobody can see in them. (`\s` takes in one of those.) */
const asWritten = (text: string) => text.toLowerCase().split(/(?:(?!\ufeff)\s)+/).filter(Boolean);
/** What's one line in Markdown, whatever is in it: a list there is only its words. */
const ONE_LINE = "td, th, caption, h1, h2, h3, h4, h5, h6";
/** Where each character of what's `seen` of a text is in it, and then its end: one may be two in lower case. */
const seenAt = (text: string) => [...[...text.split("").keys()].flatMap((at) => Array<number>(seen(text[at]!).length).fill(at)), text.length];
const LINE = /\r\n?|\n/;

/** The words a copy shows, one ending wherever a block, a line or a cell does. */
function wordsOf(root: Element): Word[] {
  const out: Word[] = [];
  let text = "";
  let seams = new Map<number, Text>();
  let item: Element | null = null;
  let codes: Code[] = [];
  const put = (word: Word) => {
    out.push({ ...word, item });
    item = null;
  };
  const end = () => {
    let c = 0;
    for (const m of text.matchAll(/\S+/g)) {
      while (codes[c] && codes[c]!.to <= m.index) c++;
      const its: Code[] = [];
      for (let k = c; codes[k] && codes[k]!.from < m.index + m[0].length; k++) its.push(codes[k]!);
      put({ word: m[0], at: m.index, seams, codes: its });
    }
    [text, seams, codes] = ["", new Map(), []];
  };
  const walk = (n: Node) => {
    if (n.nodeType === 3) {
      seams.set(text.length, n as Text);
      return void (text += seen((n as Text).data));
    }
    const el = n as Element;
    if (el.className === ALT) {
      end();
      for (const word of words(el.textContent ?? "")) put({ word, alt: el });
      return;
    }
    const apart = !INLINE.has(el.localName);
    if (apart) end();
    if (el.localName === "pre") {
      for (const [down, line] of el.textContent!.split(LINE).entries()) for (const [i, word] of words(line).entries()) put({ word, line, first: i === 0, down, block: el });
      return;
    }
    if (el.localName === "li") item = el;
    const from = text.length;
    for (const c of el.childNodes) walk(c);
    if (el.localName === "code") {
      while (codes.length && codes.at(-1)!.from >= from) codes.pop();
      codes.push({ from, to: text.length, el });
    }
    if (apart) end();
    if (el.localName === "li") item = null;
  };
  walk(root);
  end();
  return out;
}
/** Puts an empty cell where a merged one goes on, so that each value stays under its own heading, and then takes out the rows that are only gaps, or have none. False where that would be too many, or a value's heading can't be told. */
function unmerged(body: Element): boolean {
  let made = 0;
  // Its first head is drawn first, and its first foot last, wherever they're written; any more are where they are.
  for (const table of body.querySelectorAll("table")) {
    const parts = [...table.children].filter((c) => /^t(?:head|body|foot|r)$/.test(c.localName));
    const [head, foot] = ["thead", "tfoot"].map((name) => parts.find((part) => part.localName === name));
    if (head && head !== parts[0]) parts[0]!.before(head);
    if (foot) parts.filter((part) => part !== head).at(-1)!.after(foot);
  }
  for (const table of body.querySelectorAll("table")) {
    if (!table.querySelector("[colspan], [rowspan]")) continue;
    let down: number[] = []; // for each column, how many more rows a cell above goes on for
    let [rows, wide, last] = [0, 0, 0]; // `last`: the last column a cell of its own starts in
    let group: Element | null = null;
    for (const tr of rowsOf(table)) {
      // Not past its own part of the table.
      if (tr.parentElement !== group) [group, down] = [tr.parentElement, []];
      let column = 0;
      const empty = (before: Element | null) => {
        tr.insertBefore(tr.ownerDocument.createElement("td"), before);
        made++;
      };
      const goesOn = (before: Element | null) => {
        for (; down[column]! > 0; column++) {
          down[column]!--;
          empty(before);
        }
      };
      for (const cell of [...tr.children].filter((c) => /^t[dh]$/.test(c.localName))) {
        goesOn(cell);
        const [across, deep] = [["colspan", 1000], ["rowspan", 65534]].map(([name, most]) => Math.min(whole(cell.getAttribute(name as string), 1), most as number)) as [number, number]; // as HTML has it
        if (made + across > MAX_CELLS) return false;
        last = Math.max(last, column);
        for (let i = 0; i < Math.max(1, across); i++, column++) {
          // None is to the end. One it's laid over goes on under it.
          down[column] = Math.max(0, (down[column] ?? 0) - 1, deep === 0 ? Infinity : deep - 1);
          if (i > 0) empty(cell.nextElementSibling);
        }
      }
      goesOn(null);
      for (; column < down.length; column++) if (down[column]! > 0) down[column]!--;
      wide = Math.max(wide, down.length);
      if (made > MAX_CELLS || ++rows * wide > MAX_CELLS) return false;
    }
    // One made wider than the table, to be as wide as it is, makes no columns.
    for (const tr of rowsOf(table)) for (const cell of [...tr.children].filter((c) => /^t[dh]$/.test(c.localName)).slice(last + 1)) cell.remove();
  }
  for (const tr of body.querySelectorAll("tr")) if (tr.hasAttribute("data-gap") || !tr.children.length) tr.remove();
  return true;
}

/** An address as it's compared: as a browser reads it, however it's written. */
function address(href: string): string {
  const decoded = (part: string) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  };
  return URL.canParse(href) ? new URL(href).href.replace(/(?:%[\da-f]{2})+/gi, decoded) : href;
}
/** Whether each link the page would show goes to one of `known`, or where its own words say: Markdown reads `&colon;` in an address as `:`. */
function goesWhere(tree: Markdown, known: Set<string>): boolean {
  const walker = tree.walker();
  let said = "";
  for (let e = walker.next(); e; e = walker.next()) {
    if (e.node.type !== "link") said += e.entering ? (e.node.literal ?? "") : "";
    else if (e.entering) said = "";
    else {
      const to = address(e.node.destination ?? "");
      if (!known.has(to) && ![said, `http://${said}`].some((words) => address(words) === to)) return false;
    }
  }
  return true;
}

/** The words the page view shows of a Markdown, but for a task's box, and any HTML in it, which it doesn't show and nothing here writes; `as` they're compared. */
function wordsShown(tree: Markdown, as = words): string[] {
  let text = "";
  const walker = tree.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const { type, literal, onEnter } = e.node;
    text += type === "text" || type === "code" || type === "code_block" || type.startsWith("html") ? (literal ?? "") : /^(?:strong|emph|link|image)$/.test(type) || onEnter === "<del>" ? "" : "\n";
  }
  return as(text);
}

/** What numbers a letter, or some, may stand for: its place among them, or Roman. */
function numbersOf(letters: string): number[] {
  const each = [...letters.toLowerCase()].map((c) => ({ i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 })[c] ?? NaN);
  return [letters.length === 1 ? letters.toLowerCase().charCodeAt(0) - 96 : NaN, each.reduce((sum, n, i) => sum + (n < (each[i + 1] ?? 0) ? -n : n), 0)];
}
/** What a list's plain text puts before an item: its mark (Word's `o` is one with a tab after it), then its box. */
const MARKS = [/^\s*(?:[*+\u2022\u2023\u2043\u2219\u25aa\u25ab\u25cb\u25cf\u25e6\u00b7-](?=\s|$)|(?:\d{1,4}|[a-z]|[ivxlcdm]{1,7})[.)](?=\s|$)|o\t)/i, /^\s*(?:\[[ x]?\]|[\u2610-\u2612])(?=\s|$)/i];
/**
 * Whether `shown` is what the clipboard's plain text says, word for word, but for a list's own marks there: null where
 * it isn't. With it, those words, but for a box typed at an item's start, which a page draws; the images the plain text
 * says nothing of; the line of it each code in a line is on; and the texts it has apart from the one before, where the HTML has only another element: how the page
 * laid them out isn't in it.
 */
function matched(plain: string, shown: Word[]): { said: string[]; unsaid: Set<Element>; apart: Text[]; onLine: Map<Element, Said> } | null {
  const [said, unsaid, apart, onLine] = [[] as string[], new Set<Element>(), [] as Text[], new Map<Element, Said>()];
  let at = 0;
  const seamIn = (w: Word | undefined, word: string) => (w && word && w.word.length > word.length && w.word.startsWith(word) ? w.seams?.get(w.at! + word.length) : undefined);
  /** Goes past `word`, if it's next: a whole one, or the start of one up to where another text goes on with it. Null where it isn't. */
  const take = (word: string): Word | null => {
    for (let w = shown[at]; w?.alt && w.word !== word && shown[at - 1]?.alt !== w.alt; w = shown[at]) {
      unsaid.add(w.alt);
      while (shown[at]?.alt === w.alt) at++;
    }
    const w = shown[at];
    const seam = seamIn(w, word);
    if (seam) {
      apart.push(seam);
      const from = w!.at! + word.length;
      let c = w!.c ?? 0;
      while (w!.codes?.[c] && w!.codes[c]!.to <= from) c++;
      shown[at] = { ...w!, word: w!.word.slice(word.length), at: from, item: null, c };
    } else if (w?.word === word) at++;
    else return null;
    return w!;
  };
  let code = null as { block: Element; from: number } | null; // how far down the plain text the block starts
  const blocks = new Map<Element, { from: number; lines: string[] }>();
  const all = plain.split(LINE);
  const marked = [-1, -1]; // the last item with each kind of mark: one has one
  const asIs = (line: string) => line.replace(/\u00a0/g, " ").trimEnd();
  /** How far along `line` the line of code `own` starts: at once, or after what follows a mark. -1 where it isn't it. */
  const startOf = (own: string, line: string, marked: boolean) => {
    const at = asIs(line).length - asIs(own).length;
    return (marked ? at > 0 && !line.slice(0, at).trim() : at === 0) && asIs(line).endsWith(asIs(own)) ? at : -1;
  };
  for (const [down, whole] of all.entries()) {
    let line = whole;
    // Each once, and only where the HTML has an item there: anywhere else it's a word.
    for (const [k, mark] of MARKS.entries()) {
      const [own, first] = [words(line)[0], shown[at]];
      if (!first?.item || own === undefined || first.word === own || seamIn(first, own) || marked[k] === at || !mark.test(line)) continue;
      marked[k] = at;
      const n = k === 0 ? /^\s*(\w+)[.)]/.exec(line)?.[1] : undefined;
      if (first.item.closest(ONE_LINE)) {
        const as = mark.exec(line)![0].trim();
        said.push(...asWritten(as));
        first.item.prepend(`${as} `);
      } else if (k === 0 && !n !== !first.item.id) return null; // a bulleted item's number, or a numbered one's bullet
      else if (n) {
        // The number said there is the one shown, whatever the HTML's own come to; a letter is only another way to write that.
        if (/\d/.test(n)) first.item.id = `${Number(n)}`;
        else if (!numbersOf(n).includes(Number(first.item.id))) return null;
      }
      // And whether it's done, as said there.
      if (k === 1) first.item.className = /^\s*(?:\[x|[\u2611\u2612])/i.test(line) ? "dw-done" : "dw-to-do";
      line = line.replace(mark, "");
    }
    const own = words(line);
    const [first, last] = [line.length - line.trimStart().length, line.trimEnd().length];
    // Each as it's written there. (`\s` takes in one that can't be seen.)
    const written = [...line.matchAll(/(?:\S|\ufeff)+/g)].filter((m) => seen(m[0]));
    const box = shown[at]?.item ? words(/^\s*\[[ x]\](?=\s)/i.exec(line)?.[0] ?? "").length : 0;
    for (const w of asWritten(line).slice(box)) said.push(w);
    let before: Word | null = null;
    let passed: Code | undefined; // the last of the code in the word before
    for (const [i, word] of own.entries()) {
      const w = take(word);
      if (!w) return null;
      // A line of a code block is a line here, its indent too: two in one, or one in two, can say something else in the
      // same words. (Code in a line: `tidied`.)
      const starts = i === 0 && w.line !== undefined ? startOf(w.line, line, line !== whole) : 0;
      if (starts < 0 || (w.line !== undefined && w.first !== (i === 0))) return null;
      if (w.block && w.block !== code?.block) {
        code = { block: w.block, from: down - w.down! };
        blocks.set(w.block, { from: code.from, lines: [] });
      }
      if (w.block && down - w.down! !== code!.from) return null; // a line with nothing on it is one too
      if (w.block && i === 0) blocks.get(w.block)!.lines[w.down!] = line.slice(starts);
      const at = w.codes?.length ? seenAt(written[i]![0]) : [];
      const beside = before?.seams !== undefined && before.seams === w.seams; // in one line of one block
      // What the code before this is followed by.
      const its = w.codes?.[w.c ?? 0];
      if (beside && passed && passed !== its) onLine.get(passed.el)!.before = !its || its.from > w.at!;
      passed = undefined;
      for (let c = w.c ?? 0; w.codes?.[c] && w.codes[c]!.from < w.at! + word.length; c++) {
        const code = w.codes[c]!;
        const [start, end] = [Math.max(code.from, w.at!), Math.min(code.to, w.at! + word.length)];
        const [{ index }, was] = [written[i]!, onLine.get(code.el)];
        // To its last character that can be seen: what can't be after that isn't its.
        const [from, to] = [index + (at[start - w.at!] ?? 0), index + (at[end - 1 - w.at!] ?? 0) + 1];
        onLine.set(code.el, was ? { ...was, to } : { line, down, first, last, from, to, after: beside });
        passed = code;
      }
      before = w;
    }
  }
  take(""); // the images after the last word
  // A block is the plain text's own lines, to the last space.
  const empty = (line = "") => (line.trim() ? "" : line); // one with no words: before the first of a block's, it may be another's
  for (const [pre, { from, lines }] of blocks) pre.textContent = Array.from(lines, (line, i) => line ?? empty(all[from + i])).join("\n");
  return at === shown.length ? { said, unsaid, apart, onLine } : null;
}

/** Whether the Markdown would be far longer than what it's made from, or take far longer: a row is as wide as its table's widest, and a line as far in as its lists and quotes. */
function growsTooFar(root: Element): boolean {
  let cells = 0;
  for (const table of root.querySelectorAll("table")) {
    const rows = [...table.querySelectorAll("tr")].map((tr) => tr.children.length);
    cells += rows.length * rows.reduce((a, b) => Math.max(a, b), 0);
  }
  if (cells > MAX_CELLS) return true;
  let addresses = 0;
  for (const a of root.querySelectorAll("a[href]")) if ((addresses += Math.min(a.getAttribute("href")!.length, MAX_ADDRESS)) > MAX_ADDRESSES) return true;
  let work = 0;
  /** How long `el`'s text is, or null where it's too far in. */
  const walk = (el: Element, elements: number, lines: number): number | null => {
    if (elements > MAX_DEEP.elements || lines > MAX_DEEP.lines) return null;
    let length = 0;
    for (const n of el.childNodes) {
      const [name, own] = [(n as Element).localName, n.nodeType === 3 ? (n as Text).length : 0];
      const inner = n.nodeType === 1 ? walk(n as Element, elements + 1, lines + (LIST.has(name) || name === "blockquote" ? 1 : 0)) : own;
      if (inner === null) return null;
      length += inner;
      work += EACH * (elements + 1);
    }
    work += length;
    return length;
  };
  const text = walk(root, 0, 0);
  return text === null || text > 2 * MAX_TEXT || work > MAX_WORK;
}

const FORMATTED = "h1, h2, h3, h4, h5, h6, ul, ol, dl, table, blockquote, pre, hr, a[href], strong, b, em, i, del, s, strike, code";

/** The clipboard's HTML, parsed and rid of what no one sees; null where it's too much, or made to be. */
function opened(html: string): Element | null {
  if (html.length > MAX_HTML || tooManyTags(html)) return null;
  const { body } = new DOMParser().parseFromString(html, "text/html");
  if (growsTooFar(body)) return null;
  body.remove(); // Chrome does far more for each thing that moves in a document
  cleared(body);
  return body;
}
/** Whether the clipboard's HTML has any words, and isn't only a picture. */
export const hasWords = (html: string) => opened(html)?.textContent!.trim() !== "";
/** The clipboard's HTML as Markdown, or null where its plain text is what should go in. */
export function pastedMarkdown(html: string, plain: string, app = location.origin): string | null {
  const body = plain.length <= MAX_TEXT && plain.trim() ? opened(html) : null;
  if (!body) return null;
  // A code editor's box, which colours its text and no more, in however many others: it has all the words there are.
  const spaceless = (text: string) => text.replace(/\s+/g, "");
  const all = spaceless(plain);
  findIndents(body);
  for (let box = [...body.children].find((el) => el.textContent!.length >= all.length && spaceless(el.textContent!) === all); box; ) {
    if (isEditors(box)) return null;
    const text: string = box.textContent!.trim();
    box = [...box.children].find((el) => el.textContent!.trim() === text);
  }
  if (![...body.querySelectorAll("table")].every(isInColumns)) return null;
  if (!ready(body, app) || !unmerged(body) || growsTooFar(body)) return null; // lists may be further in than they came, and tables wider
  const out = body.ownerDocument.implementation.createHTMLDocument("");
  const root = out.createElement("div");
  for (const n of body.childNodes) {
    const c = copyVisible(n, out, SHOWN);
    if (c) root.append(c);
  }
  for (const el of [...root.querySelectorAll("span")]) if (el.className !== ALT) el.replaceWith(contentsOf(el));
  // Pieces of code that touch are one, whatever is in each.
  asOne(root, "code");
  // A character nobody can see, which the plain text hasn't.
  const unseen = [0xad, 0x200b, 0x200c, 0x200d, 0x2060, 0xfeff].map((c) => String.fromCharCode(c)).filter((c) => !plain.includes(c));
  if (unseen.length) {
    const texts = out.createTreeWalker(root, 4 /* text */);
    while (texts.nextNode()) (texts.currentNode as Text).data = (texts.currentNode as Text).data.replace(new RegExp(`[${unseen.join("")}]`, "g"), "");
  }
  // A cell can't hold a block, so nor code on more than a line; nor can a heading.
  for (const pre of root.querySelectorAll(`:is(${ONE_LINE}) pre`)) if (pre.textContent!.split(LINE).filter((line) => line.trim()).length > 1) return null;
  const same = matched(plain, wordsOf(root));
  if (!same) return null;
  for (const alt of same.unsaid) alt.remove();
  // Not of what has no words, nor in one line.
  const numbers = [...root.querySelectorAll("ol li")].filter((li) => li.textContent?.trim() && li.parentElement?.closest("ul, ol")?.localName === "ol" && !li.closest(ONE_LINE)).map((li) => li.id || "none");
  for (const text of same.apart) text.before(" ");
  // A heading is bold as it is.
  for (const b of root.querySelectorAll(":is(h1, h2, h3, h4, h5, h6) :is(strong, b)")) b.replaceWith(contentsOf(b));
  tidied(root, same.onLine);
  if (takesTooLong(root)) return null;
  drawable(root);
  // Nothing but text; or one block of code, which is the clipboard's text as it is.
  if (!root.querySelector(FORMATTED) || (root.querySelector("pre") && [...root.children].every((el) => el.localName === "pre" || !el.textContent?.trim()) && root.querySelectorAll("pre").length === 1)) return null;
  // What a page shows for one this reader can't see stays itself: both screens know it by that, and won't save it. (page-copy.ts
  // names it; importing that here would cut the app's first script in two.)
  const markdown = service.turndown(root).trim().replace(/\r\n?/g, "\n").replace(/\\\[restricted page\\\](?![[(:])/g, "[restricted page]");
  // And the page shows it so, every word, each step by its number and each link to its address: whatever was done to the copy in between.
  const tree = pageTree(markdown);
  if (!goesWhere(tree, new Set([...root.querySelectorAll("a[href]")].map((a) => address(a.getAttribute("href")!))))) return null;
  return same.said.join(" ") === wordsShown(tree, asWritten).join(" ") && numbers.join() === stepsShown(tree).map((step) => step.n).join() ? markdown : null;
}

/** What a page shows and in what, in order, `skip` left out; but for its spaces, and how its text is in paragraphs and its items in lists. */
function shows(tree: Markdown, skip?: Markdown): string {
  const out: string[] = [];
  const walker = tree.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const n = e.node;
    if (n === skip) {
      walker.resumeAt(n, false);
      walker.next();
    } else if (n.type === "text") out.push(n.literal!.replace(/\s+/g, ""));
    else if (!/^(?:document|paragraph|softbreak|linebreak|list)$/.test(n.type)) out.push(e.entering ? `\0${JSON.stringify([n.type, n.literal, n.destination, n.title, n.info, n.level, n.onEnter])}\0` : "\0/\0");
  }
  return out.join("");
}
/** Whether `text` has `part` somewhere from `first` to `last`, going through each once (Knuth, Morris and Pratt's search): `indexOf` goes back, in a page of one word over and over. */
function hasIn(text: string, part: string, first: number, last: number): boolean {
  const back = new Int32Array(part.length); // how much of its start each part of it ends with
  for (let i = 1, k = 0; i < part.length; i++) {
    while (k && part[i] !== part[k]) k = back[k - 1]!;
    if (part[i] === part[k]) k++;
    back[i] = k;
  }
  for (let i = first, k = 0; i < last + part.length; i++) {
    while (k && text[i] !== part[k]) k = back[k - 1]!;
    if (text[i] === part[k]) k++;
    if (k === part.length) return true;
  }
  return false;
}
/** Whether `now` is `was` with `own` put in it, all in one place. */
function puts(was: string, own: string, now: string): boolean {
  if (now.length !== was.length + own.length) return false;
  let [same, after] = [0, 0];
  while (same < was.length && was[same] === now[same]) same++;
  while (after < was.length && was.at(-1 - after) === now.at(-1 - after)) after++;
  return hasIn(now, own, was.length - after, same);
}
/** The item that starts on line `line` (1-based) of a page. */
function itemOn(tree: Markdown, line: number): Markdown | undefined {
  const walker = tree.walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering && e.node.type === "item" && linesOf(e.node)?.[0] === line) return e.node;
  return undefined;
}

/** Whether a letter typed at the end of `tree`'s Markdown would be in it, and not lost past a table's edge, or on a fence. */
function goesOn(tree: Markdown): boolean {
  let last: Markdown | null = tree;
  while (last && !/^(?:paragraph|heading|code_block|thematic_break)$/.test(last.type) && !last.onEnter?.startsWith("<")) last = last.lastChild;
  return last !== null && (last.type === "paragraph" || last.type === "heading");
}

/** Whether something typed at `at` would be text on the page: not code, nor in a comment, nor a link's address. */
function isText(doc: string, at: number): boolean {
  const mark = "\u{10fffd}";
  const walker = pageTree(doc.slice(0, at) + mark + doc.slice(at)).walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering && e.node.type === "text" && e.node.literal?.includes(mark)) return true;
  return false;
}

const ITEM = /^(?:[-*+]|\d{1,9}[.)])[ \t]+/;
/** A line that's an item with nothing in it: what's before the item, and its mark. */
const EMPTY = /^([ \t>]*)((?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)$/;

/** `markdown` with the numbers of its own lists written `1)`: Markdown takes a list so written for another than one written `1.`, however near. */
function apart(markdown: string): string {
  const lines = markdown.split("\n");
  for (let list = pageTree(markdown).firstChild; list; list = list.next)
    if (list.type === "list") for (let item = list.firstChild; item; item = item.next) lines[item.sourcepos[0][0] - 1] = lines[item.sourcepos[0][0] - 1]!.replace(/^(\d+)\./, "$1)");
  return lines.join("\n");
}
/**
 * `markdown` in place of `doc[from, to)`, where it went in as plain text: in the line, or as blocks of their own. Null
 * where the page wouldn't then show it as it is (in code, say), or would show anything else otherwise: a step by another number, too.
 */
export function placed(doc: string, from: number, to: number, markdown: string): Formatted | null {
  const others = apart(markdown);
  return placedAs(doc, from, to, markdown) ?? (others === markdown ? null : placedAs(doc, from, to, others));
}
function placedAs(doc: string, from: number, to: number, markdown: string): Formatted | null {
  const without = doc.slice(0, from) + doc.slice(to);
  if (tableAt(without, from) || !isText(without, from)) return null;
  const tree = pageTree(markdown);
  // The cursor goes on a line of its own after what no more can be typed on.
  const lines = [...markdown.split("\n"), ...(goesOn(tree) ? [] : ["", ""])];
  const inLine = lines.length === 1 && tree.firstChild?.type === "paragraph";
  if (!inLine && doc.slice(to, lineEnd(doc, to)).trim()) return null;
  // A list pasted on an empty item takes its place, among the others.
  const lead = doc.slice(lineStart(doc, from), from);
  const [, quotes, empty] = (!inLine && ITEM.test(markdown) && EMPTY.exec(lead)) || [];
  const block = inLine || empty !== undefined ? null : asBlock(doc, from, to, lines, lines.length - 1);
  if (empty !== undefined) from -= empty.length;
  const under = `\n${quotes ?? lead}`;
  // In a line, the space the plain text starts or ends with stays, where it's between two words, or where more may be typed after it.
  const [said, rest] = [doc.slice(from, to), doc.slice(to, lineEnd(doc, to))];
  const before = inLine && /^\s/.test(said) && /\S$/.test(lead) ? " " : "";
  const after = inLine && /\s$/.test(said) && (rest ? /^\S/.test(rest) : !said.slice(said.trimEnd().length).includes("\n")) ? " " : "";
  const insert = block?.change.insert ?? before + lines.map((l, i) => (i ? under + l : l)).join("") + after;
  const change = { from, to: block?.change.to ?? to, insert };
  const text = doc.slice(0, from) + insert + doc.slice(change.to);
  const [now, was] = [pageTree(text), pageTree(without)];
  const line = without.slice(0, from).split("\n").length;
  // The page as it read with nothing here, or, as an empty alert reads otherwise, with a word here; or without the empty item.
  // And what's pasted reads there as it does alone: a mark in the page's text could pair with one of its.
  const spaceless = (reads: string) => reads.replace(/\["text","(?:[^"\\]|\\.)*"/g, (text) => text.replace(/\s+/g, ""));
  const both = (page: Markdown, skip?: Markdown, without = skip) => [spaceless(reading(page, skip)), shows(page, without)] as const;
  const [reads, own, here] = [spaceless(reading(now)), shows(tree), shows(now)];
  const then =
    empty === undefined
      ? [both(was), withWord(without, from, (page, word) => both(page, word))]
      : [both(was, undefined, itemOn(was, line)), both(pageTree(doc.slice(0, from) + doc.slice(to)))];
  if (!then.some((page) => page && onlyAdds(page[0], reads) && puts(page[1], own, here))) return null;
  // The page's steps keep their numbers, and what's pasted its own: but in the place of an empty step, where one list from 1 is more steps of that list.
  const [had, adds] = [stepsShown(was), stepsShown(tree)];
  const at = had.filter((step) => step.line < line + (empty === undefined ? 1 : 0)).length;
  const step = /^\d/.test(empty ?? "") ? had[at] : undefined;
  const [above, below] = [had.slice(0, at), had.slice(step ? at + 1 : at)];
  const numbers = (...of: { n: number }[][]) => of.flat().map(({ n }) => n).join();
  const more = (steps: typeof had, list: Markdown | undefined, by: number) => steps.map((s) => (s.list === list ? { n: s.n + by } : s));
  const only = tree.firstChild!.next ? undefined : adds[0]?.list;
  const has = numbers(stepsShown(now));
  if (has !== numbers(above, adds, below) && !(step && only && has === numbers(above, more(adds, only, step.n - 1), more(below, step.list, adds.filter((s) => s.list === only).length - 1)))) return null;
  const end = block ? block.starts.at(-1)! + lines.at(-1)!.length : from + insert.length;
  return { change, text, selection: { from: end, to: end } };
}
