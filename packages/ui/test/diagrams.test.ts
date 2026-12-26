import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import mermaid from "mermaid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { redactLinks, RESTRICTED } from "../../../src/core/acl.js";
import { loadRepo, type Repo } from "../../../src/core/repo.js";
import { allQuoted, type Drawer, drawDiagrams, DRAW_MS, labelsOf, LOAD_MS, MAX_DIAGRAMS, MAX_SOURCE, MAX_SVG, PAUSE_MS, previewDiagrams } from "../src/diagrams.js";
import { renderMarkdown } from "../src/markdown.js";

// A page's `mermaid` blocks as diagrams (src/diagrams.ts). Mermaid itself is the real one, called
// here as the worker calls it; a browser's part (the worker, the image, the CSP) is checked in Chrome.

const fence = (source: string) => `\`\`\`mermaid\n${source}\n\`\`\`\n`;
const page = (md: string): HTMLElement => {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(md, { pagePath: "knowledge/a.md", pageIds: new Map() });
  document.body.replaceChildren(root);
  return root;
};
type Answer = { svg: string } | { error: string } | null;
/** A worker's stand-in: `draw` answers each source, null for never. */
function drawer(draw: (source: string) => Answer | Promise<Answer>, ready = true): Drawer & { draw: typeof draw; drew: string[]; ended: number } {
  const d = {
    draw,
    heard: null as Drawer["onmessage"],
    get onmessage() {
      return d.heard;
    },
    // Ready once someone listens, as a worker's messages wait for its page.
    set onmessage(f) {
      if (!d.heard && ready) queueMicrotask(() => d.onmessage?.({ data: { ready: true } } as MessageEvent));
      d.heard = f;
    },
    onerror: null as Drawer["onerror"],
    drew: [] as string[],
    ended: 0,
    postMessage(source: string) {
      d.drew.push(source);
      void Promise.resolve(draw(source)).then((a) => a && d.onmessage?.({ data: a } as MessageEvent));
    },
    terminate: () => void d.ended++,
  };
  return d;
}
/** WebKit's worker: its script runs again while it draws its first, so it says it's ready once more, then answers. */
function readyAgain(draw: (source: string) => Answer | Promise<Answer>): ReturnType<typeof drawer> {
  const d = drawer(async (source) => {
    await null; // a worker's messages come later, never while it's sent one
    if (d.drew.length === 1) d.onmessage?.({ data: { ready: true } } as MessageEvent);
    return draw(source);
  });
  return d;
}
/** An answer whose one label is `one`. */
const svg = (inner: string, attrs = "") => `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${inner}<text>one</text></svg>`;
/** Answers with what Mermaid makes of each block under `root`, made first: a slow machine isn't a late worker. */
async function real(root: HTMLElement) {
  const made = new Map<string, Answer>();
  for (const { textContent } of root.querySelectorAll("code")) made.set(textContent!, await mermaid.render("d", textContent!).then(({ svg }) => ({ svg }), (e) => ({ error: String(e) })));
  return drawer((source) => made.get(source)!);
}
const draw = async (root: HTMLElement) => {
  const d = await real(root);
  return drawDiagrams(root, () => d);
};
const drawn = async (source: string) => draw(page(fence(source)));

// The first of each type loads its part of Mermaid.
describe("mermaid blocks", { timeout: 60_000 }, () => {
  it("show as an image, their source under it, closed", async () => {
    const source = "flowchart LR\n A[Build the image] -->|passes| B{Is it healthy?}";
    const root = page(`Before.\n\n${fence(source)}\nAfter.`);
    const d = await real(root);
    expect(await drawDiagrams(root, () => d)).toBe(1);
    const figure = root.querySelector("figure.dw-diagram")!;
    const img = figure.querySelector("img")!;
    expect(img.getAttribute("src")).toMatch(/^data:image\/svg\+xml;charset=utf-8,%3Csvg/);
    expect(img.alt).toBe("Diagram. Its source follows.");
    expect(figure.querySelector("details")!.open).toBe(false);
    expect(figure.querySelector("details pre code")!.textContent).toBe(`${source}\n`);
    expect([...root.children].map((c) => c.tagName)).toEqual(["P", "FIGURE", "P"]);
    expect(root.querySelector("svg")).toBeNull(); // never markup of the page's
    expect(d.ended).toBe(1);
  });

  it.each([
    ["its own size", `viewBox="-50 -10 550 344.5"`, ["550", "345"]],
    ["the browser's, with none told", "", [null, null]],
    ["the browser's, for one past any page", `viewBox="0 0 1e9 5"`, [null, null]],
    ["the browser's, for no size", `viewBox="0 0 none 5"`, [null, null]],
  ])("show at %s", async (_what, box, size) => {
    const root = page(fence("one"));
    await drawDiagrams(root, () => drawer(() => ({ svg: svg("", box) })));
    const img = root.querySelector("img")!;
    expect([img.getAttribute("width"), img.getAttribute("height")]).toEqual(size);
  });

  it("are read with no style a policy would have a browser report", async () => {
    // A browser applies an SVG element's `<style>` and its `style`, in a document only parsed too.
    const parsed = vi.spyOn(DOMParser.prototype, "parseFromString");
    try {
      const root = page(fence("one"));
      const own = svg("<style>.a { fill: red }</style>", `style="max-width: 5px"`);
      expect(await drawDiagrams(root, () => drawer(() => ({ svg: own })))).toBe(1);
      const read = parsed.mock.results.map((r) => r.value as Document).filter((d) => d.documentElement?.localName === "svg");
      expect(read).toHaveLength(1);
      expect([...read[0]!.querySelectorAll("*")].map((e) => e.namespaceURI)).toEqual(Array(3).fill("urn:docsworth:read"));
      expect(decodeURIComponent(root.querySelector("img")!.src)).toContain(own); // what's shown is as drawn
    } finally {
      parsed.mockRestore();
    }
  });

  it("start no worker on a page with none", async () => {
    const start = vi.fn(() => drawer(() => null));
    expect(await drawDiagrams(page("```js\nx\n```\n\n    mermaid\n\n```\nflowchart LR\n```"), start)).toBe(0);
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    ["a flowchart", "flowchart TD\n A[Start] --> B(Stop)"],
    ["a line break in a label", "flowchart LR\n A[one<br/>two] --> B[\"three<br>four\"]"],
    ["a long label, wrapped", "flowchart LR\n A{Is the canary healthy after ten minutes of steady traffic?} --> B[ok]"],
    ["a sequence", "sequenceDiagram\n participant A as Alice\n A->>Bob: Hello there\n Note right of Bob: thinks"],
    ["a sequence's conditions", "sequenceDiagram\n A->>B: go\n alt is it ok\n B-->>A: yes\n else not<br>quite\n B-->>A: no\n end\n loop Every minute\n A->>B: poll\n end"],
    ["a git graph's own ids", "gitGraph\n commit\n branch develop\n commit\n checkout main\n merge develop"],
    ["a class diagram", "classDiagram\n class Animal {\n <<interface>>\n +String name\n +run() void\n }\n Animal <|-- Dog"],
    ["a state diagram", "stateDiagram-v2\n [*] --> Still\n Still --> Moving : go"],
    ["an entity diagram", "erDiagram\n CUSTOMER ||--o{ ORDER : places"],
    ["a Gantt chart", "gantt\n title Plan\n dateFormat YYYY-MM-DD\n section One\n First task :a1, 2026-01-01, 30d"],
    ["a pie", "pie\n title Pets\n \"Dogs\" : 386\n \"Cats\" : 85"],
    ["a git graph", "gitGraph\n commit id: \"first\"\n branch dev\n commit id: \"second\""],
    ["a mind map", "mindmap\n root((Docs))\n  Pages\n  Links"],
    ["a comment beside it", "flowchart LR\n %% a note\n A[Start] --> B[Stop]"],
  ])("draw %s", async (_what, source) => {
    expect(await drawn(source)).toBe(1);
  });

  // A hidden page's path as redaction doesn't read it, and Mermaid draws it.
  const HIDDEN = "knowledge/security/rotate-keys.md";
  it.each([
    ["Mermaid's own code for a character", "flowchart LR\n A[knowledge#47;security#47;rotate-keys.md] --> B[b]"],
    ["marks in a markdown label", "flowchart LR\n A[\"`knowledge/secu**rity/rotate-keys.md**`\"] --> B[b]"],
    ["a tag in a label", "flowchart LR\n A[\"knowledge/secu<b></b>rity/rotate-keys.md\"] --> B[b]"],
    ["a space's code, its words elsewhere", "flowchart LR\n %% knowledge/secu rity/rotate-keys.md\n A[knowledge/secu#8203;rity/rotate-keys.md] --> B[b]"],
    ["a message in a sequence", "sequenceDiagram\n A->>B: knowledge#47;security#47;rotate-keys.md"],
  ])("stay code where a label isn't in the source as written: %s", async (_what, source) => {
    const root = page(fence(source));
    const before = root.innerHTML;
    expect(source).not.toContain(HIDDEN);
    expect(await draw(root)).toBe(0);
    expect(root.innerHTML).toBe(before);
  });

  // What Mermaid lets a source put in its SVG beside labels, which no label check reads.
  const PICTURE = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=";
  it("stay code where the drawing holds a picture of its own", async () => {
    const source = `flowchart LR\n A@{ img: "https://a.example/x.png", label: "one", w: 60, h: 60 } --> B[two]`;
    expect((await mermaid.render("d", source)).svg).toContain("<image"); // it does draw one
    expect(await drawn(source)).toBe(0);
  });

  it.each([
    ["HTML", svg("<foreignObject><p xmlns='http://www.w3.org/1999/xhtml'>hidden</p></foreignObject>")],
    ["a picture", svg(`<image href="//a.example/x.png"/>`)],
    ["a filter's picture", svg(`<filter id="f"><feImage href="//a.example/x.png"/></filter>`)],
    ["a use of another document", svg(`<use href="${PICTURE}#a"/>`)],
    ["a style's url", svg(`<style>svg { background: url("${PICTURE}") }</style>`)],
    ["a style's image-set", svg(`<style>svg { background: image-set("${PICTURE}" 1x) }</style>`)],
    ["a style's url, its name escaped", svg(`<style>svg { background: \\75rl(//a.example/x) }</style>`)],
    ["an attribute's url", svg("", `style="background: url(//a.example/x)"`)],
    ["an attribute's url, its name escaped", svg("", `style="background: \\75rl(//a.example/x)"`)],
    ["letters set to read backwards", `<svg xmlns="http://www.w3.org/2000/svg"><text letter-spacing="-20px">one</text></svg>`],
    ["the same, in a style", svg("<style>text { direction: rtl; unicode-bidi: bidi-override }</style>")],
    ["the same, in an element's style", svg("", `style="writing-mode: tb"`)],
    ["dashes too fine to paint", svg(`<path stroke-dasharray="5 0.01"/>`)],
    ["the same, in a style", svg("<style>.a { stroke-dasharray: 1e-2 !important; fill: red }</style>")],
    ["the same, in an element's style", svg(`<path style="stroke-dasharray:calc(1px/100)"/>`)],
    ["a link's picture", svg(`<a style="fill: url(${PICTURE}#p)"/>`)],
    ["too much", svg(`<desc>${"x".repeat(MAX_SVG)}</desc>`)],
    ["no SVG", "<p>one</p>"],
    ["broken XML, as a browser reads it", svg("<parsererror/>")],
  ])("stay code for an answer that holds %s", async (_what, answer) => {
    const root = page(fence("one"));
    const before = root.innerHTML;
    expect(await drawDiagrams(root, () => drawer(() => ({ svg: answer })))).toBe(0);
    expect(root.innerHTML).toBe(before);
  });
  it("show one whose styles name only its own parts, and whose links have addresses", async () => {
    const own = svg(`<style>.a { marker-end: url(#m); fill: url("#g"); stroke-dasharray: 9,5 !important }</style><path stroke-dasharray="2, 2"/><path stroke-dasharray="none"/><a href="data:x"><path marker-end="url(#m)"/></a>`);
    expect(await drawDiagrams(page(fence("one")), () => drawer(() => ({ svg: own })))).toBe(1);
  });

  it("leave the rest of the page's diagrams code once one is too large", async () => {
    const asked: string[] = [];
    const huge = svg(`<desc>${"x".repeat(MAX_SVG)}</desc>`);
    expect(await drawDiagrams(page(fence("one") + fence("two")), () => drawer((s) => (asked.push(s), { svg: s.startsWith("one") ? huge : svg("") })))).toBe(0);
    expect(asked.length).toBe(1);
  });

  it("leave the rest of the page's diagrams code once one is late, and end the worker", async () => {
    vi.useFakeTimers();
    try {
      const root = page(["one", "two", "three"].map(fence).join("\n"));
      const d = drawer((s) => (s.trim() === "one" ? { svg: svg("") } : null));
      const run = drawDiagrams(root, () => d);
      await vi.advanceTimersByTimeAsync(DRAW_MS - 1);
      expect(d.ended).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect([d.drew.length, d.ended]).toEqual([2, 1]);
      expect(await run).toBe(1);
      expect(root.querySelectorAll("figure").length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("are each their own drawing where the worker says it's ready again while it draws, as WebKit's does", async () => {
    const sources = ["flowchart LR\n A[Build] --> B[Ship]", "sequenceDiagram\n Alice->>Bob: Hello", "not a diagram", "stateDiagram-v2\n [*] --> Waiting"];
    const root = page(sources.map(fence).join("\n"));
    const made = await real(root);
    const d = readyAgain(made.draw);
    expect(await drawDiagrams(root, () => d)).toBe(3);
    const labels = [...root.children].map((el) => {
      const src = el.querySelector("img")?.getAttribute("src");
      return src && labelsOf(new DOMParser().parseFromString(decodeURIComponent(src.slice(src.indexOf(",") + 1)), "image/svg+xml")).flat();
    });
    expect(labels).toEqual([["Build", "Ship"], expect.arrayContaining(["Alice", "Bob", "Hello"]), undefined, ["Waiting"]]);
    expect([d.drew.map((s) => s.trim()), d.ended]).toEqual([sources, 1]);
  });

  it("stay code where the worker only says it's ready, over and over, and end it once one is late", async () => {
    vi.useFakeTimers();
    let saying: ReturnType<typeof setInterval> | undefined;
    try {
      const d = drawer(() => ((saying ??= setInterval(() => d.onmessage?.({ data: { ready: true } } as MessageEvent), DRAW_MS / 10)), null));
      const root = page(fence("one") + fence("two"));
      const run = drawDiagrams(root, () => d);
      await vi.advanceTimersByTimeAsync(DRAW_MS - 1);
      expect([d.drew.length, d.ended]).toEqual([1, 0]);
      await vi.advanceTimersByTimeAsync(1);
      expect([d.drew.length, d.ended]).toEqual([1, 1]);
      expect([await run, root.querySelectorAll("figure").length]).toEqual([0, 0]);
    } finally {
      clearInterval(saying);
      vi.useRealTimers();
    }
  });

  it("stay code where the worker can't start, fails, or never says it's ready", async () => {
    const root = page(fence("one"));
    const before = root.innerHTML;
    expect(await drawDiagrams(root, () => { throw new Error("no workers here"); })).toBe(0);
    const broken = drawer(() => null, false);
    queueMicrotask(() => broken.onerror?.({} as ErrorEvent));
    expect(await drawDiagrams(root, () => broken)).toBe(0);
    vi.useFakeTimers();
    try {
      const silent = drawer(() => null, false);
      const run = drawDiagrams(root, () => silent);
      await vi.advanceTimersByTimeAsync(LOAD_MS);
      expect([await run, silent.drew.length, silent.ended]).toEqual([0, 0, 1]);
    } finally {
      vi.useRealTimers();
    }
    // One that answers, but not that it's ready.
    const odd = drawer(() => ({ svg: svg("") }), false);
    queueMicrotask(() => odd.onmessage?.({ data: { error: "no" } } as MessageEvent));
    expect([await drawDiagrams(root, () => odd), odd.drew.length]).toEqual([0, 0]);
    expect([broken.ended, root.innerHTML]).toEqual([1, before]);
  });

  it("go on to the next after one Mermaid can't read", async () => {
    const root = page(`${fence("nonsense")}\n${fence("flowchart LR\n A[a] --> B[b]")}`);
    expect(await draw(root)).toBe(1);
    expect(root.querySelectorAll("pre").length).toBe(2);
    expect(root.firstElementChild!.tagName).toBe("PRE");
  });

  it("draw only so many, and none past a length", async () => {
    const many = drawer(() => ({ svg: svg("") }));
    expect(await drawDiagrams(page(Array.from({ length: MAX_DIAGRAMS + 1 }, () => fence("one")).join("\n")), () => many)).toBe(MAX_DIAGRAMS);
    const start = vi.fn(() => drawer(() => null));
    expect(await drawDiagrams(page(fence("x".repeat(MAX_SOURCE + 1))), start)).toBe(0);
    expect(start).not.toHaveBeenCalled();
  });

  it("leave a block that changed or went while it was drawn", async () => {
    const root = page(`${fence("one")}\n${fence("one")}`);
    const [first, second] = root.querySelectorAll("code");
    let n = 0;
    const d = drawer(() => {
      if (n++ === 0) first!.textContent = "other";
      else second!.closest("pre")!.remove();
      return { svg: svg("") };
    });
    expect(await drawDiagrams(root, () => d)).toBe(0);
    expect([root.textContent!.trim(), root.querySelector("figure")]).toEqual(["other", null]);
  });

  it("show one whose label is the address of SVG's own namespace", async () => {
    expect(await drawn(`flowchart LR\n A["http://www.w3.org/2000/svg"] --> B[b]`)).toBe(1);
  });

  it("are drawn once, however often the page asks", async () => {
    const root = page(fence("one"));
    let started = 0;
    const start = () => (started++, drawer(() => ({ svg: svg("") })));
    expect(await Promise.all([drawDiagrams(root, start), drawDiagrams(root, start)])).toEqual([1, 0]);
    expect(await drawDiagrams(root, start)).toBe(0);
    expect(started).toBe(2); // none for a page all drawn
    expect(root.querySelectorAll("figure").length).toBe(1);
  });

  it("stay code where a style would draw letters in another order", async () => {
    const styled = (css: string) => `flowchart LR\n A[one]:::x --> B[two]\n classDef x ${css}`;
    expect((await mermaid.render("d", styled("letter-spacing:-20px"))).svg).toContain("letter-spacing"); // Mermaid passes it on
    expect(await drawn(styled("letter-spacing:-20px"))).toBe(0);
    expect(await drawn(styled("fill:#f9f,stroke:#333,font-weight:bold"))).toBe(1);
  });

  it("ask for none that's gone from the page", async () => {
    const root = page(`${fence("one")}\n${fence("two")}`);
    const d = drawer(() => (root.querySelectorAll("pre")[1]!.remove(), { svg: svg("") }));
    expect(await drawDiagrams(root, () => d)).toBe(1);
    expect(d.drew).toEqual(["one\n"]);
  });

  it("put the block back where the browser can't show the image", async () => {
    const root = page(fence("one"));
    const before = root.innerHTML;
    await drawDiagrams(root, () => drawer(() => ({ svg: svg("") })));
    root.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(root.innerHTML).toBe(before);
  });
});

describe("labels", () => {
  it.each([
    [`<tspan x="0">a <tspan>b</tspan></tspan><tspan x="0" dy="1em">c</tspan>`, ["a b", "c"]],
    [`<tspan x="0">re-</tspan><tspan x="0"> build </tspan>`, ["re-", "build"]],
    [`<tspan x="0"> </tspan>`, []],
  ])("are read as their lines: %s", (inner, lines) => {
    expect(labelsOf(new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg"><text>${inner}</text></svg>`, "image/svg+xml"))).toEqual([lines]);
  });

  // A label's lines are parted by a `|`.
  it.each<[string, string, string, boolean]>([
    ["one in the source", "Build it", "A[Build it]", true],
    ["one over a line break, a comment and spaces", "Build|it|now", "A[Build<br/>it  \n%% soon\nnow]", true],
    ["one over Mermaid's own line break", "one|two", "A[one\\ntwo]", true],
    ["one broken after a hyphen", "re-|build", "A[re-build]", true],
    ["a file's name over a line break", "Worker|src/index.ts", "A[Worker<br/>src/index.ts]", true],
    ["one between slashes, a shape's", "one", "A[/one/]", true],
    ["a path at a sentence's end", "see a/b", "note: see a/b.", true],
    ["a number", "25%", "pie", true],
    ["a branch Mermaid names", "main", "gitGraph", true],
    ["a class's name", "«interface»", "<<interface>>", true],
    ["a class's method", "run() : void", "run() void", true],
    ["a sequence's condition", "[is it|ok]", "alt is it<br>ok", true],
    ["a condition that isn't there", "[a/b]", "alt a#47;b", false],
    ["a condition only a longer path holds", "[a/b]", "alt xa/b", false],
    ["a commit Mermaid names", "0-9e3779b", "gitGraph", true],
    ["letters in brackets, by their codes", "\u24ab\u24a7.\u24a8\u249f", "A[#9387;#9383;.#9384;#9375;]", false],
    ["a mark that's no number's", "\u2713", "A[#10003;]", false],
    ["numbers and dates", "2026-01-31 12:30, +1.5%", "gantt", true],
    ["a number below zero", "\u22125", "xychart-beta", true],
    ["letters in circles, by their codes", "\u24df\u24db.\u24dc\u24d3", "A[#9439;#9435;.#9436;#9427;]", false],
    ["one that only starts as a commit's", "0-9e3779b/x.md", "gitGraph", false],
    ["one written as a class's method is drawn", "f(x) : y", "A[f(x) : y]", true],
    ["one with a class's marks, as written", "«x»", "A[«x»]", true],
    ["one that turns its letters round, there too", "a\u202eb", "A[a\u202eb]", false],
    ["one with a control character, there too", "on|call.m\u0080d", "A[on<br>call.m\u0080d]", false],
    ["a page's name, changed as a class's method is", "run() : void.md", "class A {\n run() void.md\n }", false],
    ["a page's name in a sequence's condition", "[see a.md]", "alt see a.md", true],
    ["one by an arrow", "A", "B-->A", true],
    ["one that isn't there", "a/b", "A[a#47;b]", false],
    ["one whose words are there, apart", "a b", "a x b", false],
    ["one whose lines are there, apart", "a|b", "a x b", false],
    ["one broken inside a word", "a|b", "A[ab]", false],
    ["one with a space the source hasn't", "a b", "A[ab]", false],
    ["one without a space the source has", "ab", "A[a b]", false],
    ["one with a space that's no plain one, there too", "a\u00a0b", "A[a\u00a0b]", false],
    ["one with an invisible one, there too", "a\ufeffb", "A[a\ufeffb]", false],
    ["one with two spaces, there too", "a  b", "A[a  b]", false],
    ["one only a longer word holds", "plan", "A[plans] explan", false],
    ["one whose line only a longer word holds", "plan|b", "A[xplan<br>b]", false],
    ["one whose next line only a longer word holds", "a|plan", "A[a<br>plans]", false],
    ["a path no page has", "one|a/b", "A[one\\na/b]", true],
    ["a page's path only a longer one holds", "a/b.md", "A[xa/b.md] a/b.md-c a/b.md/c -a/b.md {a/b.md} [/a/b.md/]", false],
    ["a page's name after Mermaid's own line break", "one|b.md", "A[one\\nb.md]", false],
    ["one whose first line only a longer path holds", "team|space/a.md", "x/team space/a.md", false],
    ["a page's name", "see on call.md", "A[see on call.md]", true],
    ["a page's name, broken at a space", "see on|call.md", "A[see on call.md]", true],
    ["a page's name, broken after a hyphen", "on-|call.md", "A[on-call.md]", true],
    ["a page's name, broken at a hyphen's space", "on-|call.md", "A[on- call.md]", false],
    ["a page's name over a line break", "on|call.md", "A[on<br>call.md]", false],
    ["a page's name over two spaces", "on|call.md", "A[on  call.md]", false],
    ["a page's name with a letter drawn as nothing, over one", "on|call.m\u200bd", "A[on<br>call.m\u200bd]", false],
    ["a page's name in wide letters, over one", "on|call\uff0e\uff4d\uff44", "A[on<br>call\uff0e\uff4d\uff44]", false],
    ["a page's name, broken inside its ending", "on call.m|d", "A[on call.m<br>d]", false],
    ["an encoded page's name over a line break", "on|call%2EMd", "A[on<br>call%2EMd]", false],
    ["a page's name only a longer one holds", "a.md", "A[Xa.md] a.mdx", false],
    ["a URL", "https://a.example/b", "A[https://a.example/b]", true],
    ["a URL over a line break", "https://a.example/|b", "A[https://a.example/<br>b]", false],
    ["a URL with no scheme, over one", "at a.example:80/|b", "A[at a.example:80/<br>b]", false],
    ["a URL with no scheme, over one, after a word with a slash", "and/or a.example/|b", "A[and/or a.example/ <br> b]", false],
    ["a URL whose host has no dot, over one", "https://intranet/|b", "A[https://intranet/<br>b]", false],
    ["a URL with a backslash, over one", "a.example\\|b", "A[a.example\\<br>b]", false],
    ["a URL over one, after a dot and an encoded line's end", "v1.2%0A a.example/|b", "A[v1.2%0A a.example/ <br> b]", false],
    ["an address all in numbers", "10.0.0.5/2026/12", "A[10.0.0.5#47;2026#47;12]", false],
    ["an encoded URL over one", "a%2Eexample%2F|b", "A[a%2Eexample%2F <br> b]", false],
    ["a URL whose last line only a longer one holds", "https://a.example/on-|call", "https://a.example/on-call-b", false],
    ["a URL in braces", "https://a.example/b", "A{https://a.example/b}", false],
  ])("%s", (_what, label, source, quoted) => {
    expect(allQuoted([label.split("|")], source)).toBe(quoted);
  });

  // A URL's host may be written with other dots than `.`, and redaction reads it as a browser does.
  it("may name a page, whatever a browser takes for a dot in it", () => {
    const dots = Array.from({ length: 0x20000 }, (_, c) => c).filter((c) => c < 0xd800 || c > 0xdfff).map((c) => String.fromCodePoint(c)).flatMap((c) => [c, encodeURIComponent(c)])
      .filter((c) => URL.canParse(`https://a${c}b/`) && new URL(`https://a${c}b/`).host === "a.b");
    expect(dots.length).toBeGreaterThan(3);
    expect(dots.filter((c) => allQuoted([[`a${c}b/`, "c"]], `A[a${c}b/<br>c]`))).toEqual([]);
  });

  it("have to be there, every one", () => {
    expect(allQuoted([["a"], ["b"]], "a b")).toBe(true);
    expect(allQuoted([["a"], ["z"]], "a b")).toBe(false);
  });

  it("are looked for only so long", () => {
    // Each `a` starts the label, none ends it, and each is followed by a long gap to read.
    const source = `${`a${" ".repeat(98)}`.repeat(200)}a b`;
    expect(allQuoted([["a", "b"]], source)).toBe(true);
    const labels = Array.from({ length: 2000 }, (_, i) => ["a", `b${i}`]);
    const all = `${source} ${labels.map((l) => l.join(" ")).join(" ")}`;
    const at = performance.now();
    expect(allQuoted(labels, all)).toBe(false);
    expect(performance.now() - at).toBeLessThan(5_000); // 0.1 s alone; 2,000 × 2,200 places if not cut short
  });
});

describe("a hidden page's path, broken up", { timeout: 60_000 }, () => {
  let repo: Repo;
  const root = mkdtempSync(join(tmpdir(), "docsworth-diagrams-"));
  beforeAll(() => {
    const file = (path: string, text: string) => (mkdirSync(dirname(join(root, path)), { recursive: true }), writeFileSync(join(root, path), text));
    const at = (path: string, id: string, acl: string) =>
      file(path, `---\ntitle: ${id}\nid: ${id}\ntype: guide\nstatus: canonical\nowner_team: security\nlast_verified: 2026-10-20\nreview_every: 90d\nacl: ${acl}\n---\n# ${id}\n`);
    file(".knowledge/config.yaml", "format: 1\nknowledge_root: knowledge\ngithub:\n  org: acme\nsite_url: https://docs.example.com/docs/\n");
    at("knowledge/index.md", "home", "internal");
    at("knowledge/team space/on call.md", "hidden", "security");
    at("knowledge/plan.md", "plan", "security");
    at("knowledge/on-call.md", "rota", "security");
    at("knowledge/run() : void.md", "method", "security");
    at("knowledge/run() void.md", "no-method", "internal");
    at("knowledge/old/knowledge/plan.md", "old-plan", "internal"); // its path ends with the hidden one's
    repo = loadRepo(root);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const redacted = (source: string) => redactLinks(fence(source), "knowledge/index.md", repo, { mode: "github", login: "nina", teams: new Set(), repoAccess: true, canWrite: false });
  /** The page's diagram, redacted for a reader who can't see the page, then drawn if it may be. */
  const flow = (label: string) => `flowchart LR\n A["${label}"] --> B[b]`;
  const shown = async (label: string, source = flow(label)) => {
    const read = redacted(source);
    return { redacted: read.includes(RESTRICTED), drawn: await draw(page(read)) };
  };

  it("is never drawn, whatever stands where", async () => {
    // The controls: as written redaction reads it, and another page's name is drawn.
    expect(await shown("knowledge/team space/on call.md")).toEqual({ redacted: true, drawn: 0 });
    expect(await shown("knowledge/team space/on duty.md")).toEqual({ redacted: false, drawn: 1 });
    const breaks = ["<br>", " <br/> ", "<br><br>", "  ", "\t", "\n", "\n  ", "\n\n", "\n%% x\n", "\u00a0", "\u2009", "\u3000", "#32;", "&#32;", "&nbsp;"];
    const drawn: string[] = [];
    let passed = 0;
    for (const b of breaks) {
      const spellings = [`knowledge/team${b}space/on call.md`, `knowledge/team space/on${b}call.md`, `knowledge/team${b}space/on${b}call.md`, `knowledge/${b}team${b}space/on call.md`, `knowledge/te${b}am${b}space/on call.md`, `knowledge/team${b}space/on call.m${b}d`, `Open${b}knowledge/team${b}space/on call%2Emd`];
      for (const label of spellings) {
        const s = await shown(label);
        if (!s.redacted) passed++;
        if (s.drawn) drawn.push(label);
      }
    }
    expect(drawn).toEqual([]);
    expect(passed).toBeGreaterThan(breaks.length); // left to the label check
  });

  // The check's edges are redaction's: wherever it takes a hidden page's name, redaction read it.
  const NAMES = [
    "plan.md", "knowledge/plan.md", "knowledge%2Fplan%2E%6Dd", "team space/on call.md", "knowledge/on-call.md",
    "docs.example.com/docs/on-call", "docs%2Eexample.com%2Fdocs/plan", "docs\uff61example\u3002com/docs/plan", "docs%E3%80%82example%EF%BD%A1com/docs/plan", "https://docs.example.com/docs/plan", "https://github.com/acme/kb/blob/main/knowledge/plan.md",
  ];
  const MARKS = [..." \n\"'`<>|[](){}/\\.,;:!?*_~#%&=+-@^$aZ0"];
  const SIDES = ["", ...MARKS, ...[..."[]{}()/\\<>.,a-"].flatMap((a) => MARKS.map((b) => a + b))];
  const unread = (label: string[], sources: string[]) => {
    const taken = sources.filter((source) => allQuoted([label], source));
    return { taken: taken.length, unread: taken.filter((source) => !redacted(source).includes(RESTRICTED)) };
  };
  it.each(NAMES)("is taken by the check only where redaction reads it: %s", (name) => {
    expect(redacted(name)).toContain(RESTRICTED);
    const found = unread([name], SIDES.flatMap((side) => [`x${side}${name} y`, `x ${name}${side}y`]));
    expect(found.taken).toBeGreaterThan(SIDES.length / 8);
    expect(found.unread).toEqual([]);
  });

  // Not over one space where the name has none: that's how the code block reads, too.
  it.each(NAMES)("is taken by it, over a break, only where redaction reads it: %s", (name) => {
    let taken = 0;
    for (let i = 1; i < name.length; i++) {
      const [left, right] = [name.slice(0, i), name.slice(i)];
      const broken = ["", "  ", "<br>", " <br/> ", "\\n", "\n", "\n%% x\n", "\t"].map((gap) => left + gap + right);
      const beside = unread([left.trim(), right.trim()], broken.flatMap((text) => ["", ...MARKS].flatMap((m) => [`x ${m}${text} y`, `x ${text}${m} y`, `x${m}${text} y`, `x ${text}${m}y`])));
      taken += beside.taken;
      expect(beside.unread).toEqual([]);
      for (const [before, after] of [["and/or ", ""], ["see v1.2 ", " now"], ["v1.2%0A ", ""], ["a:%0D ", ""], ["", " and/or"], ["(", ")"]] as const) {
        const words = unread([before + left.trim(), right.trim() + after], broken.map((text) => `x "${before}${text}${after}" y`));
        expect(words.unread).toEqual([]);
      }
    }
    if (/[ -]/.test(name)) expect(taken).toBeGreaterThan(0); // where Mermaid would break it
  });

  // What a review found an earlier check to draw.
  it.each([
    ["a URL in a diamond", "flowchart LR\n A{https://docs.example.com/docs/plan} --> B[b]"],
    ["a URL before Mermaid's line break", flow("https://docs.example.com/docs/plan\\nmore")],
    ["a URL over a line break", flow("https://docs.example.com/docs/ <br> plan")],
    ["a decoy with a space after a hyphen", `flowchart LR\n A["https://docs.example.com/docs/on#45;call"] --> B["https://docs.example.com/docs/on- call"]`],
    ["a decoy with a comment's mark", `flowchart LR\n accDescr: https://docs.example.com/docs/plan%%x\n A["https://docs.example.com/docs/pl#97;n"] --> B[b]`],
    ["an invisible space", flow("knowledge/pl#65279;an.md")],
    ["the end of a longer name, broken", `flowchart LR\n %% -team space/on call.md\n A["team <br> space/on call.md"] --> B[b]`],
    ["the start of a longer URL, broken", `flowchart LR\n %% https://docs.example.com/docs/on-call-b\n A["https://docs.example.com/docs/on- <br> call"] --> B[b]`],
    ["a URL with no scheme after a word with a slash", flow("and/or docs.example.com/docs/ <br> plan")],
    ["a URL with other dots, over a line break", flow("docs\uff61example\uff61com/docs/ <br> plan")],
    ["a page's name, as another's is drawn", "classDiagram\n class A {\n run() void.md\n }"],
    ["a page's name between a shape's slashes", "flowchart LR\n A[/plan.md/] --> B[b]"],
  ])("is never drawn from %s", async (_what, source) => {
    expect(await shown("", source)).toEqual({ redacted: false, drawn: 0 });
  });

  // Text elsewhere in the block that holds the label's, but isn't it: redaction passes both.
  it.each([
    ["with a space in a word", "knowledge/pl#97;n.md", "knowledge/pl an.md"],
    ["with none where the name has one", "knowledge/team#32;space/on call.md", "knowledge/teamspace/on call.md"],
    ["in a longer path", "knowledge/pl#97;n.md", "knowledge/old/knowledge/plan.md"],
    ["in a longer URL", "https://docs.example.com/docs/pl#97;n", "https://docs.example.com/docs/plan-b"],
    ["in a longer URL, past a comma", "https://docs.example.com/docs/pl#97;n", "https://docs.example.com/docs/plan,b"],
  ])("is never drawn on the word of text %s", async (_what, label, decoy) => {
    for (const source of [`flowchart LR\n %% ${decoy}\n A["${label}"] --> B[b]`, `flowchart LR\n A["${label}"] --> B["${decoy}"]`]) {
      expect(await shown(label, source)).toEqual({ redacted: false, drawn: 0 });
    }
  });

  // Each kind of diagram that takes free text: its label, over a line break, stays one label.
  const KINDS: Record<string, (l: string) => string> = {
    flowchart: (l) => `flowchart LR\n A[a] -->|"${l}"| B[b]\n subgraph s["${l}"]\n C[c]\n end`,
    sequence: (l) => `sequenceDiagram\n A->>B: ${l}\n Note right of B: ${l}`,
    class: (l) => `classDiagram\n class A["${l}"]\n note for A "${l}"`,
    state: (l) => `stateDiagram-v2\n state "${l}" as s\n [*] --> s : ${l}`,
    entity: (l) => `erDiagram\n A ||--o{ B : "${l}"`,
    gantt: (l) => `gantt\n title ${l}\n dateFormat YYYY-MM-DD\n section ${l}\n ${l} :a1, 2026-01-01, 30d`,
    pie: (l) => `pie\n title ${l}\n "${l}" : 3`,
    git: (l) => `gitGraph\n commit id: "${l}" tag: "${l}"`,
    mindmap: (l) => `mindmap\n root((${l}))\n  ${l}`,
    journey: (l) => `journey\n title ${l}\n section ${l}\n ${l}: 5: Me`,
    timeline: (l) => `timeline\n title ${l}\n 2002 : ${l}`,
    quadrant: (l) => `quadrantChart\n title ${l}\n x-axis "${l}" --> High\n "${l}": [0.3, 0.6]`,
    block: (l) => `block-beta\n a["${l}"]`,
    packet: (l) => `packet-beta\n0-15: "${l}"`,
    kanban: (l) => `kanban\n todo[${l}]\n  t1[${l}]`,
    architecture: (l) => `architecture-beta\n group api(cloud)[${l}]\n service db(database)[${l}] in api`,
    xychart: (l) => `xychart-beta\n title "${l}"\n x-axis ["${l}", b]\n bar [1, 2]`,
    radar: (l) => `radar-beta\n title ${l}\n axis a["${l}"], b["B"], c["C"]\n curve x["X"]{1,2,3}`,
    treemap: (l) => `treemap-beta\n"${l}"\n  "${l}": 10`,
  };
  it.each(Object.entries(KINDS))("is never drawn in a %s", async (kind, source) => {
    // The control, with no break: another page's name is drawn there.
    expect(await shown("", source("knowledge/team space/on duty.md"))).toEqual({ redacted: false, drawn: 1 });
    expect(await shown("", source("knowledge/team  space/on call.md"))).toEqual({ redacted: false, drawn: 0 });
    // Redaction reads a `<br>` as the line's end it's drawn as, so that one is gone before the check. The check
    // refuses it all the same. (A git graph shows a `<br>` as it's written, as the code block does.)
    const broken = source("knowledge/team<br>space/on call.md");
    expect(redacted(broken)).not.toContain("on call.md");
    if (kind !== "git") expect(await drawn(broken)).toBe(0);
    // A decoded one. (Where Mermaid leaves `#97;` as it is, or refuses it, there's nothing to hide.)
    const decoded = await mermaid.render("d", source("knowledge/pl#97;n.md")).then((d) => d.svg.includes("knowledge/plan.md"), () => false);
    if (decoded) expect(await shown("", source("knowledge/pl#97;n.md"))).toEqual({ redacted: false, drawn: 0 });
  });
});

describe("a preview's mermaid blocks", () => {
  beforeAll(() => void vi.useFakeTimers());
  afterAll(() => void vi.useRealTimers());
  /** Where each preview is rendered, as Prose does it: the same element, its HTML set again. */
  const box = document.createElement("div");
  /** A drawing whose one label is its source. */
  const own = (source: string): Answer => ({ svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${source.trim()}</text></svg>` });
  /** A preview: `render` sets its text, and `drew`, `workers` and `ended` say what was asked of the workers. */
  function preview(answer: (source: string) => Answer | Promise<Answer> = own, worker: typeof drawer = drawer) {
    const drew: string[] = [];
    const workers: ReturnType<typeof drawer>[] = [];
    const p = previewDiagrams(() => (workers.push(worker((s) => (drew.push(s.trim()), answer(s)))), workers.at(-1)!));
    const render = (...sources: string[]) => {
      box.innerHTML = page(sources.map(fence).join("\n")).innerHTML;
      document.body.replaceChildren(box);
      p.rendered(box);
    };
    return { render, drew, workers, stop: p.stop };
  }
  const pause = (ms = PAUSE_MS) => vi.advanceTimersByTimeAsync(ms);
  /** Each block in turn: its source, in brackets where it shows as code. */
  const shown = () => [...box.children].map((el) => (el.matches("figure") ? el.querySelector("code")?.textContent?.trim() : `[${el.textContent!.trim()}]`));

  it("are drawn once the text has stood still, by one worker", async () => {
    const p = preview();
    p.render("one");
    await pause(PAUSE_MS - 1);
    p.render("one", "two"); // typed on: the wait starts again
    await pause(PAUSE_MS - 1);
    expect([p.workers.length, shown()]).toEqual([0, ["[one]", "[two]"]]);
    await pause(1);
    expect([p.drew, shown(), p.workers.map((w) => w.ended)]).toEqual([["one", "two"], ["one", "two"], [1]]);
  });

  it("are each their own drawing where the worker says it's ready again while it draws, as WebKit's does", async () => {
    const p = preview(own, readyAgain);
    p.render("one", "two", "three");
    await pause();
    expect([p.drew, shown(), p.workers.map((w) => w.ended)]).toEqual([["one", "two", "three"], ["one", "two", "three"], [1]]);
    const pictures = [...box.querySelectorAll("img")].map((img) => /<text>(.*?)<\/text>/.exec(decodeURIComponent(img.src))?.[1]);
    expect(pictures).toEqual(["one", "two", "three"]);
    p.render("one", "two", "four"); // each new worker's says it again
    await pause();
    expect([p.drew.slice(3), shown()]).toEqual([["four"], ["one", "two", "four"]]);
  });

  it("get the same picture back at once where their source is the same, each its own, and are code where it isn't", async () => {
    const p = preview();
    p.render("one", "one", "two");
    await pause();
    expect(p.drew).toEqual(["one", "two"]); // the two that are the same, drawn once
    const [a, b, c] = box.children;
    expect([shown(), a === b]).toEqual([["one", "one", "two"], false]);
    p.render("one", "one", "two!");
    expect(shown()).toEqual(["one", "one", "[two!]"]);
    expect([box.children[0] === a, box.children[1] === b, c!.isConnected]).toEqual([true, true, false]);
    p.render("one ", "one", "two!"); // a space is another source
    expect(shown()).toEqual(["[one]", "one", "[two!]"]);
    await pause();
    expect([p.drew, shown()]).toEqual([["one", "two", "one", "two!"], ["one", "one", "two!"]]);
  });

  it("are never the picture of text that changed while it was drawn", async () => {
    let finish!: (a: Answer) => void;
    const p = preview((s) => (s.trim() === "one" ? new Promise<Answer>((r) => (finish = r)) : own(s)));
    p.render("one", "two");
    await pause();
    expect(p.drew).toEqual(["one"]);
    p.render("one more", "three");
    finish(own("one"));
    await pause(0);
    expect([p.drew, shown()]).toEqual([["one"], ["[one more]", "[three]"]]); // "two" is gone too, and isn't asked for
    await pause();
    expect([p.drew, shown()]).toEqual([["one", "one more", "three"], ["one more", "three"]]);
  });

  it("wait for the batch before them: one worker at a time", async () => {
    let finish!: (a: Answer) => void;
    const p = preview((s) => (s.trim() === "one" ? new Promise<Answer>((r) => (finish = r)) : own(s)));
    p.render("one");
    await pause();
    p.render("one", "two");
    await pause();
    expect([p.workers.length, p.drew]).toEqual([1, ["one"]]);
    finish(own("one"));
    await pause(0);
    expect([p.workers.map((w) => w.ended), p.drew, shown()]).toEqual([[1, 1], ["one", "two"], ["one", "two"]]);
  });

  it("stay code, and aren't asked for again, where they have none to show", async () => {
    // One Mermaid can't read, one that says what its source doesn't, and one that's late.
    const p = preview((s) => (s.trim() === "bad" ? { error: "no" } : s.trim() === "late" ? null : own(s.trim() === "won" ? "one" : s)));
    p.render("bad", "won", "late", "one");
    await pause(PAUSE_MS + DRAW_MS);
    expect([p.drew, shown()]).toEqual([["bad", "won", "late"], ["[bad]", "[won]", "[late]", "[one]"]]);
    // The one after the late one was never tried: the next change to the text brings it.
    p.render("bad", "won", "late", "one");
    await pause();
    expect([p.drew.slice(3), shown()]).toEqual([["one"], ["[bad]", "[won]", "[late]", "one"]]);
    p.render("bad", "won", "late", "one");
    await pause();
    expect([p.drew.length, p.workers.length]).toEqual([4, 2]);
  });

  it("are tried again after a worker that never started", async () => {
    let ready = false;
    const p = previewDiagrams(() => drawer(own, ready));
    const render = () => {
      box.innerHTML = page(fence("one")).innerHTML;
      p.rendered(box);
    };
    render();
    await pause(PAUSE_MS + LOAD_MS);
    expect(shown()).toEqual(["[one]"]);
    ready = true;
    render();
    await pause();
    expect(shown()).toEqual(["one"]);
  });

  it("stay code from then on where the browser can't show the picture", async () => {
    const p = preview();
    p.render("one");
    await pause();
    box.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(shown()).toEqual(["[one]"]);
    p.render("one");
    await pause();
    expect([p.drew, shown()]).toEqual([["one"], ["[one]"]]);
  });

  it("are drawn only so many, however often the text changes", async () => {
    const p = preview();
    const many = Array.from({ length: MAX_DIAGRAMS + 2 }, (_, i) => `one ${i}`);
    p.render(...many);
    await pause();
    expect([p.drew.length, box.querySelectorAll("figure").length]).toEqual([MAX_DIAGRAMS, MAX_DIAGRAMS]);
    // One of them changed: it alone is drawn, not those past the last.
    p.render("another", ...many.slice(1));
    await pause();
    expect([p.drew.slice(MAX_DIAGRAMS), box.querySelectorAll("figure").length]).toEqual([["another"], MAX_DIAGRAMS]);
  });

  it("are forgotten once they've left the text", async () => {
    const p = preview();
    p.render("one");
    await pause();
    p.render("two");
    p.render("one");
    expect(shown()).toEqual(["[one]"]);
    await pause();
    expect(p.drew).toEqual(["one", "one"]);
  });

  it("aren't drawn once the screen is left, whether it waits or is under way", async () => {
    const waiting = preview();
    waiting.render("one");
    waiting.stop();
    await pause();
    expect(waiting.workers.length).toBe(0);
    let finish!: (a: Answer) => void;
    const drawing = preview(() => new Promise<Answer>((r) => (finish = r)));
    drawing.render("one", "two");
    await pause();
    drawing.stop();
    finish(own("one"));
    await pause(0);
    expect([drawing.drew, shown(), drawing.workers[0]!.ended]).toEqual([["one"], ["[one]", "[two]"], 1]);
  });
});
