import { afterEach, describe, expect, it, vi } from "vitest";
import { highlightIn, MAX_BLOCK, MAX_PAGE, PARSE_MS } from "../src/highlight.js";
import { renderMarkdown } from "../src/markdown.js";

// The page view's code blocks, highlighted by their fence's language: the tokens Lezer reads,
// as spans of text, and the block's text exactly as it was.

const roots: HTMLElement[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) r.remove();
  vi.doUnmock("@lezer/css");
  vi.doUnmock("@lezer/highlight");
  vi.resetModules();
});

/** A fresh copy of the module (no grammar loaded yet), after any `vi.doMock`. */
async function fresh() {
  vi.resetModules();
  return (await import("../src/highlight.js")).highlightIn;
}

/** A page rendered as the page view renders it, in the document. */
function page(md: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(md, { pagePath: "knowledge/a.md", pageIds: new Map() });
  document.body.append(root);
  roots.push(root);
  return root;
}
const fence = (lang: string, code: string) => `\`\`\`${lang}\n${code}\n\`\`\`\n`;
/** A block as commonmark.js writes one, its text set as text. */
function block(lang: string, text: string): HTMLElement {
  const root = document.createElement("div");
  const pre = root.appendChild(document.createElement("pre"));
  const code = pre.appendChild(document.createElement("code"));
  if (lang) code.className = `language-${lang}`;
  code.textContent = text;
  document.body.append(root);
  roots.push(root);
  return root;
}
const codes = (root: HTMLElement) => [...root.querySelectorAll("pre > code")];
/** A block's tokens: each span's text and classes, in order. */
const tokens = (code: Element) => [...code.querySelectorAll("span")].map((s) => `${s.textContent}:${s.className}`);

describe("highlightIn", () => {
  it("marks a TypeScript block's tokens, and keeps its text as it was", async () => {
    const root = page(fence("ts", 'type T = string;\nconst n: T = f("x"); // why'));
    const [code] = codes(root);
    const text = code!.textContent;
    expect(await highlightIn(root)).toBe(1);
    expect(tokens(code!)).toEqual(expect.arrayContaining(["type:tok-keyword", "T:tok-typeName", "const:tok-keyword", "n:tok-variableName tok-definition", '"x":tok-string', "// why:tok-comment"]));
    expect(code!.textContent).toBe(text);
    // Only spans of text, and the copy button's text is still the code.
    expect([...code!.querySelectorAll("*")].every((e) => e.tagName === "SPAN" && e.children.length === 0)).toBe(true);
  });

  it("reads each language by its own grammar and dialect", async () => {
    const cases: [string, string, string[], string[]][] = [
      // [fence, code, tokens it has, tokens it would have read as plain JavaScript]
      ["js", "const a = 1; // c", ["const:tok-keyword", "1:tok-number", "// c:tok-comment"], []],
      ["jsx", 'const a = <b x="1">t</b>;', ["b:tok-typeName", "x:tok-propertyName"], ["x:tok-variableName"]],
      ["typescript", "interface A { b: string }", ["interface:tok-keyword", "A:tok-typeName"], ["A :tok-variableName"]],
      ["tsx", 'type P = {};\nconst a = <b y="1" />;', ["type:tok-keyword", "b:tok-typeName", "y:tok-propertyName"], []],
      ["json", '{"a": [1, true, null]}', ['"a":tok-string', "1:tok-number", "true:tok-bool"], []],
      ["css", "a.b { color: red; } /* c */", ["a:tok-typeName", "b:tok-className", "color:tok-propertyName", "red:tok-atom", "/* c */:tok-comment"], []],
      // HTML's script and style, by JavaScript's and CSS's grammars.
      ["html", '<p class="x">hi</p><script>let y = 1</script><style>b { color: red }</style>', ["p:tok-typeName", "class:tok-propertyName", "let:tok-keyword", "color:tok-propertyName"], []],
    ];
    for (const [lang, text, has, hasNot] of cases) {
      const root = block(lang, text);
      expect(await highlightIn(root), lang).toBe(1);
      const got = tokens(codes(root)[0]!);
      expect(got, lang).toEqual(expect.arrayContaining(has));
      for (const t of hasNot) expect(got, lang).not.toContain(t);
      expect(codes(root)[0]!.textContent, lang).toBe(text);
    }
  });

  it("knows a language in any case, and leaves the rest plain: no fence, another language, Object's own keys", async () => {
    const root = page(fence("TS", "let a = 1;") + fence("Json", "[1]"));
    expect(await highlightIn(root)).toBe(2);
    // Each on one page with a block it knows, which it still highlights.
    const others = ["", "bash", "python", "constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"];
    const mixed = page(others.map((lang) => fence(lang, "let a = 1;")).join("") + fence("ts", "let b = 2;") + "Text.\n\n    let c = 3;\n");
    await expect(highlightIn(mixed)).resolves.toBe(1);
    const all = codes(mixed);
    expect(all.map((c) => c.childNodes.length > 1)).toEqual([...others.map(() => false), true, false]);
    // commonmark.js's class names the language once: `language-language-ts` isn't TypeScript.
    expect(await highlightIn(block("language-ts", "let a = 1;"))).toBe(0);
  });

  it("puts back exactly the text it read, as text, for any text", async () => {
    // Pieces that are code, markup and neither, joined at random (a seeded generator).
    const pieces = ["let ", "const", " = ", '"', "'", "`", "${", "}", "{", "(", ")", "<", ">", "</", "/>", "<script>", "</script>", "<style>", "</style>", "<img src=x onerror=alert(1)>", "&amp;", "&lt;", "\\", "\n", "\t", "  ", "//", "/*", "*/", "<!--", "-->", "x", "1e3", "#", "@media", ":", ";", "é", "\u{1F600}", String.fromCharCode(0x2028), String.fromCharCode(0xd800)];
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (const lang of ["ts", "tsx", "jsx", "json", "css", "html"]) {
      for (let i = 0; i < 60; i++) {
        let text = "";
        for (let n = Math.floor(next() * 40); n > 0; n--) text += pieces[Math.floor(next() * pieces.length)];
        const root = block(lang, text || "x");
        await highlightIn(root);
        const code = codes(root)[0]!;
        expect(code.textContent, `${lang}: ${JSON.stringify(text)}`).toBe(text || "x");
        for (const e of code.querySelectorAll("*")) {
          expect(e.tagName).toBe("SPAN");
          expect(e.className).toMatch(/^tok-[A-Za-z0-9]+(?: tok-[A-Za-z0-9]+)*$/);
        }
        root.remove();
      }
    }
  });

  // 100 KB of spans in happy-dom: about 2 s here, many times that on a loaded runner.
  it("leaves a block past MAX_BLOCK plain, and stops once a page's blocks pass MAX_PAGE", { timeout: 60_000 }, async () => {
    // A clock that stands still: the parse time never runs out here.
    const still = () => 0;
    const line = "let a = 1;\n";
    const big = line.repeat(Math.ceil(MAX_BLOCK / line.length)).slice(0, MAX_BLOCK);
    const over = block("ts", `${big}x`);
    expect(await highlightIn(over, still)).toBe(0);
    expect(codes(over)[0]!.childNodes.length).toBe(1);
    const at = block("ts", big);
    expect(await highlightIn(at, still)).toBe(1);
    // Blocks of MAX_BLOCK each (the fence adds the last line's end), one more than the page
    // allows, then a small one, once the page's budget is spent.
    const n = Math.floor(MAX_PAGE / MAX_BLOCK);
    const root = page(Array.from({ length: n + 1 }, () => fence("ts", big.slice(0, -1))).join("\n") + fence("ts", "let b = 2;"));
    expect(codes(root).map((c) => c.textContent!.length)).toEqual([...Array<number>(n + 1).fill(MAX_BLOCK), 11]);
    expect(await highlightIn(root, still)).toBe(n);
    const spans = codes(root).map((c) => c.querySelector("span") !== null);
    expect(spans).toEqual([...Array<boolean>(n).fill(true), false, false]);
  });

  it("parses a page's blocks within PARSE_MS in all: the block that runs past it, and every block after, stay plain", async () => {
    // A clock a tenth of the budget further on each time it's read: a parse of about ten steps.
    let t = 0;
    const clock = () => (t += PARSE_MS / 10);
    const root = page(fence("ts", "a") + fence("ts", "let a = 1;\n".repeat(20)) + fence("ts", "b"));
    expect(await highlightIn(root, clock)).toBe(1);
    expect(codes(root).map((c) => c.querySelector("span") !== null)).toEqual([true, false, false]);
    expect(codes(root)[1]!.childNodes.length).toBe(1);
    // The time is the page's, all blocks together: small ones, each well within it, run it out.
    const small = page(Array.from({ length: 12 }, (_, i) => fence("ts", `v${i}`)).join(""));
    const n = await highlightIn(small, clock);
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(12);
    expect(codes(small).map((c) => c.querySelector("span") !== null)).toEqual(Array.from({ length: 12 }, (_, i) => i < n));
    // And each run has its own.
    expect(await highlightIn(page(fence("ts", "c")), clock)).toBe(1);
  });

  it("counts building a block's spans in the page's time, and puts in none past it", async () => {
    // A clock past the page's time only when read while spans are built (from within Lezer's
    // highlighter, a few frames up), never while parsing.
    const clock = () => (/[\\/]@lezer[\\/]highlight[\\/]/.test(new Error().stack ?? "") ? PARSE_MS * 2 : 0);
    // Under 128 tokens, spans never ask: the parse alone is within the time.
    expect(await highlightIn(page(fence("ts", "let c = 3;")), clock)).toBe(1);
    const root = page(fence("ts", "let a = 1;\n".repeat(60)) + fence("ts", "let b = 2;"));
    expect(await highlightIn(root, clock)).toBe(0);
    expect(codes(root).map((c) => c.childNodes.length)).toEqual([1, 1]);
    // Line breaks count: Lezer hands them over apart from the text, so blank lines are no tokens.
    const blank = page(fence("ts", `${"\n".repeat(300)}x`));
    expect(await highlightIn(blank, clock)).toBe(0);
    expect(codes(blank)[0]!.childNodes.length).toBe(1);
  });

  it("loads no grammar once the page's time is spent", async () => {
    let loads = 0;
    vi.doMock("@lezer/css", async () => {
      loads++;
      return vi.importActual("@lezer/css");
    });
    const highlight = await fresh();
    let t = 0;
    const root = page(fence("ts", "let a = 1;\n".repeat(20)) + fence("css", "b { color: red }"));
    expect(await highlight(root, () => (t += PARSE_MS / 10))).toBe(0);
    expect(loads).toBe(0);
    expect(await highlight(page(fence("css", "b { color: red }")))).toBe(1);
    expect(loads).toBe(1);
  });

  it("leaves text that takes Lezer far longer than its length plain, by the real clock", async () => {
    // Without the budget: a quadratic parse, hundreds of milliseconds to minutes and gigabytes.
    const slow: [string, string][] = [
      ["tsx", "<".repeat(MAX_BLOCK)],
      ["jsx", "<".repeat(MAX_BLOCK)],
      ["ts", "/*".repeat(MAX_BLOCK / 2)],
    ];
    for (const [lang, text] of slow) {
      const root = block(lang, text);
      expect(await highlightIn(root), lang).toBe(0);
      expect(codes(root)[0]!.childNodes.length, lang).toBe(1);
    }
  });

  it("leaves a block that changed or left the page while its grammar loaded, and highlights a block once", async () => {
    const root = page(fence("css", "a { color: red }") + fence("ts", "let a = 1;") + fence("js", "let b = 2;"));
    const [changed, removed, kept] = codes(root);
    const run = highlightIn(root);
    changed!.textContent = "b { color: blue }";
    removed!.closest("pre")!.remove();
    expect(await run).toBe(1);
    expect(changed!.childNodes.length).toBe(1);
    expect(kept!.querySelector(".tok-keyword")?.textContent).toBe("let");
    // Two runs at once: the second finds it done.
    const again = page(fence("ts", "let a = 1;"));
    expect(await Promise.all([highlightIn(again), highlightIn(again)])).toEqual([1, 0]);
    expect(codes(again)[0]!.textContent).toBe("let a = 1;\n");
    expect(codes(again)[0]!.querySelector("span span")).toBeNull();
  });

  it("leaves a block plain when its grammar can't load, and tries it again next time", async () => {
    vi.doMock("@lezer/css", () => {
      throw new Error("offline");
    });
    const highlight = await fresh();
    const root = page(fence("css", "a { color: red }") + fence("ts", "let a = 1;"));
    await expect(highlight(root)).resolves.toBe(1);
    expect(codes(root)[0]!.childNodes.length).toBe(1);
    expect(codes(root)[1]!.querySelector(".tok-keyword")).not.toBeNull();
    vi.doUnmock("@lezer/css");
    expect(await highlight(page(fence("css", "a { color: red }")))).toBe(1);
  });

  // Mocks a grammar and imports the highlighter again: 1.3 s alone, past 5 s on a loaded machine.
  it("leaves a block plain when Lezer throws on it, and goes on to the next", { timeout: 60_000 }, async () => {
    vi.doMock("@lezer/css", async () => ({
      ...(await vi.importActual<object>("@lezer/css")),
      parser: {
        startParse() {
          throw new RangeError("Maximum call stack size exceeded");
        },
      },
    }));
    const highlight = await fresh();
    const root = page(fence("css", "a { color: red }") + fence("ts", "let a = 1;"));
    await expect(highlight(root)).resolves.toBe(1);
    expect(codes(root)[0]!.childNodes.length).toBe(1);
    expect(codes(root)[1]!.querySelector(".tok-keyword")).not.toBeNull();
    // And the text that overflows a stack in Lezer, by its real grammar, whether it overflows here or not.
    const deep = page(fence("html", "<a>".repeat(Math.floor(MAX_BLOCK / 3) - 1)) + fence("ts", "let b = 2;"));
    await expect(highlightIn(deep, () => 0)).resolves.toBeGreaterThanOrEqual(1);
    expect(codes(deep)[1]!.querySelector(".tok-keyword")).not.toBeNull();
  });

  it("leaves the page plain when the highlighter can't load", async () => {
    vi.doMock("@lezer/highlight", () => {
      throw new Error("offline");
    });
    const highlight = await fresh();
    const root = page(fence("ts", "let a = 1;"));
    await expect(highlight(root)).resolves.toBe(0);
    expect(codes(root)[0]!.childNodes.length).toBe(1);
  });
});
