// Fuzz: every admonition box the page view makes is one Docusaurus makes, with the same type,
// title and content, on random pages Docusaurus and CommonMark read alike: fences, titles,
// escapes, lists, quotes, code, tables and headings, with no line indented four spaces
// outside a list, and no ESM, expressions or JSX (MDX reads those; CommonMark doesn't).
//
//   npx tsx packages/ui/scripts/fuzz-admonitions.ts --docusaurus <site dir> --iterations 3000 --seed 1
//
// Docusaurus is run as its MDX loader runs it, from the site's node_modules (a Docusaurus 3
// site after `npm install`): its preprocessing (`mdx-code-block`s unwrapped, legacy titles
// rewritten), then remark with MDX, directives, its admonitions plugin, GFM and comments. A
// site's own `markdown.preprocessor` isn't applied. It loads that site's packages, so run it
// only on a checkout you trust.
//
// Titles and content are compared as words, each rendered by the page view: boxes made on one
// side; on the other, each block of Docusaurus's box rendered from its own source lines without
// boxes. So a difference that isn't a box's cancels out. Exits 1 and prints the page for any box the page view makes that Docusaurus
// doesn't, or whose type, title or content differs. Pages Docusaurus refuses are skipped and
// counted, and so are the boxes it makes that the page view leaves as text.
// Positive control: in admonitions.ts, match a closer to the innermost open box
// (`findLastIndex`), and this finds about 270 in 3,000 (273 with seed 1); as shipped, 0.
import { Window } from "happy-dom";
import { parseGfm } from "../../../src/core/gfm.js";
import { renderDocument, renderMarkdown } from "../src/markdown.js";
import { arg as value, loadDocusaurus } from "./docusaurus.js";

const site = value("docusaurus");
if (!site) {
  console.error("usage: fuzz-admonitions.ts --docusaurus <site dir> [--iterations n] [--seed n]");
  process.exit(2);
}
const iterations = Number(value("iterations") ?? 3000);
let seed = Number(value("seed") ?? 1);

// Docusaurus's pipeline, from the site's own packages.
const { req, load, preprocess, version } = loadDocusaurus(site);
type Processor = { use(plugin: unknown, options?: unknown): Processor; parse(text: string): Tree; run(tree: Tree): Promise<Tree> };
type Tree = { type: string; name?: string; children?: Tree[]; position?: { start: { line: number; offset: number }; end: { line: number; offset: number } }; data?: Record<string, unknown> };
const { unified } = (await load("unified")) as unknown as { unified: () => Processor };
const [remarkParse, remarkMdx, remarkDirective, remarkGfm, remarkComment] = await Promise.all(["remark-parse", "remark-mdx", "remark-directive", "remark-gfm", "@slorber/remark-comment"].map(async (n) => (await load(n)).default));
const admonitions = (req("@docusaurus/mdx-loader/lib/remark/admonitions") as { default: unknown }).default;

/** Each container directive's label, noted before the admonitions plugin takes it out. */
const LABEL = Symbol("label");
const noteLabels = () => (tree: Tree) => {
  const walk = (n: Tree) => {
    if (n.type === "containerDirective") {
      const first = n.children?.[0];
      if (first?.data?.directiveLabel) (n as Tree & { [LABEL]?: Tree["position"] })[LABEL] = first.position;
    }
    for (const c of n.children ?? []) walk(c);
  };
  walk(tree);
};
const processor = unified().use(remarkParse).use(remarkMdx).use(remarkDirective).use(noteLabels).use(admonitions).use(remarkGfm).use(remarkComment);

const STYLE: Record<string, string> = { note: "note", tip: "tip", info: "info", warning: "warning", danger: "danger", caution: "warning", secondary: "note", important: "info", success: "tip" };
const NAMES = Object.keys(STYLE);

interface Box {
  style: string;
  title: string;
  content: string;
}

const win = new Window();
const dom = (html: string) => {
  const div = win.document.createElement("div");
  div.innerHTML = html;
  return div;
};
const OPTS = { pagePath: "knowledge/a.md", pageIds: new Map<string, string>() };
const OPENER_LINE = new RegExp(`^\\s*:{3,}(?:${NAMES.join("|")})(.*)$`);
/**
 * Words, with closers taken out, and an opener, or a box's heading, as `§` and its title (none
 * for a default title): so a title that reads like a fence (`&#58;::tip`) isn't taken for one.
 */
function words(root: Element): string {
  for (const h of root.querySelectorAll(".dw-admonition-heading")) h.textContent = NAMES.includes(h.textContent ?? "") ? "§" : `§ ${h.textContent}`;
  const out: string[] = [];
  for (const line of (root.textContent ?? "").split("\n")) {
    if (/^\s*:{3,}\s*$/.test(line)) continue;
    const m = OPENER_LINE.exec(line);
    let s = m ? m[1]! : line;
    if (m) s = `§ ${s.startsWith("[") && s.trimEnd().endsWith("]") ? s.trimEnd().slice(1, -1) : s.trim()}`;
    out.push(...s.split(/\s+/).filter(Boolean));
  }
  return out.join(" ");
}
/** Source text as the page view renders it, without boxes. */
const plainWords = (md: string) => words(dom(renderDocument(parseGfm(md), OPTS)));
const textWords = (el: Element) => (el.textContent ?? "").split(/\s+/).filter(Boolean).join(" ");
/** A label's words as the page view renders them inline: after a word, so no block starts. */
const labelWords = (label: string) => textWords(dom(renderDocument(parseGfm(`§ ${label}`), OPTS))).replace(/^§ ?/, "");

/** The boxes Docusaurus makes of `md`, outermost first, or null if it refuses the page. */
async function theirs(md: string): Promise<Box[] | null> {
  const text = preprocess({ fileContent: md, filePath: "page.md", markdownConfig: { mdx1Compat: { comments: true, admonitions: true, headingIds: true } }, admonitions: true });
  let tree: Tree;
  try {
    tree = await processor.run(processor.parse(text));
  } catch {
    return null;
  }
  const lines = md.split("\n");
  const out: Box[] = [];
  const isBox = (n: Tree) => n.type === "containerDirective" && n.data?.hName === "admonition";
  const titleOf = (n: Tree) => {
    const label = (n as Tree & { [LABEL]?: Tree["position"] })[LABEL];
    // The label's position takes in its brackets.
    const labelText = label ? text.slice(label.start.offset, label.end.offset).replace(/^\[([\s\S]*)\]$/, "$1") : "";
    return labelText.trim() ? labelWords(labelText) : null;
  };
  // A box's content, block by block as Docusaurus split it, each block's lines rendered by the
  // page view (so a paragraph ends where micromark's does, at a fence); a box inside as `§`, its
  // title and its content, as words() reads the page view's.
  const contentWords = (children: Tree[]): string =>
    children
      .filter((c) => c.type !== "mdxAdmonitionTitle")
      .map((c) => {
        if (isBox(c)) {
          const title = titleOf(c);
          return ["§", title, contentWords(c.children ?? [])].filter(Boolean).join(" ");
        }
        return plainWords(lines.slice(c.position!.start.line - 1, c.position!.end.line).join("\n"));
      })
      .filter(Boolean)
      .join(" ");
  const walk = (n: Tree) => {
    if (isBox(n)) out.push({ style: STYLE[n.name!]!, title: titleOf(n) ?? n.name!, content: contentWords(n.children ?? []) });
    for (const c of n.children ?? []) walk(c);
  };
  walk(tree);
  return out;
}

/** The boxes the page view makes of `md`, outermost first. */
function ours(md: string): Box[] {
  return [...dom(renderMarkdown(md, OPTS)).querySelectorAll(".dw-admonition")].map((el) => {
    const [heading, content] = [...el.children];
    return {
      style: [...el.classList].find((c) => c !== "dw-admonition")!.replace("dw-admonition-", ""),
      title: textWords(heading!),
      content: content ? words(dom(content.innerHTML)) : "",
    };
  });
}

// mulberry32, as the other fuzzers.
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;

function page(): string {
  let n = 0;
  const word = () => `w${n++}`;
  const inline = () => pick([word, () => `${word()} ${word()}`, () => `*${word()}*`, () => `**${word()}**`, () => `\`${word()}\``, () => `[${word()}](https://example.com/${word()})`, () => `![${word()}](https://example.com/${word()}.png)`, () => `\\:::${word()}`, () => "&#58;::tip"])();
  const text = () => Array.from({ length: 1 + Math.floor(rand() * 3) }, inline).join(" ");
  const fence = () => ":".repeat(3 + Math.floor(rand() * 2));
  const indent = () => pick(["", "", "", " ", "  ", "   "]);
  const title = () => pick(["", "", `[${text()}]`, "[]", ` ${text()}`, `[${word()} [${word()}]]`]);
  const lines: string[] = [];
  for (let i = 0, count = 3 + Math.floor(rand() * 14); i < count; i++) {
    const r = rand();
    if (r < 0.2) lines.push(`${indent()}${fence()}${pick([...NAMES, ...NAMES, "details"])}${title()}`);
    else if (r < 0.38) lines.push(`${indent()}${fence()}`);
    else if (r < 0.58) lines.push(`${text()}${pick(["", "", "", "\\", "  ", "\\\\"])}`); // and a break: backslash, two spaces, or an escaped backslash
    else if (r < 0.7) lines.push("");
    else if (r < 0.75) lines.push(`${pick(["-", "*", "1.", "2."])} ${text()}`);
    else if (r < 0.78) lines.push(`> ${pick([text(), ":::tip", ":::"])}`);
    else if (r < 0.81) lines.push(`## ${text()}`);
    else if (r < 0.85) lines.push("```", pick([text(), ":::tip", ":::", ":::note Title"]), "```");
    else if (r < 0.88) lines.push("", `| ${word()} | ${word()} |`, "|---|---|", `| ${inline()} | ${word()} |`, "");
    else if (r < 0.9) lines.push(pick(["---", "***", "[d]: https://example.com/d", `[${word()}]: https://example.com/x`]));
    else lines.push(`${fence()}${pick(NAMES)}${title()}`, text(), fence());
  }
  return lines.join("\n");
}

const started = performance.now();
let compared = 0;
let refused = 0;
let made = 0;
let left = 0;
let mismatches = 0;
for (let i = 0; i < iterations; i++) {
  const md = page();
  const want = await theirs(md);
  if (!want) {
    refused++;
    continue;
  }
  compared++;
  const got = ours(md);
  made += got.length;
  // Ours must be theirs, in order, less any left as text.
  let j = 0;
  for (const box of got) {
    while (j < want.length && JSON.stringify(want[j]) !== JSON.stringify(box)) j++;
    if (j === want.length) {
      if (mismatches++ < 5) console.log(`a box Docusaurus doesn't make:\n${md}\n  ours:   ${JSON.stringify(got)}\n  theirs: ${JSON.stringify(want)}\n`);
      break;
    }
    j++;
  }
  left += Math.max(0, want.length - got.length);
}
const seconds = ((performance.now() - started) / 1000).toFixed(0);
console.log(`${iterations} pages, seed ${value("seed") ?? 1}, Docusaurus ${version}, ~${seconds} s: ${compared} compared (${refused} refused); ${made} boxes, ${mismatches} mismatch(es); ${left} of Docusaurus's left as text`);
process.exit(mismatches ? 1 : 0);
