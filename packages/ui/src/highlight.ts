import type { highlightCode } from "@lezer/highlight";

/**
 * Syntax highlighting for the page view's code blocks, by the fence's language: JavaScript, JSON,
 * TypeScript, JSX, CSS and HTML. Nothing of it loads until a page has a block in one of them; then
 * Lezer's highlighter and that language's grammar, each a chunk of its own, apart from the editor.
 *
 * It reads only a block's text and puts back that same text, as text nodes in spans with Lezer's
 * `tok-*` classes, so a block reads and copies as before. Other languages stay plain, and so do a
 * block past `MAX_BLOCK` characters and any past what's left of `MAX_PAGE` on its page.
 *
 * Some text takes Lezer's grammars far longer than its length: each `<` of a run opens a JSX
 * element, and the cost of a step grows with how many are open (4,000 take 200 ms and 260 MB, and
 * 50,000 exhaust a 4 GB heap); an unclosed `/*` repeated is rescanned to the end each time. So a
 * page's blocks parse and highlight within `PARSE_MS` in all, checked before every parse step and
 * every 128 nodes built: the block that runs past it, and every block after, stays plain. And
 * deep nesting can overflow the stack as Lezer builds its tree (6,500 open `<a>` in HTML): a block
 * a grammar throws on stays plain.
 */

export const MAX_BLOCK = 20_000;
export const MAX_PAGE = 100_000;
export const PARSE_MS = 50;

/** A page's `mermaid` blocks, which `./diagrams.ts` draws. */
export const DIAGRAMS = 'pre > code[class="language-mermaid" i]';

type Tree = Parameters<typeof highlightCode>[1];
interface Grammar {
  startParse(text: string): { advance(): Tree | null };
}

const javascript = (dialect?: string) => async (): Promise<Grammar> => {
  const { parser } = await import("@lezer/javascript");
  return dialect ? parser.configure({ dialect }) : parser;
};
// HTML's script and style elements, read by JavaScript's and CSS's grammars.
const html = async (): Promise<Grammar> => {
  const [{ parser, configureNesting }, js, css] = await Promise.all([import("@lezer/html"), import("@lezer/javascript"), import("@lezer/css")]);
  return parser.configure({ wrap: configureNesting([{ tag: "script", parser: js.parser }, { tag: "style", parser: css.parser }]) });
};

// By the fence's first word, lower-cased. A Map, so a name such as `constructor` is no language.
const LANGUAGES = new Map<string, () => Promise<Grammar>>([
  ...["js", "javascript", "mjs", "cjs", "json", "jsonc", "json5"].map((n) => [n, javascript()] as const),
  ["jsx", javascript("jsx")],
  ...["ts", "typescript", "mts", "cts"].map((n) => [n, javascript("ts")] as const),
  ["tsx", javascript("jsx ts")],
  ["css", async () => (await import("@lezer/css")).parser],
  ...["html", "htm"].map((n) => [n, html] as const),
]);

// Each language's grammar, loaded once; one that failed to load is asked again next time.
const loaded = new Map<string, Promise<Grammar | null>>();
function grammar(lang: string): Promise<Grammar | null> {
  let g = loaded.get(lang);
  if (!g) {
    g = LANGUAGES.get(lang)!().catch(() => {
      loaded.delete(lang);
      return null;
    });
    loaded.set(lang, g);
  }
  return g;
}

/** A code block's language, if it's one highlighted: commonmark.js writes it as `language-<word>`. */
function languageOf(code: Element): string | null {
  const name = [...code.classList].find((c) => c.startsWith("language-"));
  const lang = name?.slice("language-".length).toLowerCase();
  return lang !== undefined && LANGUAGES.has(lang) ? lang : null;
}

/** Only a block as rendered: its text a single text node, so one already highlighted is left. */
const asRendered = (code: Element) => code.childNodes.length === 1 && code.firstChild!.nodeType === 3; // a text node

/** Thrown once the page's time is spent, while a block parses or its spans are built. */
const LATE = new Error("the page's time is spent");

/** Parses `text`, asking `late` before every step. */
function parseBy(grammar: Grammar, text: string, late: () => boolean): Tree {
  const parse = grammar.startParse(text);
  for (;;) {
    if (late()) throw LATE;
    const tree = parse.advance();
    if (tree) return tree;
  }
}

/**
 * `text` as Lezer's tokens: text nodes, those it marks in spans of its `tok-*` classes. Asks `late`
 * every 128 nodes, line breaks among them (Lezer hands those over apart from the text).
 */
function spans(text: string, tree: Tree, lezer: typeof import("@lezer/highlight"), doc: Document, late: () => boolean): DocumentFragment {
  const out = doc.createDocumentFragment();
  let nodes = 0;
  const add = (node: Node | string) => {
    if (++nodes % 128 === 0 && late()) throw LATE;
    out.append(node);
  };
  lezer.highlightCode(
    text,
    tree,
    lezer.classHighlighter,
    (piece, classes) => {
      if (!classes) return add(piece);
      const span = doc.createElement("span");
      span.className = classes;
      span.textContent = piece;
      add(span);
    },
    () => add("\n"),
  );
  return out;
}

/**
 * Highlights the code blocks under `root` whose language it knows; resolves with how many. A block
 * that changed or left the page while its grammar loaded is left as it is. `now` is the clock the
 * page's time is measured by (a test's own).
 */
export async function highlightIn(root: ParentNode, now: () => number = () => performance.now()): Promise<number> {
  // Its `mermaid` blocks become diagrams, on their own time. Here because the web app calls this for
  // each page it shows, and the extension, which mustn't carry Mermaid, never does.
  if (root.querySelector(DIAGRAMS)) void import("./diagrams.js").then((d) => d.drawDiagrams(root)).catch(() => {});
  const blocks: { code: Element; text: string; lang: string }[] = [];
  let budget = MAX_PAGE;
  for (const code of root.querySelectorAll("pre > code")) {
    const lang = languageOf(code);
    if (!lang) continue;
    const text = code.textContent!;
    if (text.length > MAX_BLOCK || text.length > budget) continue;
    budget -= text.length;
    blocks.push({ code, text, lang });
  }
  if (!blocks.length) return 0;
  let lezer: typeof import("@lezer/highlight");
  try {
    lezer = await import("@lezer/highlight");
  } catch {
    return 0;
  }
  let done = 0;
  let spent = 0; // parsing, building the spans and putting them in: not the time a grammar takes to load
  for (const { code, text, lang } of blocks) {
    const parser = await grammar(lang);
    if (!parser || !code.isConnected || !asRendered(code) || code.textContent !== text) continue;
    const start = now();
    const late = () => now() - start + spent > PARSE_MS;
    let timeUp = false;
    try {
      code.replaceChildren(spans(text, parseBy(parser, text, late), lezer, code.ownerDocument, late));
      done++;
    } catch (e) {
      // Out of time, or Lezer overflowed the stack on deep nesting (6,500 open `<a>` in HTML): plain.
      timeUp = e === LATE;
    }
    spent += now() - start;
    // The page's time is spent: this block and the rest stay plain, their grammars unloaded.
    if (timeUp) break;
  }
  return done;
}
