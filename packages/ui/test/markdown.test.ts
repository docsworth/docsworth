import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { plainText } from "../../../src/core/search.js";
import { Node } from "commonmark";
import { parseGfm } from "../../../src/core/gfm.js";
import { regroupAdmonitions } from "../src/admonitions.js";
import { explicitId, fragmentOf, hashFor, isHeadingId } from "../src/headings.js";
import { renderDocument, renderMarkdown, resolveRelative } from "../src/markdown.js";

const PAGE = "knowledge/runbooks/deploy-production.md";
const IDS = new Map([
  ["knowledge/decisions/ADR-0002-argo-rollouts.md", "adr-0002"],
  ["knowledge/runbooks/rollback-deploy.md", "rb-rollback-deploy"],
]);
const render = (md: string) => renderMarkdown(md, { pagePath: PAGE, pageIds: IDS });
/** As the web app's page view renders: each h2–h6 with an id gets a hash link. */
const renderWeb = (md: string) => renderMarkdown(md, { pagePath: PAGE, pageIds: IDS, hashLinks: true });

/** The output as a browser parses it. */
function dom(html: string): HTMLElement {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div;
}

/** Everything that could run, fetch or navigate unexpectedly: none of it may survive. */
const TASKS = ["Incomplete", "Completed"].map((is) => `<input class="dw-task" type="checkbox" disabled=""${is === "Completed" ? ' checked=""' : ""} aria-label="${is} task">`);

function assertInert(html: string) {
  const root = dom(html);
  expect(root.querySelectorAll("script, img, iframe, object, embed, style, link, svg, video, audio, source, form, base, meta").length, html).toBe(0);
  for (const el of root.querySelectorAll("*")) for (const attr of el.getAttributeNames()) expect(attr, `${el.tagName} ${attr}`).not.toMatch(/^on|^style$|^src$|^srcset$/i);
  for (const a of root.querySelectorAll("a")) {
    const href = a.getAttribute("href") ?? "";
    expect(href, a.outerHTML).toMatch(/^(?:\/p\/|#|https?:\/\/|mailto:)/i);
    // A fragment the app writes is `#` alone, or one hashFor wrote: never the token's `#t=`.
    const hash = /^(?:#|\/p\/)/i.test(href) ? href.indexOf("#") : -1;
    if (hash >= 0) expect(href.slice(hash), a.outerHTML).not.toMatch(/^#t=/i);
    if (hash >= 0 && href.length > hash + 1) expect(hashFor(fragmentOf(href.slice(hash + 1)) ?? ""), a.outerHTML).toBe(href.slice(hash));
  }
  // A control is a task's checkbox and nothing else, and a collapsible section carries no
  // attribute a page wrote.
  for (const el of root.querySelectorAll("input, button, select, textarea, option, label")) expect(TASKS, el.outerHTML).toContain(el.outerHTML);
  for (const el of root.querySelectorAll("details, summary, del")) expect(["", ' class="dw-fold"', ' class="dw-fold" open=""'].map((a) => `<${el.localName}${a}>`), el.outerHTML).toContain((el.cloneNode(false) as Element).outerHTML.replace(/<\/\w+>$/, ""));
  // Page text reaches an id only on a heading, prefixed, in the alphabet; and a hash link is
  // exactly its constants and a link to its own heading.
  for (const el of root.querySelectorAll("[id]")) {
    expect(el.tagName, el.outerHTML).toMatch(/^H[2-6]$/);
    expect(el.id.startsWith("dw-h-") && isHeadingId(el.id.slice(5)), el.outerHTML).toBe(true);
  }
  for (const a of root.querySelectorAll("a.dw-hash-link")) {
    const heading = a.parentElement!;
    expect(a.getAttributeNames().sort(), a.outerHTML).toEqual(["aria-label", "class", "href", "title"]);
    expect([a.getAttribute("class"), a.getAttribute("aria-label"), a.getAttribute("title"), a.textContent]).toEqual(["dw-hash-link", "Link to this section", "Link to this section", ""]);
    expect(heading.id.startsWith("dw-h-") && a.getAttribute("href") === hashFor(heading.id.slice(5)), a.outerHTML).toBe(true);
    expect(heading.lastElementChild).toBe(a);
  }
}

describe("safe markdown (R12)", () => {
  it.each([
    ["raw script", "<script>alert(1)</script>\n\nok"],
    ["raw img with onerror", '<img src="x" onerror="alert(1)">'],
    ["inline raw html", 'text <span onclick="alert(1)">x</span> and <iframe src="https://evil.example"></iframe>'],
    ["javascript link", "[click](javascript:alert(1))"],
    ["upper-case scheme with spaces", "[click](  JAVASCRIPT:alert(1))"],
    ["vbscript and file", "[a](vbscript:msgbox) [b](file:///etc/passwd)"],
    ["data link", "[a](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)"],
    ["protocol-relative", "[a](//evil.example/x)"],
    ["external image", "![tracking pixel](https://evil.example/p.png)"],
    ["data image", "![a](data:image/png;base64,AAAA)"],
    ["image inside a link", "[![a](https://evil.example/p.png)](https://example.com)"],
    ["html block", '<div>\n<a href="javascript:alert(1)">x</a>\n</div>'],
    ["reference link to javascript", "[x][r]\n\n[r]: javascript:alert(1)"],
    ["a control in raw html", '- [ ] <input type="text" autofocus onfocus="alert(1)"> <button formaction="javascript:alert(1)">x</button>\n- [x] done'],
    ["a section's handler", '<details open ontoggle="alert(1)">\n<summary onclick="alert(1)">x</summary>\n\ny\n\n</details>'],
    ["raw html beside a section's tags", "<details>\n<summary>x</summary><img src=x onerror=alert(1)>\n\ny\n\n</details>"],
    ["markup in a section's text", "<details>\n<summary>&lt;img src=x onerror=alert(1)&gt; \"</summary>\n&lt;script&gt;alert(1)&lt;/script&gt;\n</details>"],
    ["a script address written out", "javascript://example.com/%0aalert(1) https://x\"onmouseover=\"alert(1) ~~javascript:alert(1)~~"],
    ["markup in an alert", '> [!NOTE]\n> <img src=x onerror=alert(1)> [a](javascript:alert(1))'],
  ])("leaves nothing that runs or fetches: %s", (_name, md) => {
    assertInert(render(md));
  });

  it.each([
    ["raw html, a script link and an image", "| <b onclick=\"x\">a</b> | b |\n|---|---|\n| [c](javascript:alert(1)) | ![p](https://evil.example/p.png) <script>x</script> |"],
    ["text that is markup", '| a |\n|---|\n| &lt;img src=x onerror=alert(1)&gt; " onmouseover="x |'],
  ])("builds a table from hostile cells, and leaves nothing in it that runs or fetches: %s", (_name, md) => {
    const html = render(md);
    expect(dom(html).querySelector("table td"), html).not.toBeNull();
    assertInert(html);
  });

  it("turns an image into a link labelled with its alt text, so it is never fetched", () => {
    const a = dom(render("![the diagram](https://example.com/d.png)")).querySelector("a");
    expect(a?.textContent).toBe("image: the diagram");
    expect(a?.getAttribute("href")).toBe("https://example.com/d.png");
    expect(a?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("drops a data image's link and keeps its label", () => {
    const root = dom(render("![a](data:image/png;base64,AAAA)"));
    expect(root.querySelector("a")).toBeNull();
    expect(root.textContent).toContain("image: a");
  });

  it("routes a relative link to a visible page inside the app", () => {
    const a = dom(render("See [the ADR](../decisions/ADR-0002-argo-rollouts.md#context).")).querySelector("a");
    expect(a?.getAttribute("href")).toBe("/p/adr-0002#context");
    expect(a?.getAttribute("target")).toBeNull();
  });

  // A fragment the app would take for a token (`#t=` and 43 characters) reloaded the tab with
  // the page's token, so a click logged the reader out. An in-page link now stays a link only
  // when its fragment could name a heading: github-slugger's letters, marks, numbers, `_`, `-`.
  it.each([
    ["#t=", `[sign in](#t=${"A".repeat(43)})`, "sign in"],
    ["a second #", "[x](#a#b)", "x"],
    ["a % that isn't an escape", "[x](#a%ZZ)", "x"],
    ["an escape that isn't UTF-8", "[x](#%C3)", "x"],
    ["punctuation", "[x](#a.b)", "x"],
    ["an image's link", `![x](#t=${"A".repeat(43)})`, "image: x"],
  ])("keeps only the text of an in-page link whose fragment no heading could have: %s", (_what, md, text) => {
    const root = dom(render(md));
    expect(root.querySelector("a"), root.innerHTML).toBeNull();
    expect(root.textContent?.trim()).toBe(text);
  });

  it.each([
    ["[x](#setup)", "#setup"],
    ["[x](#größe)", "#gr%C3%B6%C3%9Fe"],
    ["[x](#gr%C3%B6%C3%9Fe)", "#gr%C3%B6%C3%9Fe"],
    ["[x](#)", "#"],
    ["[x](#top)", "#top"],
  ])("keeps an in-page link whose fragment could name a heading: %s", (md, href) => {
    expect(dom(render(md)).querySelector("a")?.getAttribute("href")).toBe(href);
  });

  it("keeps only the text of a relative link to anything else", () => {
    const root = dom(render("[gone](./missing.md) and [up](../../../../outside.md)"));
    expect(root.querySelector("a")).toBeNull();
    expect(root.textContent?.trim()).toBe("gone and up");
  });

  it("opens external links in a new tab without a referrer", () => {
    const a = dom(render("[docs](https://example.com/a?b=1&c=2)")).querySelector("a");
    expect(a?.getAttribute("href")).toBe("https://example.com/a?b=1&c=2");
    expect(a?.getAttribute("target")).toBe("_blank");
    expect(a?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  /** The links whose text isn't their own address, as a bare URL's is. */
  const linksNotToThemselves = (root: HTMLElement) => [...root.querySelectorAll("a")].filter((a) => a.textContent !== a.getAttribute("href")).map((a) => a.outerHTML);

  it("never makes the placeholder a link, whatever target the page defines for it", () => {
    // As redaction leaves it: a page's own definition, or a target or label written after it.
    for (const md of [
      "See [restricted page] now.\n\n[restricted page]: https://evil.example/phish",
      "[Restricted  Page]: https://evil.example\n\n| a |\n|-|\n| [restricted page] |",
      "On-call: see [restricted page](https://evil.example/phish) first.",
      "On-call: see [restricted page][x] first.\n\n[x]: https://evil.example/phish",
      "On-call: see ![restricted page](https://evil.example/p.png) first.",
      // A link around it: `[![HSM](hsm.md)](https://…)`, redacted.
      "On-call: see [[restricted page]](https://evil.example/phish) first.",
      "On-call: see [the [restricted page] notes](https://evil.example/phish) first.",
      // An image inside a link: once the image is the placeholder, the link holds it.
      "On-call: see [notes ![restricted page](x.png)](https://evil.example/phish) first.",
    ]) {
      // No link or image anywhere, but a URL a page writes out. (A definition a page writes for the
      // placeholder isn't one, so it shows as the text it is, its URL a link to itself.)
      const root = dom(render(md));
      expect(root.querySelector("img"), md).toBeNull();
      expect(linksNotToThemselves(root), md).toEqual([]);
      expect(root.textContent, md).toContain("[restricted page]");
    }
  });

  it("shows an image inside a link as its label, in that link: links never nest", () => {
    const root = dom(render("[![build passing](https://ci.example/badge.svg)](https://ci.example/runs) and [`restricted page` ![see](x.png)](https://evil.example)"));
    expect([...root.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["image: build passing", "https://ci.example/runs"],
      // Its whole label shows, so it never reads as the placeholder.
      ["restricted page image: see", "https://evil.example"],
    ]);
    expect(root.querySelector("a a")).toBeNull();
  });

  it("never reads the placeholder as a link definition: a redacted `[term](page.md): text` line stays", () => {
    for (const md of ["[restricted page]: required", "- [restricted page]: https://example.com/x \"t\""]) {
      const root = dom(render(md));
      expect(root.textContent, md).toContain("[restricted page]:");
      expect(linksNotToThemselves(root), md).toEqual([]);
    }
  });

  it("shows the server's placeholder for a link the viewer can't see as text", () => {
    const root = dom(render("Writes go to the [restricted page] for every balance change."));
    expect(root.querySelector("a")).toBeNull();
    expect(root.textContent).toContain("[restricted page]");
  });

  describe("GFM tables", () => {
    const cellsOf = (row: Element) => [...row.children].map((c) => c.textContent);

    it("renders the header, each row, the alignment and the markup inside cells", () => {
      const root = dom(render("| Mode | Used for | Count |\n|:---|:---:|---:|\n| `chat` | **OpenAI**, see [the ADR](../decisions/ADR-0002-argo-rollouts.md) | 3 |\n| x | [docs](https://example.com) | 12 |"));
      const table = root.querySelector("table");
      expect(table, root.innerHTML).not.toBeNull();
      expect(cellsOf(table!.querySelector("thead tr")!)).toEqual(["Mode", "Used for", "Count"]);
      const rows = [...table!.querySelectorAll("tbody tr")];
      expect(rows.map(cellsOf)).toEqual([
        ["chat", "OpenAI, see the ADR", "3"],
        ["x", "docs", "12"],
      ]);
      expect([...table!.querySelectorAll("th")].map((th) => th.className)).toEqual(["dw-align-left", "dw-align-center", "dw-align-right"]);
      expect(rows[0]!.querySelector("td code")?.textContent).toBe("chat");
      expect(rows[0]!.querySelector("td strong")?.textContent).toBe("OpenAI");
      // Links in cells are rewritten like any other: a page route, an external link.
      expect(rows[0]!.querySelector("a")?.getAttribute("href")).toBe("/p/adr-0002");
      expect(rows[1]!.querySelector("a")?.getAttribute("rel")).toBe("noopener noreferrer");
      expect(root.textContent).not.toContain("|");
    });

    it("reads an escaped pipe as a pipe, in code too, and not as a new column", () => {
      const root = dom(render("| Command | Note |\n| --- | --- |\n| `ps \\| grep x` | a \\| b |"));
      const row = root.querySelector("tbody tr")!;
      expect(cellsOf(row)).toEqual(["ps | grep x", "a | b"]);
      expect(row.querySelector("code")?.textContent).toBe("ps | grep x");
    });

    it("pads a short row and drops a long row's extra cells", () => {
      const root = dom(render("a | b\n--|--\n1\n1 | 2 | 3"));
      expect([...root.querySelectorAll("tbody tr")].map(cellsOf)).toEqual([
        ["1", ""],
        ["1", "2"],
      ]);
    });

    it("keeps the lines before a table as a paragraph, and finds tables in quotes and lists", () => {
      const root = dom(render("The modes:\n| a | b |\n|---|---|\n| 1 | 2 |\n\n> | q |\n> |---|\n> | in a quote |\n\n- | l |\n  |---|\n  | in a list |"));
      expect(root.querySelector("p")?.textContent).toBe("The modes:");
      expect(root.querySelectorAll("table")).toHaveLength(3);
      expect(root.querySelector("blockquote table td")?.textContent).toBe("in a quote");
      expect(root.querySelector("li table td")?.textContent).toBe("in a list");
    });

    it("ends a table at a lazy line, and makes none from a lazy header or delimiter, as GitHub does", () => {
      // GitHub's answers, from `gh api markdown -f mode=gfm`: an unprefixed line ends the table
      // and isn't a row. (GitHub moves that line out of the quote or list; here it stays in.)
      for (const [md, header, rest] of [
        ["> a | b\n> ---|---\nx | y", "a ¦ b", "x | y"],
        ["- | l |\n  |---|\n| lazy |", "l", "| lazy |"],
        // A reference definition leaves the paragraph's text; its lines must still line up.
        ["> [r]: https://example.com\n> | a |\n> |---|\nlazy", "a", "lazy"],
      ] as const) {
        const root = dom(render(md));
        const rows = [...root.querySelectorAll("table tr")].map((r) => [...r.children].map((c) => c.textContent).join(" ¦ "));
        expect(rows, md).toEqual([header]);
        // The lazy line follows the table as text (a tight list's paragraph has no <p>).
        expect(root.querySelector("table")!.textContent, md).not.toContain(rest);
        expect(root.textContent!.trim().endsWith(rest), md).toBe(true);
      }
      const lazyHeader = "1. Step one\n| a | b |\n|---|---|\n| 1 | 2 |";
      expect(dom(render(lazyHeader)).querySelector("table"), lazyHeader).toBeNull();
    });

    it("ends a table at any block start, as GitHub does, even one that can't interrupt a paragraph", () => {
      // GitHub's answers: an ordered list from 2, indented code, an empty list item and an HTML
      // tag alone on its line each end the table; CommonMark alone keeps them in the paragraph.
      const rowsOf = (root: HTMLElement) => [...root.querySelectorAll("table tr")].map((r) => [...r.children].map((c) => c.textContent).join(" ¦ "));
      let root = dom(render("a | b\n-|-\n2. item"));
      expect(rowsOf(root)).toEqual(["a ¦ b"]);
      expect(root.querySelector("ol")?.getAttribute("start")).toBe("2");
      expect(root.querySelector("ol li")?.textContent).toBe("item");
      root = dom(render("a | b\n-|-\n1 | 2\n    code"));
      expect(rowsOf(root)).toEqual(["a ¦ b", "1 ¦ 2"]);
      expect(root.querySelector("pre code")?.textContent).toBe("code\n");
      root = dom(render("a | b\n-|-\n1 | 2\n*"));
      expect(rowsOf(root)).toEqual(["a ¦ b", "1 ¦ 2"]);
      expect(root.querySelectorAll("ul li")).toHaveLength(1);
      root = dom(render("a | b\n-|-\n1 | 2\n<custom-tag>"));
      expect(rowsOf(root)).toEqual(["a ¦ b", "1 ¦ 2"]);
      expect(root.textContent).not.toContain("custom-tag");
      // HTML by CommonMark's grammar: a quoted `>` is inside the tag; an unclosed quote is no tag.
      expect(rowsOf(dom(render('a | b\n-|-\n1 | 2\n<x a="x>y">')))).toEqual(["a ¦ b", "1 ¦ 2"]);
      expect(rowsOf(dom(render('a | b\n-|-\n1 | 2\n<x a="unterminated>')))).toEqual(["a ¦ b", "1 ¦ 2", '<x a="unterminated> ¦ ']);
      root = dom(render("> a | b\n> -|-\n>     code"));
      expect(rowsOf(root)).toEqual(["a ¦ b"]);
      expect(root.querySelector("blockquote pre code")?.textContent).toBe("code\n");
    });

    it("keeps the page's link definitions in the blocks after a table", () => {
      const root = dom(render("a | b\n-|-\n2. [docs][r]\n\n[r]: https://example.com/docs"));
      expect(root.querySelector("ol li a")?.getAttribute("href")).toBe("https://example.com/docs");
      // A label defined again after the table: GitHub links to that later one (its renderer,
      // `gh api markdown -f mode=gfm`, 2026-11-13), so the tail's own definitions win here.
      const twice = dom(render("[r]: https://first.example\na | b\n-|-\n2. [r]: https://second.example\n   [docs][r]"));
      expect(twice.querySelector("ol li a")?.getAttribute("href")).toBe("https://second.example");
    });

    it("takes time in proportion to a paragraph's length, table or not", () => {
      // Noting each line's laziness must not copy what came before: 80,000 lines took seconds.
      const md = Array.from({ length: 80000 }, (_, i) => `line ${i}`).join("\n");
      const t = performance.now();
      render(md);
      expect(performance.now() - t).toBeLessThan(2000);
    });

    it("bounds the work of tables chained in one paragraph, whatever the page holds", () => {
      // Each table ended by a line that can't interrupt a paragraph re-parses what follows it;
      // chained, that was quadratic (1,600 tables: 2.2 s). Page text is untrusted.
      const md = "a | b\n-|-\n    code\n".repeat(4000);
      const t = performance.now();
      const root = dom(render(md));
      expect(performance.now() - t).toBeLessThan(2000);
      expect(root.querySelector("table th")?.textContent).toBe("a");
      expect(root.querySelector("pre code")?.textContent).toBe("code\n");
      // A short chain after a long page: within the budget, but not more than 16 deep.
      const deep = `${"filler words. ".repeat(20000)}\n\n${"a | b\n-|-\n    code\n".repeat(40)}`;
      expect(dom(render(deep)).querySelectorAll("table")).toHaveLength(17);
      // A shallow chain whose tail is the page: each re-parse costs about the page's length, so
      // the budget (eight pages) stops it before the depth cap does.
      const heavy = `${"a | b\n-|-\n    code\n".repeat(14)}a | b\n-|-\n${"1 | 2\n".repeat(3000)}`;
      expect(dom(render(heavy)).querySelectorAll("table")).toHaveLength(9);
    });

    it("bounds a table's cells by the page's length: padding a row is free, so it isn't unlimited", () => {
      // 800 header cells and 800 one-cell rows: 4.8 KB padded to 640,000 cells.
      const wide = `${"|h".repeat(800)}|\n${"|-".repeat(800)}|\n${"x\n".repeat(800)}`;
      const t = performance.now();
      const root = dom(render(wide));
      expect(performance.now() - t).toBeLessThan(2000);
      expect(root.querySelectorAll("td").length).toBeLessThanOrEqual(wide.length);
      // An ordinary table is well inside the bound.
      expect(dom(render("| a | b |\n|---|---|\n| 1 |\n| 3 | 4 |")).querySelectorAll("td")).toHaveLength(4);
    });

    it("reads an underline after a table as GitHub does: --- is a rule after it, anything else a row", () => {
      // CommonMark alone makes each of these a setext heading of the whole table.
      for (const [md, rows, rule] of [
        ["a | b\n---|---\nrow | cell\n---", ["a ¦ b", "row ¦ cell"], true],
        ["a | b\n---|---\nrow | cell\n===", ["a ¦ b", "row ¦ cell", "=== ¦ "], false],
        ["> a | b\n> ---|---\n> x | y\n> ====", ["a ¦ b", "x ¦ y", "==== ¦ "], false],
        ["- a | b\n  -|-\n  1|2\n  --", ["a ¦ b", "1 ¦ 2", "-- ¦ "], false],
      ] as const) {
        const root = dom(render(md));
        expect([...root.querySelectorAll("table tr")].map((r) => [...r.children].map((c) => c.textContent).join(" ¦ ")), md).toEqual(rows);
        expect(root.querySelector("h1, h2"), md).toBeNull();
        expect(root.querySelector(".dw-table-scroll + hr") !== null, md).toBe(rule);
      }
      // After a lazy line, GitHub reads the underline on its own: a rule, or the text `===`.
      for (const [md, after] of [
        ["> a | b\n> -|-\nlazy\n> ---", ["P lazy", "HR "]],
        ["> a | b\n> -|-\nlazy\n> ===", ["P lazy", "P ==="]],
      ] as const) {
        const root = dom(render(md));
        expect([...root.querySelectorAll("table tr")].map((r) => r.textContent?.trim()), md).toEqual(["ab"]);
        expect(root.querySelector("h1, h2"), md).toBeNull();
        const following = [...root.querySelector("blockquote")!.children].slice(1).map((el) => `${el.tagName} ${el.textContent}`);
        expect(following, md).toEqual(after);
      }
    });

    it("needs the delimiter row, with one cell per header cell: otherwise it's a paragraph", () => {
      // The last: a line of dashes with no pipe isn't a delimiter row, even in a paragraph with one.
      for (const md of ["a | b\nc | d", "| a | b |\n|---|\n| 1 | 2 |", "| a | b |\n|---|-x-|", "a | b\nc\n:---"]) {
        const root = dom(render(md));
        expect(root.querySelector("table"), md).toBeNull();
        expect(root.querySelector("p")?.textContent, md).toBe(md);
      }
    });
  });

  it("resolves relative paths within the repo and refuses ones that leave it", () => {
    expect(resolveRelative("knowledge/runbooks/a.md", "../decisions/b.md")).toBe("knowledge/decisions/b.md");
    expect(resolveRelative("knowledge/a.md", "./x/../y.md")).toBe("knowledge/y.md");
    expect(resolveRelative("knowledge/a.md", "../../z.md")).toBeNull();
  });
});

describe("search's text snippets (src/core/search.ts)", () => {
  // The words of the page as rendered here: block and cell ends apart, as a reader sees them.
  const shownWords = (md: string) => {
    const html = render(md).replace(/<\/(td|th|p|li|h[1-6]|pre|blockquote|tr)>|<br \/>|<hr \/>/g, " $&");
    return (dom(html).textContent ?? "").match(/[\p{L}\p{N}_]+/gu) ?? [];
  };
  it.each([
    "| a | b |\n|:--|--:|\n| `x` | **y** |",
    "| a | b |\n|-|-|\n| x | y | not shown |",
    "| A | B |\n|-|-|\n| left &#124; right | second |",
    "| A | B |\n|-|-|\n| x | y |\n    command | grep | dropped",
    "| A | B |\n|-|-|\n| [visible](https://e/x|y) | second |",
    "> a | b\n> ---|---\nlazy words",
    "a | b\n---|---\nrow | cell\n===",
    "a | b\n-|-\n2. item words",
    "ordinary prose\n---|---",
    "| `a \\| b` | c |\n| --- | --- |\n| x | y |",
    "See ![architecture diagram](diagram.png) and | ![x](y.png) |\n|-|\n| ![](z.png) |",
    "Diagram:![architecture](d.png)",
    "An image of raw HTML ![<b>](secret.png) only.",
    "| A | B |\n|-|-|\n| one<br>two<BR/>three<br />four | a<b>b</b><brx>c |",
    "one<br>two, [three<br>four](x.md) and ![five<br>six](y.png)",
    "Nested ![alpha ![](inner.png)](outer.png) and ![two\nlines](x.png).",
    "[restricted page]: required\n\n> [Restricted Page]: also kept",
    "See [restricted page] now.\n\n[restricted page]: https://evil.example/phish",
  ])("has exactly the words the page shows: %j", (md) => {
    expect(plainText(md).match(/[\p{L}\p{N}_]+/gu) ?? []).toEqual(shownWords(md));
  });
});

describe("a line break written as HTML", () => {
  it("is drawn, in a cell and out of one, and never as the page wrote it", () => {
    expect(render("| A |\n|-|\n| one<br>two<BR/>three |")).toContain("<td>one<br />two<br />three</td>");
    expect(render("one<br >two")).toBe("<p>one<br />two</p>\n");
    for (const tag of ['<br onclick="alert(1)">', '<br class="x">', "</br>", "<brx>", "<br/ >"]) expect(render(`one${tag}two`)).not.toMatch(/<br|onclick/);
    // An image's words hold no tag.
    expect(render("![one<br>two](https://a.example/i.png)")).not.toContain("<br");
  });
});

describe("heading ids and hash links", () => {
  const LINK = 'class="dw-hash-link" aria-label="Link to this section" title="Link to this section"';

  it("gives an h2 its id, prefixed, and in the web app's page view a hash link to it", () => {
    expect(renderWeb("## Set it up")).toBe(`<h2 id="dw-h-set-it-up">Set it up<a ${LINK} href="#set-it-up"></a></h2>\n`);
    expect(render("## Set it up")).toBe('<h2 id="dw-h-set-it-up">Set it up</h2>\n');
    // An h1 has neither, as in Docusaurus.
    expect(renderWeb("# Title")).toBe("<h1>Title</h1>\n");
  });

  it("encodes a hash link's fragment, and cuts an explicit id from the text", () => {
    expect(renderWeb("## Größe {#größe}")).toBe(`<h2 id="dw-h-größe">Größe<a ${LINK} href="#gr%C3%B6%C3%9Fe"></a></h2>\n`);
  });

  it("removes what cutting an explicit id empties: a node, and the link or emphasis it was in", () => {
    expect(render("## x [{#a}](https://example.com)")).toBe('<h2 id="dw-h-a">x</h2>\n');
    expect(render("## x *[{#a}](https://example.com)*")).toBe('<h2 id="dw-h-a">x</h2>\n');
    expect(render("## *a* {#b}")).toBe('<h2 id="dw-h-b"><em>a</em></h2>\n');
    expect(render("## {#a}")).toBe('<h2 id="dw-h-a"></h2>\n');
  });

  it("gives each hash link one href of its own", () => {
    const html = renderWeb("## a\n## b\n## c");
    const tags = html.match(/<a [^>]*>/g)!;
    expect(tags).toHaveLength(3);
    for (const tag of tags) expect(tag.match(/ href=/g), tag).toHaveLength(1);
    expect(tags.map((t) => /href="([^"]*)"/.exec(t)![1])).toEqual(["#a", "#b", "#c"]);
  });

  it("still opens a heading's external link in a new tab", () => {
    const a = dom(renderWeb("## See [docs](https://example.com)")).querySelector("a:not(.dw-hash-link)");
    expect([a?.getAttribute("target"), a?.getAttribute("rel")]).toEqual(["_blank", "noopener noreferrer"]);
  });

  it("counts the title line the page view drops", () => {
    expect(renderMarkdown("## Docker", { pagePath: PAGE, pageIds: IDS, before: "# Docker\n" })).toBe('<h2 id="dw-h-docker-1">Docker</h2>\n');
  });

  it("writes no id it wouldn't give: a map entry outside the alphabet", () => {
    const doc = parseGfm("## a\n");
    expect(renderDocument(doc, { pagePath: PAGE, pageIds: IDS, hashLinks: true }, new Map([[doc.firstChild!, 'x"y']]))).toBe("<h2>a</h2>\n");
  });

  it("names no element as a script could reach it: every id has a `-`", () => {
    const root = dom(renderWeb("## app\n## chrome\n## location\n## t\n## `__proto__`\n## x {#app}"));
    const ids = [...root.querySelectorAll("[id]")].map((el) => el.id);
    expect(ids).toEqual(["dw-h-app", "dw-h-chrome", "dw-h-location", "dw-h-t", "dw-h-__proto__", "dw-h-app"]);
    for (const id of ids) expect(id).not.toMatch(/^[A-Za-z_$][\w$]*$/);
  });

  it.each([
    ["an attribute in the text", '## " onmouseover="alert(1)'],
    ["raw HTML", "## <img src=x onerror=alert(1)> <script>alert(1)</script>"],
    ["markup in an explicit id", '## x {#"><script>alert(1)</script>}'],
    ["an attribute in an explicit id", '## x {#a" onclick="alert(1)}'],
    ["an entity-made quote in an explicit id", "## x {#a&quot; onclick=&quot;alert(1)}"],
    ["the token's fragment as an explicit id", `## x {#t=${"A".repeat(43)}}`],
    ["a scheme", "## javascript:alert(1)"],
  ])("leaves nothing that runs, and only ids it may give: %s", (_what, md) => {
    assertInert(renderWeb(md));
  });

  it("keeps the placeholder as text in a heading", () => {
    const root = dom(renderWeb("## See [restricted page]"));
    expect(root.querySelector("a:not(.dw-hash-link)")).toBeNull();
    expect(root.querySelector("h2")?.textContent).toBe("See [restricted page]");
  });

  it.each([
    ["an encoded fragment", "../decisions/ADR-0002-argo-rollouts.md#caf%C3%A9", "/p/adr-0002#caf%C3%A9"],
    ["a fragment commonmark.js encodes", "../decisions/ADR-0002-argo-rollouts.md#größe", "/p/adr-0002#gr%C3%B6%C3%9Fe"],
    ["the token's fragment, dropped", "../decisions/ADR-0002-argo-rollouts.md#t=x", "/p/adr-0002"],
    ["punctuation, dropped", "../decisions/ADR-0002-argo-rollouts.md#a.b", "/p/adr-0002"],
    ["an escape that isn't UTF-8, dropped", "../decisions/ADR-0002-argo-rollouts.md#%C3", "/p/adr-0002"],
    ["an empty fragment, dropped", "../decisions/ADR-0002-argo-rollouts.md#", "/p/adr-0002"],
  ])("keeps a page link's fragment only if a heading could have it: %s", (_what, dest, href) => {
    expect(dom(render(`[x](${dest})`)).querySelector("a")?.getAttribute("href")).toBe(href);
  });
});

// The heading pass, over random pages: it changes ids, hash links and the explicit ids it cuts,
// and nothing else the page shows.
describe("heading ids: a property over random pages", () => {
  function random(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const rand = random(17);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
  const WORDS = ["Setup", "setup", "a", "a", "Größe", "設定", "x_y", "API", "`code`", "*em*", "[link](https://example.com)", "[page](../decisions/ADR-0002-argo-rollouts.md#context)", "![img](x.png)", "<kbd>K</kbd>", "&amp;", "!!!", "\u{1f389}", "a\\_b", "Top", "t=x", "app"] as const;
  const IDS_ = ["{#setup}", "{#a_b}", "\\{#x\\}", "{#a.b}", "{#}", "{#b c}", "{#{#a}", "{#t=AAAA}", "{#größe}"] as const;
  const text = () => Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(WORDS)).join(pick([" ", " ", "-", ""]));
  const id = () => (rand() < 0.3 ? ` ${pick(IDS_)}` : "");
  function page(): string {
    const lines: string[] = [];
    for (let i = 0, n = 1 + Math.floor(rand() * 8); i < n; i++) {
      const r = rand();
      if (r < 0.4) lines.push(`${"#".repeat(1 + Math.floor(rand() * 6))} ${text()}${id()}`);
      else if (r < 0.5) lines.push(text(), ...(rand() < 0.5 ? [`${text()}${id()}`] : []), pick(["---", "==="]));
      else if (r < 0.6) lines.push(`- ## ${text()}${id()}`);
      else if (r < 0.65) lines.push(`> ## ${text()}${id()}`);
      else if (r < 0.7) lines.push(":::note", `## ${text()}${id()}`, ":::");
      else if (r < 0.8) lines.push(`[to](#${pick(["setup", "a", "t=x", "größe", "a.b"])})`);
      else lines.push(text());
      lines.push("");
    }
    return lines.join("\n");
  }
  const OPTS = { pagePath: PAGE, pageIds: IDS };
  const withoutIds = (md: string) => {
    const doc = parseGfm(md);
    regroupAdmonitions(doc, md);
    return dom(renderDocument(doc, OPTS));
  };
  const outside = (root: HTMLElement) => {
    const copy = root.cloneNode(true) as HTMLElement;
    for (const h of copy.querySelectorAll("h1, h2, h3, h4, h5, h6")) h.remove();
    return copy.textContent;
  };
  const anchors = (root: HTMLElement) => [...root.querySelectorAll("a:not(.dw-hash-link)")].map((a) => [a.getAttribute("href"), a.textContent]);

  it("changes only ids, hash links and the explicit ids it cuts: 5,000 pages", { timeout: 120_000 }, async () => {
    let withAnId = 0;
    for (let i = 0; i < 5000; i++) {
      // happy-dom keeps each query's result in a WeakRef, and V8 keeps a WeakRef's target alive
      // until the task that made it ends. In one task, the 5,000 pages' trees all stayed, past
      // CI's 2 GB heap. Ending the task every 100 pages lets them go: setImmediate does, but an
      // await of a resolved promise doesn't (measured), as its microtask runs in the same task.
      if (i % 100 === 99) await setImmediate();
      const md = page();
      const html = renderMarkdown(md, { ...OPTS, hashLinks: true });
      assertInert(html);
      const ours = dom(html);
      const theirs = withoutIds(md);
      const [hs, ps] = [[...ours.querySelectorAll("h1, h2, h3, h4, h5, h6")], [...theirs.querySelectorAll("h1, h2, h3, h4, h5, h6")]];
      expect(hs.map((h) => h.tagName), md).toEqual(ps.map((h) => h.tagName));
      const auto: string[] = [];
      hs.forEach((h, k) => {
        const [mine, plain] = [h.textContent!, ps[k]!.textContent!];
        // Either the same text, or less the explicit id at its end, as Docusaurus reads it.
        if (mine !== plain) {
          const cut = explicitId(plain);
          expect(cut, md).not.toBeNull();
          expect(plain.slice(0, cut!.index), md).toBe(mine);
        }
        if (h.id && !explicitId(plain)) auto.push(h.id);
      });
      expect(new Set(auto).size, md).toBe(auto.length);
      expect(outside(ours), md).toBe(outside(theirs));
      expect(anchors(ours), md).toEqual(anchors(theirs));
      if (ours.querySelector("[id]")) withAnId++;
    }
    expect(withAnId).toBeGreaterThan(2500);
  });
});

describe("tasks, strikes, bare URLs, alerts and sections together", () => {
  // Hostile and broken forms among them: what isn't proved must be as safe as what is.
  const BITS = [
    "- [ ] ", "- [x] ", "1. [X] ", "[ ] ", "~~", "~", "*", "_", "`", "\\", "&amp;", "&#126;", "https://a.example/x", "www.b.example/", "mailto:a@b.example", "https://", "[restricted page]", "[", "](../runbooks/rollback-deploy.md)", "](javascript:alert(1))", "![",
    "\n> [!NOTE]\n> ", "\n> [!tip]\n", "> [!WARNING]", "\n<details>\n", "\n<details open>\n", "<details>", "<details ontoggle=x>", "<summary>", "</summary>", "\n</details>\n", "</details>", "<!-- ", " -->", "<b>", "<img src=x onerror=alert(1)>",
    "\n:::note\n\n", "\n\n:::\n\n", "\n| a | b |\n|---|---|\n| ", " | ", "\n```\n", "\n---\n", "\n## ", "\n\n", "\n\n", "\n", "\n  ", "> ", " ", " ", "word", "Tok", ".",
    "~~word~~", "~~a *b~~", " ~x~ ", "\n<details>\n<summary>Tok</summary>\n\n", "\n\n</details>\n\n",
  ];
  const next = (() => {
    let seed = 20;
    return () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  })();

  it("are safe, and a snippet holds the page's words: 3,000 pages", { timeout: 120_000 }, async () => {
    const seen = new Map<string, number>();
    const words = (s: string) => s.match(/[\p{L}\p{N}_]+/gu) ?? [];
    for (let i = 0; i < 3000; i++) {
      if (i % 100 === 99) await setImmediate(); // lets go of the pages so far (see above)
      let md = "";
      for (let n = 3 + Math.floor(next() * 22); n > 0; n--) md += BITS[Math.floor(next() * BITS.length)];
      const html = render(md);
      assertInert(html);
      let depth = 0; // of the sections: a parser would mend a tag left open, or an end alone
      for (const [tag] of html.matchAll(/<\/?details\b/g)) expect((depth += tag === "<details" ? 1 : -1), md).toBeGreaterThanOrEqual(0);
      expect(depth, md).toBe(0);
      const root = dom(html);
      for (const a of root.querySelectorAll("a")) expect(a.textContent, md).not.toMatch(/restricted\s+page|^\s*page\]/i);
      const shown = dom(html.replace(/<\/(?:td|th|p|li|h[1-6]|pre|blockquote|tr|div|summary)>|<br \/>/g, " $&")).textContent!;
      expect(words(plainText(md)), md).toEqual(words(shown));
      for (const [what, is] of Object.entries({ task: "input", strike: "del", url: 'a[href^="http"]', alert: ".dw-admonition", section: "details" })) if (root.querySelector(is)) seen.set(what, (seen.get(what) ?? 0) + 1);
    }
    for (const what of ["task", "strike", "url", "alert", "section"]) expect(seen.get(what) ?? 0, what).toBeGreaterThan(40);
  });
});
