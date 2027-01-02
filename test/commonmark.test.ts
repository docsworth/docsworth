import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Parser as CommonMarkParser, type Node } from "commonmark";
import { describe, expect, it, vi } from "vitest";
import { headingStartFor, Parser, withoutClosingSequence } from "../src/core/commonmark.js";
import { rng } from "./acl-oracle.js";

// Core's commonmark.js parser (src/core/commonmark.ts) reads a link destination in linear
// time. It must read every text exactly as commonmark.js does: redaction, lint and the web
// app all take its tree as CommonMark's.

/** Everything a tree says, node by node, and the definitions the parse found. */
function dump(parser: CommonMarkParser, text: string): string {
  const out: string[] = [];
  const walker = parser.parse(text).walker();
  for (let e = walker.next(); e; e = walker.next()) {
    const n: Node = e.node;
    if (!e.entering) {
      if (n.isContainer) out.push(`/${n.type}`);
      continue;
    }
    const list = n.type === "list" ? [n.listType, n.listTight, n.listStart, n.listDelimiter] : [];
    out.push(JSON.stringify([n.type, n.sourcepos, n.literal, n.destination, n.title, n.info, n.level, ...list]));
  }
  out.push(JSON.stringify((parser as unknown as { refmap: unknown }).refmap));
  return out.join("\n");
}

const same = (text: string) => expect(dump(new Parser(), text), JSON.stringify(text)).toBe(dump(new CommonMarkParser(), text));

describe("core's commonmark.js parser", () => {
  const CASES: [string, string][] = [
    ["a destination closed by its `)`", "[a](b)"],
    ["parentheses balanced inside", "[a](b(c)d) and [e](f(g(h)))"],
    ["a parenthesis left open, then a space", "[a](b(c d)"],
    ["a parenthesis left open to the end", "[a](b(c"],
    ["escaped parentheses", "[a](\\() [b](c\\)d) [e](\\\\()"],
    ["an empty destination", "[a]() [b]( ) [c](\t)"],
    ["an angle destination", "[a](<b c>) [d](<e) f)"],
    ["a title", "[a](b(c) \"t\") [d](e 't') [f](g (h))"],
    ["a destination after spaces and a line break", "[a](\n  b(c)\n)"],
    ["a link inside a destination that fails", "[a](b([c](d) e"],
    ["`[a](` repeated", "[a](".repeat(50)],
    ["`[a](b(` repeated, then closed", `${"[a](b(".repeat(20)}${")".repeat(40)}`],
    ["`[a](\\(` repeated", "[a](\\(".repeat(50)],
    ["a definition whose destination closes", "[r]: b(c)\n\n[r]"],
    ["a definition whose destination never closes", "[r]: b(c\n\n[r]"],
    ["definitions read off a paragraph's start, one after another", "[r]: a(b)\n[s]: c(d\n[t]: e\n\n[r] [s] [t]"],
    ["definitions and links in a quote and a list", "> [r]: a(b\n> [x](y(z)\n\n- [s]: c)d\n- [w](v(\n\n[r] [s]"],
    ["a space no destination stops at, inside parentheses", "[a](b(\u00a0c)) [e](f(\u2003g))"],
    ["other whitespace", "[a](b\u000bc) [d](e\u000cf(g) [h](i\rj)"],
    // A run ends at a line break too: past it, these titles' parentheses would leave it open.
    ["a title on the next line, holding a parenthesis", '[a](b\n"(t") [c](d\n"((t")\n\n[r]: e\n"(t"\n\n[r]'],
    ["titles with escapes in them", '[a](b "\\"\\\\c\\d") [e](f \'\\\'\\\ng\') [h](i (\\(\\)j)) [k](l "\\\\" m)'],
    ["titles that never close, or close past an escape", '[a](b "c\\") [d](e \'f\\\') [g](h (i\\)) [j](k (l(m)) [n](o "p\\'],
    ["a title that holds a NUL or a pair of code units", '[a](b "c\0d") [e](f "\\\u{1f600}")'],
    ["definitions' titles", '[r]: a "b\\"c"\n[s]: d \'e\\\'\n\n[r] [s]'],
    // A run read in one paragraph is never one in the next, however alike.
    ["two paragraphs of one length, the second closed", `[a](${"x".repeat(200)}(\n\n[a](${"x".repeat(200)})`],
  ];
  it.each(CASES)("reads %s as commonmark.js does", (_, text) => same(text));
  // Padded past SHORT, so each scan is answered from its run rather than left to commonmark.js.
  const pad = "x".repeat(200);
  it.each(CASES)("reads %s, its destinations padded long, as commonmark.js does", (_, text) => same(text.replaceAll("](", `](${pad}`).replaceAll("]: ", `]: ${pad}`)));

  it("leaves a scan from inside an escape to commonmark.js", () => {
    // commonmark.js never starts one there (a destination follows a `(`, `:` or space), so
    // its internals are called directly: a long run is read from 0, then a scan starts at the
    // `(` that `\(` escapes, which commonmark.js reads as opening one, unclosed at the space.
    type Inline = { subject: string; pos: number; parseLinkDestination(): string | null };
    const subject = `a\\(${"b".repeat(200)} c`;
    const scan = (parser: CommonMarkParser, from: number[]) => {
      const inline = (parser as unknown as { inlineParser: Inline }).inlineParser;
      inline.subject = subject;
      return from.map((pos) => {
        inline.pos = pos;
        return [inline.parseLinkDestination(), inline.pos];
      });
    };
    expect(scan(new Parser(), [0, 2])).toEqual(scan(new CommonMarkParser(), [0, 2]));
    expect(scan(new CommonMarkParser(), [0, 2])).toEqual([[`a(${"b".repeat(200)}`, 203], [null, 203]]);
  });

  it("reads random text as commonmark.js does", () => {
    // Weighted to what a destination scan reads: brackets, parentheses, escapes, spaces of
    // every kind, angle brackets, quotes, and the containers and definitions around them.
    const units = ["[", "]", "(", ")", "\\", "<", ">", " ", "\n", "\t", "\u000b", "\u000c", "\r", "\u00a0", "a", "b", "!", ":", '"', "'", "](", "[a](", "\\(", "\\)", "*", "`", "\n\n", "> ", "- ", "[r]: ", "[r]", "&#40;"];
    // A third of them with few spaces and long: runs longer than a scan is read before its run
    // is (`SHORT`), where a scan is answered from the run.
    const dense = units.filter((u) => !/[ \t\n\r\v\f]/.test(u));
    const random = rng(7);
    for (let i = 0; i < 4000; i++) {
      let text = "";
      // Now and then a space, a paragraph break, or a definition.
      const now = () => {
        const x = random();
        return x < 0.02 ? " " : x < 0.03 ? "\n\n" : x < 0.035 ? "\n[r]: " : dense[Math.floor(random() * dense.length)];
      };
      if (i % 3 === 0) for (let n = 50 + Math.floor(random() * 250); n > 0; n--) text += now();
      else for (let n = 1 + Math.floor(random() * (i % 10 === 1 ? 400 : 60)); n > 0; n--) text += units[Math.floor(random() * units.length)];
      same(text);
    }
  });

  // Lists nested deep, where commonmark.js asks at each level whether the rest of the line is
  // a thematic break, and walks each level it holds open on every blank line.
  const BLOCKS: [string, string][] = [
    ["a thematic break inside a list item", "- * * *\n- - * * *\n* - - -\n+ _ _ _\n-\t*\t*\t*"],
    ["list markers nested, then text", "- - - - x\n* * * * x\n-\t-\t-\tx\n- - -x"],
    ["a break, a setext heading, or text after a paragraph", "a\n- - -\n\nb\n---\n\nc\n * * *\n\nd\n- - - e"],
    ["markers that end in a break, after markers that don't", "- - x - - -\n- * - * - - -\n- - * * - - * *"],
    ["two marks, then a third past a tab", "- -\t\t-\n* *  \t *\n__ _"],
    ["an indented break, and one in a quote", "    - - -\n> - - -\n>  * * *x\n> - > - * * *"],
    ["blank lines after a list nested deep", "- - - - x\n\n\n\n    y\n\n\nz"],
    ["blank lines of spaces and tabs inside a list", "- a\n  \n\t\n \t \n- b"],
    ["blank lines inside a fenced code block in a list", "- - ```\n\n  \n\t\n    x\n\n    ```\n\n\n"],
    ["blank lines inside an indented code block in a list", "-     code\n\n      \n\t\t\n      more\n\n\n"],
    ["blank lines inside raw HTML in a list", "- <!--\n\n\n\n  -->\n- <div>\n\n\n  x\n- <pre>\n\n\n</pre>"],
    ["blank lines after an empty list item", "- \n\n\n- a\n1.\n\n\n2. b"],
    ["blank lines inside a code block at the top", "```\n  \n\t\n\n```\n    a\n      \n\t \n\n    b"],
    ["blank lines inside a quote in a list", "- > a\n\n\n  > b"],
    ["a blank line after a line that keeps the same block open", "> - ```\n>   x\n\n\n  y"],
    ["blank lines, then a definition and its use", "- - [r]: a\n\n\n\n  [r]\n\n\n[r]"],
  ];
  it.each(BLOCKS)("reads %s as commonmark.js does", (_, text) => same(text));

  it("reads random block structure as commonmark.js does", () => {
    // Half of them a list nested deep on one line, ending in a break, text, code or raw HTML,
    // then blank lines of every kind and the lines between them; half of them anything.
    const markers = ["- ", "* ", "+ ", "1. ", "2) ", "-\t", "> ", "-  ", " - "];
    const ends = ["x", "", "- - -", "* * *", "_ _ _", "-", "* *", "```", "~~~", "    x", "<!--", "<div>", "<pre>", "# x", "[r]: y"];
    const lines = ["", "", "", " ", "\t", "  \t", "      ", "x", "  x", "    x", "        x", "```", "-->", "</pre>", "- y", "  - - -", "[r]", "===", "---"];
    const units = [...markers, ...ends, ...lines.map((l) => `\n${l}`), "\n\n", " ", "\t", "*", "_", "-"];
    const random = rng(11);
    const pick = <T,>(xs: T[]) => xs[Math.floor(random() * xs.length)]!;
    for (let i = 0; i < 4000; i++) {
      let text = "";
      if (i % 2 === 0) {
        for (let n = 1 + Math.floor(random() * 40); n > 0; n--) text += pick(markers);
        text += pick(ends);
        for (let n = Math.floor(random() * 30); n > 0; n--) text += `\n${pick(lines)}`;
      } else for (let n = 1 + Math.floor(random() * 80); n > 0; n--) text += pick(units);
      same(text);
    }
  });

  // Code fences, where commonmark.js looks past a line's run of backticks for a backtick after
  // it: a backtick fence's info string can't hold one.
  const FENCES: [string, string][] = [
    ["backtick and tilde fences, opened and closed", "```\na\n```\n\n````\nb\n```\n````\n\n~~~\nc\n~~~\n\n~~~~\n~~~\n~~~~"],
    ["info strings without backticks", "```js\na\n```\n\n``` js  x \nb\n```\n\n~~~ py\nc\n~~~"],
    ["info strings with backticks", "```js `x`\na\n\n```a`\n\n``` `\n\n~~~ `a`\nb\n~~~\n\n~~~`\nc"],
    ["runs of one and two backticks", "``a`\n\n`a`\n\n``\n\n`` ` ``\n\n`\n\n``"],
    ["a backtick far past the run", `${"`".repeat(300)}x\`\n\n${"`".repeat(300)}x\n${"`".repeat(300)}`],
    // `.` stops at these, so commonmark.js opens a fence whose info holds a backtick past one.
    ["a backtick past a line or paragraph separator", "```\u2028`\nx\n```\n\n```a\u2029b`\nx\n```\n\n```a`\u2028b\nx"],
    ["a carriage return ending the line", "```a\r`\nx\n```\n\n```a\r\n`\n```"],
    ["escaped backticks", "```a\\`\n\n```\\`\nb\n```"],
    ["fences in lists and quotes", "- ```\n  a\n  ```\n- ```a`\n> ```js\n> b\n> ```\n> ```c`\n\n- > ~~~ `\n  > d"],
    ["fences in a list nested deep", "- - - ```\n      a\n- - - ```a`\n1. > - ```b` c\n"],
    ["indented fences", "   ```\n   a\n   ```\n\n   ```b`\n\n    ```\n    c\n    ```\n\n\t```d`\n \t```"],
    ["a fence that can't open, after a paragraph's line", "a\n```b`\nc\n\n> d\n```e`\n\n- f\n```g`"],
    ["closing fences with text after them", "```\na\n``` `\nb\n```  \n\n~~~\nc\n~~~ x\n~~~"],
  ];
  it.each(FENCES)("reads %s as commonmark.js does", (_, text) => same(text));

  it("reads random fences as commonmark.js does", () => {
    // Runs of backticks and tildes, among text, spaces, line breaks and separators of every
    // kind, escapes, and the containers around them.
    const units = ["`", "`", "``", "```", "````", "~", "~~~", "a", " ", "\t", "\n", "\n", "\r", "\u2028", "\u2029", "\\`", "> ", "- ", "1. ", "   ", "    "];
    const random = rng(13);
    for (let i = 0; i < 4000; i++) {
      let text = "";
      for (let n = 1 + Math.floor(random() * 60); n > 0; n--) text += units[Math.floor(random() * units.length)];
      same(text);
    }
  });

  // As a commonmark.js might whose fence start differs (`^0.31.2` takes any 0.31). Asked first,
  // such a start would be refused a fence it opens: the probe's fences that can't open (a
  // backtick at once, and past a space) find no start like it, so it's left to read the line.
  it.each([
    ["any backtick follows the run", /^`{3,}|^~{3,}/],
    ["a backtick follows past a space", /^`{3,}(?![^ ]*`)|^~{3,}/],
    ["a backtick follows with no space before it", /^`{3,}(?!.* `)|^~{3,}/],
  ])("leaves to itself a fence start that opens where %s", async (_, fence) => {
    type Opening = {
      indented: boolean;
      currentLine: string;
      nextNonspace: number;
      indent: number;
      closeUnmatchedBlocks(): void;
      addChild(type: string, offset: number): object;
      advanceNextNonspace(): void;
      advanceOffset(count: number, columns: boolean): void;
    };
    const text = "```a`\nb\n```\n\n``` c `\nd\n```\n\n- - - ```e`\n  f\n- - - ``` g `\n  h";
    const read = dump(new CommonMarkParser(), text);
    const starts = (new CommonMarkParser() as unknown as { blockStarts: ((p: Opening) => number)[] }).blockStarts;
    const at = starts.findIndex((start) => String(start).includes("reCodeFence"));
    expect(at).toBeGreaterThanOrEqual(0);
    const theirs = starts[at]!;
    // commonmark.js's own fence start, with `fence` for its regex. Put in commonmark.js's table,
    // which every parser reads (`same`'s too): this file's tests run one at a time, none concurrent.
    starts[at] = (p) => {
      const match = !p.indented && p.currentLine.slice(p.nextNonspace).match(fence);
      if (!match) return 0;
      p.closeUnmatchedBlocks();
      Object.assign(p.addChild("code_block", p.nextNonspace), { _isFenced: true, _fenceLength: match[0].length, _fenceChar: match[0][0], _fenceOffset: p.indent });
      p.advanceNextNonspace();
      p.advanceOffset(match[0].length, false);
      return 2;
    };
    try {
      // It opens a fence commonmark.js's own start doesn't.
      expect(dump(new CommonMarkParser(), text)).not.toBe(read);
      // A copy of the module that reads commonmark.js's block starts afresh. commonmark.js isn't
      // copied (vitest leaves node_modules to Node), so the copy sees the start replaced here.
      vi.resetModules();
      const { Parser: Fresh } = await import("../src/core/commonmark.js");
      expect(dump(new Fresh(), text)).toBe(dump(new CommonMarkParser(), text));
    } finally {
      starts[at] = theirs;
    }
  });

  // ATX headings, where commonmark.js strips a closing sequence of `#`s off the heading's text
  // with two regexes, the second one unanchored.
  const HEADINGS: [string, string][] = [
    ["closing sequences after spaces", "# a #\n## b ##  \n### c ###   \n#### d    ####\n##### e ### f #\n###### g ##"],
    ["closing sequences after tabs", "#\ta\t#\n##\tb\t##\t\t\n### c \t #\t \n#\t#\t"],
    ["`#`s with no space or tab before them", "# a#\n## b##  \n### c\\#\n#### d \\#\n##### e#f #"],
    ["headings of `#`s and spaces only", "#\n# #\n## ##  \n###\t###\n#    \n# ##########\n#\t\t\n## # # #"],
    ["lines that aren't headings", "####### a\n#a\n    # b\n\\# c\n#\u00a0d"],
    ["closing sequences after other spaces", "# a\u00a0#\n# b\u000b#\n# c\u000c#\n# d\u3000#\n# e \u00a0#"],
    ["headings in lists and quotes", "- # a #\n> ## b ##\n- - # c\n1. > # d #  \n-\t# e\t#\n>\t# f #"],
    ["a heading interrupting a paragraph, and one after it", "a\n# b #\nc\n## d\n\ne"],
    ["long runs of spaces and tabs", `# a${" ".repeat(300)}b\n# c${"\t".repeat(300)}#\n# d${" ".repeat(300)}#x\n# e${" ".repeat(300)}\n# ${" \t".repeat(150)}#`],
  ];
  it.each(HEADINGS)("reads %s as commonmark.js does", (_, text) => same(text));

  it("reads random headings as commonmark.js does", () => {
    // `#`s, spaces and tabs of every kind, among text, escapes, and the containers around them.
    const units = ["#", "#", "##", "###", "####", " ", " ", "  ", "\t", "\t", "a", "b", "\\#", "\\", "\u00a0", "\u000b", "\n", "\n", "\n# ", "> ", "- ", "1. ", "    ", "`", "*"];
    const random = rng(17);
    for (let i = 0; i < 4000; i++) {
      let text = random() < 0.5 ? "#" : "";
      for (let n = 1 + Math.floor(random() * 50); n > 0; n--) text += units[Math.floor(random() * units.length)];
      same(text);
    }
  });

  it("strips a closing sequence as commonmark.js's two regexes do", () => {
    const theirs = (s: string) => s.replace(/^[ \t]*#+[ \t]*$/, "").replace(/[ \t]+#+[ \t]*$/, "");
    const misses: string[] = [];
    const check = (s: string) => {
      if (misses.length < 10 && withoutClosingSequence(s) !== theirs(s)) misses.push(JSON.stringify(s));
    };
    // Every text of `#`, space, tab and `a` up to 8 long.
    const chars = ["#", " ", "\t", "a"];
    for (let length = 0; length <= 8; length++) {
      for (let k = 0; k < chars.length ** length; k++) {
        let s = "";
        for (let rest = k, i = 0; i < length; i++, rest = Math.floor(rest / chars.length)) s += chars[rest % chars.length];
        check(s);
      }
    }
    // Then longer ones, with spaces the regexes don't take, escapes and line breaks among them.
    const units = ["#", "#", "##", " ", " ", "\t", "\t", "a", "\u00a0", "\u000b", "\u000c", "\\", "\n", "\r", "\u2028"];
    const random = rng(19);
    for (let i = 0; i < 20000; i++) {
      let s = "";
      for (let n = Math.floor(random() * 40); n > 0; n--) s += units[Math.floor(random() * units.length)];
      check(s);
    }
    expect(misses).toEqual([]);
  });

  // As a commonmark.js might whose heading start strips a closing sequence otherwise. Core's own
  // start is used only where it reads the probe as commonmark.js's does, so such a start is left
  // to read the line.
  it.each([
    ["none", (s: string) => s],
    ["one with no space or tab before it", (s: string) => s.replace(/^[ \t]*#+[ \t]*$/, "").replace(/[ \t]*#+[ \t]*$/, "")],
    ["one only after spaces", (s: string) => s.replace(/^[ \t]*#+[ \t]*$/, "").replace(/ +#+[ \t]*$/, "")],
    ["one only after a space or tab, never a heading's whole text", (s: string) => s.replace(/[ \t]+#+[ \t]*$/, "")],
    ["one after a space of any kind", (s: string) => s.replace(/^\s*#+\s*$/, "").replace(/\s+#+\s*$/, "")],
  ])("leaves to itself a heading start that strips %s", async (_, strip) => {
    type Opening = {
      indented: boolean;
      currentLine: string;
      nextNonspace: number;
      offset: number;
      closeUnmatchedBlocks(): void;
      addChild(type: string, offset: number): object;
      advanceNextNonspace(): void;
      advanceOffset(count: number, columns: boolean): void;
    };
    const text = "# a #\n##\tb\t##\t\n### c#\n# d\u00a0#\n#### #\n\n- # e #\n- ##\tf\t#\n> ### g#\n> # #\n> # h\u00a0#";
    const read = dump(new CommonMarkParser(), text);
    const starts = (new CommonMarkParser() as unknown as { blockStarts: ((p: Opening) => number)[] }).blockStarts;
    const at = starts.findIndex((start) => String(start).includes("reATXHeadingMarker"));
    expect(at).toBeGreaterThanOrEqual(0);
    const theirs = starts[at]!;
    // commonmark.js's own heading start, with `strip` for its two regexes. Put in commonmark.js's
    // table, which every parser reads (`same`'s too): this file's tests run one at a time.
    starts[at] = (p) => {
      const match = !p.indented && p.currentLine.slice(p.nextNonspace).match(/^#{1,6}(?:[ \t]+|$)/);
      if (!match) return 0;
      p.advanceNextNonspace();
      p.advanceOffset(match[0].length, false);
      p.closeUnmatchedBlocks();
      Object.assign(p.addChild("heading", p.nextNonspace), { level: match[0].trim().length, _string_content: strip(p.currentLine.slice(p.offset)) });
      p.advanceOffset(p.currentLine.length - p.offset, false);
      return 2;
    };
    try {
      // It strips what commonmark.js's own start doesn't, or keeps what it strips.
      expect(dump(new CommonMarkParser(), text)).not.toBe(read);
      // A copy of the module that reads commonmark.js's block starts afresh. commonmark.js isn't
      // copied (vitest leaves node_modules to Node), so the copy sees the start replaced here.
      vi.resetModules();
      const { Parser: Fresh } = await import("../src/core/commonmark.js");
      expect(dump(new Fresh(), text)).toBe(dump(new CommonMarkParser(), text));
    } finally {
      starts[at] = theirs;
    }
  });

  it("puts a heading start in commonmark.js's start's place only where it reads the probe as that does", () => {
    type Start = Parameters<typeof headingStartFor>[1];
    const starts = (new CommonMarkParser() as unknown as { blockStarts: Start[] }).blockStarts;
    const at = starts.findIndex((start) => String(start).includes("reATXHeadingMarker"));
    expect(at).toBeGreaterThanOrEqual(0);
    // commonmark.js's own start may take its own place, and core's parser has put its own there.
    expect(headingStartFor(starts, starts[at]!)).toBe(at);
    expect((new Parser() as unknown as { blockStarts: Start[] }).blockStarts[at]).not.toBe(starts[at]);
    // Not one that throws, as core's would without an internal it calls, nor one that reads the
    // probe otherwise: one that finds no heading, or one that strips no closing sequence.
    expect(headingStartFor(starts, () => {
      throw new TypeError("p.addChild is not a function");
    })).toBeUndefined();
    expect(headingStartFor(starts, () => 0)).toBeUndefined();
    const unstripped: Start = (p, container) => {
      const found = starts[at]!(p, container);
      if (found) p.tip._string_content = p.currentLine.slice(p.currentLine.indexOf("#")).replace(/^#+[ \t]*/, "");
      return found;
    };
    expect(headingStartFor(starts, unstripped)).toBeUndefined();
  });

  it("is the only parser core and the packages parse with", () => {
    // A parse with commonmark.js's own is quadratic on page text again. Types and the
    // renderer are commonmark.js's; only `Parser` (or the whole module) is refused.
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "node_modules" || e.name === "dist" ? [] : files(join(dir, e.name))) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));
    const sources = ["src", ...readdirSync("packages").map((p) => join("packages", p, "src"))].filter((d) => existsSync(d)).flatMap(files);
    expect(sources).toContain(join("src", "core", "gfm.ts"));
    const refused = (m: RegExpMatchArray) => {
      const [, typesOnly, clause] = m;
      if (clause === undefined) return true; // a dynamic import
      if (typesOnly) return false;
      if (!/^\{[^}]*\}$/.test(clause)) return true; // the whole module, or its default
      return clause.slice(1, -1).split(",").some((name) => /^Parser\b/.test(name.trim()));
    };
    const offenders = sources
      .filter((file) => file !== join("src", "core", "commonmark.ts"))
      .flatMap((file) => [...readFileSync(file, "utf8").matchAll(/\bimport\s+(type\s+)?([^;]*?)\s+from\s+["']commonmark["']|\bimport\(\s*["']commonmark["']/g)].filter(refused).map((m) => `${file}: ${m[0]}`));
    expect(offenders).toEqual([]);
  });

  describe("input size", () => {
    const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
    /** The best of three parses of each text, taken in turn, so a burst of load slows both. */
    const best = (parser: () => CommonMarkParser, ...texts: string[]) => {
      const ms = texts.map(() => Infinity);
      for (let i = 0; i < 3; i++) {
        texts.forEach((text, k) => {
          const p = parser();
          const t0 = performance.now();
          p.parse(text);
          ms[k] = Math.min(ms[k]!, performance.now() - t0);
        });
      }
      return ms;
    };

    // Held against the same text with each destination closed, parsed in the same test: as many
    // links and destinations, read once each, so about 2× when linear. (Prose has a tenth as
    // many destinations; against it the hostile text is 4–6× when linear, and a loaded machine
    // took that past 10×.)
    it.each([
      ["[a](", "[a]()"],
      ["[a](b(", "[a](b()"],
      ["[a](\\(", "[a](\\()"],
      ["[r]: a(\n", "[r]: a()\n"],
    ])("%s repeated, at 256 KB: within 10× of %s repeated", (unit, closed) => {
      const [hostile, benign] = best(() => new Parser(), fill(unit, 256 * 1024), fill(closed, 256 * 1024));
      expect(hostile, `${Math.round(hostile!)} ms against ${Math.round(benign!)} ms`).toBeLessThan(Math.max(250, 10 * benign!));
    });

    // A title that never closes: commonmark.js tries each escape in it two ways, twice as long for each
    // (24 take 0.5 s). Few enough that it ends with the guard gone: 40 wouldn't.
    const ESCAPED = (n: number): [string, string][] => [
      ["in a link", `[a](b "${"\\!".repeat(n)}`],
      ["in a link, in single quotes", `[a](b '${"\\*".repeat(n)}`],
      ["in a link, in parentheses", `[a](b (${"\\)".repeat(n)}`],
      ["in a definition", `[a]: b "${"\\!".repeat(n)}`],
    ];
    it.each(ESCAPED(26))("escapes in a title that never closes, %s: under 250 ms", (_, text) => {
      const [hostile] = best(() => new Parser(), text);
      expect(hostile).toBeLessThan(250);
    });
    it.each(ESCAPED(18))("commonmark.js's own parser is the slow one: escapes in a title that never closes, %s, past 5× of four fewer", (_, text) => {
      // The premise. Each escape doubles it: four fewer take a sixteenth of the time.
      const [hostile, benign] = best(() => new CommonMarkParser(), text, text.slice(0, -8));
      expect(hostile, `${hostile} ms against ${benign} ms`).toBeGreaterThan(5 * benign!);
    });

    // A list nested on one line: at each level commonmark.js asks whether the rest of the line
    // is a thematic break, reading it to its end (32 KB: 2.5 s, fourfold with each doubling).
    // And each blank line after a list nested deep walks every level it holds open (64 KB:
    // 38 s). Held against the same depth read in linear time: markers the break check turns
    // down at their second character, and lines a paragraph takes lazily.
    const deep = (marker: string, size: number) => marker.repeat(Math.floor(size / marker.length));
    it.each([
      ["`- ` repeated on one line", `${fill("- ", 64 * 1024)}x`, `${fill("- * ", 64 * 1024)}x`],
      ["`* ` repeated on one line", `${fill("* ", 64 * 1024)}x`, `${fill("* - ", 64 * 1024)}x`],
      ["`-\\t` repeated on one line", `${fill("-\t", 64 * 1024)}x`, `${fill("-\t*\t", 64 * 1024)}x`],
      // A break can start in the run that ends the line, but nowhere before it.
      ["`- ` repeated, then text and a break", `${fill("- ", 64 * 1024)}x - - -`, `${fill("- * ", 64 * 1024)}x - - -`],
      ["`* ` repeated, then text and a break", `${fill("* ", 64 * 1024)}x * * *`, `${fill("* - ", 64 * 1024)}x * * *`],
      ["`1. ` repeated, then blank lines", `${deep("1. ", 32 * 1024)}x${"\n".repeat(32 * 1024)}`, `${deep("1. ", 32 * 1024)}x${"\nx".repeat(16 * 1024)}`],
      ["`1. ` repeated, then blank lines in fenced code", `${deep("1. ", 32 * 1024)}\`\`\`${"\n".repeat(32 * 1024)}`, `${deep("1. ", 32 * 1024)}x${"\nx".repeat(16 * 1024)}`],
    ])("%s, at 64 KB: under 250 ms, or within 10× of the same depth read linearly", (_, text, linear) => {
      const [hostile, benign] = best(() => new Parser(), text, linear);
      expect(hostile, `${Math.round(hostile!)} ms against ${Math.round(benign!)} ms`).toBeLessThan(Math.max(250, 10 * benign!));
    });

    it.each([
      ["`- ` repeated on one line", 16, `${fill("- ", 16 * 1024)}x`, `${fill("- * ", 16 * 1024)}x`],
      ["`- ` repeated, then text and a break", 16, `${fill("- ", 16 * 1024)}x - - -`, `${fill("- * ", 16 * 1024)}x - - -`],
      ["`1. ` repeated, then blank lines", 8, `${deep("1. ", 4 * 1024)}x${"\n".repeat(4 * 1024)}`, `${deep("1. ", 4 * 1024)}x${"\nx".repeat(2 * 1024)}`],
    ])("commonmark.js's own parser is the slow one: %s, at %i KB, past 10× of the same depth read linearly", (_, _kb, text, linear) => {
      // The premise, so the cases above can't pass for want of a hostile input: at 8 KB
      // commonmark.js took 115-220 ms on each, and each grows fourfold with each doubling, where
      // the linear read only doubles. The `- ` lines are read at 16 KB, so the margin doubles too:
      // at 8 KB a CI runner once measured 72 ms against 8 ms, 8.9× (2026-12-12; 25-120× here, on
      // Node 22.12, CI's).
      const [hostile, benign] = best(() => new CommonMarkParser(), text, linear);
      expect(hostile, `${Math.round(hostile!)} ms against ${Math.round(benign!)} ms`).toBeGreaterThan(10 * Math.max(benign!, 1));
    });

    // A line of backticks, then text and a backtick. commonmark.js's fence check gives the run
    // back one backtick at a time, and after each reads to the line's end for a backtick (64 KB:
    // 1.8 s, fourfold with each doubling). Held against the same line with no backtick after
    // its run: a fence, opened at the first try.
    const ticks = (size: number) => "`".repeat(size);
    it.each([
      ["a line of backticks, then text and a backtick", `${ticks(64 * 1024)}x\``, `${ticks(64 * 1024)}x`],
      ["a line of backticks, then an escaped backtick", `${ticks(64 * 1024)}\\\``, `${ticks(64 * 1024)}\\x`],
      ["the same in a quote", `> ${ticks(64 * 1024)}x\``, `> ${ticks(64 * 1024)}x`],
      ["the same in a list nested deep", `${fill("- ", 4 * 1024)}${ticks(60 * 1024)}x\``, `${fill("- ", 4 * 1024)}${ticks(60 * 1024)}x`],
    ])("%s, at 64 KB: under 250 ms, or within 10× of the same line opening a fence", (_, text, linear) => {
      const [hostile, benign] = best(() => new Parser(), text, linear);
      expect(hostile, `${Math.round(hostile!)} ms against ${Math.round(benign!)} ms`).toBeLessThan(Math.max(250, 10 * benign!));
    });

    it("commonmark.js's own parser is the slow one: a line of backticks, then text and a backtick, at 16 KB, past 10× of the line opening a fence", () => {
      // The premise, so the cases above can't pass for want of a hostile input: 16 KB took
      // commonmark.js 106 ms, and grows fourfold with each doubling.
      const [hostile, benign] = best(() => new CommonMarkParser(), `${ticks(16 * 1024)}x\``, `${ticks(16 * 1024)}x`);
      expect(hostile, `${Math.round(hostile!)} ms against ${Math.round(benign!)} ms`).toBeGreaterThan(10 * Math.max(benign!, 1));
    });

    // A heading line with a long run of spaces or tabs that no `#`s close. commonmark.js strips a
    // closing sequence with `/[ \t]+#+[ \t]*$/`, unanchored, which reads to the run's end from
    // each space or tab in it (64 KB: 5 s, fourfold with each doubling). Held against the same
    // line as a paragraph, each line `size` long.
    const run = (unit: string, size: number) => fill(unit, size - 4);
    const HEADING_LINES: [string, (size: number) => string, (size: number) => string][] = [
      ["a heading line, then spaces", (n) => `# a${run(" ", n)}b`, (n) => `a a${run(" ", n)}b`],
      ["a heading line, then tabs", (n) => `# a${run("\t", n)}b`, (n) => `a a${run("\t", n)}b`],
      ["a heading line, then spaces and `#x`", (n) => `# a${run(" ", n)}#x`, (n) => `a a${run(" ", n)}#x`],
      ["a heading line, then spaces to its end", (n) => `# a${run(" ", n)}`, (n) => `a a${run(" ", n)}`],
      ["a heading line, then spaces and tabs", (n) => `# a${run(" \t", n)}b`, (n) => `a a${run(" \t", n)}b`],
      ["the same in a quote", (n) => `> # a${run(" ", n)}b`, (n) => `> a a${run(" ", n)}b`],
      ["the same in a list nested deep", (n) => `${fill("- ", n / 16)}# a${run(" ", n - n / 16)}b`, (n) => `${fill("- ", n / 16)}a a${run(" ", n - n / 16)}b`],
    ];
    it.each(HEADING_LINES)("%s, at 64 KB: under 250 ms, or within 10× of the same line as a paragraph", (_, heading, paragraph) => {
      const [hostile, benign] = best(() => new Parser(), heading(64 * 1024), paragraph(64 * 1024));
      expect(hostile, `${Math.round(hostile!)} ms against ${Math.round(benign!)} ms`).toBeLessThan(Math.max(250, 10 * benign!));
    });

    // The premise, so the cases above can't pass for want of a hostile input: at 8 KB each took
    // commonmark.js 90-320 ms, and grows fourfold with each doubling.
    it.each(HEADING_LINES)("commonmark.js's own parser is the slow one: %s, at 8 KB, past 10× of the same line as a paragraph", (_, heading, paragraph) => {
      const [hostile, benign] = best(() => new CommonMarkParser(), heading(8 * 1024), paragraph(8 * 1024));
      expect(hostile, `${Math.round(hostile!)} ms against ${Math.round(benign!)} ms`).toBeGreaterThan(10 * Math.max(benign!, 1));
    });

    it("commonmark.js's own parser is the slow one: `[a](` repeated, at 16 KB, past 10× of `[a]()` repeated", () => {
      // The premise, so the cases above can't pass for want of a hostile input: 16 KB took
      // commonmark.js 314 ms, and grows fourfold with each doubling.
      const [hostile, benign] = best(() => new CommonMarkParser(), fill("[a](", 16 * 1024), fill("[a]()", 16 * 1024));
      expect(hostile, `${Math.round(hostile!)} ms against ${Math.round(benign!)} ms`).toBeGreaterThan(10 * Math.max(benign!, 1));
    });
  });
});
