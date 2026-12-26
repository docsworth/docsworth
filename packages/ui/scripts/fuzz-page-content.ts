// Fuzz: nothing the web app makes visible or clickable beyond CommonMark (task lists,
// strikethrough, bare URLs, alerts, collapsible sections) shows a reader a page they can't see.
//
//   npx tsx packages/ui/scripts/fuzz-page-content.ts --iterations 6000 --seed 1
//
// Each page references random pages in random forms (the ACL fuzz's, test/acl-oracle.ts), put in
// and around those constructs, and with paths their marks cut up. It's redacted as the server
// redacts it for a reader, then rendered as the web app renders it; what the result shows, and each
// address it links, is judged by the ACL fuzz's own reading. Exits 1 and prints the page for each
// that still reaches a hidden one. Positive control: `--no-redaction` finds thousands.
import { posix } from "node:path";
import { Window } from "happy-dom";
import { canSee, redactLinks } from "../../../src/core/acl.js";
import type { Repo } from "../../../src/core/repo.js";
import { FUZZ_IDENTITIES, fuzzRepo, NO_PAGES, NO_ROUTES, REPO_PATHS, routeRepo } from "../../../test/acl-fuzz-fixture.js";
import { body, leaks, type Rng, rng, routeBody, siteModel } from "../../../test/acl-oracle.js";
import { renderMarkdown } from "../src/markdown.js";

const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  const v = i > 0 ? Number(process.argv[i + 1]) : d;
  if (!Number.isInteger(v) || v < 0) {
    console.error(`--${name} must be a non-negative integer, got ${process.argv[i + 1]}`);
    process.exit(2);
  }
  return v;
};
const iterations = arg("iterations", 6000);
const seed = arg("seed", 1);
const show = arg("show", 5);
// One corpus alone (`--only routes`): each draws from the seed on its own, so three runs side by side find what one does.
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] ?? "" : undefined;
const redacting = !process.argv.includes("--no-redaction");

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const MARKS = ["~", "~~", "*", "**", "_", "~~~", "`"];
const BREAKS = ["<br>", "<br/>", "<BR />"];

/** `text` in one of the constructs, or after something that changes how its marks pair. */
const WRAPS: ((t: string, r: Rng) => string)[] = [
  (t) => t,
  (t) => `- [ ] ${t.replace(/\n/g, "\n  ")}`,
  (t) => `1. [x] ${t.replace(/\n/g, "\n   ")}`,
  (t) => `> [!NOTE]\n> ${t.replace(/\n/g, "\n> ")}`,
  (t) => `<details>\n<summary>more</summary>\n\n${t}\n\n</details>`,
  (t) => `<details open>\n<summary>more</summary>\n${t}\n</details>\n${t}`,
  (t) => `<details>\n<summary>${t.replace(/\n+/g, " ")}</summary>\n\nmore\n\n</details>`,
  (t) => `~~${t}~~`,
  (t, r) => `${pick(r, MARKS)}a ${t} b${pick(r, MARKS)}`,
  // A URL takes in the marks after it, so those that follow pair otherwise.
  (t, r) => `https://a.example/${pick(r, ["", "(", "x"])}${pick(r, [...MARKS, "[", "](", "\\", "<", "&"])}${t}`,
  (t, r) => `www.b.example/${pick(r, MARKS)} ${t}${pick(r, MARKS)}`,
  // A line break written as HTML, which the page view draws: in a cell, and between words.
  (t, r) => `| a | b |\n| --- | --- |\n| one${pick(r, BREAKS)}${t.replace(/\n+/g, pick(r, BREAKS))} | two |`,
  (t, r) => `one${pick(r, BREAKS)}${t}${pick(r, BREAKS)}two`,
];

/** Pages whose own names hold a mark: what a run of `_` leaves can be the name's. */
const MARKED = {
  "knowledge/_keys/hsm.md": "security",
  "knowledge/keys_/_vault_.md": "security",
  "knowledge/_/notes.md": "security",
  "knowledge/ops~old/x_.md": "security",
  "knowledge/_open/x_y.md": "internal",
};

/** A page's path as marks cut it up: what shows is the path, though the source never spells it. */
function cutUp(r: Rng, path: string): string {
  let out = path;
  // Past the 256 characters redaction pairs marks over, a third of the time.
  const far = "word ".repeat(r() < 0.34 ? 60 : 1);
  let before = "";
  let after = "";
  for (let n = 1 + Math.floor(r() * 2); n > 0; n--) {
    const mark = pick(r, ["~", "~~", "*", "**", "_", "__"]);
    // At a `_` of the name's own as often as not, for a run only part of which is a mark.
    const own = [...out.matchAll(/(?<=_)|(?=_)/g)].map((m) => m.index);
    const at = () => (own.length && r() < 0.5 ? pick(r, own) : Math.floor(r() * out.length));
    const [a, b] = [at(), at()].sort((x, y) => x - y) as [number, number];
    // Its other end beyond the path, a third of the time.
    const where = r();
    if (where < 0.17) {
      out = out.slice(0, a) + mark + out.slice(a);
      after += ` ${far}end${mark}`;
    } else if (where < 0.34) {
      out = out.slice(0, b) + mark + out.slice(b);
      before = `${mark}start ${far}${before}`;
    } else out = `${out.slice(0, a)}${mark}${out.slice(a, b)}${mark}${out.slice(b)}`;
  }
  // A break inside it, which shows it on two lines.
  if (r() < 0.2) {
    const at = Math.floor(r() * out.length);
    out = out.slice(0, at) + pick(r, BREAKS) + out.slice(at);
  }
  // A mark as a reference shows, and pairs with nothing.
  if (r() < 0.2) out = out.replace(/_/g, (m) => (r() < 0.5 ? "&#95;" : m));
  out = before + out + after;
  return pick(r, [out, `${pick(r, MARKS)}${far}${out}`, `${out} ${far}${pick(r, MARKS)}`, `See ${out}, then ${out}.`]);
}

const window = new Window();
/** What the HTML shows, a space between blocks, and the addresses it links. */
function reading(html: string): { text: string; links: string[] } {
  const root = window.document.createElement("div");
  root.innerHTML = html.replace(/<\/(?:p|li|h[1-6]|td|th|tr|pre|div|summary|blockquote)>|<br \/>/g, "\n$&");
  return { text: root.textContent ?? "", links: [...root.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? "") };
}

type Corpus = { name: string; repo: Repo; cleanup: () => void; text: (r: Rng, from: string, who: (typeof FUZZ_IDENTITIES)[number]) => string };
const classic = fuzzRepo();
const routes = routeRepo();
const marked = fuzzRepo(MARKED);
const all = (repo: Repo) => [...repo.pages.map((p) => p.path), ...repo.invalid.map((p) => p.path)];
const corpora: Corpus[] = [
  { name: "paths", ...classic, text: (r, from) => body(r, from, [...all(classic.repo), ...NO_PAGES], classic.repo.config.knowledge_root) },
  { name: "routes", ...routes, text: (r, from, who) => routeBody(r, from, [...all(routes.repo), ...NO_ROUTES, ...REPO_PATHS], siteModel(routes.repo, who)) },
  { name: "cut up", ...marked, text: (r) => cutUp(r, pick(r, [...Object.keys(MARKED), ...all(marked.repo).filter((p) => !/[\s()]/.test(p))])) },
];

if (only !== undefined && !corpora.some((c) => c.name === only)) {
  console.error(`--only must be one of ${corpora.map((c) => c.name).join(", ")}, got ${only}`);
  process.exit(2);
}

let found = 0;
const shown: string[] = [];
for (const c of corpora) {
  if (only !== undefined && c.name !== only) {
    c.cleanup();
    continue;
  }
  const r = rng(seed);
  const real = all(c.repo);
  const t0 = performance.now();
  const seen = { reaching: 0, sections: 0, struck: 0, linked: 0 };
  let leaked = 0;
  for (let i = 0; i < iterations; i++) {
    // happy-dom's trees live till the task ends.
    if (i % 100 === 99) await new Promise((done) => setImmediate(done));
    const who = pick(r, FUZZ_IDENTITIES);
    const from = pick(r, c.repo.pages).path;
    let md = c.text(r, from, who);
    for (let n = 1 + Math.floor(r() * 2); n > 0; n--) md = pick(r, WRAPS)(md, r);
    const pageIds = new Map(c.repo.pages.filter((p) => canSee(p, who)).map((p) => [p.path, p.id]));
    const html = renderMarkdown(redacting ? redactLinks(md, from, c.repo, who) : md, { pagePath: from, pageIds });
    if (html.includes("<details")) seen.sections++;
    if (html.includes("<del>")) seen.struck++;
    const { text, links } = reading(html);
    // Judged as Markdown that shows it: a fenced block, and a link to each address. A hidden page's own path
    // in the text always counts. An address no page has reveals none: a URL that raw HTML or a mark cut short,
    // say. Nor does one that names a page they can see, a `\` read as a `/` as a person reads it
    // (`…/team%20space%5Csecurity/x.md`, a Markdown address's `\` as it's drawn), though it ends as a hidden one's.
    const reveals = (address: string) => {
      const path = posix.normalize(address.replace(/\\/g, "/"));
      return !pageIds.has(path) && real.some((p) => path === p || path.endsWith(`/${p}`) || path.endsWith(`/${p.slice(c.repo.config.knowledge_root.length + 1)}`));
    };
    const judge = (as: string) =>
      leaks(as, from, c.repo, who).filter((l) => /a hidden page$|^text holds (?!a URL to )/.test(l) || reveals(l.replace(/, as a browser resolves it$/, "").replace(/^(?:text holds a URL to|.* →) /, "")));
    const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    const fenced = (shown: string) => `${fence}\n${shown}\n${fence}`;
    // What's drawn is decoded already: an `&` in it is one, and an address goes where it says (`…/main&sol;x/y.md`,
    // a bare URL, isn't `…/main/x/y.md`). A person may read a reference that code or such a URL shows either way: as
    // what it stands for, or as written, a path starting after its `;`; but one to a slash goes on with the path.
    const asDrawn = (s: string) => s.replace(/&/g, "&amp;");
    const left = judge(fenced(text));
    if (text.includes("&")) left.push(...judge(fenced(asDrawn(text.replace(/&(?:b?sol|#0*(?:47|92)|#x0*(?:2f|5c));/gi, "/")))));
    for (const href of links) {
      if (/^\/p\//.test(href)) continue; // a page in `pageIds`, which the reader can see
      seen.linked++;
      left.push(...judge(`[x](<${asDrawn(href.replace(/[<>\\]/g, encodeURIComponent))}>)`));
    }
    if (leaks(md, from, c.repo, who).length) seen.reaching++;
    if (left.length === 0) continue;
    leaked++;
    shown.push(`--- ${c.name}, ${from} as [${[...who.teams].join(",")}]\n${md}\n→ ${left.join("; ")}`);
  }
  found += leaked;
  console.log(
    `${c.name}: ${iterations} pages, seed ${seed}, ~${((performance.now() - t0) / 1000).toFixed(0)} s: ${seen.reaching} reach a hidden page as written, ${leaked} shown or linked after redaction; ${seen.sections} fold, ${seen.struck} strike, ${seen.linked} links`,
  );
  c.cleanup();
}
for (const s of shown.slice(0, show)) console.log(`\n${s}`);
process.exit(found ? 1 : 0);
