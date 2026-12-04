import type { Node } from "commonmark";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { parseGfm, textIn } from "../../../src/core/gfm.js";
import { regroupAdmonitions } from "../src/admonitions.js";
import { assignHeadingIds } from "../src/headings.js";
import { renderDocument, renderMarkdown } from "../src/markdown.js";

// Docusaurus's admonitions (`:::tip` … `:::`) as boxes. A box is built only by moving blocks
// commonmark.js already parsed, under fixed tags; whatever can't be proved against the source
// stays text, a whole page at a time where a fence could be read two ways.

const OPTS = {
  pagePath: "knowledge/runbooks/deploy.md",
  pageIds: new Map([["knowledge/runbooks/rollback.md", "rb-rollback"]]),
};
const render = (md: string) => renderMarkdown(md, OPTS);
/** The page with no boxes: what it renders without the admonition pass (headings still get ids). */
const baseline = (md: string) => {
  const doc = parseGfm(md);
  return renderDocument(doc, OPTS, assignHeadingIds(doc));
};

function dom(html: string): HTMLElement {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div;
}

/**
 * The page's blocks, compactly: a box is `style"title"{…}`, a paragraph `p"text"` (a line
 * break shows as ⏎), a container `tag{…}`.
 */
function outline(el: Element): string {
  return [...el.children]
    .map((c) => {
      const tag = c.tagName.toLowerCase();
      if (c.classList.contains("dw-admonition")) {
        const style = [...c.classList].find((k) => k !== "dw-admonition")!.replace("dw-admonition-", "");
        const [heading, content] = [...c.children];
        expect(heading!.className).toBe("dw-admonition-heading");
        if (content) expect(content.className).toBe("dw-admonition-content");
        return `${style}"${heading!.textContent}"{${content ? outline(content) : ""}}`;
      }
      if (tag === "p" || /^h\d$/.test(tag) || tag === "pre" || (tag === "li" && c.children.length === 0)) return `${tag}"${c.textContent!.replace(/\n/g, "⏎")}"`;
      if (c.classList.contains("dw-table-scroll")) return "table";
      return `${tag}{${outline(c)}}`;
    })
    .join(" ");
}
const shape = (md: string) => outline(dom(render(md)));

/** A box exactly as it renders. */
const box = (style: string, title: string, content: string | null) =>
  `<div class="dw-admonition dw-admonition-${style}">\n<div class="dw-admonition-heading"><span class="dw-admonition-icon" aria-hidden="true"></span>${title}</div>\n` +
  (content === null ? "" : `<div class="dw-admonition-content">\n${content}</div>\n`) +
  "</div>\n";

/** A box that renders, put on a page to show the page as a whole isn't left as text. */
const OK = ":::note\nok\n:::";
const OK_SHAPE = 'note"note"{p"ok"}';

describe("admonitions: the nine types", () => {
  it.each([
    ["note", "note"],
    ["tip", "tip"],
    ["info", "info"],
    ["warning", "warning"],
    ["danger", "danger"],
    ["caution", "warning"],
    ["secondary", "note"],
    ["important", "info"],
    ["success", "tip"],
  ])("`:::%s` is a %s box titled with its name", (name, style) => {
    expect(render(`:::${name}\nbody\n:::`)).toBe(box(style, name, "<p>body</p>\n"));
  });

  it("leaves any other name as text: `:::details`", () => {
    const md = ":::details\nbody\n:::";
    expect(render(md)).toBe(baseline(md));
  });
});

describe("admonitions: titles", () => {
  it("takes a label's inline markup as the title: emphasis, code and a link", () => {
    const html = render(":::tip[My *own* `code` and [a link](https://example.com/x)]\nbody\n:::");
    expect(html).toBe(box("tip", 'My <em>own</em> <code>code</code> and <a href="https://example.com/x" target="_blank" rel="noopener noreferrer">a link</a>', "<p>body</p>\n"));
  });

  it("keeps balanced brackets inside a label", () => {
    expect(shape(":::tip[a [b] c]\nbody\n:::")).toBe('tip"a [b] c"{p"body"}');
  });

  it("gives an empty label the default title", () => {
    expect(render(":::warning[]\nbody\n:::")).toBe(box("warning", "warning", "<p>body</p>\n"));
  });

  it("reads the legacy `:::tip Title` form, after any number of spaces", () => {
    expect(shape(":::tip    Several   spaces *in* it\nbody\n:::")).toBe('tip"Several   spaces in it"{p"body"}');
    expect(render(":::info Read *this*\nbody\n:::")).toBe(box("info", "Read <em>this</em>", "<p>body</p>\n"));
  });

  it("titles an alias with its own name, or with the label given", () => {
    expect(render(":::important\nbody\n:::")).toBe(box("info", "important", "<p>body</p>\n"));
    expect(render(":::success[Done]\nbody\n:::")).toBe(box("tip", "Done", "<p>body</p>\n"));
  });
});

describe("admonitions: bodies", () => {
  it.each([
    ["no blank lines", ":::tip\nbody\n:::", 'tip"tip"{p"body"}'],
    ["blank lines", ":::tip\n\nbody\n\n:::", 'tip"tip"{p"body"}'],
    ["several paragraphs", ":::tip\none\n\ntwo\n:::", 'tip"tip"{p"one" p"two"}'],
    ["a list, between blank lines", ":::tip\n\n- a\n- b\n\n:::", 'tip"tip"{ul{li"a" li"b"}}'],
    ["a code fence", ":::tip\n```js\nconst x = 1;\n```\n:::", 'tip"tip"{pre"const x = 1;⏎"}'],
    ["a table", ":::tip\n\n| a | b |\n|---|---|\n| c | d |\n\n:::", 'tip"tip"{table}'],
    ["a heading", ":::tip\n## Inside\ntext\n:::", 'tip"tip"{h2"Inside" p"text"}'],
    ["text before and after", "before\n\n:::tip\nbody\n:::\n\nafter", 'p"before" tip"tip"{p"body"} p"after"'],
    ["text right before and after", "before\n:::tip\nbody\n:::\nafter", 'p"before" tip"tip"{p"body"} p"after"'],
    ["a tight list closed on its last line", ":::tip\n- a\n- b\n:::", 'tip"tip"{ul{li"a" li"b"}}'],
    ["a loose list closed on its last line", ":::tip\n- a\n\n- b\n:::", 'tip"tip"{ul{li{p"a"} li{p"b"}}}'],
    ["a nested list closed on its last line", ":::tip\n- a\n  - b\n:::", 'tip"tip"{ul{li{ul{li"b"}}}}'],
    ["a table closed on its last row", ":::tip\n| a | b |\n|---|---|\n| c | d |\n:::\n\nafter", 'tip"tip"{table} p"after"'],
    ["a table closed on its only row", ":::tip\n| a |\n|---|\n:::", 'tip"tip"{table}'],
    ["emphasis across lines", ":::warning\n**a\nb** c\n:::", 'warning"warning"{p"a⏎b c"}'],
    ["a code span across lines before it", "`a\nb`\n:::tip\nx\n:::\ntext", 'p"a b" tip"tip"{p"x"} p"text"'],
  ])("holds %s", (_what, md, expected) => {
    expect(shape(md)).toBe(expected);
  });

  it("takes a closer that's a table's last row out of the table", () => {
    const html = render(":::tip\n| a | b |\n|---|---|\n| c | d |\n:::");
    expect([...dom(html).querySelectorAll("td")].map((td) => td.textContent)).toEqual(["c", "d"]);
    expect([...dom(render(":::tip\n| a |\n|---|\n:::")).querySelectorAll("tbody")]).toEqual([]);
  });

  it("renders an empty box as its heading alone, as Docusaurus does", () => {
    expect(render(":::tip\n:::")).toBe(box("tip", "tip", null));
    expect(render(":::tip\n\n:::")).toBe(box("tip", "tip", null));
  });

  it("drops the line break before a closer and after an opener", () => {
    expect(render(":::tip  \nbody  \n:::")).toBe(box("tip", "tip", "<p>body</p>\n"));
    expect(render(":::tip[Title]  \nbody\n:::")).toBe(box("tip", "Title", "<p>body</p>\n"));
  });

  it("keeps a backslash that broke the line before a fence, as Docusaurus's paragraph ends there", () => {
    expect(render(":::tip\nbody\\\n:::")).toBe(box("tip", "tip", "<p>body\\</p>\n"));
    expect(shape("text\\\n:::tip\nx\n:::")).toBe('p"text\\" tip"tip"{p"x"}');
    expect(shape(":::tip\n- a\\\n:::")).toBe('tip"tip"{ul{li"a\\"}}');
    // An escaped backslash is no break, and a backslash before two spaces is text before one:
    // it's text either way.
    expect(render(":::tip\nbody\\\\\n:::")).toBe(box("tip", "tip", "<p>body\\</p>\n"));
    expect(render(":::tip\nbody\\  \n:::")).toBe(box("tip", "tip", "<p>body\\</p>\n"));
  });
});

describe("admonitions: nesting and closers", () => {
  it.each([
    // A closer closes the outermost open box whose fence is no longer than its own.
    ["a longer closer closes the outer box and the one inside it", "::::tip\n:::warning\nw\n::::\nafter", 'tip"tip"{warning"warning"{p"w"}} p"after"'],
    ["a shorter closer closes the inner box", "::::tip\n:::warning\nw\n:::\nt\n::::", 'tip"tip"{warning"warning"{p"w"} p"t"}'],
    ["same-length fences: the first closer closes both", ":::tip\n:::warning\nw\n:::\nt\n:::", 'tip"tip"{warning"warning"{p"w"}} p"t⏎:::"'],
    ["an unclosed box runs to the end", ":::tip\nbody\n\n# Heading\n\nmore", 'tip"tip"{p"body" h1"Heading" p"more"}'],
    ["an opener in the middle of a paragraph", "one\ntwo\n:::tip\nbody\n:::", 'p"one⏎two" tip"tip"{p"body"}'],
    ["an indented closer", ":::tip\nbody\n      :::", 'tip"tip"{p"body"}'],
    ["a closer indented with a tab", ":::tip\nbody\n\t:::", 'tip"tip"{p"body"}'],
    ["a closer with spaces after it", ":::tip\nbody\n:::   ", 'tip"tip"{p"body"}'],
    ["a stray closer stays text in its paragraph", "text\n:::\nmore", 'p"text⏎:::⏎more"'],
    ["a stray closer after a box", ":::tip\nx\n:::\n:::", 'tip"tip"{p"x"} p":::"'],
    ["a lone `:::` before any opener", ":::\n\n:::tip\nx\n:::", 'p":::" tip"tip"{p"x"}'],
    ["boxes side by side", ":::tip\na\n:::\n:::note\nb\n:::", 'tip"tip"{p"a"} note"note"{p"b"}'],
    ["sixteen deep", `${":::tip\n".repeat(16)}x`, `${'tip"tip"{'.repeat(16)}p"x"${"}".repeat(16)}`],
  ])("%s", (_what, md, expected) => {
    expect(shape(md)).toBe(expected);
  });

  it("leaves a fence in a code example as code, with no box open, while the page's boxes render", () => {
    const md = "```md\n:::tip\nexample\n:::\n```\n\n:::note\nreal\n:::";
    expect(shape(md)).toBe('pre":::tip⏎example⏎:::⏎" note"note"{p"real"}');
  });

  it("leaves `\\:::tip` and `&#58;::tip` as text, while the page's boxes render", () => {
    expect(shape(`\\:::tip\nx\n:::\n\n${OK}`)).toBe(`p":::tip⏎x⏎:::" ${OK_SHAPE}`);
    expect(shape(`&#58;::tip\nx\n:::\n\n${OK}`)).toBe(`p":::tip⏎x⏎:::" ${OK_SHAPE}`);
  });
});

describe("admonitions: a page whose fences can't all be proved shows none", () => {
  it.each([
    ["an escaped bracket ends no label", ":::tip[foo\\]\nx\n:::"],
    ["two labels", ":::tip[a] [b]\nx\n:::"],
    ["a backslash after the name", ":::tip \\\nx\n:::"],
    ["a backslash break after the name", ":::tip\\\nx\n:::"],
    ["a no-break space after the name", ":::tip\u00a0Title\nx\n:::"],
    ["attributes", ":::tip{#id}\nx\n:::"],
    ["an unknown name", ":::details\nx\n:::"],
    ["a name run on", ":::tipx\nx\n:::"],
    ["a space before the name", "::: tip\nx\n:::"],
    ["a code span across a fence line", ":::tip\nuse `a\n:::\nb` here"],
    ["emphasis across a fence line", ":::tip\n*a\n:::\nb*"],
    ["a table row closer with a row after it", ":::tip\n| a |\n|---|\n:::\ntext"],
    ["a table's last row that starts with colons", ":::tip\n| a | b |\n|---|---|\n::: | x"],
    ["a closer inside code within a box", ":::tip\n```\n:::\n```\n:::"],
    ["an opener inside code within a box", ":::tip\n```\n:::note\n```\n:::"],
    ["a setext heading over an opener (Codex's)", ":::note\n---\n::::tip\nx\n::::"],
    ["a setext heading over an unknown name", ":::details\n---\n::::tip\nx\n::::"],
    ["a quoted closer in a list (Codex's)", ":::tip\n- x\n  >:::\n"],
    ["a box in a quote", "> :::tip\n> x\n> :::"],
    ["a lazy closer in a quote", ":::tip\n> x\n:::"],
    ["a box in a list item", "- :::tip\n  x\n  :::"],
    ["an indented closer in a list item", ":::tip\n- x\n  :::"],
    ["a lazy closer after a quote in a list", ":::tip\n- > x\n:::"],
    // The merge gate's: core reads the lazy closer after a table again, as a paragraph of its
    // own, so the closer is that paragraph's only line, with no line break before it.
    ["a lazy closer after a table in a list item", ":::tip\n- | a |\n  |---|\n:::"],
    ["a list that runs past its closer", ":::tip\n- a\n:::\n- b"],
    ["fences in an HTML block", "<div>\n:::tip\nx\n:::\n</div>"],
    ["an opener in indented code", "    :::tip\n    x"],
    ["an opener on indented code's second line", "    x\n    :::tip"],
    ["a closer in indented code after a blank line", ":::tip\nx\n\n    :::"],
    ["an mdx-code-block fence", "```mdx-code-block\n:::tip\nx\n:::\n```"],
    ["an indented mdx-code-block fence", "  ````mdx-code-block\nx\n  ````"],
    ["seventeen deep", `${":::tip\n".repeat(17)}x`],
    // Codex's: a table's tail parsed again once had positions from line 1, and its entity
    // opener (text to Docusaurus) matched the real box's lines.
    ["a table's tail that once claimed another box's lines", "x\n:::tip Title\nbody\n:::\n\n|h|\n|-|\n2. \n:::tip&#32;Title\nbody\n:::"],
  ])("%s", (_what, md) => {
    for (const page of [md, `${OK}\n\n${md}`, `${md}\n\n${OK}`]) {
      const html = render(page);
      expect(html, page).toBe(baseline(page));
      expect(html).not.toContain("dw-admonition");
    }
  });
});

describe("admonitions: a page whose positions can't be trusted shows none", () => {
  // As after a commonmark.js upgrade that drops what core's tables write their lines through.
  type Positioned = Node & { _sourcepos: unknown };
  it.each<[string, (doc: Node) => void]>([
    ["a top-level block with no position", (doc) => void ((doc.lastChild as Positioned)._sourcepos = null)],
    // Each paragraph then claims the other's lines, whose fences read the same: the first box,
    // whose `2. x` is a list to Docusaurus, would be judged by the second's `y`.
    ["positions out of order", (doc) => {
      const [a, b] = [doc.firstChild as Positioned, doc.lastChild as Positioned];
      [a._sourcepos, b._sourcepos] = [b._sourcepos, a._sourcepos];
    }],
  ])("%s", (_what, tamper) => {
    const md = ":::tip\n2. x\n:::\n\n:::tip\ny\n:::";
    const doc = parseGfm(md);
    tamper(doc);
    regroupAdmonitions(doc, md);
    expect(renderDocument(doc, OPTS)).toBe(baseline(md));
  });
});

describe("admonitions: a box that can't be proved stays text, and so does any box around it", () => {
  it.each([
    ["a label that is a defined link", ":::tip[label]\nbody\n:::\n\n[label]: https://example.com/x"],
    ["a title that runs into the next line", ":::tip *b\nc*\n:::"],
    ["the restricted-page placeholder as the label", ":::tip[restricted page]\nbody\n:::"],
    ["the placeholder in a legacy title", ":::tip Read [restricted page]\nbody\n:::"],
    ["a brace in a label", ":::tip[a {x}]\nbody\n:::"],
    ["a brace in a legacy title", ":::tip Title {x}\nbody\n:::"],
    ["an ordered list from 2 after the opener", ":::tip\n2. item\n:::"],
    ["a definition after the opener", ":::tip\n[d]: https://example.com/d\n:::"],
    ["a definition on two lines after the opener", ":::tip\n[d]:\nhttps://example.com/d\n:::"],
    ["a tag alone after the opener", ":::tip\n<span>\n:::"],
    ["an empty list item after the opener", ":::tip\n*\n:::"],
    ["a line indented as code after the opener", ":::tip\n    code\n:::"],
    ["an ordered list from 2 after the closer", ":::tip\nx\n:::\n2. item"],
    ["a failed inner box (the reviewer's)", "::::tip\n:::note\n2. item\n:::\n::::"],
    ["an ordered list from 2 after a closer that closes two boxes", "::::tip\n:::note\nx\n::::\n2. y"],
    // The reviewer's: the closer the two share would close the note and leave the tip's gone.
    ["a failed box whose closer it shares with a box inside it", "::::tip[label]\n:::note\nn\n::::\n\n[label]: https://example.com/x"],
  ])("%s", (_what, md) => {
    expect(shape(`${md}\n\n${OK}`)).toBe(`${outline(dom(baseline(md)))} ${OK_SHAPE}`);
  });

  it("keeps the placeholder's brackets", () => {
    expect(render(":::tip[restricted page]\nbody\n:::")).toContain("[restricted page]");
  });

  it("keeps a box inside one that fails", () => {
    expect(shape("::::tip\n:::note\nn\n:::\n::::\n2. x")).toBe('p"::::tip" note"note"{p"n"} p"::::⏎2. x"');
  });
});

describe("admonitions: hostile text", () => {
  /** Every element and attribute a page with boxes may render. */
  const ELEMENTS = new Set(["div", "span", "p", "a", "em", "strong", "code", "pre", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "hr", "br", "table", "thead", "tbody", "tr", "th", "td"]);
  const ATTRIBUTES: Record<string, RegExp> = {
    class: /^(?:dw-admonition(?:-(?:note|tip|info|warning|danger|heading|icon|content))?(?: dw-admonition-(?:note|tip|info|warning|danger))?|dw-table-scroll|dw-align-(?:left|center|right)|language-\S*)$/,
    "aria-hidden": /^true$/,
    href: /^(?:\/p\/|#|https?:\/\/|mailto:)/i,
    target: /^_blank$/,
    rel: /^noopener noreferrer$/,
    start: /^\d+$/,
  };
  function assertAllowed(html: string) {
    for (const el of dom(html).querySelectorAll("*")) {
      const tag = el.tagName.toLowerCase();
      expect(ELEMENTS.has(tag), `${tag} in ${html}`).toBe(true);
      for (const attr of el.getAttributeNames()) {
        expect(ATTRIBUTES[attr]?.test(el.getAttribute(attr)!), `${tag} ${attr}="${el.getAttribute(attr)}" in ${html}`).toBe(true);
        if (attr === "href" || attr === "target" || attr === "rel") expect(tag).toBe("a");
        if (attr === "aria-hidden") expect(el.className).toBe("dw-admonition-icon");
      }
    }
  }
  it.each([
    ["raw HTML in a title and a box", ":::tip[<b onclick=\"x\">t</b> <img src=x onerror=alert(1)>]\n<script>alert(1)</script>\n<iframe src=\"https://evil.example\"></iframe>\n\n:::"],
    ["a javascript link as the title", ":::tip[[click](javascript:alert(1))]\nbody\n:::"],
    ["a javascript link in a legacy title", ":::tip See [click](javascript:alert(1))\nbody\n:::"],
    ["an image as the title", ":::tip[![a](https://evil.example/p.png)]\nbody\n:::"],
    ["a class in a code fence's info", ':::tip\n```js" onmouseover="x\ncode\n```\n:::'],
    ["quotes and angles in the title", ':::tip[" onmouseover="x <x> &lt;y&gt;]\nbody\n:::'],
  ])("renders only fixed tags around escaped text: %s", (_what, md) => {
    const html = render(md);
    expect(html).toContain("dw-admonition-content");
    assertAllowed(html);
  });

  it("turns a javascript link in a title into its text", () => {
    expect(shape(":::tip[[click](javascript:alert(1))]\nbody\n:::")).toBe('tip"click"{p"body"}');
  });

  it("leaves a restricted page's placeholder in a box as text", () => {
    const html = render(":::tip\nsee [restricted page](secret.md) and [restricted page]\n:::");
    expect(html).toBe(box("tip", "tip", "<p>see [restricted page] and [restricted page]</p>\n"));
  });

  it("applies the link rules inside a box: an app route, a plain external link, text for the rest", () => {
    const html = render(":::tip[See [rollback](rollback.md)]\n[out](https://example.com/o), [gone](nowhere.md), ![d](https://example.com/d.png)\n:::");
    const links = [...dom(html).querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.textContent]);
    expect(links).toEqual([
      ["/p/rb-rollback", "rollback"],
      ["https://example.com/o", "out"],
      ["https://example.com/d.png", "image: d"],
    ]);
    expect(dom(html).textContent).toContain("gone");
  });
});

describe("admonitions: input size", () => {
  const N = 1024 * 1024;
  const fill = (unit: string) => unit.repeat(Math.ceil(N / unit.length)).slice(0, N);
  /**
   * The best of up to three renders of each page, taken in turns (hostile, benign, hostile, …),
   * so a stretch of load falls on both; the rounds stop once both have had one under 50 ms.
   */
  const best = (hostile: string, benign: string): [number, number] => {
    const ms: [number, number] = [Infinity, Infinity];
    for (let i = 0; i < 3 && Math.max(...ms) >= 50; i++) {
      for (const k of [0, 1] as const) {
        const t0 = performance.now();
        render(k === 0 ? hostile : benign);
        ms[k] = Math.min(ms[k], performance.now() - t0);
      }
    }
    return ms;
  };
  // A check for superlinear time: a pass over the page per fence takes minutes here. Held
  // against the same page with its colons made letters, measured in the same test: the same
  // lines and paragraphs, with no fence. Prose won't do: commonmark.js alone takes ten times as
  // long over a page of short lines as over prose of the same size.
  it.each([
    ["opener lines", fill(":::tip\n")],
    ["openers sixteen deep, then closers", `${":::tip\n".repeat(16)}${fill(":::\n")}`],
    ["boxes in one paragraph", fill(":::tip\nx\n:::\n")],
    ["boxes between blank lines", fill(":::tip\n\nx\n\n:::\n\n")],
    ["legacy titles", fill(":::tip a b c d e f g\n")],
    ["labels of brackets", fill(":::tip[[[[[[[[[[]]]]]]]]]]\nx\n:::\n")],
  ])("%s, at 1 MB: within 10× of the page without fences", { timeout: 120_000 }, (what, md) => {
    const [hostile, benign] = best(md, md.replace(/:/g, "a"));
    expect(hostile, `${what}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
  });

  // The merge gate's: a regex's `.` stops at U+2028 and U+2029 where its `$` can't, so the
  // legacy title's ` +` and `.*` tried every split of the spaces (quadratic: 3 s at 64 KB).
  it.each([
    ["a legacy opener's spaces, then a line separator", `:::tip${" ".repeat(64 * 1024)}\u2028`],
    ["a legacy opener's spaces, then a paragraph separator", `:::tip${" ".repeat(64 * 1024)}\u2029`],
  ])("%s, at 64 KB: under 250 ms, or within 10× of the page without fences", { timeout: 120_000 }, (what, md) => {
    const [hostile, benign] = best(md, md.replace(/:/g, "a"));
    expect(hostile, `${what}: ${Math.round(hostile)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(250, 10 * benign));
  });
});

// ---------------------------------------------------------------------------------------------
// The property: on random pages, a box only moves what the page already showed.

const NAMES = ["note", "tip", "info", "warning", "danger", "caution", "secondary", "important", "success"];
const TYPE_NAMES = new Set(NAMES);

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random page of fences, prose, links, images, the placeholder and other blocks. */
function randomPage(rand: () => number): string {
  let n = 0;
  const word = () => `w${n++}`;
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
  const inline = () =>
    pick([
      () => word(),
      () => `${word()} ${word()}`,
      () => `[${word()}](https://example.com/${word()})`,
      () => `![${word()}](https://example.com/${word()}.png)`,
      () => `[${word()}](rollback.md)`,
      () => `[${word()}](missing.md)`,
      () => "[restricted page]",
      () => `**${word()}**`,
      () => `\`${word()}\``,
      () => `<b>${word()}</b>`,
      () => `[${word()}][ref]`,
    ])();
  const text = () => Array.from({ length: 1 + Math.floor(rand() * 3) }, inline).join(" ");
  const title = () => pick(["", "", `[${text()}]`, `[]`, ` ${text()}`, `[*${word()}* ${word()}]`, `[${word()} [${word()}]]`]);
  const fence = () => ":".repeat(3 + Math.floor(rand() * 2));
  const lines: string[] = [];
  const count = 2 + Math.floor(rand() * 14);
  for (let i = 0; i < count; i++) {
    const r = rand();
    if (r < 0.22) lines.push(`${fence()}${pick(NAMES)}${title()}`);
    else if (r < 0.42) lines.push(`${pick(["", "", "  ", "\t"])}${fence()}`);
    else if (r < 0.62) lines.push(text());
    else if (r < 0.72) lines.push("");
    else if (r < 0.76) lines.push(`- ${text()}`);
    else if (r < 0.78) lines.push(`> ${text()}`);
    else if (r < 0.8) lines.push(`## ${text()}`);
    else if (r < 0.83) lines.push("```", pick([text(), ":::tip", ":::"]), "```");
    else if (r < 0.85) lines.push("", `| ${word()} | ${word()} |`, "|---|---|", `| ${inline()} | ${word()} |`, "");
    else if (r < 0.87) lines.push(`[ref]: https://example.com/${word()}`);
    else if (r < 0.9) lines.push(pick(["2. item", "*", "<span>", "    indented", ":::details", ":::tip{#x}", "---"]));
    else lines.push(`${fence()}${pick(NAMES)}`, text(), fence());
  }
  return lines.join("\n");
}

// The property parses 10,000 pages' HTML, in a window of its own that it replaces every 100
// pages: happy-dom keeps what a document has parsed until its window's close has finished
// (an await), and the test environment's one document ran out of CI's 2 GB heap.
let propertyWindow = new Window();
async function freshWindow(): Promise<void> {
  await propertyWindow.happyDOM.close();
  propertyWindow = new Window();
}
function parse(html: string): Element {
  const div = propertyWindow.document.createElement("div");
  div.innerHTML = html;
  return div as unknown as Element;
}

const OPENER_LINE = new RegExp(`^\\s*:{3,}(?:${NAMES.join("|")})(.*)$`);
/** The page's words, with fences and labels' brackets taken out and default titles left out (from `root`). */
function wordsOf(root: Element): string[] {
  for (const h of root.querySelectorAll(".dw-admonition-heading")) if (TYPE_NAMES.has(h.textContent ?? "")) h.remove();
  const out: string[] = [];
  for (const line of (root.textContent ?? "").split("\n")) {
    if (/^\s*:{3,}\s*$/.test(line)) continue;
    const m = OPENER_LINE.exec(line);
    let s = m ? m[1]! : line;
    if (m) s = s.startsWith("[") && s.trimEnd().endsWith("]") ? s.trimEnd().slice(1, -1) : s.trim();
    out.push(...s.split(/\s+/).filter(Boolean));
  }
  return out;
}
const imagesOf = (doc: Node) => {
  const out: string[] = [];
  const walker = doc.walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering && e.node.type === "image") out.push(`${e.node.destination} ${textIn(e.node)}`);
  return out;
};
const anchorsOf = (root: Element) => [...root.querySelectorAll("a")].map((a) => `${a.getAttribute("href")} ${a.textContent}`);
const placeholdersOf = (root: Element) => (root.textContent ?? "").split("[restricted page]").length - 1;
const ELEMENT_ALLOWLIST = /^(?:div|span|p|a|em|strong|code|pre|ul|ol|li|h[1-6]|blockquote|hr|br|table|thead|tbody|tr|th|td)$/;
const ATTRIBUTE_ALLOWLIST = /^(?:class|aria-hidden|href|target|rel|start)$/;

/** What a box changed that it mustn't have, or null. `mutate` breaks the regrouped tree. */
function differences(md: string, mutate?: (doc: Node) => void): string | null {
  const plain = parseGfm(md);
  const boxed = parseGfm(md);
  regroupAdmonitions(boxed, md);
  mutate?.(boxed);
  if (JSON.stringify(imagesOf(plain)) !== JSON.stringify(imagesOf(boxed))) return "images";
  // Each side parsed once; wordsOf takes default titles out of the tree, so it reads last.
  const before = parse(renderDocument(plain, OPTS));
  const after = parse(renderDocument(boxed, OPTS));
  let disallowed: string | null = null;
  for (const el of after.querySelectorAll("*")) {
    if (!ELEMENT_ALLOWLIST.test(el.tagName.toLowerCase())) disallowed ??= `element ${el.tagName}`;
    for (const attr of el.getAttributeNames()) if (!ATTRIBUTE_ALLOWLIST.test(attr)) disallowed ??= `attribute ${attr}`;
  }
  if (JSON.stringify(anchorsOf(before)) !== JSON.stringify(anchorsOf(after))) return "links";
  if (placeholdersOf(before) !== placeholdersOf(after)) return "placeholders";
  if (JSON.stringify(wordsOf(before)) !== JSON.stringify(wordsOf(after))) return "text";
  return disallowed;
}

/** The blocks inside boxes, in order, for the mutants. */
function boxContents(doc: Node): Node[] {
  const out: Node[] = [];
  const walker = doc.walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering && e.node.type === "custom_block" && e.node.onEnter === '<div class="dw-admonition-content">') for (let c = e.node.firstChild; c; c = c.next) out.push(c);
  return out;
}
function firstOf(doc: Node, type: string): Node | null {
  const walker = doc.walker();
  for (let e = walker.next(); e; e = walker.next()) if (e.entering && e.node.type === type) return e.node;
  return null;
}

describe("admonitions: the property", () => {
  it("moves only what the page showed, on 5,000 random pages", { timeout: 120_000 }, async () => {
    const rand = mulberry32(1);
    let boxed = 0;
    for (let i = 0; i < 5000; i++) {
      if (i % 100 === 0) await freshWindow();
      const md = randomPage(rand);
      expect(differences(md), md).toBeNull();
      if (render(md).includes("dw-admonition-heading")) boxed++;
    }
    expect(boxed, "pages with a box").toBeGreaterThan(5000 / 3);
  });

  // Each mutant breaks the regrouped tree as a faulty regroup would; the property must see it.
  const WITNESS = ":::tip[A *b*]\nfirst [one](https://example.com/1) ![pic](https://example.com/p.png)\n\nsecond [restricted page]\n\nthird\n:::";
  it.each<[string, (doc: Node) => void, string]>([
    ["drops a block", (doc) => boxContents(doc)[2]!.unlink(), "text"],
    ["swaps two blocks", (doc) => {
      const [a, b] = boxContents(doc);
      b!.insertAfter(a!);
    }, "text"],
    ["changes a destination", (doc) => {
      firstOf(doc, "link")!.destination = "https://example.com/other";
    }, "links"],
    ["drops an image", (doc) => firstOf(doc, "image")!.unlink(), "images"],
    ["strips the placeholder's brackets", (doc) => {
      // An unlinked `[restricted page]` is three text nodes: the brackets and the words.
      const walker = doc.walker();
      let close: Node | null = null;
      for (let e = walker.next(); e && !close; e = walker.next()) if (e.entering && e.node.literal === "restricted page" && e.node.next?.literal === "]") close = e.node.next;
      close!.unlink();
    }, "placeholders"],
  ])("fails a regroup that %s", (_what, mutate, expected) => {
    expect(render(WITNESS)).toContain("dw-admonition-content");
    expect(differences(WITNESS)).toBeNull();
    expect(differences(WITNESS, mutate)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------------------------
// Core's positions: a table is rebuilt from the paragraph that held it, and the lines after it
// parsed again. Every block keeps its own source lines, which is what proves a fence's place.

/** Each block's type and lines, in order, a table counted as one block. */
function linesOf(doc: Node): string[] {
  const out: string[] = [];
  const walker = doc.walker();
  for (let e = walker.next(); e; e = walker.next()) {
    if (!e.entering || /^(?:document|text|softbreak|linebreak|code|emph|strong|link|image|html_inline|custom_inline)$/.test(e.node.type)) continue;
    const table = e.node.type === "custom_block" && e.node.onEnter?.startsWith('<div class="dw-table-scroll">');
    if (e.node.type === "custom_block" && !table) continue;
    const pos = e.node.sourcepos;
    out.push(`${table ? "table" : e.node.type} ${pos ? `${pos[0][0]}-${pos[1][0]}` : "?"}`);
    if (table) walker.resumeAt(e.node, false);
  }
  return out;
}

describe("gfm: blocks rebuilt around a table keep their source lines", () => {
  it.each([
    ["the lines after a table, at the top", "p1\n\n| a |\n|---|\n| b |\n2. tail\n\nend", ["paragraph 1-1", "table 3-5", "list 6-6", "item 6-6", "paragraph 6-6", "paragraph 8-8"]],
    ["the lines after a table, in a quote", "> | a |\n> |---|\n> | b |\n>     code\n> more", ["block_quote 1-5", "table 1-3", "code_block 4-4", "paragraph 5-5"]],
    ["a list after a table, in a list (one end shared by three blocks)", "- | a |\n  |---|\n  | b |\n  2. x\n  3. y", ["list 1-5", "item 1-5", "table 1-3", "list 4-5", "item 4-4", "paragraph 4-4", "item 5-5", "paragraph 5-5"]],
    ["after a definition, with a rule as the underline", "[d]: /x\n| a |\n|---|\n| b |\n2. y\n---", ["table 2-4", "list 5-5", "item 5-5", "paragraph 5-5", "thematic_break 6-6"]],
    ["after a definition, with the underline a paragraph", "[d]: /x\n| a |\n|---|\n| b |\n2. y\n===", ["table 2-4", "list 5-5", "item 5-5", "paragraph 5-5", "paragraph 6-6"]],
    ["a paragraph before the table", "intro\nmore\n| a |\n|---|\n| b |", ["paragraph 1-2", "table 3-5"]],
    ["a table in a tail's tail", "| a |\n|---|\n    code\nx\n| b |\n|---|\n2. y", ["table 1-2", "code_block 3-3", "paragraph 4-4", "table 5-6", "list 7-7", "item 7-7", "paragraph 7-7"]],
  ])("%s", (_what, md, expected) => {
    expect(linesOf(parseGfm(md))).toEqual(expected);
  });
});
