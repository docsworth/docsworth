// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { beforeAll, describe, expect, it } from "vitest";
import { readGapBreak } from "../scripts/codemirror-gap-break.mjs";

// Reading a page loads no editor code: CodeMirror and the edit screen are chunks of their own,
// loaded the first time someone edits. Built with the app's own Vite config, in memory.

const WEB = fileURLToPath(new URL("..", import.meta.url));

interface Chunk {
  type: "chunk";
  fileName: string;
  isEntry: boolean;
  imports: string[];
  dynamicImports: string[];
  moduleIds: string[];
  code: string;
}

interface Asset {
  type: "asset";
  fileName: string;
  source: string | Uint8Array;
}

async function built(): Promise<(Chunk | Asset)[]> {
  const outDir = mkdtempSync(join(tmpdir(), "docsworth-web-build-"));
  // As it's shipped: Vitest's own `test` gives other chunks.
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const result = await build({ root: WEB, configFile: join(WEB, "vite.config.ts"), logLevel: "silent", build: { outDir, write: false } });
    const outputs = (Array.isArray(result) ? result : [result]) as { output: (Chunk | Asset)[] }[];
    return outputs.flatMap((o) => o.output);
  } finally {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
    rmSync(outDir, { recursive: true, force: true });
  }
}

const EDITOR = /[\\/]node_modules[\\/](@codemirror|@lezer|turndown)[\\/]|[\\/]packages[\\/]ui[\\/]src[\\/](edits\.ts|apart\.ts|join\.ts|codemirror\.ts|find\.ts|format\.ts|blocks\.ts|insert-menu\.ts|tables\.ts|table-tools\.ts|cells\.ts|page-links\.ts|sections\.ts|scroll-sync\.ts|uploads\.ts|html[\\/]\w+\.ts|components[\\/](edit(or)?|clash)\.tsx)$/;

/** A PNG's width and height. */
const pngOf = (bytes: Buffer) => [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];

describe("the web app's build", () => {
  let files: (Chunk | Asset)[] = [];
  beforeAll(async () => void (files = await built()), 60_000);
  const bytes = (path: string): Buffer => {
    const f = files.find((c): c is Asset => c.type === "asset" && `/${c.fileName}` === path);
    if (!f) throw new Error(`not in the build: ${path}`);
    return Buffer.from(f.source);
  };

  it("can go on a phone's home screen: a manifest at an address that never changes, whose icons are the sizes it says", () => {
    const manifest = JSON.parse(bytes("/app.json").toString("utf8")) as { icons: { src: string; sizes: string; type: string; purpose: string }[] };
    expect({ ...manifest, icons: null }).toEqual({
      name: "Docsworth", short_name: "Docsworth", id: "/", start_url: "/", scope: "/", display: "standalone", background_color: "#fbfbfa", theme_color: "#fbfbfa", icons: null,
    });
    expect(manifest.icons.map((i) => [i.sizes, i.type, i.purpose])).toEqual([["192x192", "image/png", "any maskable"], ["512x512", "image/png", "any maskable"]]);
    for (const i of manifest.icons) expect(pngOf(bytes(i.src)).join("x")).toBe(i.sizes);
    const html = bytes("/index.html").toString("utf8");
    expect(html.match(/<link rel="manifest"[^>]*>/g)).toEqual(['<link rel="manifest" href="/app.json">']);
    const icon = /<link rel="apple-touch-icon" href="([^"]+)">/.exec(html)![1]!;
    expect(pngOf(bytes(icon))).toEqual([180, 180]);
    // Named by what's in them, so a new icon changes the manifest, which is asked for again each time.
    for (const src of [icon, ...manifest.icons.map((i) => i.src)]) expect(src).toMatch(/^\/assets\/home-\d+-[\w-]{8}\.png$/);
  });

  it("shows the logo in the browser's tab, by the name and on the screens that connect, each a file of its own", () => {
    const html = bytes("/index.html").toString("utf8");
    const drawing = (f: string) => readFileSync(new URL(`../../ui/src/${f}`, import.meta.url), "utf8");
    const icons = [...html.matchAll(/<link rel="icon"[^>]*href="([^"]+)"/g)].map((m) => m[1]!);
    expect(icons.map((path) => bytes(path).toString("utf8"))).toEqual([drawing("logo-small.svg")]);
    const css = files.filter((f): f is Asset => f.type === "asset" && f.fileName.endsWith(".css")).map((f) => Buffer.from(f.source).toString("utf8")).join("");
    const shown = (rule: RegExp) => bytes(rule.exec(css)![1]!).toString("utf8");
    expect(shown(/\.dw-brand:{1,2}before\{[^}]*url\(([^)]+)\)/)).toBe(drawing("logo-small.svg"));
    expect(shown(/\.dw-logo:{1,2}before\{[^}]*url\(([^)]+)\)/)).toBe(drawing("logo.svg"));
  });

  // That it does what it's for, layout.e2e.test.ts says, in a real browser.
  it("stops where CodeMirror has changed at the place it mends, by a fix of its own too: made twice, a line break would be there twice", () => {
    const view = readFileSync(fileURLToPath(import.meta.resolve("@codemirror/view")), "utf8");
    const mended = readGapBreak(view);
    expect(mended.length).toBeGreaterThan(view.length);
    expect(() => readGapBreak(mended)).toThrow("@codemirror/view has changed where");
  });

  it("gives the bars a phone draws round the app each theme's own background", () => {
    const html = bytes("/index.html").toString("utf8");
    const bars = [...html.matchAll(/<meta name="theme-color" data-for="(\w+)" media="\(prefers-color-scheme: (\w+)\)" content="(#\w+)"/g)].map((m) => m.slice(1));
    const css = readFileSync(new URL("../../ui/src/theme.css", import.meta.url), "utf8");
    const [light, darkBySystem, dark] = [...css.matchAll(/--dw-bg: (#\w+);/g)].map((m) => m[1]);
    expect(bars).toEqual([["light", "light", light], ["dark", "dark", dark]]);
    expect(darkBySystem).toBe(dark);
  });

  it("keeps CodeMirror, the edit screen, the change view and code's grammars out of what reading a page loads", () => {
    const all = files.filter((c): c is Chunk => c.type === "chunk");
    const byFile = new Map(all.map((c) => [c.fileName, c]));
    const entry = all.filter((c) => c.isEntry);
    expect(entry).toHaveLength(1);
    // The entry and everything it imports statically: what a page view loads.
    const read = new Set<Chunk>();
    const visit = (c: Chunk) => {
      if (read.has(c)) return;
      read.add(c);
      for (const f of c.imports) visit(byFile.get(f)!);
    };
    visit(entry[0]!);
    // One script: an import the editor's chunk shares with the first load's can cut that in two, each waited for.
    expect([...read].map((c) => c.fileName)).toHaveLength(1);
    const leaked = [...read].flatMap((c) => c.moduleIds.filter((id) => EDITOR.test(id)));
    expect(leaked).toEqual([]);
    // They're there, in chunks the app loads on demand.
    const lazy = all.filter((c) => !read.has(c));
    expect(lazy.some((c) => c.moduleIds.some((id) => /@codemirror[\\/]view[\\/]/.test(id)))).toBe(true);
    expect(lazy.some((c) => c.moduleIds.some((id) => /packages[\\/]ui[\\/]src[\\/]components[\\/]edit\.tsx$/.test(id)))).toBe(true);
    // A history entry's change (and the diff library) loads the first time one is opened.
    const DIFF = /[\\/]node_modules[\\/]diff[\\/]|[\\/]packages[\\/]ui[\\/]src[\\/]components[\\/](diff|versions)\.tsx$/;
    expect([...read].flatMap((c) => c.moduleIds.filter((id) => DIFF.test(id)))).toEqual([]);
    expect(lazy.some((c) => c.moduleIds.some((id) => /packages[\\/]ui[\\/]src[\\/]components[\\/]diff\.tsx$/.test(id)))).toBe(true);
    // A page's comments load after its text does.
    const COMMENTS = /packages[\\/]ui[\\/]src[\\/]components[\\/]comments\.tsx$/;
    expect([...read].flatMap((c) => c.moduleIds.filter((id) => COMMENTS.test(id)))).toEqual([]);
    expect(lazy.some((c) => c.moduleIds.some((id) => COMMENTS.test(id)))).toBe(true);
    // Moving a folder loads when someone asks to.
    const MOVE = /packages[\\/]ui[\\/]src[\\/]components[\\/]move-folder\.tsx$/;
    expect([...read].flatMap((c) => c.moduleIds.filter((id) => MOVE.test(id)))).toEqual([]);
    expect(lazy.some((c) => c.moduleIds.some((id) => MOVE.test(id)))).toBe(true);
    // A code block's highlighting: Lezer's grammars for JavaScript, CSS and HTML, each loaded the
    // first time a page has a block in its language, and never with CodeMirror or the edit screen.
    const GRAMMAR = /[\\/]node_modules[\\/]@lezer[\\/](javascript|css|html)[\\/]/;
    const grammars = lazy.filter((c) => c.moduleIds.some((id) => GRAMMAR.test(id)));
    expect(new Set(grammars.flatMap((c) => c.moduleIds.flatMap((id) => GRAMMAR.exec(id)?.[1] ?? [])))).toEqual(new Set(["javascript", "css", "html"]));
    const withGrammars = new Set<Chunk>();
    const pull = (c: Chunk) => {
      if (withGrammars.has(c)) return;
      withGrammars.add(c);
      for (const f of c.imports) pull(byFile.get(f)!);
    };
    for (const c of grammars) pull(c);
    expect([...withGrammars].flatMap((c) => c.moduleIds.filter((id) => /@codemirror[\\/]|components[\\/]edit(or)?\.tsx$/.test(id)))).toEqual([]);
    expect([...withGrammars].some((c) => c.moduleIds.some((id) => /@lezer[\\/]highlight[\\/]/.test(id)))).toBe(true);
    // Only Markdown's grammar: not the HTML, CSS and JavaScript ones that `markdown()` brings.
    expect(all.flatMap((c) => c.moduleIds.filter((id) => /@codemirror[\\/]lang-(html|css|javascript)[\\/]/.test(id)))).toEqual([]);
  });
});
