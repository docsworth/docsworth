import { Parser } from "./commonmark.js";

// Confluence's storage format, read into a tree: XHTML with elements of its own (`ac:`, `ri:`), CDATA
// and HTML's named entities. It's someone else's text, so nothing in it is an error: a tag that
// isn't one is text, one never closed ends with what's around it, and nesting has a limit. One pass
// with no recursion, so its cost is the text's length.

export interface El {
  name: string;
  attrs: ReadonlyMap<string, string>;
  kids: (El | string)[];
}

/** How deep elements nest here; deeper ones' text goes in the element at the limit. The deepest in 1,900 real pages is 26. */
export const MAX_DEPTH = 100;

/** Text without the control characters no page shows, and a terminal would act on; and with no half of a character, which no address can hold. */
export const printing = (s: string) => s.replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "").replace(/\p{Cs}/gu, "\ufffd");

/** Elements that hold nothing, closed or not. */
const VOID = new Set(["br", "hr", "img", "col", "input", "wbr"]);

// No part of a tag but its start holds a `<`, so each character is tried in one tag at most.
const OPEN = /<([a-z_][\w:.-]*)((?:\s+[\w:.-]+(?:\s*=\s*(?:"[^"<]*"|'[^'<]*'))?)*)\s*(\/?)>/iy;
const CLOSE = /<\/([a-z_][\w:.-]*)\s*>/iy;
const ATTR = /([\w:.-]+)(?:\s*=\s*(?:"([^"<]*)"|'([^'<]*)'))?/g;

export function parseStorage(storage: string): El {
  const xml = printing(storage);
  const decode = decoder(xml);
  const root: El = { name: "", attrs: new Map(), kids: [] };
  const open: El[] = [root];
  // How many of each name are open, and how many were past the limit: a closing tag that closes none costs nothing.
  const count = new Map<string, number>();
  const past = new Map<string, number>();
  const add = (of: Map<string, number>, name: string, n: number) => of.set(name, (of.get(name) ?? 0) + n);
  const text = (s: string) => {
    if (s) open.at(-1)!.kids.push(s);
  };
  /** Where `end` next is, and what follows it; the text's end if it's nowhere. */
  const after = (end: string, from: number): [number, number] => {
    const at = xml.indexOf(end, from);
    return at < 0 ? [xml.length, xml.length] : [at, at + end.length];
  };

  for (let at = 0; at < xml.length; ) {
    const lt = xml.indexOf("<", at);
    if (lt !== at) {
      text(decode(xml.slice(at, lt < 0 ? undefined : lt)));
      if (lt < 0) break;
      at = lt;
    }
    if (xml.startsWith("<![CDATA[", at)) {
      const [end, next] = after("]]>", at + 9);
      text(xml.slice(at + 9, end));
      at = next;
      continue;
    }
    if (xml.startsWith("<!--", at)) {
      at = after("-->", at + 4)[1];
      continue;
    }
    CLOSE.lastIndex = OPEN.lastIndex = at;
    const close = CLOSE.exec(xml);
    if (close) {
      at = CLOSE.lastIndex;
      const name = close[1]!.toLowerCase();
      if (past.get(name)) add(past, name, -1);
      else if (count.get(name)) {
        for (let el = open.pop()!; ; el = open.pop()!) {
          add(count, el.name, -1);
          if (el.name === name) break;
        }
      }
      continue;
    }
    const tag = OPEN.exec(xml);
    if (!tag) {
      text("<");
      at++;
      continue;
    }
    at = OPEN.lastIndex;
    const name = tag[1]!.toLowerCase();
    const attrs = new Map<string, string>();
    for (const a of tag[2]!.matchAll(ATTR)) attrs.set(a[1]!.toLowerCase(), decode(a[2] ?? a[3] ?? ""));
    const el: El = { name, attrs, kids: [] };
    if (tag[3] || VOID.has(name)) open.at(-1)!.kids.push(el);
    else if (open.length > MAX_DEPTH) add(past, name, 1);
    else {
      open.at(-1)!.kids.push(el);
      open.push(el);
      add(count, name, 1);
    }
  }
  return root;
}

const REFERENCE = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,31}));/gi;

/** Reads the references of a text, its named ones by CommonMark's table of HTML's, all at once: `&nbsp;`, `&rsquo;`. */
function decoder(xml: string): (s: string) => string {
  const names = [...new Set([...xml.matchAll(REFERENCE)].flatMap((m) => (m[3] ? [m[3]] : [])))];
  const named = new Map<string, string>();
  if (names.length) {
    // A line each, so each one's text is what stands between two breaks.
    let i = 0;
    let out = "";
    for (let n = new Parser().parse(names.map((name) => `&${name};`).join("\n")).firstChild!.firstChild; ; n = n.next) {
      if (n && n.type !== "softbreak") out += n.literal ?? "";
      else {
        named.set(names[i++]!, out);
        out = "";
      }
      if (!n) break;
    }
  }
  const char = (code: number) => (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? printing(String.fromCodePoint(code)) : "\ufffd");
  return (s) => (s.includes("&") ? s.replace(REFERENCE, (_, dec: string | undefined, hex: string | undefined, name: string | undefined) => (name ? named.get(name)! : char(dec ? Number(dec) : Number.parseInt(hex!, 16)))) : s);
}

/** An element's text, all the way down. */
export function textOf(el: El): string {
  let out = "";
  const walk = [...el.kids].reverse();
  while (walk.length) {
    const n = walk.pop()!;
    if (typeof n === "string") out += n;
    else for (let i = n.kids.length - 1; i >= 0; i--) walk.push(n.kids[i]!);
  }
  return out;
}

/** An element's first child of a name. */
export const child = (el: El, name: string): El | undefined => el.kids.find((k): k is El => typeof k !== "string" && k.name === name);
/** An element's children that are elements. */
export const childrenOf = (el: El): El[] => el.kids.filter((k): k is El => typeof k !== "string");
/** The first element of one of `names`, anywhere under `el`. */
export function findIn(el: El, names: ReadonlySet<string>): El | undefined {
  const walk = [...el.kids].reverse();
  while (walk.length) {
    const n = walk.pop()!;
    if (typeof n === "string") continue;
    if (names.has(n.name)) return n;
    for (let i = n.kids.length - 1; i >= 0; i--) walk.push(n.kids[i]!);
  }
  return undefined;
}
