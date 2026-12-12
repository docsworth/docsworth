// A long run of move.ts's link rewriting against an oracle written apart from it: commonmark.js's
// HTML, read by an HTML5 parser (domino), each href and src resolved as a browser resolves it
// (WHATWG URL) from where the page is before the move and after it. A rewrite must make every link
// name the same file, with the same query and fragment, and change nothing else the page renders;
// a refusal is allowed (and counted). The suite's property test runs the same generator, shorter.
//
//   npx tsx scripts/fuzz-move-links.ts --iterations 20000 --seed 1

import { posix } from "node:path";
import { pathToFileURL } from "node:url";
import { createDocument } from "@mixmark-io/domino";
import { HtmlRenderer, Parser } from "commonmark";
import { planMoves, rewriteLinks } from "../src/core/move.js";

export type Rand = () => number;
/** mulberry32: a small seeded generator, so a miss can be replayed. */
export function seeded(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: Rand, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

const ROOT = "knowledge";
// Directories and names a link has to escape, and two (`#`, `?`) no link here can name.
const DIRS = ["", "runbooks", "runbooks/db", "guides", "ops/deep/er", "a b", "(x)", "ünï"];
const NAMES = ["page", "deploy", "my page", "p(1)", "ünï", "a%b", "x_y.z", "a&b", "q#h", "q?s", "[b]", "tick`s"];
const SAFE_DIRS = ["", "runbooks", "runbooks/db", "guides", "ops/deep/er", "Ops", "a.b"];
const SAFE_NAMES = ["page", "deploy", "new-name", "x_y.z", "Rotate"];

const repoPath = (dir: string, name: string, ext = ".md") => posix.join(ROOT, dir, `${name}${ext}`);

/** A destination for `target` written from `at`, in one of the forms a person writes. */
function destination(r: Rand, at: string, target: string): { dest: string; angle: boolean } {
  const rootRelative = r() < 0.2;
  let path = rootRelative ? `/${target}` : posix.relative(posix.dirname(at), target);
  if (!rootRelative && r() < 0.2) path = `./${path}`;
  if (!rootRelative && r() < 0.1 && path.includes("/")) path = path.replace("/", "/zz/../");
  const encode = r() < 0.6;
  const segs = path.split("/").map((s) => (encode ? encodeURI(s).replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/#/g, "%23").replace(/\?/g, "%3F") : s));
  let dest = segs.join("/");
  const suffix = pick(r, ["", "", "", "#section", "?q=1", "#a?b", "#Ünï"]);
  const angle = !encode || r() < 0.2;
  dest += suffix;
  return { dest, angle };
}

/** One link to `target` from a text at `at`, in some markdown form (some aren't links at all). */
function link(r: Rand, at: string, target: string, n: number): { inline: string; defs: string } {
  const { dest, angle } = destination(r, at, target);
  const written = angle ? `<${dest.replace(/[<>\n]/g, "")}>` : dest.replace(/[ <>]/g, encodeURIComponent);
  const title = r() < 0.2 ? ` "A title"` : "";
  switch (Math.floor(r() * 7)) {
    case 0:
      return { inline: `[text ${n}](${written}${title})`, defs: "" };
    case 1:
      return { inline: `![alt ${n}](${written}${title})`, defs: "" };
    case 2:
      return { inline: `[text ${n}][ref${n}]`, defs: `[ref${n}]: ${written}${title}\n` };
    case 3:
      return { inline: `\`[in code](${written})\``, defs: "" };
    case 4:
      return { inline: `[nested [brackets]](${written})`, defs: "" };
    case 5:
      return { inline: `[a](https://example.com/${encodeURI(posix.basename(target))})`, defs: "" };
    default:
      return { inline: `[here](#local-${n})`, defs: "" };
  }
}

export interface MoveCase {
  from: string;
  to: string;
  assets: string[];
  /** A page that links to the moved one, and stays. */
  linker: string;
  moved: string;
  linkerBody: string;
}

/** A page, where it moves, its attachments, and a body for it and for a page that links to it. */
export function randomCase(r: Rand): MoveCase {
  const from = repoPath(pick(r, DIRS), pick(r, NAMES));
  let to = repoPath(pick(r, SAFE_DIRS), pick(r, SAFE_NAMES));
  if (to === from) to = repoPath("moved", "page");
  const dir = `${from.slice(0, -3)}.assets`;
  const assets = [`${dir}/diagram.png`, `${dir}/sub/shot (1).jpg`];
  const linker = repoPath(pick(r, DIRS), pick(r, NAMES.filter((n) => n !== posix.basename(from, ".md"))));
  const others = [repoPath(pick(r, DIRS), pick(r, NAMES)), repoPath(pick(r, DIRS), pick(r, NAMES), ".pdf"), linker];
  const body = (at: string) => {
    const targets = [from, from, ...assets, ...others];
    const parts: string[] = [];
    let defs = "";
    const n = 1 + Math.floor(r() * 6);
    for (let i = 0; i < n; i++) {
      const l = link(r, at, pick(r, targets), i);
      parts.push(`Some text ${l.inline} more.`);
      defs += l.defs;
    }
    const fence = r() < 0.2 ? `\n\`\`\`\n[fenced](${posix.relative(posix.dirname(at), from)})\n\`\`\`\n` : "";
    return `# Title\n\n${parts.join("\n\n")}\n${fence}\n${defs}`;
  };
  return { from, to, assets, linker, moved: body(from), linkerBody: body(linker) };
}

/** Each href and src, resolved as a browser resolves it from `at`: a repo path with its query and fragment, or the URL. */
function browserReadings(markdown: string, at: string, moves: ReadonlyMap<string, string>): { links: string[]; rest: string } {
  const html = new HtmlRenderer().render(new Parser().parse(markdown));
  const doc = createDocument(`<!doctype html><body>${html}</body>`);
  const links: string[] = [];
  for (const el of Array.from(doc.querySelectorAll("a, img"))) {
    const attr = el.tagName === "IMG" ? "src" : "href";
    const v = el.getAttribute(attr);
    if (v === null) continue;
    links.push(readAsBrowser(v, at, moves));
    (el as unknown as { setAttribute(name: string, value: string): void }).setAttribute(attr, "");
  }
  return { links, rest: (doc.body as unknown as { innerHTML: string }).innerHTML };
}

function readAsBrowser(v: string, at: string, moves: ReadonlyMap<string, string>): string {
  let u: URL;
  try {
    // The page's own URL: its path, each segment encoded, so a `#` or `?` in a name is part of it.
    u = new URL(v, `http://repo.invalid/${at.split("/").map(encodeURIComponent).join("/")}`);
  } catch {
    return `unparsable: ${v}`;
  }
  if (u.origin !== "http://repo.invalid") return `elsewhere: ${u.href}`;
  const path = u.pathname
    .slice(1)
    .split("/")
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    })
    .join("/");
  return `${moves.get(path) ?? path}${u.search}${u.hash}`;
}

export interface Verdict {
  rewritten: number;
  refused: number;
  misses: string[];
}

/** Rewrite both texts, and hold each rewrite to the oracle. */
export function checkCase(c: MoveCase): Verdict {
  const moves = planMoves(c.from, c.to, c.assets);
  const v: Verdict = { rewritten: 0, refused: 0, misses: [] };
  for (const [body, from, to] of [
    [c.moved, c.from, c.to],
    [c.linkerBody, c.linker, c.linker],
  ] as const) {
    const r = rewriteLinks(body, from, to, moves);
    if ("refused" in r) {
      v.refused++;
      continue;
    }
    v.rewritten += r.rewritten;
    const before = browserReadings(body, from, moves);
    const after = browserReadings(r.body, to, new Map());
    if (before.rest !== after.rest) v.misses.push(`changed what renders besides links\n--- before (${from})\n${body}\n--- after (${to})\n${r.body}`);
    else if (before.links.join("\n") !== after.links.join("\n"))
      v.misses.push(`a link names another file\n--- before (${from})\n${body}\n--- after (${to})\n${r.body}\n--- readings\n${before.links.join("\n")}\n---\n${after.links.join("\n")}`);
  }
  return v;
}

/** `iterations` cases from `seed`: the totals, and the misses. */
export function run(iterations: number, seed: number): Verdict & { cases: number } {
  const r = seeded(seed);
  const total = { rewritten: 0, refused: 0, misses: [] as string[], cases: 0 };
  for (let i = 0; i < iterations; i++) {
    const v = checkCase(randomCase(r));
    total.cases++;
    total.rewritten += v.rewritten;
    total.refused += v.refused;
    total.misses.push(...v.misses);
  }
  return total;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const arg = (name: string, d: number) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? Number(process.argv[i + 1]) : d;
  };
  const iterations = arg("iterations", 20000);
  const seed = arg("seed", 1);
  const started = Date.now();
  const t = run(iterations, seed);
  console.log(`${t.cases} moves (${t.cases * 2} texts), seed ${seed}, ~${Math.round((Date.now() - started) / 1000)} s: ${t.rewritten} links rewritten, ${t.refused} text(s) refused; ${t.misses.length} miss(es)`);
  for (const m of t.misses.slice(0, 3)) console.log(`\n${m}`);
  process.exitCode = t.misses.length ? 1 : 0;
}
