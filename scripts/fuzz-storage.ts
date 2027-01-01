// Fuzz: a page imported from Confluence says what it said, whatever its storage format holds.
//
//   npx tsx scripts/fuzz-storage.ts --iterations 20000 --seed 1
//
// Random storage documents: every element and macro the converter knows, nested in any order, their
// text made of what Markdown, GFM, HTML and CommonMark's entities give a meaning to, with tags left
// unclosed or closed twice. Each is converted as an import does, then read back with the page view's
// parser. The words of each text must all be there, in order, and the converter's own check
// (`same`) must agree. Every link written must lead where it was sent. Exits 1 and prints the
// document for a miss.
// Positive control: make `paragraph` (src/core/page-markdown.ts) return its first try, not read back,
// and this finds over a thousand in 2,000.
import { parseGfm } from "../src/core/gfm.js";
import { type Names, writePage } from "../src/core/page-markdown.js";
import { readStorage, wordsIn } from "../src/core/storage-blocks.js";
import { parseStorage } from "../src/core/storage-format.js";

const arg = (name: string, fallback: number) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const iterations = arg("iterations", 20_000);
const firstSeed = arg("seed", 1);

/** mulberry32: an LCG's low bits cycle, so nested choices would come in fixed patterns. */
function random(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

const BITS = [..."abcXYZ019    .,;:!?-+*_~`#|\\/()[]{}<>=&$%^@'\"\u00e9\u6f22", "**", "__", "~~", "``", "```", "---", "[y]", "](", "![", "[a]: b", "https://x.dev/_a_", "www.x.dev", "a@example.com", "1.", "2)", "# ", "> ", "- ", ":::note", "<b>", "</details>", "<!--", "&amp;", "&copy;", "&#42;", "\\|", "word", "two words", "\u{1f600}", "\u00a0", "\n", "  \n", "\t"];
const LINKS = ["https://x.dev/a", "https://x.dev/a_b(c)", "https://x.dev/?a=1&copy=2&copy;", "https://x.dev/a|b*c*", "https://x.dev/[x]`y`"];
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * A random document: `rand(n)` is below `n`. Confluence's own are well-formed; `broken` leaves tags open
 * and closes others twice, where what's promised is only that it ends, and soon.
 */
export function storageDocument(rand: (n: number) => number, broken = false): string {
  const pick = <T>(a: readonly T[]) => a[rand(a.length)]!;
  const text = () => Array.from({ length: 1 + rand(7) }, () => pick(BITS)).join("");
  const many = (n: number, f: () => string) => Array.from({ length: rand(n + 1) }, f).join("");
  const macro = (name: string, params: Record<string, string>, body: string) => `<ac:structured-macro ac:name="${name}">${Object.entries(params).map(([k, v]) => `<ac:parameter ac:name="${k}">${xml(v)}</ac:parameter>`).join("")}${body}</ac:structured-macro>`;
  const rich = (body: string) => `<ac:rich-text-body>${body}</ac:rich-text-body>`;
  const cdata = (s: string) => `<![CDATA[${s.replaceAll("]]>", "]] >")}]]>`;
  const inlines = (d: number): string => many(4, () => inline(d)) || xml(text());
  const inline = (d: number): string => {
    const n = d > 4 ? 0 : rand(20);
    const wrap = (name: string) => `<${name}>${inlines(d + 1)}</${name}>`;
    if (n < 7) return xml(text());
    if (n < 11) return wrap(pick(["strong", "em", "s", "span", "u", "b", "i", "del", "ac:inline-comment-marker"]));
    if (n === 11) return wrap(pick(["code", "tt"]));
    if (n === 12) return `<a href="${xml(pick(LINKS))}">${inlines(d + 1)}</a>`;
    if (n === 13) return "<br/>";
    if (n === 14) return `<ac:link><ri:page ri:content-title="${xml(text())}"/>${rand(2) ? `<ac:link-body>${inlines(d + 1)}</ac:link-body>` : `<ac:plain-text-link-body>${cdata(text())}</ac:plain-text-link-body>`}</ac:link>`;
    if (n === 15) return macro("status", { title: text() }, "");
    if (n === 16) return `<ac:image ac:alt="${xml(text())}"><ri:attachment ri:filename="a.png"/></ac:image>`;
    if (n === 17) return `<time datetime="2026-01-0${1 + rand(9)}"/>`;
    if (n === 18) return !broken || rand(4) ? block(d + 1) : pick(["<b>", "</p>", "</li>", "<", "</td>"]);
    return `<sup>${pick(["2", "th", "[1]"])}</sup>`;
  };
  const block = (d: number): string => {
    const n = d > 5 ? 0 : rand(18);
    if (n < 5) return `<p>${inlines(d)}</p>`;
    if (n < 7) {
      const h = `h${1 + rand(6)}`;
      return `<${h}>${inlines(d)}</${h}>`;
    }
    if (n < 10) {
      const name = pick(["ul", "ol"]);
      return `<${name}${rand(3) ? "" : ' start="7"'}>${many(4, () => `<li>${rand(3) ? inlines(d + 1) : ""}${rand(2) ? "" : blocks(d + 1)}</li>`)}</${name}>`;
    }
    if (n === 10) return `<ac:task-list>${many(3, () => `<ac:task><ac:task-id>1</ac:task-id><ac:task-status>${pick(["complete", "incomplete"])}</ac:task-status><ac:task-body>${inlines(d + 1)}</ac:task-body></ac:task>`)}</ac:task-list>`;
    if (n < 13) {
      const cell = () => {
        const name = pick(["td", "th"]);
        return `<${name}${rand(5) ? "" : ` colspan="${rand(4)}"`}${rand(5) ? "" : ` rowspan="${rand(4)}"`}>${rand(2) ? inlines(d + 1) : blocks(d + 1)}</${name}>`;
      };
      return `<table><tbody>${many(4, () => `<tr>${many(4, cell)}</tr>`)}</tbody></table>`;
    }
    if (n === 13) return macro("code", { language: pick(["bash", "c#", "`x`", "none"]), ...(rand(2) ? { title: text() } : {}) }, `<ac:plain-text-body>${cdata(many(6, () => text()))}</ac:plain-text-body>`);
    if (n === 14) return macro(pick(["info", "note", "tip", "warning", "panel"]), rand(2) ? { title: text() } : {}, rich(blocks(d + 1)));
    if (n === 15) return macro("expand", { title: text() }, rich(blocks(d + 1)));
    if (n === 16) return rand(3) ? `<blockquote>${blocks(d + 1)}</blockquote>` : `<pre>${rand(2) ? xml(many(6, text)) : inlines(d + 1)}</pre>`;
    return pick(["<hr/>", macro("gallery", {}, ""), `<ac:layout><ac:layout-section><ac:layout-cell>${blocks(d + 1)}</ac:layout-cell></ac:layout-section></ac:layout>`]);
  };
  const blocks = (d: number): string => many(3, () => block(d));
  return blocks(0) + block(0);
}

/** As it's compared: raised digits as digits, and no space, since those are a line's or a cell's. */
const squeezed = (s: string) => s.normalize("NFKC").replace(/\s+/g, "");

/** What's wrong with how `storage` converts, or null. Of one that's `broken`, only that it converts: an import says to compare it. */
export function missIn(storage: string, broken = false): string | null {
  const sent: string[] = [];
  const names: Names = {
    link: (r) => {
      const to = "url" in r ? r.url : "page" in r ? "../other-page.md" : "#a";
      sent.push(to);
      return { to };
    },
    image: () => ({ to: "page.assets/a.png" }),
    user: () => "Ada",
    children: () => [],
  };
  const { body, same } = writePage("Title", readStorage(storage), names);
  let shown = "";
  const links = new Map<string, string>(); // each destination, and the text of a link to it
  const walker = parseGfm(body).walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (!e.entering) continue;
    if (/^(?:text|code|code_block)$/.test(e.node.type)) shown += e.node.literal ?? "";
    if (e.node.type === "link") links.set(e.node.destination ?? "", e.node.firstChild?.literal ?? "");
  }
  if (broken) return null;
  if (!same) return "the page's own check says it reads differently";
  const have = squeezed(shown);
  let at = 0;
  for (const text of wordsIn(parseStorage(storage))) {
    // At an item's start, `[x]` is a task's box, as it is on GitHub.
    for (const word of text.replace(/^\s*\[[ x]\](?=\s)/i, "").split(/\s+/)) {
      const w = squeezed(word);
      const next = w ? have.indexOf(w, at) : at;
      if (next < 0) return `lost: ${JSON.stringify(word)}`;
      at = next + w.length;
    }
  }
  const decode = (u: string) => u.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
  const known = new Set(sent.map(decode));
  // A URL in the text is a link as it stands, and is its own text.
  for (const [to, text] of links) if (!known.has(decode(to)) && !/^(?:https?:\/\/|www\.)/i.test(text)) return `a link to ${to}, which the document doesn't have`;
  return null;
}

if (process.argv[1]?.endsWith("fuzz-storage.ts")) {
  const started = Date.now();
  const distinct = new Set<string>();
  let misses = 0;
  let chars = 0;
  for (let i = 0; i < iterations; i++) {
    const broken = i % 10 === 9;
    const doc = storageDocument(random(firstSeed * 1_000_003 + i), broken);
    distinct.add(doc);
    chars += doc.length;
    let miss: string | null;
    try {
      miss = missIn(doc, broken);
    } catch (err) {
      miss = `threw: ${(err as Error).stack}`;
    }
    if (!miss) continue;
    if (++misses > 4 || doc.length > 20_000) continue;
    // Shrunk: pieces taken out while it still misses.
    let small = doc;
    for (let size = Math.ceil(small.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
      for (let at = 0; at + size <= small.length; ) {
        const next = small.slice(0, at) + small.slice(at + size);
        let still = false;
        try {
          still = missIn(next, broken)?.slice(0, 5) === miss.slice(0, 5);
        } catch {
          still = miss.startsWith("threw");
        }
        if (still) small = next;
        else at += size;
      }
    }
    console.log(`MISS (seed ${firstSeed}, document ${i}): ${miss}\n  ${JSON.stringify(small)}\n  → ${(() => { try { return missIn(small, broken); } catch (e) { return String(e); } })()}`);
  }
  console.log(`${iterations} documents (${distinct.size} distinct, ${Math.round(chars / 1000)} KB), seed ${firstSeed}, ${Math.round((Date.now() - started) / 1000)} s: ${misses} miss(es)`);
  process.exitCode = misses ? 1 : 0;
}
