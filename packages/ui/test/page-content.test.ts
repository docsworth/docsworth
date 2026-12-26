import { describe, expect, it } from "vitest";
import { plainText } from "../../../src/core/search.js";
import { renderMarkdown } from "../src/markdown.js";

// What GitHub's Markdown has beyond CommonMark and tables, as the page view shows it: task lists,
// strikethrough, bare URLs, alerts and collapsible sections. Each expectation was read off
// GitHub's own renderer (`gh api markdown -f mode=gfm`, 2026-12-23), unless it says otherwise.

const PAGE = "knowledge/runbooks/deploy-production.md";
const IDS = new Map([["knowledge/runbooks/rollback-deploy.md", "rb-rollback-deploy"]]);
const render = (md: string) => renderMarkdown(md, { pagePath: PAGE, pageIds: IDS });
const dom = (html: string): HTMLElement => {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div;
};
const page = (md: string) => {
  const html = render(md);
  // A parser mends a tag left open, or an end with no start: there must be none to mend.
  let depth = 0;
  for (const [tag] of html.matchAll(/<\/?details\b/g)) expect((depth += tag === "<details" ? 1 : -1), html).toBeGreaterThanOrEqual(0);
  expect(depth, html).toBe(0);
  return dom(html);
};
const words = (s: string) => s.match(/[\p{L}\p{N}_]+/gu) ?? [];
/** The page's words, block ends apart, as a reader sees them. */
const shownWords = (md: string) => words(dom(render(md).replace(/<\/(?:td|th|p|li|h[1-6]|pre|blockquote|tr|div|summary)>|<br \/>/g, " $&")).textContent ?? "");
/** A snippet is cut from `plainText`: it must hold exactly the words the page shows. */
const sameWords = (md: string) => expect(words(plainText(md)), md).toEqual(shownWords(md));

describe("task lists", () => {
  /** Each checkbox: its name, whether it's ticked, and its item's own text. */
  const tasks = (md: string) =>
    [...page(md).querySelectorAll("input")].map((box) => {
      expect(box.getAttributeNames().sort().filter((a) => a !== "checked"), box.outerHTML).toEqual(["aria-label", "class", "disabled", "type"]);
      expect(box.getAttribute("type")).toBe("checkbox");
      return [box.getAttribute("aria-label"), box.hasAttribute("checked"), box.parentElement!.textContent!.trim().split("\n")[0]];
    });
  const OPEN = "Incomplete task";
  const DONE = "Completed task";

  it.each([
    ["the editor's Tasks button", "- [ ] open\n- [x] done\n- plain", [[OPEN, false, "open"], [DONE, true, "done"]]],
    ["a capital X", "- [X] done", [[DONE, true, "done"]]],
    ["a numbered list", "1. [ ] one\n2. [x] two", [[OPEN, false, "one"], [DONE, true, "two"]]],
    ["nested", "- [ ] parent\n  - [x] child", [[OPEN, false, "parent"], [DONE, true, "child"]]],
    ["in a quote", "> - [ ] quoted", [[OPEN, false, "quoted"]]],
    ["a loose list", "- [ ] one\n\n- [x] two\n\n  more", [[OPEN, false, "one"], [DONE, true, "two"]]],
    ["a tab after it", "- [ ]\ttab", [[OPEN, false, "tab"]]],
    ["code and links after it", "- [ ] `x` [a](https://example.com)", [[OPEN, false, "x a"]]],
    ["another pair after it", "- [ ] [ ] twice", [[OPEN, false, "[ ] twice"]]],
  ])("shows a read-only checkbox: %s", (_what, md, expected) => {
    expect(tasks(md)).toEqual(expected);
    sameWords(md);
  });

  it.each([
    ["not in a list", "[ ] text"],
    ["alone", "- [ ]"],
    ["before a line break", "- [ ]\n  text"],
    ["no space after it", "- [ ]text"],
    ["two spaces in it", "- [  ] two"],
    ["inside emphasis", "- **[ ] x**"],
    ["a later paragraph", "- a\n\n  [ ] second"],
    ["a table's header", "- [ ] a | b\n  --|--\n  1 | 2"],
    ["in code", "- `[ ] x`"],
    ["a link's text", "- [x](https://example.com) a"],
    ["a reference", "- [x] a\n\n[x]: https://example.com"],
    ["in an item's heading", "- # [ ] heading\n- [ ] setext\n  ---"],
  ])("isn't a task: %s", (_what, md) => {
    expect(page(md).querySelector("input"), render(md)).toBeNull();
    sameWords(md);
  });
});

describe("strikethrough", () => {
  /** The page's inline HTML, its one paragraph's. */
  const inline = (md: string) => page(md).querySelector("p")!.innerHTML;

  it.each([
    ["~~gone~~ ~one~", "<del>gone</del> <del>one</del>"],
    ["a~~b~~c", "a<del>b</del>c"],
    ["~~a **b** c~~", "<del>a <strong>b</strong> c</del>"],
    ["**~~a~~**", "<strong><del>a</del></strong>"],
    ["~~_a_~~", "<del><em>a</em></del>"],
    // The first closer wins, whichever mark it is.
    ["~~a *b~~ c*", "<del>a *b</del> c*"],
    ["*a ~~b* c~~", "<em>a ~~b</em> c~~"],
    ["~~a ~b~ c~~", "<del>a <del>b</del> c</del>"],
    ["~~a~~~~b~~", "<del>a~~~~b</del>"],
    ["a~~b~c~~d a~b~~c~d", "a<del>b~c</del>d a<del>b~~c</del>d"],
    ["~~a~~b~~c~~", "<del>a</del>b<del>c</del>"],
    ["~~a\nb~~", "<del>a\nb</del>"],
    // An escaped `~` is text, and no part of the run after it.
    ["~~\\~~~ ~~a\\~~~", "<del>~</del> <del>a~</del>"],
    ["~~.a~~b", "<del>.a</del>b"],
    ["~~[a](https://e.example)~~", '<del><a href="https://e.example" target="_blank" rel="noopener noreferrer">a</a></del>'],
    ["[~~a~~](https://e.example)", '<a href="https://e.example" target="_blank" rel="noopener noreferrer"><del>a</del></a>'],
    ["[a ~~b](https://e.example) c~~", '<a href="https://e.example" target="_blank" rel="noopener noreferrer">a ~~b</a> c~~'],
  ])("strikes what GitHub strikes: %j", (md, html) => {
    expect(inline(md)).toBe(html);
    sameWords(md);
  });

  it.each(["~~~three~~~ x ~~~three~~~", "x ~~~~a~~~~", "~~a~ b", "~a~~ b", "~a ~~b~ c~~", "~~a ~b~~", "~~ a ~~", "~/.ssh and ~/.config", "~5 and ~6"])("leaves the rest as typed: %j", (md) => {
    const root = page(`x ${md}`);
    expect(root.querySelector("del"), root.innerHTML).toBeNull();
    expect(root.textContent!.trim()).toBe(`x ${md}`);
  });

  it("reads no mark that's escaped, a character reference, or in code", () => {
    for (const [md, text] of [["\\~~a~~", "~~a~~"], ["\\~\\~a\\~\\~", "~~a~~"], ["&#126;&#126;a&#126;&#126;", "~~a~~"], ["`~~a~~`", "~~a~~"]] as const) {
      const root = page(md);
      expect(root.querySelector("del"), md).toBeNull();
      expect(root.textContent!.trim(), md).toBe(text);
    }
  });

  it("strikes in a table's cell, never across cells", () => {
    const root = page("| ~~a~~ | b |\n|-|-|\n| ~~x | y~~ |");
    expect([...root.querySelectorAll("th, td")].map((c) => c.innerHTML)).toEqual(["<del>a</del>", "b", "~~x", "y~~"]);
  });
});

describe("bare URLs", () => {
  /** The page's links, as [address, text], each opening a new tab with no referrer. */
  const links = (md: string) =>
    [...page(md).querySelectorAll("a")].map((a) => {
      expect(a.getAttributeNames().sort(), a.outerHTML).toEqual(["href", "rel", "target"]);
      expect([a.getAttribute("target"), a.getAttribute("rel")]).toEqual(["_blank", "noopener noreferrer"]);
      return [a.getAttribute("href"), a.textContent];
    });
  /** A link whose text is its address. */
  const same = (...urls: string[]) => urls.map((u) => [u, u]);

  it.each([
    ["See https://example.com/a. Then", same("https://example.com/a")],
    ["(https://example.com/a)", same("https://example.com/a")],
    ["https://example.com/a(b)c)", same("https://example.com/a(b)c")],
    ["https://example.com/((x) https://example.com/(x", same("https://example.com/((x)", "https://example.com/(x")],
    ["https://example.com/a:;!? https://example.com/a,", same("https://example.com/a", "https://example.com/a")],
    ["https://example.com/?a=1&b=2", same("https://example.com/?a=1&b=2")],
    ["https://example.com/a&copy; https://example.com/x;y;", same("https://example.com/a", "https://example.com/x;y")],
    ['"https://example.com/a" https://example.com/a\'b', same("https://example.com/a", "https://example.com/a'b")],
    // Read before emphasis, code spans and strikethrough: their marks are the address's.
    ["https://example.com/a_b_c *x*", same("https://example.com/a_b_c")],
    ["https://example.com/a**b**", same("https://example.com/a**b")],
    ["https://example.com/~~x~~ y", same("https://example.com/~~x")],
    ["*https://example.com* ~~https://example.com/x~~", same("https://example.com", "https://example.com/x")],
    ["https://example.com/[a] https://example.com/a]b", same("https://example.com/[a]", "https://example.com/a]b")],
    ["https://example.com/<b>x</b>", same("https://example.com/")],
    ["http://localhost:3000/a https://a http://127.0.0.1:4747/", same("http://localhost:3000/a", "https://a", "http://127.0.0.1:4747/")],
    ["HTTP://EXAMPLE.com 1https://example.com a/https://x.example", same("HTTP://EXAMPLE.com", "https://example.com", "https://x.example")],
    ["https://例え.example/é", same("https://例え.example/é")],
    // Nor does it check a host past its first character that isn't ASCII.
    ["https://a\u00e9_b.example/x https://\u20ac.example", same("https://a\u00e9_b.example/x", "https://\u20ac.example")],
    // GitHub doesn't check the text's last character for the underscore a host can't have.
    ["_https://a.example_", same("https://a.example")],
    ["www.example.com/x (www.x.example)", [["http://www.example.com/x", "www.example.com/x"], ["http://www.x.example", "www.x.example"]]],
    ["mailto:a_b.c+d@x-y.example. Next", same("mailto:a_b.c+d@x-y.example")],
    ["(mailto:a@b_c.example/x) mailto:a@b.example.. x", same("mailto:a@b_c.example", "mailto:a@b.example")],
    // Past ten dots GitHub stops checking a host for the underscore it can't have.
    ["https://a.b.c.d.e.f.g.h.i.j.k_l.example www.b.c.d.e.f.g.h.i.j.k_l.example", [["https://a.b.c.d.e.f.g.h.i.j.k_l.example", "https://a.b.c.d.e.f.g.h.i.j.k_l.example"], ["http://www.b.c.d.e.f.g.h.i.j.k_l.example", "www.b.c.d.e.f.g.h.i.j.k_l.example"]]],
    ["[ ] https://example.com and [b] https://x.example", same("https://example.com", "https://x.example")],
    ["# https://example.com", same("https://example.com")],
    ["| https://example.com/a | b |\n|-|-|\n| www.example.com | c |", [["https://example.com/a", "https://example.com/a"], ["http://www.example.com", "www.example.com"]]],
    // The text is the page's own, and a `\` never becomes a `/` in the address, as in GitHub's.
    ["https://example.com/a\\_x", [["https://example.com/a%5C_x", "https://example.com/a\\_x"]]],
  ])("links what GitHub links: %j", (md, expected) => {
    expect(links(md)).toEqual(expected);
    sameWords(md);
  });

  it("shows every character once, around a URL and in it", () => {
    for (const md of [
      "a https://example.com/a_b_c b",
      "https://example.com/a**b and more",
      "x https://example.com/?a=1&b=2&c=[d]!e'f\"g. y",
      "https://example.com/a!b_c, https://example.com/d_e_f; _x",
      "www.a_www.a_www.a_www.a_www.a_www.a_www.a_www.a_www.a_www.a_www.a_www.a z",
      "https://a_b.example/_x_y https://example.com/~~x",
      "https://example.com/a_[restricted page] and https://example.com/b_c/[restricted page]_d",
    ])
      expect(page(md).textContent!.trim(), md).toBe(md);
  });

  it.each([
    "xhttps://example.com",
    "https:// http:///a.example https:/a.example https//a.example",
    "https://a_b.example https://a.b_c.example www.x_y.example",
    "_https://a.example_ b",
    "https://a_\u00e9.example/x https://\u2026a.example",
    "https://-a.example https://_a.example https://.example",
    '"www.x.example" -www.x.example xwww.x.example www. x',
    "ftp://example.com/a javascript:alert(1) data:text/html,x vbscript:x file:///etc/passwd xmpp:a@b.example",
    "WWW.a.example MAILTO:a@b.example",
    "1mailto:a@b.example xmailto:a@b.example mailto:a@b.example- mailto:a@b.example_",
    "https://a.b.c.d.e.f.g.h.i.k_l.example www.b.c.d.e.f.g.h.i.k_l.example",
    "mailto:a@b mailto:a@b.c1 xmailto:x a@b.example git@github.com:acme/x.git",
    "[see https://example.com now",
    "[see https://example.com] now",
    "![a https://example.com b",
    "`https://example.com`",
    "    https://example.com",
    "```\nhttps://example.com\n```",
    "&#104;ttps://example.com h\\ttps://example.com",
  ])("links nothing in %j", (md) => {
    expect(links(md)).toEqual([]);
    sameWords(md);
  });

  it("never links inside a link: the link the page wrote stands, whole", () => {
    expect(links("[https://example.com](https://other.example)")).toEqual([["https://other.example", "https://example.com"]]);
    expect(links("[see www.example.com][r]\n\n[r]: https://other.example")).toEqual([["https://other.example", "see www.example.com"]]);
    expect(links("![https://example.com](https://other.example/x.png)")).toEqual([["https://other.example/x.png", "image: https://example.com"]]);
    expect(links("<https://example.com>")).toEqual(same("https://example.com"));
  });

  it("leaves a URL that runs into the placeholder as text: no part of the placeholder is a link", () => {
    for (const md of ["https://example.com/[restricted page]", "see https://example.com/x/[Restricted   Page].md", "www.example.com/[restricted page]"]) {
      expect(links(md), md).toEqual([]);
      expect(page(md).textContent, md).toMatch(/\[restricted\s+page\]/i);
    }
    // One beside it is its own link.
    expect(links("[restricted page] https://example.com [restricted page]")).toEqual(same("https://example.com"));
  });
});

describe("GitHub's alerts", () => {
  /** Each box: its style, its title, and its content's HTML, line breaks as spaces. */
  const boxes = (md: string) =>
    [...page(md).querySelectorAll(".dw-admonition")].map((box) => {
      expect(box.getAttributeNames(), box.outerHTML).toEqual(["class"]);
      const [heading, content] = [...box.children];
      expect([heading!.className, content!.className, box.children.length]).toEqual(["dw-admonition-heading", "dw-admonition-content", 2]);
      return [box.className.replace("dw-admonition dw-admonition-", ""), heading!.textContent, content!.innerHTML.replace(/\n/g, " ").trim()];
    });

  it.each([
    ["note", "> [!NOTE]\n> text", [["note", "Note", "<p>text</p>"]]],
    ["tip", "> [!TIP]\n> text\nlazy", [["tip", "Tip", "<p>text lazy</p>"]]],
    ["important", "> [!IMPORTANT]\\\n> text", [["info", "Important", "<p>text</p>"]]],
    ["warning", ">[!WARNING]\n>text\n>\n>more", [["warning", "Warning", "<p>text</p> <p>more</p>"]]],
    ["caution", "> [!CAUTION]\n> > nested", [["danger", "Caution", "<blockquote> <p>nested</p> </blockquote>"]]],
    ["any case", "> [!note]\n> text", [["note", "Note", "<p>text</p>"]]],
    ["the marker alone in its paragraph", ">\n> [!NOTE]  \n>\n> **text**", [["note", "Note", "<p><strong>text</strong></p>"]]],
    ["a list right after", "> [!NOTE]\n> - a", [["note", "Note", "<ul> <li>a</li> </ul>"]]],
    ["a table right after", "> [!NOTE]\n> a | b\n> -|-", [["note", "Note", '<div class="dw-table-scroll"><table> <thead> <tr> <th>a</th><th>b</th> </tr> </thead> </table></div>']]],
    ["a lazy line right after", "> [!NOTE]\n[lazy]", [["note", "Note", "<p>[lazy]</p>"]]],
    ["a second marker, which is text", "> [!NOTE]\n> [!TIP]\n> x", [["note", "Note", "<p>[!TIP] x</p>"]]],
    ["an escaped bracket", "> \\[!NOTE]\n> text", [["note", "Note", "<p>text</p>"]]],
    ["the placeholder in it", "> [!NOTE]\n> See [restricted page].", [["note", "Note", "<p>See [restricted page].</p>"]]],
    ["two", "> [!NOTE]\n> a\n\nb\n\n> [!TIP]\n> c", [["note", "Note", "<p>a</p>"], ["tip", "Tip", "<p>c</p>"]]],
  ])("is a box: %s", (_what, md, expected) => {
    expect(boxes(md)).toEqual(expected);
    sameWords(md);
  });

  it.each([
    ["text after the marker", "> [!NOTE] text"],
    ["text far after it", `> [!NOTE]${" ".repeat(200)}far\n> text`],
    ["nothing after it", "> [!NOTE]"],
    ["nothing after it but an empty line", "> [!NOTE]\n>"],
    ["another type", "> [!DANGER]\n> text"],
    ["not the first line", "> x\n> [!NOTE]\n> text"],
    ["spaces inside", "> [ !NOTE ]\n> x"],
    ["in a list", "- > [!NOTE]\n  > text"],
    ["in a quote", "> > [!NOTE]\n> > text"],
    ["emphasised", "> **[!NOTE]**\n> text"],
    ["a heading", "> [!NOTE]\n> ---"],
    ["a heading with text after it", "> # [!NOTE]\n> text"],
    ["a link", "> [!NOTE](https://example.com)\n> text"],
    ["a defined reference", "> [!NOTE]\n> text\n\n[!note]: https://example.com"],
    ["no quote", "[!NOTE]\ntext"],
    ["in code", "> `[!NOTE]`\n> text"],
  ])("isn't a box: %s", (_what, md) => {
    expect(boxes(md)).toEqual([]);
    expect(page(md).textContent).toMatch(/!NOTE|!DANGER/);
    sameWords(md);
  });

  it("stands in a Docusaurus box, which is top level to GitHub", () => {
    const root = page(":::tip\n\n> [!WARNING]\n> text\n\n:::");
    expect([...root.querySelectorAll(".dw-admonition")].map((b) => b.className)).toEqual(["dw-admonition dw-admonition-tip", "dw-admonition dw-admonition-warning"]);
    expect(root.querySelector(".dw-admonition-tip .dw-admonition-warning")).not.toBeNull();
  });
});

it("reads strikes and URLs past the tables' budget too, where the rest is a paragraph", () => {
  const root = page("~~a~~ | https://b.example/x\n-|-\n    code\n".repeat(40));
  expect(root.querySelectorAll("table").length).toBeLessThan(40); // the rest shows as written
  expect([root.querySelectorAll("del").length, root.querySelectorAll("a").length]).toEqual([40, 40]);
  expect(root.textContent).not.toContain("~");
});

describe("collapsible sections", () => {
  /** HTML without the newlines beside its tags, which show nothing. */
  const tight = (html: string) => html.replaceAll("<!-- raw HTML omitted -->", "").replace(/>\n+|\n+(?=<)/g, (m) => m.trim()).replace(/\n/g, " ").trim();
  /** Each top section: whether it starts open, its summary, and the HTML after that. */
  const folds = (md: string) =>
    [...page(md).querySelectorAll("details")]
      .filter((d) => !d.parentElement!.closest("details"))
      .map((d) => {
        expect(d.getAttributeNames().sort(), d.outerHTML).toEqual(d.hasAttribute("open") ? ["class", "open"] : ["class"]);
        const [summary, ...others] = [...d.querySelectorAll(":scope > summary")];
        expect([others.length, summary!.getAttributeNames().length, d.firstElementChild === summary]).toEqual([0, 0, true]);
        return [d.hasAttribute("open"), tight(summary!.innerHTML), tight(d.innerHTML.slice(d.innerHTML.indexOf("</summary>") + 10))];
      });
  const T = "<details>\n<summary>T</summary>\n\n";

  it.each([
    ["as GitHub's docs write it", "<details>\n\n<summary>Tips for *you*</summary>\n\n### Head\n\ntext **b**\n\n</details>", [[false, "Tips for *you*", "<h3 id=\"dw-h-head\">Head</h3><p>text <strong>b</strong></p>"]]],
    ["on one line", "<details><summary>T</summary>\n\ntext\n\n</details>", [[false, "T", "<p>text</p>"]]],
    ["open", "<details open>\n<summary>T</summary>\n\ntext\n\n</details>", [[true, "T", "<p>text</p>"]]],
    ["capitals, and spaces in the tags", "<DETAILS  Open >\n<Summary >T</SUMMARY >\n\nx\n\n</Details\n>", [[true, "T", "<p>x</p>"]]],
    ["no summary", "<details>\n\ntext\n\n</details>", [[false, "Details", "<p>text</p>"]]],
    ["an empty summary, which nobody could name", "<details>\n<summary> </summary>\n\ntext\n\n</details>", [[false, "Details", "<p>text</p>"]]],
    ["a summary of a space HTML keeps", "<details>\n<summary>&nbsp;</summary>\n\ntext\n\n</details>", [[false, "Details", "<p>text</p>"]]],
    ["text after a summary in a block of its own", "<details>\n\n<summary>T</summary>\nBody\n\nRest\n\n</details>", [[false, "T", "<p>Body</p><p>Rest</p>"]]],
    ["a comment before its summary", "<details>\n\n<!-- <details> note -->\n\n<summary>T</summary>\n\nx\n\n</details>", [[false, "T", "<p>x</p>"]]],
    ["marks and references in the summary", "<details>\n<summary><h3><b>A</b> &amp; <code>&lt;b&gt;</code></h3>\"q\" \\ &copy;</summary>\n\nx\n\n</details>", [[false, 'A &amp; &lt;b&gt; "q" \\ ©', "<p>x</p>"]]],
    ["nested", `${T}<details>\n<summary>U</summary>\n\nin\n\n</details>\n\nout\n\n</details>`, [[false, "T", '<details class="dw-fold"><summary>U</summary><p>in</p></details><p>out</p>']]],
    ["one after another", `${T}a\n\n</details><details>\n<summary>U</summary>\n\nb\n\n</details>`, [[false, "T", "<p>a</p>"], [false, "U", "<p>b</p>"]]],
    ["in a list item", "- a\n\n  <details>\n  <summary>T</summary>\n\n  text\n\n  </details>", [[false, "T", "<p>text</p>"]]],
    ["another tag whose name starts like its own", `${T}<details-x>\n\nx\n\n</details>`, [[false, "T", "<p>x</p>"]]],
    ["lists and code in it", `${T}- a\n\n\`\`\`\n</details>\n\`\`\`\n\n</details>`, [[false, "T", "<ul><li>a</li></ul><pre><code>&lt;/details&gt;</code></pre>"]]],
    ["the placeholder", "<details>\n<summary>See [restricted page]</summary>\n\n[restricted page]\n\n</details>", [[false, "See [restricted page]", "<p>[restricted page]</p>"]]],
    // With no blank line, GitHub's body is raw HTML's text, as typed.
    ["a body in the same block", "<details>\n<summary>T</summary>\nBody **x** &lt;\nmore <b>b</b>\n</details>\nAfter", [[false, "T", "<p>Body **x** &lt; more b</p>"]]],
  ])("folds: %s", (_what, md, expected) => {
    expect(folds(md)).toEqual(expected);
    sameWords(md);
  });

  it("keeps the text after a section in its block", () => {
    const root = page("<details><summary>T</summary>Body</details>\nAfter **x**\n\nend");
    expect(root.textContent!.trim().split(/\s*\n\s*/)).toEqual(["T", "Body", "After **x**", "end"]);
    expect(root.querySelector("details")!.textContent).not.toContain("After");
  });

  // As it was before: the tags go and what's between them stays, as with any raw HTML.
  it.each([
    ["never closed", `${T}x`],
    ["closed in a paragraph", `${T}x</details>\n\ny\n\n</details>`],
    ["closed in a list in it", `${T}- x\n\n  </details>\n\n</details>`],
    ["closed outside the list it opens in", "- a\n\n  <details>\n  <summary>T</summary>\n\nx\n\n</details>"],
    ["opened in a paragraph", "x <details>\n\ny\n\n</details>"],
    ["an attribute", '<details class="a">\n<summary>T</summary>\n\nx\n\n</details>'],
    ["a handler", '<details open ontoggle="alert(1)">\n<summary>T</summary>\n\nx\n\n</details>'],
    ["an attribute, and no summary", '<details class="a">\n\nx\n\n</details>'],
    ["an end in a block that isn't shown", '<details>\n\nx\n\n<p align="left"></p></details>'],
    ["an attribute on the summary, in a block of its own", '<details>\n\n<summary class="a">T</summary>\n\nx\n\n</details>'],
    ["a summary that starts with its end", "<details></summary>T</summary>\n\nx\n\n</details>"],
    ["a section that a summary's end cuts", "<details>\n<summary>A<details>in</summary></details>\n\nx\n\n</details>"],
    ["an attribute on the summary", '<details>\n<summary onclick="alert(1)">T</summary>\n\nx\n\n</details>'],
    ["another tag beside it", "<details>\n<summary>T <img src=x onerror=alert(1)></summary>\n\nx\n\n</details>"],
    ["an attribute on a mark", '<details>\n<summary><b style="x">T</b></summary>\n\nx\n\n</details>'],
    ["a link in the summary", '<details>\n<summary><a href="javascript:alert(1)">T</a></summary>\n\nx\n\n</details>'],
    ["a comment in the summary", "<details>\n<summary>T<!-- c --></summary>\n\nx\n\n</details>"],
    ["a comment a browser ends sooner", "<!-- --!> <details> -->\n\n<details>\n<summary>T</summary>\n\nx\n\n</details>"],
    ["two summaries", "<details>\n<summary>A</summary>\n<summary>B</summary>\n\nx\n\n</details>"],
    ["a summary after its text", "<details>\n\nx\n\n<summary>T</summary>\n\n</details>"],
    ["a summary after its text, in one block", "<details>x<summary>T</summary>\n\nx\n\n</details>"],
    ["a summary in a summary", "<details>\n<summary><summary>T</summary>\n\nx\n\n</details>"],
    ["a summary's end alone", "<details>\nT</summary>\n\nx\n\n</details>"],
    ["a summary never closed", "<details>\n<summary>T\n\nx\n\n</details>"],
    ["an end before a start", "</details>\n\nx\n\n<details>\n\ny"],
    ["a summary over a blank line", "<details>\n<summary>\n\nT\n\n</summary>\n\nx\n\n</details>"],
    ["a summary alone", "<summary>T</summary>\n\nx"],
    ["in a raw block of another tag", "<div><details>\n<summary>T</summary></div>\n\nx\n\n</details>"],
    ["a tag that never ends", "<details>\n<summary>T</summary>\n<details\n\nx\n\n</details>"],
    ["text a browser reads as no tags", "<details>\n<textarea></details></textarea>\n\nx\n\n</details>"],
  ])("isn't proved, and shows as before: %s", (_what, md) => {
    const root = page(md);
    expect(root.querySelector("details, summary, img, b, a"), root.innerHTML).toBeNull();
    expect(root.textContent).toMatch(/[xT]/);
    sameWords(md);
  });

  it("folds sixteen deep, and shows what's deeper in the sixteenth", () => {
    for (const deep of [16, 17, 40]) {
      const root = page(`${"<details>\n\n".repeat(deep)}x\n\n${"</details>\n\n".repeat(deep)}`);
      expect(root.querySelectorAll("details").length).toBe(16);
      expect(root.querySelector("p")!.closest("details")!.querySelector("details")).toBeNull();
    }
  });

  // One that isn't proved is as it was before; those beside it, around it and in it still fold.
  it.each([
    ["an attribute", '<details class="a" title="</details>">\n<summary>U</summary>\n\ny\n\n</details>'],
    ["a picture in its summary", '<details>\n<summary><img src="x" alt="">U</summary>\n\ny\n\n</details>'],
    ["a link in its summary", '<details>\n<summary><a href="https://e.example/?a=<b>">U</a></summary>\n\ny\n\n</details>'],
    ["a comment in its block", "<details>\n<!-- </details> -->\n<summary>U</summary>\n\ny\n\n</details>"],
    ["a heading for its summary", "<details>\n<summary>\n\n### U\n\n</summary>\n\ny\n\n</details>"],
    ["two summaries", "<details>\n<summary>U</summary>\n<summary>V</summary>\n\ny\n\n</details>"],
    ["one in a list, never closed", "- <details>\n\n  y"],
    ["an end too many", "y\n\n</details>"],
  ])("fails alone: %s", (what, bad) => {
    const good = `${T}x\n\n</details>`;
    const ours = [false, "T", "<p>x</p>"];
    for (const md of [`${good}\n\n${bad}`, `${bad}\n\n${good}`]) {
      expect(folds(md), md).toEqual([ours]);
      expect(page(md).textContent, md).toContain("y");
      sameWords(md);
    }
    if (what === "an end too many") return;
    // Around it, and in it.
    const root = page(`${T}${bad}\n\nz\n\n</details>`);
    expect([...root.querySelectorAll("details")].map((d) => [d.querySelector("summary")!.textContent!.trim(), /y[^]*z/.test(d.textContent!)])).toEqual([["T", true]]);
    if (bad.endsWith("</details>")) expect(folds(bad.replace("\n\ny", `\n\n${good}\n\ny`))).toEqual([ours]);
  });

  it("shows no text of a raw block's section that isn't proved, as before, beside one that is", () => {
    const root = page("<details><summary>T</summary>in</details> between <details><summary>U</summary>lost\n\ny");
    expect(root.querySelectorAll("details").length).toBe(1);
    expect(root.textContent!.split(/\s+/).filter(Boolean)).toEqual(["T", "in", "between", "y"]);
  });

  // The page and its snippet read one tree, so a word lost from both passes `sameWords`.
  it("loses no word of a well-formed section, however its lines are laid out", { timeout: 120_000 }, async () => {
    let seed = 11;
    let made = 0;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
    for (let i = 0; i < 2000; i++) {
      let n = 0;
      const gap = () => ["", "\n", "\n\n", "\n\n"][rnd(4)]!;
      const text = () => (rnd(3) === 0 ? "" : `w${n++}${rnd(2) ? ` w${n++}` : ""}`);
      const section = (deep: number): string => {
        let md = `${gap()}<details${rnd(4) ? "" : " open"}>${gap()}`;
        if (rnd(4)) md += `<summary>w${n++}</summary>${gap()}`;
        for (let k = rnd(3); k >= 0; k--) md += text() + gap() + (deep < 3 && !rnd(3) ? section(deep + 1) : "");
        return `${md}${gap()}</details>${gap()}`;
      };
      const md = `${section(0)}\n\nw${n++}`;
      const root = page(md);
      // An inline tag proves nothing: a page with one is as it was before, its raw blocks' text gone.
      if (root.querySelectorAll("details").length !== md.split("<details").length - 1) continue;
      made++;
      expect(root.textContent!.match(/w\d+/g), md).toEqual(Array.from({ length: n }, (_, k) => `w${k}`));
      if (i % 100 === 0) await new Promise((r) => setImmediate(r)); // happy-dom keeps each tree till the task ends
    }
    expect(made).toBeGreaterThan(500);
  });

  it("needs its summary before a section in it, and leaves a block with none proved as it was", () => {
    expect(folds("<details>\n\n<details>\n\nin\n\n</details>\n\n<summary>T</summary>\n\n</details>")).toEqual([[false, "Details", "<p>in</p>"]]);
    expect(page("<summary>lost</summary>\n<details>\n\ny").textContent!.trim()).toBe("y");
  });

  it("isn't cut by a tag whose name only starts as one of the two", () => {
    expect(folds(`${T}x <details-menu>y</details-menu> <summary2>\n\n</details>`)).toEqual([[false, "T", expect.stringContaining("y")]]);
  });

  it("isn't cut by one never closed around it, or one whose summary holds it", () => {
    expect(folds("<details>\n<summary>A<details>in</details></summary>\n\nx\n\n</details>")).toEqual([[false, "Details", "<p>in</p>"]]);
    expect(folds(`<details>\n<summary>U</summary>\n\ny\n\n${T}x\n\n</details>`)).toEqual([[false, "T", "<p>x</p>"]]);
  });

  it("leaves a quote in it a quote, as GitHub does", () => {
    const root = page(`${T}> [!NOTE]\n> in\n\n</details>\n\n> [!TIP]\n> out`);
    expect(root.querySelector("details blockquote")!.textContent!.trim()).toMatch(/^\[!NOTE\]\s+in$/);
    expect([...root.querySelectorAll(".dw-admonition")].map((b) => b.textContent!.trim())).toEqual([expect.stringMatching(/^Tip\s*out$/)]);
  });

  it("nests with Docusaurus's boxes, and with one that crosses it, the box stays text", () => {
    const inside = page(`${T}:::note\n\nx\n\n:::\n\n</details>`);
    expect(inside.querySelector("details > .dw-admonition")).not.toBeNull();
    const around = page(`:::note\n\n${T}x\n\n</details>\n\n:::`);
    expect(around.querySelector(".dw-admonition details")).not.toBeNull();
    for (const md of [`:::note\n\n${T}x\n\n:::\n\n</details>`, `${T}:::note\n\nx\n\n</details>\n\n:::`, `${T}:::note\n\nx\n\n</details>\n\ny`, `${T}:::note\n\nx\n\n</details>\n\n${T}y\n\n:::\n\n</details>`]) {
      const root = page(md);
      expect(root.querySelector(".dw-admonition"), md).toBeNull();
      expect(root.querySelector("details"), md).not.toBeNull();
      expect(root.textContent, md).toContain(":::note");
    }
    // The box around one that crosses stays text too; the one after it doesn't.
    const mixed = page(`::::tip\n\n${T}:::note\n\nx\n\n</details>\n\n:::\n\n::::\n\n:::info\n\nz\n\n:::`);
    expect([...mixed.querySelectorAll(".dw-admonition")].map((b) => b.className)).toEqual(["dw-admonition dw-admonition-info"]);
  });
});
