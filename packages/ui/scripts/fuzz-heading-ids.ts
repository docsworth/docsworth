// Fuzz: every h2–h6 id the page view gives is the one Docusaurus gives, in order, on random pages
// of headings: ATX and setext, in lists, quotes and boxes, with explicit ids (`{#id}` and
// `\{#id\}`), escapes, entities, code, emphasis, links, images and `<kbd>`. No braces outside an
// id, no line indented four spaces, and no ESM, expressions or JSX but `<kbd>` (MDX reads those;
// CommonMark doesn't).
//
//   npx tsx packages/ui/scripts/fuzz-heading-ids.ts --docusaurus <site dir> --iterations 3000 --seed 1
//
// Docusaurus is run as its MDX loader runs it, from the site's node_modules: its preprocessing,
// then its own processor with its default remark plugins (headings, emoji, admonitions, GFM,
// comments), read once its headings plugin has given each heading its id. A site's own plugins
// and `markdown.preprocessor` aren't applied.
//
// Where Docusaurus's id is empty, or one the page view may not give (outside the alphabet an id
// may hold, or over its length), the page view gives none, or the id trimmed (Docusaurus 3.10
// trims, 3.9 doesn't). Anything else, and any other id that differs, is a mismatch: the page is
// printed, and the run exits 1. Pages Docusaurus refuses are skipped and counted: most hold an
// id on a heading in a list or quote, which its preprocessor doesn't escape for MDX.
//
// Left out, as differences the page view keeps (each found by this fuzz or by reading the code):
//   - a letter straight after `:` (`word:word`): to Docusaurus a text directive, which it leaves
//     out of the id; the page view keeps the text, as it shows it;
//   - a footnote reference (`## Foo[^1]`): Docusaurus leaves it out (`foo`); CommonMark reads a
//     definition `[^1]: …` as a link's, so the page view slugs `foo1`;
//   - an id in a comment (`{/* #id */}`, `<!-- #id -->`), which Docusaurus 3.10 reads.
// Positive control: in headings.ts, don't count an h1's slug (`heading.level === 1 ? "" :`
// before `slug(text)`), and this finds 7 in 3,000 with seed 1; as shipped, 0.
import { parseGfm } from "../../../src/core/gfm.js";
import { regroupAdmonitions } from "../src/admonitions.js";
import { assignHeadingIds, isHeadingId } from "../src/headings.js";
import { arg, loadDocusaurus } from "./docusaurus.js";

const site = arg("docusaurus");
if (!site) {
  console.error("usage: fuzz-heading-ids.ts --docusaurus <site dir> [--iterations n] [--seed n]");
  process.exit(2);
}
const iterations = Number(arg("iterations") ?? 3000);
let seed = Number(arg("seed") ?? 1);
const { req, preprocess, version } = loadDocusaurus(site);

type Tree = { type: string; depth?: number; children?: Tree[]; data?: { id?: string; hProperties?: { id?: string } } };
type File = { data: Record<string, unknown> };
/** Each h2–h6's id, in order, once Docusaurus's headings plugin has run: "" for an empty one (its Heading drops it), null for none. */
const capture = () => (tree: Tree, file: File) => {
  const ids: (string | null)[] = [];
  const walk = (n: Tree) => {
    if (n.type === "heading" && (n.depth ?? 1) >= 2) ids.push(n.data?.hProperties?.id ?? null);
    for (const c of n.children ?? []) walk(c);
  };
  walk(tree);
  file.data.headingIds = ids;
};
const { createProcessorUncached } = req("@docusaurus/mdx-loader/lib/processor") as {
  createProcessorUncached: (p: unknown) => Promise<{ process: (f: { content: string; filePath: string; frontMatter: object; compilerName: string }) => Promise<{ data: Record<string, unknown> }> }>;
};
const processor = await createProcessorUncached({
  format: "mdx",
  options: {
    admonitions: true,
    markdownConfig: {
      format: "mdx",
      mermaid: false,
      emoji: true,
      mdx1Compat: { comments: true, admonitions: true, headingIds: true },
      anchors: { maintainCase: false },
      hooks: { onBrokenMarkdownLinks: "ignore", onBrokenMarkdownImages: "ignore" },
    },
    remarkPlugins: [capture],
    rehypePlugins: [],
    recmaPlugins: [],
    beforeDefaultRemarkPlugins: [],
    beforeDefaultRehypePlugins: [],
    staticDirs: [],
    siteDir: site,
    removeContentTitle: false,
  },
});

async function theirs(md: string): Promise<(string | null)[] | null> {
  const content = preprocess({ fileContent: md, filePath: "page.md", markdownConfig: { mdx1Compat: { comments: true, admonitions: true, headingIds: true } }, admonitions: true });
  try {
    const out = await processor.process({ content, filePath: "page.md", frontMatter: {}, compilerName: "client" });
    return out.data.headingIds as (string | null)[];
  } catch {
    return null;
  }
}

function ours(md: string): (string | null)[] {
  const doc = parseGfm(md);
  regroupAdmonitions(doc, md);
  const ids = assignHeadingIds(doc);
  const out: (string | null)[] = [];
  const w = doc.walker();
  for (let e = w.next(); e; e = w.next()) if (e.entering && e.node.type === "heading" && e.node.level >= 2) out.push(ids.get(e.node) ?? null);
  return out;
}

// mulberry32, as the other fuzzers.
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
const WORDS = [
  "Setup", "setup", "a", "a", "Größe", "設定", "x_y", "API keys", "`code`", "`__proto__`", "*em*", "**strong**", "_under_",
  "[link](https://example.com)", "![img](https://example.com/x.png)", "<kbd>K</kbd>", "&amp;", "&eacute;", "!!!", "a\\_b",
  "Top", ":tada:", "1.5", "a-b", "x--y", "C++", "émoji \u{1f389}", "a/b", "'quote'", "\"dq\"", "(paren)", "100%",
  "a.b", "Ⓐ", "مَر", "ÀÉ", "über", "--", "_", "a  b",
] as const;
const IDS = [" {#setup}", " {#api_keys}", " \\{#x\\}", " {#a.b}", " {#b c}", " {#}x}", " {# spaced }", " {#a\\_b}", " {#caf&eacute;}", " {#Mixed-Case}", "{#tight}", " {#größe}"] as const;
/**
 * A few words. A letter straight after `:` is a text directive to Docusaurus (remark-directive),
 * left out of its id, so `:tada:` always has a space after it: see the documented differences.
 */
function text(): string {
  let out = "";
  for (let i = 0, n = 1 + Math.floor(rand() * 3); i < n; i++) {
    const word = pick(WORDS);
    out += i === 0 ? word : `${out.endsWith(":") ? " " : pick([" ", " ", " ", "-", ""])}${word}`;
  }
  return out;
}
const id = () => (rand() < 0.25 ? pick(IDS) : "");
function page(): string {
  const lines: string[] = [];
  for (let i = 0, n = 1 + Math.floor(rand() * 10); i < n; i++) {
    const r = rand();
    if (r < 0.45) lines.push(`${"#".repeat(1 + Math.floor(rand() * 6))} ${text()}${id()}`);
    else if (r < 0.55) lines.push(text(), ...(rand() < 0.3 ? [`${text()}${rand() < 0.3 ? " \\{#setext\\}" : ""}`] : []), pick(["---", "==="]));
    else if (r < 0.62) lines.push(`- ## ${text()}${id()}`);
    else if (r < 0.67) lines.push(`> ## ${text()}${id()}`);
    else if (r < 0.74) lines.push(`:::${pick(["note", "tip"])}${pick(["", `[${text()}]`])}`, "", `## ${text()}${id()}`, "", ":::");
    else lines.push(text());
    lines.push("");
  }
  return lines.join("\n");
}

let compared = 0, refused = 0, headings = 0, mismatches = 0;
const t0 = performance.now();
for (let i = 0; i < iterations; i++) {
  const md = page();
  const want = await theirs(md);
  if (want === null) {
    refused++;
    continue;
  }
  compared++;
  const got = ours(md);
  headings += want.length;
  // Where Docusaurus's id is empty, or one the page view may not give (outside the alphabet or
  // too long), the page view gives none, or (Docusaurus 3.10's trim, on a 3.9 site) the trimmed id.
  const fine = (a: string | null, b: string | null) => a === b || ((b === null || b === "" || !isHeadingId(b)) && (a === null || (b !== null && a === b.trim())));
  if (got.length !== want.length || got.some((g, k) => !fine(g, want[k] ?? null))) {
    mismatches++;
    if (mismatches <= 8) console.log(`--- mismatch\n${md}\n  ours   ${JSON.stringify(got)}\n  theirs ${JSON.stringify(want)}`);
  }
}
console.log(`${iterations} pages, seed ${arg("seed") ?? 1}, Docusaurus ${version}, ~${Math.round((performance.now() - t0) / 1000)} s: ${compared} compared (${refused} refused); ${headings} h2–h6, ${mismatches} mismatch(es)`);
process.exit(mismatches ? 1 : 0);
