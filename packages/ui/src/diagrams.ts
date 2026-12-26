/**
 * A page's `mermaid` code blocks as diagrams. Nothing of Mermaid loads until a page has one.
 *
 * Page text is untrusted, and Mermaid is large, so its output is confined, not cleaned:
 *   - It runs in a worker (./diagram-worker.ts), with no document and no storage.
 *   - Its SVG is shown only as an image, from a `data:` URL, which the server's CSP allows. There a
 *     browser runs no script, follows no link and fetches nothing, whatever the SVG holds.
 *   - A diagram that isn't drawn within `DRAW_MS`, or is past `MAX_SVG`, ends the worker.
 *
 * Mermaid decodes text of its own (`#47;` is a `/`, and marks in a `` `label` `` go), after the
 * server has redacted the page: a label could spell out a hidden page's path that no reading of the
 * source found. So a diagram is shown only if each of its labels, whole, is in the block as written
 * (`allQuoted`), and it holds nothing else that can show text: HTML, or a picture of its own.
 *
 * On any failure the code block stays as it was. Under a diagram, its source is one click away.
 */

import { DIAGRAMS } from "./highlight.js";

export const MAX_SOURCE = 20_000;
export const MAX_DIAGRAMS = 20;
export const MAX_SVG = 2_000_000;
/** Characters read to find a diagram's labels in its source, on the page's own thread. */
const MAX_READ = 20_000_000;
/** Pixels a side; past it, the browser sizes the image. */
const MAX_SIDE = 20_000;
export const LOAD_MS = 15_000;
/** For one diagram, the chunks its type loads the first time included. */
export const DRAW_MS = 5_000;

/** What of `Worker` this uses, so a test can give its own. */
export interface Drawer {
  onmessage: ((e: MessageEvent) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
  postMessage(source: string): void;
  terminate(): void;
}
const newWorker = (): Drawer => new Worker(new URL("./diagram-worker.ts", import.meta.url), { type: "module" });

/**
 * `drawer`'s next answer; null if it fails or doesn't come in `ms`. While it's `drawing`, `ready` is no
 * answer: WebKit's worker says it again in the middle of its first drawing (see ./diagram-worker.ts).
 */
function answer(drawer: Drawer, ms: number, drawing = false): Promise<{ svg?: string; error?: string; ready?: true } | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    const end = (value: Parameters<typeof resolve>[0]) => (clearTimeout(timer), resolve(value));
    drawer.onmessage = (e) => (drawing && e.data.ready) || end(e.data);
    drawer.onerror = () => end(null);
  });
}

/** Mermaid's own, which no source holds: a number or a date (a pie's `25%`), a git graph's first branch, a commit's id. */
const OWN = /^(?:[\d .,:%/+\u2212-]*|main|\d+-[\da-f]{7})$/;
/**
 * Whether a label could name a page, however it's spaced or broken. All that redaction reads as one,
 * in a code block, has `.md` in it, or a `.` or `:` before a slash (a URL's), any of them
 * percent-encoded or not, and the dot of a host as any that a browser takes for one. So does what's
 * drawn like one: in wide letters, or with one drawn as nothing.
 */
const mayName = (label: string) => {
  const drawn = label.replace(/\s|\p{Default_Ignorable_Code_Point}/gu, "");
  const decoded = drawn.replace(/(?:%[\da-f]{2})+/gi, (run) => new TextDecoder().decode(Uint8Array.from(run.slice(1).split("%"), (hex) => parseInt(hex, 16))));
  return /\.md|^[^.:]*[.:].*[\\/]/is.test(decoded.normalize("NFKC").replaceAll("\u3002", "."));
};

/**
 * A label as the source has it: Mermaid puts a sequence's `alt` in brackets, and has its own way with
 * a class's `<<interface>>` and `run() void`. Not with a page's name: `run() : void.md` is another page.
 */
const written = (label: string) => {
  const inner = label.replace(/^\[(.+)\]$/s, "$1");
  return mayName(inner) ? inner : inner.replace(/^«(.+)»$/, "<<$1>>").replace(") : ", ") ");
};

/** What Mermaid leaves out between two lines of a label. */
const GAP = /(?:\s|<br\s*\/?>|\\n|%%.*)*/y;
/** What may stand before and after a label in the source: no letter or digit, or it's part of a word. */
const WORD = [/(?:^|[^\p{L}\p{N}_])$/u, /^(?:$|[^\p{L}\p{N}_])/u] as const;
/** The same for one that may name a page: only what redaction ends both a path and a URL at. */
const NAME = [/(?:^|[\s"'`<>|[\]()])$/, /^[.,;:!?]?(?:$|[\s"'`<>|[\]()])/] as const;

/** The labels `svg` shows, each as its lines: a `tspan` with an `x` starts one, any other runs on. */
export function labelsOf(svg: Document): string[][] {
  return [...svg.querySelectorAll("text")].map((text) => {
    const lines = [""];
    const walk = (n: Node) => {
      if (n.nodeType === 3) lines.push(lines.pop()! + n.nodeValue!);
      else {
        if (n !== text && (n as Element).hasAttribute("x")) lines.push("");
        n.childNodes.forEach(walk);
      }
    };
    walk(text);
    return lines.map((l) => l.trim()).filter(Boolean);
  });
}

/**
 * Whether every label is a piece of the source: each of its lines there character for character, one
 * after the other. So a diagram shows what its code block does, but for what redaction read otherwise
 * there. That's why one that may name a page:
 *   - stands in the source unbroken. `team<br>space/x.md`, drawn, reads as a path with a space. It
 *     may break only as Mermaid breaks a long line: at one space, or right after a hyphen.
 *   - stands there between what ends a name (`NAME`), or redaction read a longer one, and passed it:
 *     `docs/plan-b` for `docs/plan`.
 * Any other names no page however it's read, and may have a `GAP` between its lines.
 *
 * A diagram with other words of Mermaid's than `OWN` and `written` know (C4's `[Person]`, a
 * requirement's `Risk:`, a Gantt's months) stays code.
 */
export function allQuoted(labels: readonly string[][], source: string): boolean {
  let read = 0;
  const stands = (label: string): boolean => {
    const lines = label.split("\n");
    const names = mayName(label);
    const [before, after] = names ? NAME : WORD;
    const from = (at: number) => {
      let end = at;
      for (const [i, line] of lines.entries()) {
        const hyphen = i > 0 && lines[i - 1]!.endsWith("-");
        if (i > 0) {
          GAP.lastIndex = end;
          const gap = !names ? GAP.exec(source)![0].length : !hyphen && source[end] === " " ? 1 : 0;
          if (!gap && !hyphen) return false; // no break there, so not these lines
          end += gap;
          read += gap;
        }
        read += line.length + 100;
        if (!source.startsWith(line, end)) return false;
        end += line.length;
      }
      return before.test(source.slice(Math.max(0, at - 2), at)) && after.test(source.slice(end, end + 2));
    };
    for (let at = -1; read < MAX_READ;) {
      const next = source.indexOf(lines[0]!, at + 1);
      if (next < 0) return false;
      read += next - at;
      at = next;
      if (from(at)) return true;
    }
    return false;
  };
  return [...new Set(labels.map((lines) => lines.join("\n")))].every((label) =>
    // Any other space than one plain one is drawn as one, whatever redaction read; and none that turns
    // letters round, or a control character, is drawn at all.
    (OWN.test(label) && !mayName(label)) || (!/[^\S \n]| {2}|\p{Bidi_Control}|(?!\n)\p{Cc}/u.test(label) && (stands(label) || stands(written(label)))));
}

/** What makes letters read in another order than they stand. Mermaid passes on `letter-spacing`. */
const REORDERS = /letter-spacing|word-spacing|direction|unicode-bidi|writing-mode/i;
/** Whether dashes are each a pixel or more, as Mermaid's own are. A hundred lines of finer ones took a second to paint. */
const wide = (dashes: string) => dashes.replace("!important", "").trim().split(/[\s,]+/).every((d) => /^(?:none|0|[1-9]\d*(?:\.\d+)?(?:px)?)$/.test(d));

/**
 * Whether `svg` could show something its labels don't say: HTML, a picture (`A@{ img: "…" }`), a
 * style that names one or reorders letters; or is broken, or slow to paint. Mermaid leaves out most of
 * that itself, in the version pinned. A style may spell `url(` with an escape, so one with a `\` counts.
 */
export function holdsMore(svg: Document): boolean {
  const names = (css: string) => /data:|url\((?!["']?#)/i.test(css);
  const dashed = (css: string) => [...css.matchAll(/stroke-dasharray\s*:([^;}]*)/gi)].some((m) => !wide(m[1]!));
  const styles = (css: string) => names(css) || css.includes("\\") || REORDERS.test(css) || dashed(css);
  return [...svg.querySelectorAll("*")].some((e) => {
    if (["foreignObject", "image", "feImage", "parsererror"].includes(e.localName)) return true;
    if (e.localName === "style" && styles(e.textContent!)) return true;
    return [...e.attributes].some((a) => {
      // A link's address is only an address: in an image, it's not even that.
      if (e.localName === "a" && a.localName === "href") return false;
      if (a.name === "stroke-dasharray" && !wide(a.value)) return true;
      return a.name === "style" ? styles(a.value) : names(a.value) || REORDERS.test(a.name);
    });
  });
}

/**
 * `svg` to read, never to show: the same tree, in a namespace that isn't SVG's. A browser applies
 * the styles of the SVG elements it parses, even here, and the page's policy has it report each.
 */
const parsed = (svg: string) => new DOMParser().parseFromString(svg.replace(/(<svg\b[^>]*?\sxmlns=")http:\/\/www\.w3\.org\/2000\/svg"/g, '$1urn:docsworth:read"'), "image/svg+xml");

/** Whether a block still waits for its diagram: on the page, and not a drawn one's source. */
const waits = (code: Element) => code.isConnected && !code.closest(".dw-diagram");

/** A drawing that passed every check. */
interface Drawing {
  svg: string;
  viewBox: string | null;
}

/** `svg` as `source`'s drawing, unless it could show something that isn't in it. */
function checked(svg: string, source: string): Drawing | null {
  const doc = parsed(svg);
  if (doc.documentElement.localName !== "svg" || holdsMore(doc) || !allQuoted(labelsOf(doc), source)) return null;
  return { svg, viewBox: doc.documentElement.getAttribute("viewBox") };
}

/** The first `MAX_DIAGRAMS` blocks under `root`, drawn or not, less those drawn. */
const blocksIn = (root: ParentNode) =>
  [...root.querySelectorAll(DIAGRAMS)]
    .map((code) => ({ code, source: code.textContent! }))
    .filter((b) => b.source.length <= MAX_SOURCE)
    .slice(0, MAX_DIAGRAMS)
    .filter((b) => !b.code.closest(".dw-diagram"));

/**
 * Draws each source, one after another, on a worker of its own. `wanted` is asked before each, and
 * `done` is told its drawing, or null where it has none to show. One that's late or too large ends it:
 * the worker goes, and `done` is never told of those after.
 */
async function drawEach(sources: readonly string[], start: () => Drawer, wanted: (i: number) => boolean, done: (i: number, drawing: Drawing | null) => void): Promise<void> {
  let drawer: Drawer | undefined;
  try {
    drawer = start();
    if (!(await answer(drawer, LOAD_MS))?.ready) return;
    for (const [i, source] of sources.entries()) {
      if (!wanted(i)) continue;
      const next = answer(drawer, DRAW_MS, true);
      drawer.postMessage(source);
      const a = await next;
      const failed = !a || (a.svg?.length ?? 0) > MAX_SVG;
      done(i, failed || a.svg === undefined ? null : checked(a.svg, source));
      if (failed) return;
    }
  } catch {
    // No worker here, or it failed: the blocks stay code.
  } finally {
    drawer?.terminate();
  }
}

/** Draws the `mermaid` blocks under `root`, those it can; resolves with how many. */
export async function drawDiagrams(root: ParentNode, start: () => Drawer = newWorker): Promise<number> {
  const blocks = blocksIn(root);
  if (!blocks.length) return 0;
  let drawn = 0;
  await drawEach(
    blocks.map((b) => b.source),
    start,
    (i) => waits(blocks[i]!.code),
    (i, drawing) => {
      const { code, source } = blocks[i]!;
      if (!drawing || !waits(code) || code.textContent !== source) return;
      show(code.parentElement!, drawing);
      drawn++;
    },
  );
  return drawn;
}

/** How long a preview's text stands unchanged before its new diagrams are drawn. */
export const PAUSE_MS = 600;

/**
 * Diagrams for a preview, which is rendered again at each change to its text. Tell it each time, once
 * the HTML is in place and before the browser paints: a block whose source is, to the character, one
 * already drawn gets that same figure back at once, and any other is code until the typing pauses. So a
 * diagram is only ever shown for the text it was made from.
 */
export function previewDiagrams(start: () => Drawer = newWorker): { rendered(root: ParentNode): void; stop(): void } {
  // By source: its drawing and the figures made of it (one for each block that has it), or null where
  // it has none to show. One not here was never tried.
  const known = new Map<string, { drawing: Drawing; figures: Element[] } | null>();
  let root: ParentNode | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = Promise.resolve();
  /** Puts in the figures there are; gives the sources not tried yet. */
  const place = (): Set<string> => {
    const untried = new Set<string>();
    for (const { code, source } of root ? blocksIn(root) : []) {
      const its = known.get(source);
      if (its === undefined) untried.add(source);
      if (!its) continue;
      const made = its.figures.find((f) => !f.isConnected);
      if (made) code.parentElement!.replaceWith(made);
      else its.figures.push(show(code.parentElement!, its.drawing, () => known.set(source, null)));
    }
    return untried;
  };
  const draw = async () => {
    const sources = [...place()];
    if (!sources.length) return;
    await drawEach(
      sources,
      start,
      (i) => place().has(sources[i]!),
      (i, drawing) => {
        known.set(sources[i]!, drawing && { drawing, figures: [] });
        place();
      },
    );
  };
  return {
    rendered(now) {
      root = now;
      clearTimeout(timer);
      const here = new Set([...root.querySelectorAll(DIAGRAMS)].map((code) => code.textContent));
      for (const source of known.keys()) if (!here.has(source)) known.delete(source);
      // One batch at a time: a second worker would only slow the first.
      if (place().size) timer = setTimeout(() => (last = last.then(draw)), PAUSE_MS);
    },
    /** Nothing more is asked for, by a batch under way or one still to come. */
    stop() {
      root = null;
    },
  };
}

/** Puts the drawn diagram where its block was, with the block under it, closed. `broken`: told if the browser can't show it. */
function show(pre: Element, { svg, viewBox }: Drawing, broken?: () => void): Element {
  const doc = pre.ownerDocument;
  const figure = doc.createElement("figure");
  figure.className = "dw-diagram";
  const img = doc.createElement("img");
  img.alt = "Diagram. Its source follows.";
  img.addEventListener(
    "error",
    () => {
      figure.replaceWith(pre);
      broken?.();
    },
    { once: true },
  );
  // At its own size, or the column's width if that's less: an SVG as wide as it's let be fills it.
  const [, , width = 0, height = 0] = (viewBox ?? "").trim().split(/[\s,]+/).map(Number);
  if (width > 0 && height > 0 && Math.max(width, height) <= MAX_SIDE) [img.width, img.height] = [Math.ceil(width), Math.ceil(height)];
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const source = doc.createElement("details");
  source.className = "dw-fold";
  const name = doc.createElement("summary");
  name.textContent = "Diagram source";
  pre.replaceWith(figure);
  source.append(name, pre);
  figure.append(img, source);
  return figure;
}
