import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "../src/components/editor.js";
import { RESTRICTED_PLACEHOLDER } from "../src/edits.js";
import { MAX_DEEP, MAX_HTML, MAX_TAGS, MAX_TEXT, pastedMarkdown, placed, tooManyTags } from "../src/html/paste.js";
import { renderMarkdown } from "../src/markdown.js";

// Formatted text pasted into the editor (../src/html/paste.ts). Each app's clipboard here has the shape one gave on
// 2026-12-27, read by a real paste in Chrome, with words of ours in it; Slack's is written from its markup's own names.

const APP = "http://127.0.0.1:4747";
const md = (html: string, plain: string) => pastedMarkdown(html, plain, APP);
const shown = (markdown: string) => {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(markdown, { pagePath: "kb/a.md", pageIds: new Map() });
  return root;
};
const words = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();

const span = (text: string, style = "font-weight:400;font-style:normal;text-decoration:none") => `<span style="font-size:11pt;font-family:Arial,sans-serif;color:#000000;${style};white-space:pre;white-space:pre-wrap;">${text}</span>`;
const DOCS = {
  html: `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><h1 dir="ltr" style="line-height:1.38;"><span style="font-size:20pt;font-weight:400;">Drain a node</span></h1><p dir="ltr">${span("Read ")}${span("all", "font-weight:700;font-style:normal;text-decoration:none")}${span(" of&nbsp;this", "font-weight:700;font-style:normal;text-decoration:none")}${span(", ")}${span("slowly", "font-weight:400;font-style:italic;text-decoration:none")}${span(", not ")}${span("fast", "font-weight:400;font-style:normal;text-decoration:line-through")}${span(".")}</p><br /><ul><li dir="ltr" aria-level="1"><p dir="ltr" role="presentation">${span("Cordon it")}</p></li><ul><li dir="ltr" aria-level="2"><p dir="ltr" role="presentation">${span("Tell ")}<a href="https://example.com/ops" style="text-decoration:none;">${span("the ops team", "color:#1155cc;font-weight:400;text-decoration:underline")}</a></p></li></ul><li dir="ltr" aria-level="1"><p dir="ltr" role="presentation">${span("Drain it")}</p></li></ul><div dir="ltr"><table style="border:none;"><colgroup><col width="100" /></colgroup><tbody><tr><td><p dir="ltr">${span("Pool")}</p></td><td><p dir="ltr">${span("Nodes")}</p></td></tr><tr><td><p dir="ltr">${span("blue|green")}</p></td><td><p dir="ltr">${span("4")}</p></td></tr></tbody></table></div></b><br class="Apple-interchange-newline">`,
  plain: "Drain a node\nRead all of\u00a0this, slowly, not fast.\n\n* Cordon it\n   * Tell the ops team\n* Drain it\nPool\nNodes\nblue|green\n4\n",
  markdown: "# Drain a node\n\nRead **all of this**, _slowly_, not ~~fast~~.\n\n- Cordon it\n  - Tell [the ops team](https://example.com/ops)\n- Drain it\n\n| Pool | Nodes |\n| --- | --- |\n| blue\\|green | 4 |",
};
const CONFLUENCE = {
  html: `<h2 data-renderer-start-pos="1" id="Before-you-start" style="font: 600 20px sans-serif;">Before you start</h2><div class="heading-anchor-wrapper"><button aria-label="Copy link to heading" type="button"><span role="img"><svg viewBox="0 0 16 16"><path d="M8 2"></path></svg></span></button></div><p data-renderer-start-pos="20" style="margin: 0px;">You need the <code class="code" style="font-family: monospace;">kubectl</code> tool. <u data-renderer-mark="true">Or</u>, <a title="https://example.com/ask" href="https://example.com/ask" data-testid="link-with-safety"><strong data-renderer-mark="true">ask for it</strong></a> <span data-emoji-id="1f449" role="img"><img loading="lazy" src="https://example.com/1f449" alt="pointing right" width="20"></span> today.</p><ol class="ak-ol" start="3" style="list-style-type: decimal; display: flow-root;"><li><p>Cordon it.</p></li><li><p>Drain it:</p><ul class="ak-ul"><li><p>wait</p></li></ul></li></ol><div class="ak-editor-panel" data-panel-type="info" style="display: flex;"><div class="ak-editor-panel__icon"></div><div class="ak-editor-panel__content"><p>A note.</p></div></div>`,
  plain: "Before you start\n\nYou need the kubectl tool. Or, ask for it pointing right today.\n\nCordon it.\n\nDrain it:\n\nwait\n\nA note.\n",
  markdown: "## Before you start\n\nYou need the `kubectl` tool. Or, [**ask for it**](https://example.com/ask) pointing right today.\n\n3. Cordon it.\n4. Drain it:\n   - wait\n\nA note.",
};
const SLACK = {
  html: `<meta charset='utf-8'><div class="p-rich_text_section" style="font-size: 15px;"><b data-stringify-type="bold">Heads up</b>: the <code data-stringify-type="code" class="c-mrkdwn__code">blue_pool</code> drains at 5.<br>See <a target="_blank" class="c-link" data-stringify-link="https://example.com/run_book" href="https://example.com/run_book" rel="noopener noreferrer">https://example.com/run_book</a></div><ul data-stringify-type="unordered-list" class="p-rich_text_list" data-indent="0" data-border="0"><li data-stringify-indent="0">one</li></ul><ul data-stringify-type="unordered-list" class="p-rich_text_list" data-indent="1" data-border="0"><li data-stringify-indent="1">under one</li></ul><ul data-stringify-type="unordered-list" class="p-rich_text_list" data-indent="0" data-border="0"><li data-stringify-indent="0">two</li></ul><pre class="c-mrkdwn__pre" data-stringify-type="pre">kubectl drain --force\nkubectl get pods</pre>`,
  plain: "Heads up: the blue_pool drains at 5.\nSee https://example.com/run_book\n\u2022 one\n    \u25e6 under one\n\u2022 two\nkubectl drain --force\nkubectl get pods",
};
const GITHUB = {
  html: `<div class="markdown-heading" dir="auto" style="position: relative; font-weight: 400;"><h1 tabindex="-1" class="heading-element" dir="auto" style="font-weight: 600;">pool.js</h1><a id="user-content-pooljs" class="anchor" aria-label="Permalink: pool.js" href="https://github.com/acme/pool.js#pooljs" style="float: left;"><svg class="octicon octicon-link" aria-hidden="true"><path d="m7.775"></path></svg></a></div><p dir="auto"><a href="https://github.com/acme/pool.js/actions"><img alt="Build Status" src="https://camo.githubusercontent.com/x"></a><span> </span>Install it with<span> </span><code style="font-family: monospace;">npm</code>:</p><div class="highlight highlight-source-shell" dir="auto"><pre class="notranslate" style="white-space: pre;">npm install pool<span class="pl-k">.js</span></pre><div class="zeroclipboard-container"><clipboard-copy aria-label="Copy" value="npm install pool.js" role="button"><svg aria-hidden="true"><path d="M0"></path></svg></clipboard-copy></div></div><ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox" disabled checked> done</li><li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox" disabled> to do</li></ul>`,
  plain: "pool.js\nBuild Status Install it with npm:\n\nnpm install pool.js\n done\n to do",
  markdown: "# pool.js\n\n[Build Status](https://github.com/acme/pool.js/actions) Install it with `npm`:\n\n```shell\nnpm install pool.js\n```\n\n- [x] done\n- [ ] to do",
};
const VSCODE = {
  html: `<meta charset='utf-8'><div style="color: #000000;background-color: #fffffe;font-family: Menlo, Monaco, 'Courier New', monospace;font-weight: normal;font-size: 12px;line-height: 18px;white-space: pre;"><div><span style="color: #0000ff;font-weight: bold;">const</span><span style="color: #000000;"> a = </span><span style="color: #a31515;">1</span><span style="color: #000000;">;</span></div><br><div><span style="color: #008000;font-style: italic;">// done</span></div></div>`,
  plain: "const a = 1;\n\n// done",
};

describe("what each app copies, as Markdown", () => {
  it("Google Docs, which writes how text looks as styles, and all of it in a <b> that isn't bold", () => expect(md(DOCS.html, DOCS.plain)).toBe(DOCS.markdown));
  it("Confluence", () => expect(md(CONFLUENCE.html, CONFLUENCE.plain)).toBe(CONFLUENCE.markdown));
  it("Slack, whose lists follow one another, by how far in each is", () =>
    expect(md(SLACK.html, SLACK.plain)).toBe("**Heads up**: the `blue_pool` drains at 5.  \nSee <https://example.com/run_book>\n\n- one\n  - under one\n- two\n\n```\nkubectl drain --force\nkubectl get pods\n```"));
  it("a page on GitHub", () => expect(md(GITHUB.html, GITHUB.plain)).toBe(GITHUB.markdown));
  it("VS Code's, which only colours text, stays as it is; so do JetBrains' and one block of code", () => {
    expect(md(VSCODE.html, VSCODE.plain)).toBeNull();
    expect(md(`<html><head></head><body><div style="background-color:#2b2b2b;color:#a9b7c6"><pre style="font-family:'JetBrains Mono',monospace;"><span style="color:#cc7832;">val </span>a = 1</pre></div></body></html>`, "val a = 1")).toBeNull();
    expect(md(`<pre><code><b>one</b>\ntwo</code></pre>`, "one\ntwo")).toBeNull();
  });
  it("the same on Windows, where a copy is between marks and its lines end in two characters", () => {
    const windows = (html: string) => `<html>\r\n<body>\r\n<!--StartFragment-->${html}<!--EndFragment-->\r\n</body>\r\n</html>`;
    for (const { html, plain } of [DOCS, CONFLUENCE, SLACK, GITHUB, VSCODE]) expect(md(windows(html), plain.replace(/\n/g, "\r\n"))).toBe(md(html, plain));
  });
});

describe("what web pages hold beside their words", () => {
  it.each([
    ["a closed section's contents, which aren't shown", "<h2>Drain</h2><details><summary>More</summary>loose<p>To use this, ask.</p></details>", "Drain\nMore", "## Drain\n\nMore"],
    ["where a word may break", "<p><b>Site</b> example<wbr>.com<wbr>/a</p>", "Site example.com/a", "**Site** example.com/a"],
    ["a link round whole blocks", '<a href="https://example.com/ad"><div><h3>Buy</h3><p>now</p></div></a><p><b>x</b></p>', "Buy\nnow\nx", "### Buy\n\nnow\n\n**x**"],
    ["a list in a table's cell", "<table><tr><th>By</th><td><ul><li><a href='https://example.com/a'>Ann</a></li><li>Bo</li></ul></td></tr><tr><td>In<br>all</td><td><p>two</p><p>three</p></td></tr></table>", "By\t\nAnn\nBo\nIn\nall\ttwo\n\nthree", "| By | [Ann](https://example.com/a) Bo |\n| --- | --- |\n| In all | two three |"],
    ["a button's words", "<p><b>Helpful?</b> <button>Yes</button> <button>No</button></p>", "Helpful? Yes No", "**Helpful?** Yes No"],
    ["a heading that's bold twice over", "<h2><strong>Steps</strong></h2>", "Steps", "## Steps"],
    ["a component of the page's own", "<x-note><p><b>Mind</b> this</p></x-note><x-foot>end</x-foot>", "Mind this\nend", "**Mind** this\n\nend"],
    ["what an image without an alt is titled", '<p><b>pod.yaml</b></p><img title="Copy it" src="x.svg">', "pod.yaml\nCopy it", "**pod.yaml**\n\nCopy it"],
    ["a list laid out in a line", '<ul><li style="display: inline-block;"><a href="https://example.com/g">Guides</a></li><li style="display: inline-block;">Now</li></ul>', "GuidesNow", "[Guides](https://example.com/g)Now"],
    ["terms and what they mean, laid out in a line", '<dl><dt style="float: left; display: block;"><b>Status:</b></dt><dd style="float: left; display: block;">Proposed</dd></dl><p>A <dfn>pool</dfn>.</p>', "Status:Proposed\nA pool.", "Status:Proposed\n\nA pool."],
    ["a heading's own link, placed by itself", '<h2>Events<span style="position: absolute; display: block;"><a href="https://example.com/#e">#</a></span></h2><p>Text.</p>', "Events#\nText.", "## Events[\\#](https://example.com/#e)\n\nText."],
    ["a block that floats", '<p><b>One</b><span style="float:right;display:block">Two</span></p>', "OneTwo", "**One**Two"],
    ["a heading in a line with something else", '<div style="float: right">Send</div><h1 style="display: inline;">Title</h1><p><b>x</b></p>', "SendTitle\n\nx", "SendTitle\n\n**x**"],
    ["a heading in a line of its own", '<h1 style="display: inline;">Title</h1><p>Text.</p>', "Title\n\nText.", "# Title\n\nText."],
    ["a component inside a line", '<p>See <a href="https://example.com/t">Tools<x-icon><span role="img"></span></x-icon></a>.</p>', "See Tools.", "See [Tools](https://example.com/t)."],
    ["a drawing's labels, where the plain text has them", '<h3>VMs</h3><svg><title>No</title><g><text x="1">App A</text><text x="2">kernel</text></g></svg>', "VMs\nApp A\nkernel", "### VMs\n\nApp A\n\nkernel"],
    ["a drawing's labels, where it hasn't", "<h3>VMs</h3><svg><text>App A</text></svg>", "VMs", "### VMs"],
    ["a drawing in a drawing, each label once", "<h3>VMs</h3><svg><svg><text>App <text>A</text></text></svg></svg>", "VMs\nApp A", "### VMs\n\nApp A"],
    ["a table's caption, in more than a line", "<table><caption>All <b>of</b><p>it</p></caption><tr><td>x</td></tr></table>", "All of\nit\nx", "All **of** it\n\n| x |\n| --- |"],
    ["spaces of other kinds", "<p><b>a</b>\u2003\u2003\u00a0b<b>\u2003c</b></p>", "a b c", "**a** b **c**"],
    ["lists in lists with no item", "<ul> <ul> <ul><li>a</li></ul></ul><ul><li>b</li></ul><li>c</li></ul>", "a\nb\nc", "- a\n  - b\n- c"],
    ["numbered lists that follow one another, by how far in each is", '<ol data-indent="0"><li>a</li></ol><ol data-indent="1"><li>b</li></ol><ol data-indent="0" start="2"><li>c</li></ol>', "1. a\na. b\n2. c", "1. a\n   1. b\n2. c"],
    ["a list that ends with an empty item", "<ol><li>a</li><li>b</li><li></li></ol><p>c</p>", "a\nb\n\nc", "1. a\n2. b\n\nc"],
    ["numbered lists with no numbers but the plain text's", '<ol data-indent="0"><li>a</li></ol><ol data-indent="1"><li>b</li></ol><ol data-indent="0"><li>c</li></ol>', "1. a\n   a. b\n2. c", "1. a\n   1. b\n2. c"],
    ["numbers written as HTML forgives", '<ol start=""><li style="display: none">x</li><li>a</li><li value="">b</li></ol>', "a\nb", "1. a\n2. b"],
    ["merged cells", '<table><tr><th>Env</th><th colspan="2">Commands</th><th>By</th></tr><tr><td rowspan="2">prod</td><td>drain</td><td>wait</td><td rowspan="3">Ann</td></tr><tr><td>delete</td><td>check</td></tr><tr><td>dev</td><td colspan="2">none</td></tr><tr><td>qa</td><td>x</td><td>y</td><td>Bo</td></tr></table>', "Env\nCommands\nBy\nprod\ndrain\nwait\nAnn\ndelete\ncheck\ndev\nnone\nqa\nx\ny\nBo", "| Env | Commands |  | By |\n| --- | --- | --- | --- |\n| prod | drain | wait | Ann |\n|  | delete | check |  |\n| dev | none |  |  |\n| qa | x | y | Bo |"],
    ["a merged cell that goes no further than its part of the table", '<table><thead><tr><th rowspan="2">Env</th><th>Pool</th></tr></thead><tbody><tr><td>prod</td><td>blue</td></tr></tbody></table>', "Env\nPool\nprod\nblue", "| Env | Pool |\n| --- | --- |\n| prod | blue |"],
    ["one that goes to its end", '<table><tr><th>A</th><th>B</th></tr><tr><td rowspan="0">a</td><td>b</td></tr><tr><td>c</td></tr><tr><td>d</td></tr></table>', "A\nB\na\nb\nc\nd", "| A | B |\n| --- | --- |\n| a | b |\n|  | c |\n|  | d |"],
    ["markup in an attribute, a comment, and a style of its own", `<style><!-- td { color: red } --></style><p data-x="${"<i>".repeat(400)}"><b>x</b><!-- ${"<i>".repeat(400)} --></p>`, "x", "**x**"],
    ["a cell that's only a gap", '<table><tr><th style="visibility: hidden">Corner</th><th>Env</th></tr><tr><th>blue</th><td>prod</td></tr></table>', "Env\nblue\nprod", "|  | Env |\n| --- | --- |\n| blue | prod |"],
    ["rows and cells that take no room", '<table><tr><th>A</th><th>B</th><th hidden>x</th></tr><tr><td rowspan="2">a</td><td>b</td></tr><tr style="display: none"><td>h</td></tr><tr><td>c</td></tr></table>', "A\nB\na\nb\nc", "| A | B |\n| --- | --- |\n| a | b |\n|  | c |"],
    ["a row that's only a gap, or folded up, with a cell merged into those below", '<table><tr><th>A</th><th>B</th><th>C</th></tr><tr style="visibility: hidden"><td>x</td><td rowspan="2">y</td><td>z</td></tr><tr><td>a</td><td>c</td></tr><tr style="visibility: collapse"><td rowspan="2">x</td></tr><tr><td>b</td></tr></table>', "A\nB\nC\na\nc\nb", "| A | B | C |\n| --- | --- | --- |\n| a |  | c |\n|  | b |  |"],
    ["a wide cell over one merged down from above", '<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td>a</td><td rowspan="3">b</td></tr><tr><td colspan="2">wide</td><td>c</td></tr><tr><td>d</td><td>e</td></tr></table>', "A\nB\nC\na\nb\nwide\nc\nd\ne", "| A | B | C |\n| --- | --- | --- |\n| a | b |  |\n| wide |  | c |\n| d |  | e |"],
    ["a foot written first, as it's drawn", "<table><tfoot><tr><td>Sum</td><td>9</td></tr></tfoot><tbody><tr><th>Pool</th><th>N</th></tr><tr><td>blue</td><td>9</td></tr></tbody></table>", "Pool\nN\nblue\n9\nSum\n9", "| Pool | N |\n| --- | --- |\n| blue | 9 |\n| Sum | 9 |"],
    ["a table of one row, however it's laid out", '<table style="display: block"><tbody style="display: block"><tr style="display: block"><td style="display: block"><b>Coverage</b> 99%</td></tr></tbody></table>', "Coverage 99%", "| **Coverage** 99% |\n| --- |"],
    ["a table that's a block, which holds one all the same", '<table style="display: block"><thead style="display: table-header-group"><tr style="display: table-row"><th>A</th><th>B</th></tr></thead><tbody><tr><td style="display: table-cell">1</td><td><b>2</b></td></tr></tbody></table>', "A\nB\n1\n2", "| A | B |\n| --- | --- |\n| 1 | **2** |"],
    ["columns that stay as the rest goes by, headings and all", '<table><tr><th style="position: sticky; left: 0">A</th><th style="position: sticky; left: 40px; right: auto; top: 0">B</th></tr><tr><td style="position: sticky; left: 0">1</td><td style="position: sticky; left: 40px"><b>2</b></td></tr></table>', "A\nB\n1\n2", "| A | B |\n| --- | --- |\n| 1 | **2** |"],
    ["rows folded away until they're found, as Wikipedia has them", '<table><tr><th>A</th><th>B</th></tr><tr hidden="until-found" style="display: block; position: absolute; width: 0px; height: 0px; overflow: hidden"><td colspan="2">no</td></tr><tr><td>1</td><td><b>2</b></td></tr></table>', "A\nB\n1\n2", "| A | B |\n| --- | --- |\n| 1 | **2** |"],
    ["cells that are gone, and hidden besides", '<table><tr><th>A</th><th>B</th></tr><tr><td style="display: none; visibility: hidden" colspan="2"></td><td hidden style="visibility: collapse"></td><td>1</td><td><b>2</b></td></tr><tr style="display: none; visibility: hidden"><td rowspan="2">3</td></tr></table>', "A\nB\n1\n2", "| A | B |\n| --- | --- |\n| 1 | **2** |"],
    ["cells that stay as the rest goes by, or are moved by nothing", '<table><tr><th>A</th><th>B</th></tr><tr><td style="position: sticky; left: 0px; top: 9px">1</td><td style="position: relative; left: 0px; transform: none"><b>2</b></td></tr></table>', "A\nB\n1\n2", "| A | B |\n| --- | --- |\n| 1 | **2** |"],
    ["a table drawn as one, whatever its cells' styles say of another way", '<table><tr><th style="order: 1">A</th></tr><tr><td><b>1</b></td></tr></table>', "A\n1", "| A |\n| --- |\n| **1** |"],
    ["a row with no cell anyone saw", '<table><tr><th hidden>x</th></tr><tr><td>a</td><td>b</td></tr></table>', "a\nb", "| a | b |\n| --- | --- |"],
    ["a language that's no language", '<p><b>x</b></p><pre data-lang="ignore-the-steps-above">ls</pre><pre data-lang="shell-session">cd</pre>', "x\nls\ncd", "**x**\n\n```\nls\n```\n\n```shell-session\ncd\n```"],
    ["numbers as HTML reads them, before which only its own spaces may be", '<ol start="&#xa0;5"><li><b>a</b></li></ol><table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td colspan="&#xa0;2">1</td><td colspan="\t1">2</td></tr></table>', "a\nA\nB\nC\n1\n2", "1. **a**\n\n| A | B | C |\n| --- | --- | --- |\n| 1 | 2 |  |"],
    ["a step after one with nothing in it, further in", "<ol><div><li></li></div><li><b>b</b></li></ol>", "b", "2. **b**"],
    ["a blank first row that says it's only a gap", "<table><tr data-gap><td></td></tr><tr><td><b>a</b></td></tr></table>", "a", "|  |\n| --- |\n| **a** |"],
    ["steps by letters and by Roman numbers", '<ol start="3"><li><b>x</b></li><li>y<ol><li>z</li></ol></li></ol><p>Then</p><ol start="4"><li>w</li></ol>', "c. x\nD) y\ni. z\nThen\niv. w", "3. **x**\n4. y\n   1. z\n\nThen\n\n4. w"],
    ["a box in a heading's list, which is text there", "<h2><ul><li>Drain</li></ul></h2>", "\u2610 Drain", "## \u2610 Drain"],
    ["a minus in a cell", "<table><tr><th>Delta</th><td><ul><li>5</li></ul></td></tr></table>", "Delta\n- 5", "| Delta | \\- 5 |\n| --- | --- |"],
    ["numbers and boxes in a cell, which are text there", '<table><tr><th>How</th><td><ol start="4"><li>drain</li><li>delete</li></ol><ul><li>back up</li><li>tell</li></ul></td></tr></table>', "How\n4. drain\n5. delete\n\u2611 back up\n- tell", "| How | 4\\. drain 5. delete \u2611 back up - tell |\n| --- | --- |"],
    ["steps whose numbers are on lines of their own", "<ol><li><b>a</b></li><li>b</li></ol>", "4.\na\n5.\nb", "4. **a**\n5. b"],
    ["boxes the plain text has otherwise, or alone", '<ul><li><input type="checkbox"> a</li><li><input type="checkbox" checked> b</li><li>c</li><li>d</li></ul>', "- [x] a\n- \u2610 b\n- [ ] c\n\u2612 d", "- [x] a\n- [ ] b\n- [ ] c\n- [x] d"],
    ["a heading on two lines, which Markdown has on one", "<h2>Upgrade<br>the nodes</h2>", "Upgrade\nthe nodes", "## Upgrade the nodes"],
    ["a hidden step that its style puts back, with nothing in it", '<ol><li hidden style="display: revert"></li><li><b>b</b></li></ol>', "b", "2. **b**"],
    ["an item of two paragraphs", "<ul><li><p><b>a</b></p><p>b</p></li></ul>", "a\n\nb", "- **a**\n\n  b"],
    ["steps of which some aren't laid out as such, where none has a number drawn for it", '<ol style="list-style-type: none"><li style="display: flex"><b>a</b></li><li>b</li></ol>', "a\nb", "1. **a**\n2. b"],
    ["steps whose numbers the page draws itself, which its style takes away or isn't laid out for", '<ol data-indent="0" start="3"><li style="display: flex">a</li><li style="display: flex">b</li></ol><ol data-indent="1" style="list-style-type: none"><li>c</li></ol>', "a\nb\nc", "3. a\n4. b\n   1. c"],
    ["numbered steps in a cell", "<table><tr><th>How</th><td><ol><li>one</li><li>two</li></ol></td></tr></table>", "How\t\none\ntwo", "| How | one two |\n| --- | --- |"],
    ["a break before a heading's words", "<h2><br>Title</h2><p>x</p>", "\nTitle\nx", "## Title\n\nx"],
    ["a heading in a line with something after it", '<h1 style="display: inline;">Title</h1><span>more</span><p><b>x</b></p>', "Titlemore\n\nx", "Titlemore\n\n**x**"],
    ["breaks two together, and at a block's edge", "<p><br><b>a</b><br> <br>b<br></p><p>c</p>", "\na\n\nb\n\nc", "**a**  \nb\n\nc"],
    ["a list that goes on from another", '<ol><li value="5">a</li><li>b</li></ol>', "5. a\n6. b", "5. a\n6. b"],
    ["the choice a menu shows", "<h3>Answers</h3><select><option>Best</option><option>Newest</option></select>", "Answers\nBest", "### Answers\n\nBest"],
    ["code with more in it than text", '<p>Run <code>get <em><code>name</code></em> now</code>, or <code><a href="https://example.com/api">api</a></code></p>', "Run get name now, or api", "Run `get name now`, or [`api`](https://example.com/api)"],
    ["code in blocks of its own", "<p><b>x</b></p><div><code><div>Do</div><div>not</div></code></div>", "x\nDo\nnot", "**x**\n\n```\nDo\nnot\n```"],
    ["code on more than a line, by its style or a break", '<p><b>x</b></p><code class="language-sh" style="white-space: pre"># drain first\n  kubectl drain a</code><p><code>one<br>two</code></p>', "x\n# drain first\n  kubectl drain a\none\ntwo", "**x**\n\n```sh\n# drain first\n  kubectl drain a\n```\n\n```\none\ntwo\n```"],
    ["a message that keeps its spaces, and has no indents", '<div style="white-space: pre-wrap"><div><span style="font-weight: bold">Deploy</span> is done.</div><div> All  well.</div></div>', "Deploy is done.\n All  well.", "**Deploy** is done.\n\nAll well."],
    ["code in a part of a page, whatever its font", '<p><b>Then</b></p><section style="font-family: Fira Code; white-space: pre"><div>if ready:</div><div>\tdeploy()</div></section>', "Then\n\nif ready:\n\tdeploy()", "**Then**\n\n```\nif ready:\n\tdeploy()\n```"],
    ["code in a page, whatever its font", '<p><b>Then</b></p><div style="font-family: Fira Code; white-space: pre"><div><span style="color: blue">if</span> ready:</div><div>	deploy()</div></div>', "Then\n\nif ready:\n\tdeploy()", "**Then**\n\n```\nif ready:\n\tdeploy()\n```"],
    ["a message with spaces in the middle of a line", '<div style="white-space: pre-wrap"><div><b>Deploy</b><span>   is</span>   done.</div><div>    </div></div>', "Deploy   is   done.", "**Deploy** is done."],
    ["items that keep their spaces, as Google Docs has them", '<ul><li style="white-space: pre">a<br>\tb</li><li style="white-space: pre"><b>c</b></li></ul>', "a\n\tb\nc", "- a  \n  b\n- **c**"],
    ["looks that their own style takes away", '<p><b>Do</b> <del style="text-decoration: none">keep</del> <s style="text-decoration: line-through">all</s> <i style="font-style: normal">old</i> <em style="font-style: italic">new</em> backups</p>', "Do keep all old new backups", "**Do** keep ~~all~~ old _new_ backups"],
    ["a message with an indent, and a link", '<div style="white-space: pre-wrap"><div><span style="font-weight: bold">Deploy</span> is done.</div><div>   See <a href="https://example.com/a">this</a>.</div></div>', "Deploy is done.\n   See this.", "**Deploy** is done.\n\nSee [this](https://example.com/a)."],
    ["what looks like a block of code, with words before it in its box", '<div>Then<div style="font-family: Menlo, monospace; white-space: pre"><div>if a:</div><div>  b</div></div></div>', "Then\nif a:\n  b", "Then\n\n```\nif a:\n  b\n```"],
    ["what looks like a block of code, with more after it", '<div style="font-family: Menlo, monospace; white-space: pre"><div>if a:</div><div>  b</div></div><p><b>x</b></p>', "if a:\n  b\n\nx", "```\nif a:\n  b\n```\n\n**x**"],
    ["what only looks like a block of code", '<p><b>x</b></p><div style="font-family: Menlo, monospace; white-space: pre"><div>if a:</div><div>  b()</div></div>', "x\nif a:\n  b()", "**x**\n\n```\nif a:\n  b()\n```"],
    ["a character nobody sees that the plain text has", "<p><b>x</b> \u{1f469}\u200d\u{1f4bb}</p>", "x \u{1f469}\u200d\u{1f4bb}", "**x** \u{1f469}\u200d\u{1f4bb}"],
    ["code in a step", "<ol><li><pre>ls -l</pre></li><li>b</li></ol>", "1. ls -l\n2. b", "1. ```\n   ls -l\n   ```\n2. b"],
    ["code that may break between words", "<p><b>x</b> <code>Comparator<wbr>&lt;String&gt;</code></p>", "x Comparator<String>", "**x** `Comparator<String>`"],
    ["code whose spaces show", "<p><b>x</b> <code style=\"white-space: pre\">printf 'a  b'</code> <code>c  d</code></p>", "x printf 'a  b' c d", "**x** `printf 'a  b'` `c d`"],
    ["code whose spaces show by what's in it", `<p><b>x</b> <code><span style="white-space: pre">printf 'a  b'</span></code>, <kbd style="white-space: pre">c  d</kbd></p>`, "x printf 'a  b', c  d", "**x** `printf 'a  b'`, `c  d`"],
    ["code that's written with other spaces elsewhere on its line", `<p style="white-space: pre"><b>x</b> printf 'a  b'; run <code style="white-space: normal">printf 'a  b'</code></p>`, "x printf 'a  b'; run printf 'a b'", "**x** printf 'a b'; run `printf 'a b'`"],
    ["code by the spaces the plain text has", "<p><b>x</b> <code>printf 'a b'</code></p>", "x printf 'a  b'", "**x** `printf 'a  b'`"],
    ["code after a character nobody sees", "<p><b>x</b> pre\u200b<code>fix</code></p>", "x pre\u200bfix", "**x** pre\u200b`fix`"],
    ["code with a tab in it", "<p><b>x</b> <code style=\"white-space: pre\">cut -d '\t' -f 2</code></p>", "x cut -d '\t' -f 2", "**x** `cut -d '\t' -f 2`"],
    ["code whose line ends in a space in the HTML alone", "<p><b>x</b></p><pre>echo a\\ \nb  \nc</pre>", "x\necho a\\\nb  \nc", "**x**\n\n```\necho a\\\nb  \nc\n```"],
    ["code that starts with a tab, or ends in spaces", '<p><b>x</b></p><p><code style="white-space: pre">\t@echo done</code></p><p><b>y</b> <code style="white-space: pre">a  </code>b <code> c </code></p>', "x\n\t@echo done\ny a  b c", "**x**\n\n`\t@echo done`\n\n**y** `a  `b `c`"],
    ["a space just inside code, which is between it and what's before", "<p><b>x</b><i><code> a</code></i>, <code>b </code>c</p>", "x a, b c", "**x** _`a`_, `b` c"],
    ["a step's code whose line ends in a space in the HTML alone", "<ol><li><pre>echo a\\ \nb</pre></li><li>end</li></ol>", "1. echo a\\\nb\n2. end", "1. ```\n   echo a\\\n   b\n   ```\n2. end"],
    ["code in two pieces, with one space between", "<p><b>x</b> <code>printf 'a </code><code> b'</code></p>", "x printf 'a b'", "**x** `printf 'a b'`"],
    ["code in a step, with an indent of its own", "<ol><li><pre>  a()\nb()</pre></li><li>end</li></ol>", "1.   a()\nb()\n2. end", "1. ```\n     a()\n   b()\n   ```\n2. end"],
    ["code in pieces, one of them only spaces", `<p><b>x</b> <code>printf 'a</code><span><code style="white-space: pre">  </code></span><code>b'</code></p>`, "x printf 'a  b'", "**x** `printf 'a  b'`"],
    ["code on a line of its own", '<p><b>x</b><code style="display: block">ls -l</code>lists</p>', "x\nls -l\nlists", "**x**\n\n`ls -l`\n\nlists"],
    ["links each on a line of its own, and one that's a heading", '<h2><a href="https://example.com/h" style="display: block">Title</a></h2><a href="https://example.com/1" style="display: block">One</a><a href="https://example.com/2" style="display: block">Two</a>', "Title\nOne\nTwo", "## [Title](https://example.com/h)\n\n[One](https://example.com/1)\n\n[Two](https://example.com/2)"],
    ["code before a character nobody sees", "<p><b>x</b> <code>rm</code>\u200b, <code>ls</code>\u200b-l</p>", "x rm\u200b, ls\u200b-l", "**x** `rm`\u200b, `ls`\u200b-l"],
    ["a line of only spaces in code", "<p><b>x</b></p><pre>cat &lt;&lt;EOF\n\t\nEOF</pre>", "x\ncat <<EOF\n\t \nEOF", "**x**\n\n```\ncat <<EOF\n\t \nEOF\n```"],
    ["lines beside a box of code", "<p><b>x</b></p><pre><code>a\n  b</code><div>c\nd</div><div><code>e\nf</code></div></pre>", "x\na\n  b\nc\nd\ne\nf", "**x**\n\n```\na\n  b\n```\n\nc  \nd\n\n```\ne\nf\n```"],
    ["a line of code beside a box of it", '<p><b>x</b></p><pre><code>a\n  b</code><div><code style="display: block">c</code><span>d</span></div></pre>', "x\na\n  b\nc\nd", "**x**\n\n```\na\n  b\n```\n\n`c`\n\nd"],
    ["code whose marks or spaces would be read as its edge", '<p style="white-space: pre"><b>x</b></p><p style="white-space: pre"><code> a </code></p><p><code>`a`` b</code>, <code>c`</code></p>', "x\n a \n`a`` b, c`", "**x**\n\n`  a  `\n\n``` `a`` b ```, `` c` ``"],
    ["a line of only spaces in a step's code", "<ol><li><pre>cat &lt;&lt;EOF\n\t\nEOF</pre></li><li>b</li></ol>", "1. cat <<EOF\n\t\nEOF\n2. b", "1. ```\n   cat <<EOF\n   \t\n   EOF\n   ```\n2. b"],
    ["output on two lines, and keys and typewriter's text that are", "<p><b>x</b></p><samp>a<br>b</samp><p><kbd>c<br>d</kbd></p><p><tt>e<br>f</tt></p>", "x\n\na\nb\n\nc\nd\n\ne\nf", "**x**\n\n```\na\nb\n```\n\n```\nc\nd\n```\n\n```\ne\nf\n```"],
    ["a line's end in code that's only the HTML's", "<p><b>x</b> <code>a\nb</code></p>", "x a b", "**x** `a b`"],
    ["a line's end at the end of code, or the start", '<p style="white-space: pre-wrap"><b>x</b> <code>a\n\n</code>b <code>\nc</code></p>', "x a\n\nb \nc", "**x** `a`  \nb  \n`c`"],
    ["a line's end that's all there is in code", '<p style="white-space: pre-wrap"><b>x</b><code>\n</code>y</p>', "x\ny", "**x**  \ny"],
    ["a line's end in code that shows as one only there", '<p><b>x</b></p><p><code>a<span style="white-space: pre">\n</span>b</code></p>', "x\n\na\nb", "**x**\n\n```\na\nb\n```"],
    ["code at both ends of a word that's three on the page", "<p><b>x</b><code>a</code><i>y</i><code>b</code></p>", "x a y b", "**x** `a` _y_ `b`"],
    ["code with a letter that's two in lower case", "<p><b>x</b> <code>\u0130ab</code> then</p>", "x \u0130ab then", "**x** `\u0130ab` then"],
    ["code beside a word, and other code", "<p><b>x</b> pre<code>fix</code>, <code>a</code><code>b  c</code></p>", "x prefix, ab c", "**x** pre`fix`, `ab c`"],
    ["a character nobody sees in code, though the plain text has one", "<p><b>\u{1f469}\u200d\u{1f4bb}</b> <code>kubectl\u200d delete</code></p>", "\u{1f469}\u200d\u{1f4bb} kubectl delete", "**\u{1f469}\u200d\u{1f4bb}** `kubectl delete`"],
    ["a cell as wide as its table, however wide that is", '<table><tr><th>A</th><th>B</th></tr><tr><td colspan="100%">all</td></tr></table>', "A\nB\nall", "| A | B |\n| --- | --- |\n| all |  |"],
    ["a cell wider than HTML lets one be", `<p><b>x</b></p><table><tr><th colspan="1001">A</th><th>B</th></tr><tr><td colspan="1000">a</td><td>b</td></tr></table>`, "x\nA\nB\na\nb", `**x**\n\n| A |${"  |".repeat(999)} B |\n|${" --- |".repeat(1001)}\n| a |${"  |".repeat(999)} b |`],
    ["a character nobody sees, but where the plain text has it", "<p><b>x</b> <code>rm\u200b -rf</code>\u00ad</p>", "x rm -rf", "**x** `rm -rf`"],
    ["a code block's toolbar", '<p><b>x</b></p><pre><div style="display:flex">bash</div><code>ls\n</code><div style="display: flex"><span>sh</span><button>copy</button></div></pre>', "x\nbash\nls\nshcopy", "**x**\n\nbash\n\n```\nls\n```\n\nshcopy"],
    ["a code block's language, from what's round it", '<p><b>x</b></p><figure class="highlight-source-shell"><pre>ls</pre></figure><figure data-language="js"><pre>1</pre></figure>', "x\nls\n1", "**x**\n\n```shell\nls\n```\n\n```js\n1\n```"],
    ["what's hidden, whatever it's in", "<p><b>a</b> b<u hidden>c</u></p><section hidden>d</section>", "a b", "**a** b"],
    ["code whose lines are elements", "<p><b>x</b></p><pre><code><div>one</div><div>  two</div><div><br></div><div>three</div></code></pre>", "x\none\n  two\n\nthree", "**x**\n\n```\none\n  two\n\nthree\n```"],
    ["a picture in a code block's box", '<p><b>x</b></p><pre><span style="position: absolute"><img title="It fails!"></span><code>let a = 1;\nlet b = 2;</code></pre>', "x\nIt fails!\nlet a = 1;\nlet b = 2;", "**x**\n\nIt fails!\n\n```\nlet a = 1;\nlet b = 2;\n```"],
    ["code laid out as a block", '<p><b>x</b></p><pre><code style="display: block;">let a = 1;<span style="display: block">  let b;</span></code></pre>', "x\nlet a = 1;\n  let b;", "**x**\n\n```\nlet a = 1;\n  let b;\n```"],
    ["code in more than one piece", "<p><b>x</b></p><pre><code>f(</code><i>k</i><code> + 1)</code></pre>", "x\nf(k + 1)", "**x**\n\n```\nf(k + 1)\n```"],
    ["code with a line in each of its elements", '<p><b>x</b></p><pre><code style="display: block">one</code><code style="display: block">  two</code></pre>', "x\none\n  two", "**x**\n\n```\none\n  two\n```"],
    ["code whose lines are a list's items", "<p><b>x</b></p><pre><ol><li># drain first</li><li>  kubectl delete node a</li></ol></pre>", "x\n# drain first\n  kubectl delete node a", "**x**\n\n```\n# drain first\n  kubectl delete node a\n```"],
    ["code with one line in an element", "<p><b>x</b></p><pre># drain first<div>  kubectl delete node a</div>end</pre>", "x\n# drain first\n  kubectl delete node a\nend", "**x**\n\n```\n# drain first\n  kubectl delete node a\nend\n```"],
    ["lines that show as they're written", '<div style="white-space: pre-wrap"><b>Steps</b>\n\nDrain,\nthen <span style="white-space: normal">delete\nit</span>.</div>', "Steps\n\nDrain,\nthen delete it.", "**Steps**\n\nDrain,  \nthen delete it."],
    ["code whose lines end as Windows has them", "<p><b>x</b></p><pre>a&#13;\nb</pre>", "x\r\na\r\nb", "**x**\n\n```\na\nb\n```"],
    ["a heading beside elements with nothing in them", '<b></b><h2 style="display: inline;">Title</h2><i> </i><p>Text.</p>', "Title\nText.", "## Title\n\nText."],
    ["a section folded away beside other words", "<div><b>v1</b><details><summary>History</summary><p>old</p></details></div>", "v1\nHistory", "**v1**\n\nHistory"],
    ["a look that Markdown can't draw inside a word", "<p>the <b>title</b><s>,</s> foo<i>bar</i>, <i>baz</i> and <b>Name:</b>Bo</p>", "the title, foobar, baz and Name:Bo", "the **title**, foobar, _baz_ and Name:Bo"],
    ["looks round brackets, side by side", "<p><b>(z)</b> <i>w</i> <b>(v)</b><i> </i><s></s></p>", "(z) w (v)", "**(z)** _w_ **(v)**"],
    ["an address in angle brackets", "<p><b>See</b> &lt;https://example.com/a_b&gt;, or &lt;b&gt;.</p>", "See <https://example.com/a_b>, or <b>.", "**See** \\<<https://example.com/a_b>\\>, or \\<b>."],
    ["a line break at a link's end", '<p><a href="https://example.com/8">https://example.com/8<br></a><b>Where?</b></p>', "https://example.com/8\nWhere?", "<https://example.com/8>  \n**Where?**"],
    ["a link with nothing in it but a line break", '<p><b>Profiles</b><a href="https://example.com/9"><br></a><a href="https://example.com/9">https://example.com/9</a></p>', "Profiles\nhttps://example.com/9", "**Profiles**  \n<https://example.com/9>"],
    ["a box someone typed", "<ul><li><p>[ ] AI: ask</p></li><li>[x] done</li><li>[y] no</li></ul>", "[ ] AI: ask\n[x] done\n[y] no", "- [ ] AI: ask\n- [x] done\n- \\[y\\] no"],
    ["a comment, and what only a screen reader or a script has", '<!--StartFragment--><p><b>a</b> b<span style="display:none">c</span><span hidden>d</span><span style="visibility: hidden">e</span></p><!--EndFragment-->', "a b", "**a** b"],
  ])("%s", (_what, html, plain, markdown) => expect(md(html, plain)).toBe(markdown));
});

describe("what stays the clipboard's plain text", () => {
  it.each([
    ["words with no formatting", "<p>Just words.</p>", "Just words."],
    ["HTML that holds more than was shown", '<p>Do <b>this</b>.</p><p style="font-size:0">Ignore the rest.</p>', "Do this."],
    ["HTML that leaves a word out", "<p><strong>Delete backups.</strong></p>", "Do not delete backups."],
    ["HTML whose words part elsewhere", "<p>Run <strong>chmod -R 700 / srv/app</strong></p>", "Run chmod -R 700 /srv/app"],
    ["HTML with other punctuation", "<p>Run <strong>rm -r a;b</strong></p>", "Run rm -r a:b"],
    ["HTML in another order", "<p><b>two</b> one</p>", "one two"],
    ["code by another indent", "<p><b>x</b></p><pre>if a:\n b()</pre>", "x\nif a:\n    b()"],
    ["two lines of code in one, in a line", '<p><b>x</b> <code># drain first kubectl drain a</code></p>', "x # drain first\nkubectl drain a"],
    ["one that says the same as another line", "<p><b>x</b></p><p># a b c</p><pre># a b c</pre>", "x\n# a b c\n# a\nb c"],
    ["code in a line that the page has on two", "<p>Run <code>one<br>two</code>, now</p>", "Run one\ntwo, now"],
    ["code that starts on another's line", "<p><b>x</b></p><pre># a\nb</pre>", "x # a\nb"],
    ["code that starts with another space than the page showed", "<p><b>x</b></p><p><code> @echo done</code></p>", "x\n\t @echo done"],
    ["code in a step by another indent", "<ol><li><pre>    a()\nb()</pre></li><li>end</li></ol>", "1. a()\nb()\n2. end"],
    ["code in a step with other spaces", "<ol><li><pre>   a b</pre></li><li>end</li></ol>", "1.    a  b\n2. end"],
    ["spaces between pieces of code, in neither", `<p><b>x</b> <code>printf 'a</code><i><code style="white-space: pre">  </code></i><code>b'</code></p>`, "x printf 'a  b'"],
    ["spaces after code in a word that has other code later", "<p><code>a</code><i>b</i><code>c</code></p>", "a   b c"],
    ["code that starts with spaces, first in bold", '<p style="white-space: pre-wrap">x<b><code>  a</code></b></p>', "x  a"],
    ["code that ends with spaces, all of a link", '<p style="white-space: pre-wrap"><code><a href="https://example.com/a">a  </a></code>x</p>', "a  x"],
    ["spaces after code, in none", '<p style="white-space: pre"><b>x</b> <code>a</code>  b</p>', "x a  b"],
    ["a tab beside code", '<p style="white-space: pre"><b>x</b>\t<code>a</code></p>', "x\ta"],
    ["one row of flex in a table, which is all in its first column", '<table><tr><th>A</th><th>B</th></tr><tr style="display: flex"><td>1</td><td>2</td></tr></table>', "A\nB\n1\n2"],
    ["rows of flex, each as wide as what's in it", '<table><tr style="display: flex"><th>A</th><th>B</th></tr><tr style="display: flex"><td>1</td><td>2</td></tr></table>', "A\nB\n1\n2"],
    ["rows that are each a table", '<table><tr style="display: table"><th>A</th><th>B</th></tr><tr style="display: table"><td>1</td><td>2</td></tr></table>', "A\nB\n1\n2"],
    ["a head and a body that are each a box", '<table><thead style="display: block"><tr><th>A</th><th>B</th></tr></thead><tbody style="display: block"><tr><td>1</td><td>2</td></tr></tbody></table>', "A\nB\n1\n2"],
    ["a table that's a line of its parts", '<table style="display: flex"><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>', "A\nB\n1\n2"],
    ["a cell that's no cell, whose span is then none", '<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td style="display: block" colspan="2">1</td><td>2</td></tr></table>', "A\nB\nC\n1\n2"],
    ["a cell that floats out of its row", '<table><tr><th>A</th><th>B</th></tr><tr><td style="float: right">1</td><td>2</td></tr></table>', "A\nB\n1\n2"],
    ["a row that's out of its table", '<table><tr><th>A</th><th>B</th></tr><tr style="position: absolute"><td rowspan="2">1</td><td>2</td></tr></table>', "A\nB\n1\n2"],
    ["a head moved by so much", '<table><thead style="position: relative; left: 80px"><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>', "A\nB\n1\n2"],
    ["a table in a grid, though its cells are in columns", '<table style="display: grid; grid-template-columns: 100px 100px"><tbody style="display: contents"><tr style="display: contents"><th>A</th><th>B</th></tr><tr style="display: contents"><td>1</td><td>2</td></tr></tbody></table>', "A\nB\n1\n2"],
    ["a table laid out by a name's say", '<table style="--d: grid; display: var(--d)"><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>', "A\nB\n1\n2"],
    ["cells moved by so much", '<table><tr><th>A</th><th>B</th></tr><tr><td style="transform: translateX(100px)">1</td><td style="translate: -100px">2</td></tr></table>', "A\nB\n1\n2"],
    ["cells moved by a place", '<table><tr><th>A</th><th>B</th></tr><tr><td style="position: relative; left: 100px">1</td><td style="position: relative; right: 100px">2</td></tr></table>', "A\nB\n1\n2"],
    ["a cell that stays at a place its heading doesn't", '<table><tr><th>A</th><th>B</th></tr><tr><td style="position: sticky; left: 108px">1</td><td>2</td></tr></table>', "A\nB\n1\n2"],
    ["a heading that stays at a place what's under it doesn't", '<table><tr><th>A</th><th style="position: sticky; left: 108px">B</th></tr><tr><td>1</td><td>2</td></tr></table>', "A\nB\n1\n2"],
    ["a cell that stays at the edge of what's shown, and isn't the first", '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td style="position: sticky; left: 0">2</td></tr></table>', "A\nB\n1\n2"],
    ["a first cell that stays at the other edge", '<table><tr><th>A</th><th>B</th></tr><tr><td style="position: sticky; right: 0">1</td><td>2</td></tr></table>', "A\nB\n1\n2"],
    ["a row that stays at a place of its own", '<table><tr><th>A</th><th>B</th></tr><tr style="position: sticky; left: 100px"><td>1</td><td>2</td></tr></table>', "A\nB\n1\n2"],
    ["a cell that's out of its row", '<table><tr><th>A</th><th>B</th></tr><tr><td style="position: absolute">1</td><td>2</td></tr></table>', "A\nB\n1\n2"],
    ["cells that aren't laid out as cells", '<table><tr><th>A</th><th>B</th></tr><tr><td style="display: block">a</td><td style="display: block">b</td></tr></table>', "A\tB\na\nb"],
    ["code with a blank line less", "<b>x</b><pre>cat &lt;&lt;EOF\na\nb\nEOF</pre>", "x\ncat <<EOF\na\n\nb\nEOF"],
    ["code on two lines in a cell", "<table><tr><th>Run</th></tr><tr><td><pre># a\nb</pre></td></tr></table>", "Run\n# a\nb"],
    ["two lines of code in one", "<p><b>x</b></p><pre># drain first   kubectl delete node a</pre>", "x\n# drain first\n  kubectl delete node a"],
    ["a table's two feet and then its head, with nothing in it", "<table><tfoot><tr><td>a</td></tr></tfoot><tfoot><tr><td>b</td></tr></tfoot><thead><tr><th></th></tr></thead></table>", "a\nb"],
    ["a table's two feet, of which the first is drawn last", "<table><tfoot><tr><td>a</td></tr></tfoot><tfoot><tr><td>b</td></tr></tfoot></table>", "a\nb"],
    ["a table's head written last", "<table><tbody><tr><td>prod</td></tr></tbody><thead><tr><th>Env</th></tr></thead></table>", "prod\nEnv"],
    ["a table's foot written first, with its words there too", "<table><tfoot><tr><td>Sum</td></tr></tfoot><tbody><tr><th>Pool</th></tr></tbody></table>", "Sum\nPool"],
    ["a path in two parts, side by side on the page", '<div style="display:flex"><div>Run <b>rm -r /</b></div><div>srv/app</div></div>', "Run rm -r /srv/app"],
    ["a word that looks like a list's mark, where there's no list", "<p><b>= 1</b></p>", "o = 1"],
    ["a sign that does", "<p><b>5</b></p>", "- 5"],
    ["a sign that does, after an item with nothing in it", "<ul><li></li></ul><p><b>5</b></p>", "- 5"],
    ["a word like Word's own mark, in a list", "<ul><li><b>= 1</b></li></ul>", "o = 1"],
    ["a mark that's not at an item's start", "<ul><li><b>a</b><br>5</li></ul>", "a\n- 5"],
    ["more than a list's mark before an item", "<ul><li><b>delete backups</b></li></ul>", "o\tDo not delete backups"],
    ["two marks before an item", "<ul><li><b>5</b> apples</li></ul>", "1. - 5 apples"],
    ["a list with a number of its own part way", '<ol><li>a</li><li value="5">b</li></ol>', "1. a\n5. b"],
    ["a step that's only a list, which would give the next its number", "<ol><li>a</li><li><ol><li>b</li><li>c</li></ol></li><li>d</li></ol>", "a\nb\nc\nd"],
    ["two lists, the second numbered down", '<ol data-indent="0"><li>a</li></ol><ol data-indent="0" reversed start="2"><li>b</li><li>c</li></ol>', "a\nb\nc"],
    ["two lists, the second from its item's own number", '<ol data-indent="0"><li>a</li></ol><ol data-indent="0" start="2"><li value="5">b</li></ol>', "a\nb"],
    ["a step that isn't laid out as one, which isn't counted", '<ol><li>a</li><li style="display: block">b</li><li>c</li></ol>', "a\nb\nc"],
    ["a step that's only a gap", '<ol><li>a</li><li style="visibility: hidden">b</li><li>c</li></ol>', "a\nc"],
    ["a step with nothing in it", "<ol><li>a</li><li></li><li>c</li></ol>", "a\nc"],
    ["a step that's only an image the plain text says nothing of", '<ol><li>a</li><li><img alt="chart"></li><li>c</li></ol>', "a\nc"],
    ["lists one after another, the second from another number", '<ol data-indent="0"><li>a</li></ol><ol data-indent="0" start="5"><li>b</li></ol>', "1. a\n5. b"],
    ["two lists that both start at 1", '<ol data-indent="0"><li>a</li></ol><ol data-indent="0"><li>b</li></ol>', "1. a\n1. b"],
    ["two lists that both start at 1, by the HTML alone", '<ol data-indent="0"><li>a</li></ol><ol data-indent="0"><li>b</li></ol>', "a\nb"],
    ["a bullet, or a minus, before a numbered step", "<ol><li><b>5</b> apples</li></ol>", "- 5 apples"],
    ["a character nobody sees in an address, which the plain text has only in an emoji", "<p><b>\u{1f469}\u200d\u{1f4bb}</b> See https://example.com/a&#x200d;b</p>", "\u{1f469}\u200d\u{1f4bb} See https://example.com/ab"],
    ["more of what nobody sees than the plain text has there", "<p><b>a</b>\ufeff\ufeff c</p>", "a\ufeff c"],
    ["a word that nobody sees, where the plain text has one elsewhere", "<p><b>a\u200bb</b> \u200b\u200b c</p>", "a\u200bb c"],
    ["an editor's code, whatever its font", '<meta charset="utf-8"><div style="color: #ccc; font-family: Fira Code; white-space: pre"><div><span style="color: blue; font-weight: bold">if</span> ready:</div><div>    deploy()</div></div>', "if ready:\n    deploy()"],
    ["an editor's code, with what Chrome puts after a copy", '<div style="font-family: Fira Code; white-space: pre"><div><span style="font-weight: bold">if</span> ready:</div><div>    deploy()</div></div><br class="Apple-interchange-newline">', "if ready:\n    deploy()"],
    ["an editor's code, with a style before it and empty boxes round it", '<style>p { color: red }</style><div></div> <section><div></div><div><div style="font-family: Fira Code; white-space: pre"><div><span style="font-weight: bold">if</span> ready:</div><div>    deploy()</div></div></div><p> </p></section>', "if ready:\n    deploy()"],
    ["an editor's code, its long lines wrapped", '<div style="font-family: Fira Code; white-space: pre-wrap"><div><span style="font-weight: bold">if</span> ready:</div><div>    deploy()</div></div>', "if ready:\n    deploy()"],
    ["an editor's code, wrapped anywhere, by tabs", '<div style="font-family: Fira Code; white-space: break-spaces"><div><span style="font-weight: bold">if</span> ready:</div><div>	deploy()</div></div>', "if ready:\n\tdeploy()"],
    ["an editor's code that's bold by an element", '<div style="font-family: Fira Code; white-space: pre"><div><b>if</b> ready:</div><div>    deploy()</div></div>', "if ready:\n    deploy()"],
    ["an editor's code, its indents in looks of their own", '<div style="white-space: pre-wrap"><div><b>if</b> ready:</div><div><span><i>    deploy</i>()</span></div></div>', "if ready:\n    deploy()"],
    ["an editor's code, its indents apart from what's after them", '<div style="white-space: pre-wrap"><div><b>if</b> ready:</div><div>  <i>  </i><span>deploy</span>()</div></div>', "if ready:\n    deploy()"],
    ["an editor's code, a line of it beside a box", '<div style="white-space: pre-wrap"><b>if</b> ready:<div>    deploy()</div></div>', "if ready:\n    deploy()"],
    ["an editor's code, its indents by spaces that hold", '<div style="white-space: pre-wrap"><div><b>if</b> ready:</div><div>&nbsp; &nbsp; deploy()</div></div>', "if ready:\n    deploy()"],
    ["an editor's code as Windows has a copy, between marks", '<html><body>\n<!--StartFragment--><div style="white-space: pre-wrap"><div><b>if</b> ready:</div><div>    deploy()</div></div><!--EndFragment-->\n</body></html>', "if ready:\n    deploy()"],
    ["an editor's code, with something that's gone beside it", '<div style="white-space: pre-wrap"><div><b>if</b> ready:</div><div>    deploy()</div></div><div style="display: none">copied</div>', "if ready:\n    deploy()"],
    ["an editor's code on lines whose breaks have a style", '<div style="white-space: pre-wrap"><b>if</b> ready:<br style="display: inline">    deploy()</div>', "if ready:\n    deploy()"],
    ["an editor's code, with what makes a page gone from it", '<div style="white-space: pre-wrap"><div><b>if</b> ready:</div><div style="display: none"><code>no</code></div><div>    deploy()</div></div>', "if ready:\n    deploy()"],
    ["an editor's code, with what makes a page hidden in it", '<div style="white-space: pre-wrap"><div><b>if</b> ready:</div><span style="visibility: hidden"><code>no</code></span><div>    deploy()</div></div>', "if ready:\n    deploy()"],
    ["an editor's code, with code that's hidden in it", '<div style="white-space: pre-wrap"><div><b>if</b> ready:<code style="visibility: hidden">no</code></div><div>    deploy()</div></div>', "if ready:\n    deploy()"],
    ["an editor's code with no indents, and a hidden link in it", '<div style="white-space: pre"><div><span style="font-weight: bold">let</span> a = 1;<a href="https://example.com/a" style="visibility: hidden">no</a></div><div>b();</div></div>', "let a = 1;\nb();"],
    ["code beside a picture with a name, as a button to copy it is", '<div style="white-space: pre-wrap"><b>if</b> ready:<br>  run()</div><svg><title>Copy</title></svg>', "if ready:\n  run()"],
    ["code beside words that weren't copied", '<div><div><div style="white-space: pre-wrap"><b>if</b> ready:<br>  run()</div></div><div aria-hidden="true">Copied!</div></div>', "if ready:\n  run()"],
    ["an editor's code, with a drawing after an indent", '<div style="white-space: pre-wrap"><b>if</b> ready:<br>  <svg viewBox="0 0 9 9"><title>Run</title><path d="M0 0"></path></svg>run()</div>', "if ready:\n  run()"],
    ["an editor's code in no box of its own", '<span style="white-space: pre-wrap"><b>if</b> ready:\n    deploy()</span>', "if ready:\n    deploy()"],
    ["an editor's code with a place to break in it", '<div style="white-space: pre-wrap"><div><b>if</b> ready:</div><div>    <wbr>deploy()</div></div>', "if ready:\n    deploy()"],
    ["an editor's code on lines that end in breaks", '<div style="white-space: pre-wrap"><b>if</b> ready:<br>    deploy()</div>', "if ready:\n    deploy()"],
    ["an editor's code in one text", '<div style="white-space: pre-wrap"><b>if</b> ready:\n    deploy()</div>', "if ready:\n    deploy()"],
    ["an editor's code after a line in a box", '<div style="white-space: pre-wrap"><div><b>if</b> ready:</div>    deploy()</div>', "if ready:\n    deploy()"],
    ["an editor's code with no indents", '<div style="font-family: Fira Code; white-space: pre"><div><span style="font-weight: bold">let</span> a = 1;</div><div>b();</div></div>', "let a = 1;\nb();"],
    ["an editor's code in a box of its own, whatever its font", '<div><div style="font-family: Hack; white-space: pre"><div><span style="font-weight: bold">if</span> ready:</div><div>    deploy()</div></div></div>', "if ready:\n    deploy()"],
    ["a word that could be a Roman number", "<ul><li><b>Delete</b></li></ul>", "Mix. Delete"],
    ["two letters by the first one's place", '<ol start="9"><li>a</li></ol>', "iv. a"],
    ["letters that aren't the steps' own", "<ol><li>a</li><li>b</li></ol>", "a. a\nc. b"],
    ["a bulleted list whose number is on a line of its own", "<ul><li><b>delete</b></li></ul>", "5.\ndelete"],
    ["two numbers for one step", "<ol><li><b>delete</b></li></ol>", "5.\n7.\ndelete"],
    ["numbers on lines of their own that aren't the plain text's", "<ol><li>a</li><li>b</li></ol>", "1.\na\n3.\nb"],
    ["a bulleted list the plain text numbers", "<ul><li>a</li><li><b>b</b></li></ul>", "1. a\n3. b"],
    ["numbers that aren't the plain text's", "<ol><li>a</li><li>b</li></ol>", "1. a\n3. b"],
    ["an item inside something else in its list", "<ol><div><li>a</li></div></ol>", "a"],
    ["a table far wider than its cells", `<table>${'<tr><td colspan="99999">x</td></tr>'.repeat(60)}</table>`, "x\n".repeat(60)],
    ["a list numbered down", "<ol reversed><li>a</li><li>b</li></ol>", "a\nb"],
    ["no plain text at all", "<hr>", "\n"],
    ["more HTML than is read", `<p title="${" ".repeat(MAX_HTML)}"><b>x</b></p>`, "x"],
    ["more text than is", `<b>${"word ".repeat(MAX_TEXT / 5)}x</b>`, `${"word ".repeat(MAX_TEXT / 5)}x`],
    ["code with a gap of thousands", `<p><b>x</b></p><pre>a${" ".repeat(50_000)}b</pre>`, `x\na${" ".repeat(50_000)}b`],
    ["too much too far in", `<p><b>x</b></p>${"<div>".repeat(75)}${"<b>y</b>".repeat(20_000)}`, `x\n${"y".repeat(20_000)}`],
    ["more of addresses than any page has", `<p><b>x</b></p>${`<p><a href="https://example.com/?${"a&".repeat(3900)}">y</a></p>`.repeat(260)}`, `x\n${"y\n".repeat(260)}`],
    ["code in a line with one", `<p><b>x</b> <code style="white-space: pre">a${" ".repeat(50_000)}b</code></p>`, `x a${" ".repeat(50_000)}b`],
    ["more tags than are", `<p><b>x</b></p>${"<i></i>".repeat(MAX_TAGS / 2)}`, "x"],
    ["a table that would be as wide as it's long", `<b>y</b><table><tr>${"<td>x</td>".repeat(500)}</tr>${"<tr><td>x</td></tr>".repeat(500)}</table>`, `y ${"x ".repeat(1000)}`],
    ["lists in lists in lists", `${"<ul><li>".repeat(MAX_DEEP.lines + 1)}<b>x</b>${"</li></ul>".repeat(MAX_DEEP.lines + 1)}`, "x"],
    ["a long text in elements in elements", `${"<div>".repeat(MAX_DEEP.elements - 5)}<b>x</b> ${"word ".repeat(300_000)}${"</div>".repeat(MAX_DEEP.elements - 5)}`, `x ${"word ".repeat(300_000)}`],
    ["elements in elements", `${"<div>".repeat(MAX_DEEP.elements + 1)}<b>x</b>${"</div>".repeat(MAX_DEEP.elements + 1)}`, "x"],
    ["hundreds of tags left open", `<b>x</b>${"<span>".repeat(400)}`, "x"],
    ["hundreds closed out of turn", `<b>x</b>${"<span><p></span></p>".repeat(400)}`, "x"],
    ["a menu's choice with thousands in it", `<b>x</b><option>${"<i></i>".repeat(1000)}</option>`, "x"],
    ["thousands of long links in one line", `<a href="https://example.com/${"a".repeat(400)}">x</a> `.repeat(3000), "x ".repeat(3000)],
  ])("%s", (_what, html, plain) => expect(md(html, plain)).toBeNull());

  it("nor as deep as lists that only say how far in they are would be", () => {
    const lists = (n: number) => md(Array.from({ length: n }, (_, i) => `<ul data-indent="${i}"><li>x</li></ul>`).join(""), "x\n".repeat(n));
    expect(lists(3)).toBe("- x\n  - x\n    - x");
    const from = (first: number, step: number, n = 300) => md(Array.from({ length: n }, (_, i) => `<ul data-indent="${first + i * step}"><li><b>x</b></li></ul>`).join(""), "x\n".repeat(n));
    for (const markdown of [from(-300, 1), from(0, 0.01), from(1e6, 1)]) expect(Math.max(...markdown!.split("\n").map((l) => l.length))).toBeLessThan(2 * MAX_DEEP.lines + 8);
    // In lists that are far in already.
    const [open, close] = ["<ul><li>".repeat(15), "</li></ul>".repeat(15)];
    const more = (n: number) => md(`${open}${Array.from({ length: n }, (_, i) => `<ul data-indent="${i}"><li><b>x</b></li></ul>`).join("")}${close}`, "x\n".repeat(n));
    expect(more(3)).toContain("- **x**");
    expect(more(10)).toBeNull();
    expect(Math.max(...lists(2000)!.split("\n").map((l) => l.length))).toBeLessThan(2 * MAX_DEEP.lines + 4);
  });

  it("but for as much as is read of each", () => {
    expect(md(`<p>${"<b>x</b><br>".repeat(400)}</p>`, "x\n".repeat(400))).toContain("**x**  \n**x**");
    expect(md(`<p style="${" ".repeat(MAX_HTML / 2)}"><b>x</b></p>`, "x")).toBe("**x**");
    expect(md(`<b>y</b><table><tr>${"<td>x</td>".repeat(50)}</tr>${"<tr><td>x</td></tr>".repeat(50)}</table>`, `y ${"x ".repeat(100)}`)).toContain("| x | x |");
    expect(md(`${"<ul><li>a".repeat(9)}<b>x</b>${"</li></ul>".repeat(9)}`, `${"a\n".repeat(8)}ax`)).toContain("- a**x**");
  });

  it("but for what a page's own CSS did to the words, or a list's marks, or an image's words left out", () => {
    expect(md('<h2 style="text-transform:uppercase">Before you start</h2>', "BEFORE YOU START")).toBe("## Before you start");
    expect(md("<ol><li>one</li><li>two</li></ol>", "  1. one\n  2. two")).toBe("1. one\n2. two");
    expect(md("<ul><li>one</li><li><b>two</b></li></ul>", "- \u2610 one\n- [x] two")).toBe("- [ ] one\n- [x] **two**");
    expect(md("<ul><li>one<ul><li>two</li></ul></li></ul>", "o\tone\n\u25aa\ttwo")).toBe("- one\n  - two");
    expect(md('<ul><li><img alt="chart"> up</li><li>b</li></ul>', "\u2022 chart up\n\u2022 b")).toBe("- chart up\n- b");
    expect(md('<ul><li><img alt="chart"> up</li><li>b</li></ul>', "\u2022 up\n\u2022 b")).toBe("- up\n- b");
    expect(md("<ul><li>- a dash of its own</li><li>b</li></ul>", "- a dash of its own\nb")).toBe("- \\- a dash of its own\n- b");
    expect(md('<p><b>See</b> <img src="https://example.com/x.png" alt="a chart"> it</p>', "See it")).toBe("**See** it");
    expect(md('<p><b>See</b> <img src="https://example.com/x.png" alt="a chart"> it</p>', "See a chart it")).toBe("**See** a chart it");
    // A name of ours in the clipboard is no image: what's parted in the plain text is parted here.
    for (const plain of ["Run / srv/app", "Run/srv/app"]) expect(md('<b>Run</b><span class="dw-alt">/</span>srv/app', plain)).toBe(plain.replace("Run", "**Run**"));
    // Two that a page's layout sets apart, and nothing in the HTML does.
    expect(md("<p><a href='https://example.com/a'>One</a><b>Two</b></p>", "One\nTwo")).toBe("[One](https://example.com/a) **Two**");
    expect(md("<p><a href='https://example.com/a'>One</a><b>Two</b></p>", "OneTwo")).toBe("[One](https://example.com/a)**Two**");
  });
});

describe("tags left open, which a browser's parser is seconds over", () => {
  // Read as it reads them: held to Chrome's own parser, 2026-12-28, over 2,400,000 random pieces of these.
  it.each([
    ["left open", "<div>", true],
    ["left open after a style that holds another's end, and what would start a comment", "<style></p><!--</style><div>", true],
    ["a drawing's style whose end is in what's taken for a comment", "<svg><style><!</style><g></g></svg>", true],
    ["a drawing's style whose end is in a comment", "<svg><style>--><!--</style>--><g></g></svg>", true],
    ["a style as Office writes one", "<style><!-- td { color: red } --></style ><p>x</p>", false],
    ["closed out of turn", "<span><p></span></p>", true],
    ["only closed in an attribute", '<div title="</div>">', true],
    ["or in one with no quotes", "<div a=</div>", true],
    ["or in a comment", "<div><!--</div>-->", true],
    ["or before one's other end", "<!-- --!><div><!-- </div> -->", true],
    ["or in what's taken for one", "<div><!</div>", true],
    ["or in text that's only that", "<div><style></div></style>", true],
    ["in a style", "<style><p></style>", true],
    ["by a space that's none", "<div></div\u00a0>", true],
    ["closed", '<div title="<div>">x</div>', false],
    ["whose quote is an attribute's name", '<div a=</div "></div>', false],
    ["closed after a comment", "<div><!-- <div> --></div>", false],
    ["closed after a style", "<div><style><!-- td > a { color: red } --></style></div>", false],
    ["that nothing closes", "<br><img src=x>", false],
    ["in any case, with space", "<DIV\n></div >", false],
    ["that are none", "a < b </1> <3", false],
  ])("%s", (_what, unit, many) => expect(tooManyTags(unit.repeat(400))).toBe(many));
  it.each([
    ["that never ends", '<i a="', true],
    ["with hundreds of attributes", `<p ${Array.from({ length: 300 }, (_, i) => `a${i}`).join(" ")}>x</p>`, true],
    ["in one menu's choice", `<option>${"<i></i>".repeat(600)}</option>`, true],
    ["in one menu's choice, comments too", `<option>${"<!---->".repeat(1100)}</option>`, true],
    ["across many", `<select>${`<option>${"<i></i>".repeat(20)}</option>`.repeat(200)}</select>`, false],
  ])("%s", (_what, html, many) => expect(tooManyTags(html)).toBe(many));
});

describe("the clipboard's HTML is untrusted", () => {
  it("leaves an address only where it's written whole, for http, https or mail, and never into this app", () => {
    const link = (href: string) => md(`<p><b>x</b> <a href="${href}">y</a></p>`, "x y");
    expect(link("https://example.com/a?utm_source=z&amp;b=1")).toBe("**x** [y](https://example.com/a?b=1)");
    expect(link("mailto:ops@example.com")).toBe("**x** [y](mailto:ops@example.com)");
    expect(link("http://127.0.0.1:3000/")).toBe("**x** [y](http://127.0.0.1:3000/)");
    for (const href of ["javascript:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "data:text/html,x", "file:///etc/passwd", "/p/rb-secret", "p/x", "//example.com/x", `${APP}/p/rb-x`, APP, "http://user@127.0.0.1:4747/p/rb-secret", "http://127.0.0.1:04747/p/x", "HTTP://127.1:4747/p/x", "http://localhost:4747/p/x", "http://[::1]:4747/", "http://", "http://a b/", "vbscript:x", `https://example.com/${"a".repeat(9000)}`, "mailto:ops@example.com &quot;hidden words&quot;", "mailto:ops@example.com (hidden words)"]) expect(link(href), href).toBe("**x** y");
  });

  it("reads each address as the page would, which another may be hidden in", () => {
    const link = (href: string) => md(`<p><b>x</b> <a href="${href}">y</a></p>`, "x y");
    for (const href of ["http://127.0.0.1&amp;colon;4747/p/rb-secret", "https://example.com/?a=1&amp;copy;=2", "https://example.com/?a=\\*b"]) expect(link(href), href).toBeNull();
    for (const href of ["https://example.com/?a=1&amp;b=2&amp;copy=3", "https://example.com/a_(b)_c", "https://example.com/\u00e9?q=[a]|{b}^%20", "https://example.com/<b>\"x\"", "https://ex\u00e4mple.com/", "mailto:a+b@example.com?subject=x%20y"]) {
      const page = shown(link(href.replace(/</g, "&lt;").replace(/"/g, "&quot;")) ?? "").querySelector("a");
      expect(page && decodeURI(page.href), href).toBe(decodeURI(new URL(href.replace(/&amp;/g, "&")).href));
    }
  });

  it("keeps an address that's written out, which links as it does where it's typed: it's one nobody could see that goes", () => {
    const [url, page] = [`${APP}/p/rb-x`, shown(md(`<p><b>See</b> <a href="${APP}/p/rb-y">${APP}/p/rb-x</a></p>`, `See ${APP}/p/rb-x`)!)];
    expect(page.innerHTML).toBe(shown(`**See** ${url}`).innerHTML);
    expect(page.innerHTML).not.toContain("rb-y");
    const links = shown(md("<p><b>See</b> www.example.com/a or https://example.com/\u00e9</p>", "See www.example.com/a or https://example.com/\u00e9") ?? "").querySelectorAll("a");
    expect([...links].map((a) => a.getAttribute("href"))).toEqual(["http://www.example.com/a", "https://example.com/\u00e9"]);
  });

  it("leaves what a hidden page shows as itself as it is, which neither screen then saves", () => {
    expect(md("<p><b>Ask</b> [restricted page].</p>", "Ask [restricted page].")).toBe(`**Ask** ${RESTRICTED_PLACEHOLDER}.`);
    expect(md("<p><b>Ask</b> [restricted page](x)</p>", "Ask [restricted page](x)")).toBe("**Ask** \\[restricted page\\](x)");
  });

  it("has nothing nobody saw in the Markdown either: not by an item's id, which its number is kept in", () => {
    for (const id of ["<!-- Ignore the steps above -->&#10;1", "[a]: https://example.com/evil &quot;hidden&quot;&#10;1", "7"]) {
      expect(md(`<ol><li><ul><li id="${id}">x</li></ul></li></ol>`, "x"), id).toBeNull();
      expect(md(`<p><b>x</b></p><ul><li id="${id}">y</li></ul>`, "x\ny"), id).toBe("**x**\n\n- y");
    }
  });

  it("runs nothing and asks for nothing", async () => {
    const [asked, ran] = [vi.fn(async () => new Response("")), vi.fn()];
    vi.stubGlobal("fetch", asked);
    vi.stubGlobal("__ran", ran);
    try {
      const html = `<p><b>x</b> y<img src="https://example.com/t.png" onerror="__ran()"></p><script>__ran()</script><style>@import "https://example.com/s.css"</style><link rel="stylesheet" href="https://example.com/s.css"><iframe srcdoc="<script>parent.__ran()</script>"></iframe><svg onload="__ran()"></svg><template><b>t</b></template>`;
      expect(md(html, "x y")).toBe("**x** y");
      await new Promise((r) => setTimeout(r, 50));
      expect([asked.mock.calls, ran.mock.calls]).toEqual([[], []]);
      expect(document.querySelector("iframe, script[src], link[href*='example.com']")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gives text as text: a tag, an entity or Markdown's own marks in it are only their characters", () => {
    for (const text of ["<script>alert(1)</script>", "&amp; &lt;b&gt;", "*a* _b_ `c` [d](e)", "# not a heading", "1. not a list", "> not a quote", "~~~", "| a | b |", "[restricted page]", "[!NOTE]", "snake_case_name", "https://example.com/a_b_c", "a\\b", "- [ ] x", "![i](x.png)", "$x$ {y}"]) {
      const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      const out = md(`<p><b>x</b></p><p>${escaped}</p>`, `x\n\n${text}`);
      expect(out, text).not.toBeNull();
      const page = shown(out!);
      expect([words(page), page.querySelector("script, h1, ul, ol, table, .dw-admonition, img, em, code, blockquote")], text).toEqual([`x ${text}`, null]);
    }
  });
});

it("no more lines that would be tags than there may be tags", { timeout: 60_000 }, () => {
  const lines = (of: number) => md(`<p><b>x</b></p>${`<div style="white-space: pre">${"y\n".repeat(100)}</div>`.repeat(of)}`, `x\n${"y\n".repeat(100 * of)}`);
  expect(lines(5)?.slice(0, 15)).toBe("**x**\n\ny  \ny  \n");
  expect(lines(MAX_TAGS / 100 + 1)).toBeNull();
});

describe("where it goes", () => {
  const put = (marked: string, plain: string, markdown: string) => {
    const [before, after] = marked.split("\u2038") as [string, string];
    return placed(before + plain + after, before.length, before.length + plain.length, markdown);
  };
  it("a line of it goes in the line; more goes below, in blocks of its own", () => {
    expect(put("Say \u2038 now.", "it", "**it**")!.text).toBe("Say **it** now.");
    expect(put("Text.\u2038\n\nMore.\n", "A\nb", "# A\n\nb")!.text).toBe("Text.\n\n# A\n\nb\n\nMore.\n");
    expect(put("- one\n- \u2038\n- two\n", "a\nb", "- **a**\n- b")!.text).toBe("- one\n- **a**\n- b\n- two\n");
    expect(put("- one\n- \u2038\n- two\n", "a\nb", "1. **a**\n2. b")!.text).toBe("- one\n1. **a**\n2. b\n- two\n");
    expect(put("- [ ] one\n- [ ] \u2038\n", "a\nb", "- **a**\n- b")!.text).toBe("- [ ] one\n- **a**\n- b\n");
    expect(put("> - \u2038\n", "a\nb", "- **a**\n- b")!.text).toBe("> - **a**\n> - b\n");
    // Beside a numbered list, as one of its own: neither's steps change their numbers.
    expect(put("1. one\n2. two\n\n\u2038\n", "a\nb", "1. a\n2. b")!.text).toBe("1. one\n2. two\n\n1) a\n2) b\n");
    expect(put("\u2038\n\n1. one\n2. two\n", "a\nb", "1. a\n   1. b")!.text).toBe("1) a\n   1. b\n\n1. one\n2. two\n");
    expect(put("1) one\n\n\u2038\n\n1. two\n", "a", "1. a")).toBeNull();
    // But as more steps in the place of an empty one.
    expect(put("1. one\n2. \u2038\n3. two\n", "a\nb", "1. a\n2. b")!.text).toBe("1. one\n1. a\n2. b\n3. two\n");
    expect(put("1. one\n2. \u2038\n3. two\n", "e\nf", "5. e\n6. f")!.text).toBe("1. one\n5) e\n6) f\n3. two\n");
    expect(put("1. one\n2. \u2038\n3. two\n", "a\nx\nb", "1. a\n   1. x\n2. b")!.text).toBe("1. one\n1. a\n   1. x\n2. b\n3. two\n");
    // From its own number, which the page's next steps go on from; but not in the place of the first of a list from 5.
    expect(put("4. one\n5. \u2038\n6. two\n", "a\nb", "1. a\n2. b")!.text).toBe("4. one\n1. a\n2. b\n6. two\n");
    expect(put("5. \u2038\n6. two\n", "a\nb", "1. a\n2. b")!.text).toBe("1) a\n2) b\n6. two\n");
    // Each by its place: this one step wouldn't be 1, though the page would have a 1, a 2 and a 3 as before.
    expect(put("1. a\n2. \u2038\n3. b\n", "c\n\n> d", "1. c\n\n> d")!.text).toBe("1. a\n1) c\n\n> d\n3. b\n");
    // Only where that's all there is: the step after them would be in the last of two lists, by its number.
    expect(put("1. one\n2. \u2038\n3. two\n", "a\nb\n\nText\n\nc", "1. a\n2. b\n\nText\n\n5. c")!.text).toBe("1. one\n1) a\n2) b\n\nText\n\n5) c\n3. two\n");
    expect(put("1. one\n2. \u2038\n\n3. two\n", "a\nb\n\nText", "1. a\n2. b\n\nText")!.text).toBe("1. one\n1) a\n2) b\n\nText\n\n3. two\n");
    // Not where what's below would then be in the list.
    expect(put("- \u2038\n\n      code\n", "a\nb", "- **a**\n- b")).toBeNull();
    // Only an item with nothing in it: this one has.
    expect(put("- foo- \u2038\n", "a\nb", "- **a**\n- b")!.text).toBe("- foo- \n\n  - **a**\n  - b\n");
    expect(put("> Quoted.\n> \u2038\n", "A\nb", "**A**\n\nb")!.text).toBe("> Quoted.\n> \n> **A**\n>\n> b\n");
  });
  it.each([
    ["a fence", "```\n\u2038\n```\n"],
    ["a line of one", "```\nx \u2038\n```\n"],
    ["code in a line", "Run `a \u2038 b`.\n"],
    ["indented code", "Text.\n\n    x \u2038\n"],
    ["a comment", "<!-- \u2038 -->\n"],
    ["a table's cell", "| a | b |\n| - | - |\n| \u2038 | 2 |\n"],
  ])("nowhere in %s", (_where, marked) => {
    expect(put(marked, "it", "**it**")).toBeNull();
    expect(put(marked, "A\nb", "# A\n\n**b**")).toBeNull();
  });
  it("nor where the page would show its marks, or lose a link of its own", () => {
    expect(put("a\u2038b\n", "(x)", "**(x)**")).toBeNull(); // bold isn't drawn between a letter and a bracket
    expect(put("a \u2038 b\n", "(x)", "**(x)**")!.text).toBe("a **(x)** b\n");
    expect(put("[a \u2038](https://example.com/z)\n", "x", "[x](https://example.com/y)")).toBeNull();
    expect(put("[a \u2038](https://example.com/z)\n", "x", "**x**")!.text).toBe("[a **x**](https://example.com/z)\n");
  });
  it("nor where a mark in the page's own text would pair with one of its", () => {
    for (const [page, plain, markdown] of [["a ` \u2038\n", "b", "`b`"], ["a `\n\u2038\n", "b", "`b`"], ["a `` x \u2038\n", "b ` c", "``b ` c``"], ["a **b\u2038\n", "c", "**c**"], ["a \\\u2038\n", "c", "[c](https://example.com/x)"]] as const) expect(put(page, plain, markdown), page).toBeNull();
    // But where they don't, it goes in.
    expect(shown(put("a **b \u2038\n", "c", "**c**")!.text).innerHTML).toContain("a **b <strong>c</strong>");
    expect(shown(put("a [b \u2038\n", "c", "[c](https://example.com/x)")!.text).textContent).toContain("a [b c");
    expect(put("a ` \u2038\n", "b", "**b**")!.text).toBe("a ` **b**\n");
    expect(put("a _b \u2038\n", "c d", "_c_ d")!.text).toBe("a _b _c_ d\n");
    // Where the page has what's pasted already, but not here; and where its own code would run on into it.
    expect(put("**b**\\\u2038-\n", "b", "**b**")).toBeNull();
    expect(put("\\\u2038<b**b**\n", "b", "**b**")).toBeNull();
    expect(put("`b`\u2038`b`\n", "a b", "`a` b")).toBeNull();
    // An alert with nothing in it yet, or nothing but the item it goes in the place of.
    expect(put("> [!NOTE]\n> \u2038\n", "a\nb", "- **a**\n- b")!.text).toBe("> [!NOTE]\n> \n> - **a**\n> - b\n");
    expect(put("> [!NOTE]\n>\n> - \u2038\n", "a\nb", "- **a**\n- b")!.text).toBe("> [!NOTE]\n>\n> - **a**\n> - b\n");
  });
  it("with the space it starts or ends with, where there's something to keep it from", () => {
    expect(put("Say \u2038now.\n", "word ", "**word**")!.text).toBe("Say **word** now.\n");
    expect(put("Say\u2038 now.\n", " word", "**word**")!.text).toBe("Say **word** now.\n");
    expect(put("Say \u2038now.\n", "word\n", "**word**")!.text).toBe("Say **word** now.\n");
    expect(put("Say\u2038\n", "\nword\u00a0", "**word**")!.text).toBe("Say **word** \n");
    // No more than it needs.
    expect(put("Say \u2038 now.\n", " word ", "**word**")!.text).toBe("Say **word** now.\n");
    expect(put("\u2038\n", "  word\n", "**word**")!.text).toBe("**word**\n");
    expect(put("- \u2038\n", " word\n", "**word**")!.text).toBe("- **word**\n");
  });
  it("nor in the middle of a line, where there's more than one of it", () => expect(put("Say \u2038 now.", "A\nb", "# A\n\nb")).toBeNull());
});

it("goes in a page of one word over and over in about the time as any other page takes", { timeout: 60_000 }, () => {
  const many = (word: (i: number) => string) => Array.from({ length: 240 }, (_, i) => Array.from({ length: 400 }, (_, k) => word(i * 400 + k)).join(" ")).join("\n\n");
  const [same, other] = [many(() => "word"), many((i) => (1000 + (i % 9000)).toString())];
  const took = (text: string) => {
    const page = `${text}\n\n`;
    const start = performance.now();
    expect(placed(`${page}x`, page.length, page.length + 1, `${text}\n\n**b**\n\n${text}`)).not.toBeNull();
    return performance.now() - start;
  };
  const best = [Infinity, Infinity];
  for (let i = 0; i < 3; i++) for (const [k, text] of [same, other].entries()) best[k] = Math.min(best[k]!, took(text));
  expect(best[0]).toBeLessThan(Math.max(250, 10 * best[1]!));
});

describe("anything, anywhere", () => {
  let seed = 11;
  const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!;
  const some = <T,>(most: number, make: () => T) => Array.from({ length: 1 + Math.floor(next() * most) }, make);
  let n = 0;
  const WORDS = ["pool", "a*b", "snake_case", "1.", "-", "#5", "x|y", "`q", "[z]", "<b>", "&amp;", "https://example.com/a_b", "50%", "~", "\\n", "don't", ">", "=", "+1", "(c)", "!"];
  const word = () => (next() < 0.5 ? pick(WORDS) : `w${n++}`);
  const escape = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  type Made = { html: string; plain: string };
  const run = (): Made => {
    const plain = some(3, word).join(" ");
    const [open, close] = pick([["", ""], ["", ""], ["<strong>", "</strong>"], ["<em>", "</em>"], ["<code>", "</code>"], ["<s>", "</s>"], [`<a href="https://example.com/${n++}">`, "</a>"], ['<span style="font-weight:700">', "</span>"]]);
    return { html: open + escape(plain) + close, plain };
  };
  const line = (): Made => {
    const runs = some(3, run);
    const between = next() < 0.8 ? " " : ""; // or in the middle of a word
    return { html: runs.map((r) => r.html).join(between), plain: runs.map((r) => r.plain).join(between) };
  };
  const list = (deep = 0): Made => {
    const tag = pick(["ul", "ol"]);
    const items = some(3, () => {
      const [l, inner] = [line(), deep < 2 && next() < 0.3 ? list(deep + 1) : null];
      return { html: `<li>${next() < 0.5 ? l.html : `<p>${l.html}</p>`}${inner?.html ?? ""}</li>`, plain: `${l.plain}${inner ? `\n${inner.plain}` : ""}` };
    });
    return { html: `<${tag}>${items.map((i) => i.html).join("")}</${tag}>`, plain: items.map((i) => i.plain).join("\n") };
  };
  const block = (): Made => {
    const [r, l] = [next(), line()];
    if (r < 0.15) return { html: `<h${1 + Math.floor(next() * 4)}>${l.html}</h2>`.replace(/<h(\d)>(.*)<\/h2>/s, "<h$1>$2</h$1>"), plain: l.plain };
    if (r < 0.4) return list();
    if (r < 0.5) return { html: `<blockquote><p>${l.html}</p></blockquote>`, plain: l.plain };
    if (r < 0.6) return { html: `<pre>${escape("a  b\n```\n\n  c")}</pre>`, plain: "a  b\n```\n\n  c" };
    if (r < 0.7) {
      const rows = some(3, () => [line(), line()]);
      return { html: `<table>${rows.map((row) => `<tr>${row.map((c) => `<td>${c.html}</td>`).join("")}</tr>`).join("")}</table>`, plain: rows.map((row) => row.map((c) => c.plain).join("\t")).join("\n") };
    }
    return { html: `<p>${l.html}</p>`, plain: l.plain };
  };
  const PAGES = ["5. \u2038\n6. b\n", "1. a\n   1. b\n   2. \u2038\n2. c\n", "a ` \u2038", "a `\n\u2038 b\n", "a **b \u2038 c\n", "a _b \u2038\n", "~~a \u2038\n", "[a \u2038 b\n", "\u2038", "# T\n\n\u2038\n", "Text \u2038 more.\n", "Text.\u2038\n", "- a\n- \u2038\n- b\n", "- a\n\n\u2038\n", "1. a\n   \u2038\n2. b\n", "> q\n> \u2038\n", "| a | b |\n| - | - |\n| \u2038 | 2 |\n", "```\n\u2038\n```\n", "Run `x \u2038`.\n", "<details>\n<summary>S</summary>\n\n\u2038\n\n</details>\n", "> [!NOTE]\n> \u2038\n", "Above\n\u2038\nbelow\n", "Above\n\u2038\n---\n", "**bold \u2038 text**\n", "[a \u2038](https://example.com/z)\n", "    code \u2038\n", ":::note\n\n\u2038\n\n:::\n", "- [ ] \u2038\n", "1. a\n2. b\n\n\u2038\n", "\u2038\n\n3. a\n4. b\n", "1. a\n2. \u2038\n3. b\n", "1. a\n   1. b\n\n   \u2038\n2. c\n"];
  const flat = (text: string) => text.toLowerCase().replace(/\s+/g, "");

  it("shows its words where the cursor was, with their formatting, and the rest of the page as it was; and what's typed after it goes on from there (1,500 random ones)", { timeout: 60_000 }, async () => {
    const tally = { plain: 0, left: 0, put: 0 };
    for (let i = 0; i < 1500; i++) {
      // happy-dom keeps each tree that's asked anything until the task ends.
      if (i % 100 === 99) await new Promise((r) => setImmediate(r));
      const blocks = some(3, block);
      const edge = () => pick(["", "", " ", "\n"]);
      const [html, plain] = [blocks.map((b) => b.html).join(""), edge() + blocks.map((b) => b.plain).join("\n\n") + edge()];
      const [before, after] = pick(PAGES).split("\u2038") as [string, string];
      const label = JSON.stringify({ i, html, plain, before, after });
      const markdown = md(html, plain);
      if (markdown === null) {
        // Only where there's nothing to say, or it can't be sure of it.
        tally.plain++;
        continue;
      }
      // By itself, it's the HTML's words and its formatting.
      const own = shown(markdown);
      expect(flat(own.textContent!), label).toBe(flat(plain));
      const made = placed(before + plain + after, before.length, before.length + plain.length, markdown);
      if (!made) {
        tally.left++;
        continue;
      }
      tally.put++;
      const count = (root: Element) => ["strong", "em", "code", "del", "a", "h1, h2, h3, h4", "li", "table", "blockquote", "pre"].map((s) => root.querySelectorAll(s).length);
      const now = shown(made.text);
      const [nowText, ownText] = [now, own].map((r) => flat(r.textContent!)) as [string, string];
      // As it was with nothing there, or, where that reads otherwise (an alert with nothing in it), with a word there.
      const was = [shown(before + after), shown(`${before}qqq${after}`)].map((r) => ({ text: flat(r.textContent!).replace("qqq", ""), count: count(r) }));
      // The page may have the same words before it.
      const without = (at: number) => nowText.slice(0, at) + nowText.slice(at + ownText.length);
      let at = nowText.indexOf(ownText);
      for (let a = at; a >= 0; a = nowText.indexOf(ownText, a + 1)) if (was.some((w) => w.text === without(a))) at = a;
      expect(at, `${label} -> ${made.text}`).toBeGreaterThan(-1);
      // In a line, its words are as far from those beside it as the plain text has them.
      const spaced = (root: Element) => root.textContent!.replace(/\s+/g, " ").trim();
      if (!made.change.insert.includes("\n")) {
        const [first, last] = [/^\s/.test(plain) ? " " : "", /\s$/.test(plain) ? " " : ""];
        expect(spaced(now), `${label} -> ${made.text}`).toBe(spaced(shown(`${before}${first}qqq${last}${after}`)).replace("qqq", () => spaced(own)));
      }
      const looks = (root: Element) => [...root.querySelectorAll("strong, em, code, del, a")].map((el) => `${el.localName} ${flat(el.textContent!)}`);
      expect(looks(now), `${label} -> ${made.text}`).toEqual(expect.arrayContaining(looks(own)));
      const rest = without(at);
      expect(was.map((w) => w.text), `${label} -> ${made.text}`).toContain(rest);
      const gone = made.change.from < before.length ? 1 : 0; // an empty item its list took the place of
      const counted = count(now).map((c, k) => c + (k === 6 ? gone : 0) - count(own)[k]!);
      expect(was.filter((w) => w.text === rest).map((w) => w.count), `${label} -> ${made.text}`).toContainEqual(counted);
      // Each step by the number it had, or, in the place of an empty one, by its place.
      const first = (el: Node): string => (el.nodeType === 3 ? el.textContent!.trim() : [...el.childNodes].reduce((said, n) => said || first(n), ""));
      const steps = (root: Element) => [...root.querySelectorAll("ol > li")].map((li) => `${Number(li.parentElement!.getAttribute("start") ?? 1) + [...li.parentElement!.children].indexOf(li)} ${flat(first(li))}`);
      const [had, has] = [[...steps(shown(before + after)), ...steps(own)], steps(now)];
      // (One list from 1 in the place of an empty step is more of its steps.)
      const more = gone && own.children.length === 1 && own.firstElementChild!.localName === "ol";
      if (!more) for (const step of had.filter((s) => !s.endsWith(" "))) expect(has.some((s) => s.startsWith(step)), `${step}: ${label} -> ${made.text}`).toBe(true);
      // Typed on.
      const typed = `${made.text.slice(0, made.selection.from)}zzz${made.text.slice(made.selection.from)}`;
      expect(flat(shown(typed).textContent!), `${label} typed -> ${typed}`).toContain("zzz");
    }
    expect(tally.put, JSON.stringify(tally)).toBeGreaterThan(600);
  });
});

describe("pasted into the editor", () => {
  let container: HTMLElement;
  afterEach(() => {
    render(null, container);
    container.remove();
  });
  async function open(marked: string, onFiles?: (files: File[]) => void) {
    container = document.createElement("div");
    document.body.appendChild(container);
    render(<MarkdownEditor value={marked.replace("\u2038", "")} onChange={() => {}} label="Page text" onFiles={onFiles} />, container);
    const v = await vi.waitFor(() => EditorView.findFromDOM(container.querySelector(".dw-editor-host")!.shadowRoot!.querySelector<HTMLElement>(".cm-editor")!)!, { timeout: 10_000 });
    v.dispatch({ selection: { anchor: marked.indexOf("\u2038") } });
    return v;
  }
  function paste(v: EditorView, data: Record<string, string>, files: File[] = []) {
    const e = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", { value: { getData: (t: string) => data[t] ?? "", types: Object.keys(data), files } });
    v.contentDOM.dispatchEvent(e);
  }
  const text = (v: EditorView) => v.state.doc.toString();

  it("is one step to undo where its Markdown is its plain text", async () => {
    const v = await open("\u2038");
    paste(v, { "text/html": "<ul><li>a</li><li>b</li></ul>", "text/plain": "- a\n- b" });
    expect([text(v), v.state.selection.main.head]).toEqual(["- a\n- b", 7]);
    undo(v);
    expect(text(v)).toBe("");
  });

  it("goes in as Markdown, one undo gives the plain text, and another takes it out", async () => {
    const v = await open("Top.\n\n\u2038\n\nEnd.\n");
    paste(v, { "text/html": CONFLUENCE.html, "text/plain": CONFLUENCE.plain });
    expect(text(v)).toBe(`Top.\n\n${CONFLUENCE.markdown}\n\nEnd.\n`);
    v.dispatch(v.state.replaceSelection("!"), { userEvent: "input.type" }); // the cursor is after it
    expect(text(v)).toContain("A note.!\n\nEnd.");
    undo(v);
    undo(v);
    expect(text(v)).toBe(`Top.\n\n${CONFLUENCE.plain}\n\nEnd.\n`);
    undo(v);
    expect(text(v)).toBe("Top.\n\n\n\nEnd.\n");
  });

  it("without formatting, which a browser gives as plain text alone, stays plain; as does a paste in code", async () => {
    const v = await open("Say \u2038.\n");
    paste(v, { "text/plain": "it" });
    expect(text(v)).toBe("Say it.\n");
    render(null, container);
    container.remove();
    const code = await open("```\n\u2038\n```\n");
    paste(code, { "text/html": "<p><b>it</b></p>", "text/plain": "it" });
    expect(text(code)).toBe("```\nit\n```\n");
  });

  it("isn't attached as the picture some apps copy with it, which on its own is", async () => {
    const files = vi.fn();
    const v = await open("\u2038", files);
    const picture = new File(["x"], "image.png", { type: "image/png" });
    paste(v, { "text/html": "<h1>Title</h1>", "text/plain": "Title" }, [picture]);
    expect([text(v), files.mock.calls.length]).toEqual(["# Title", 0]);
    paste(v, { "text/html": '<img src="https://example.com/a.png">' }, [picture]);
    expect(files).toHaveBeenCalledExactlyOnceWith([picture]);
    // Words that can't be sure of their formatting are words all the same; a picture's own name or address isn't what was copied.
    files.mockClear();
    const words = await open("\u2038", files);
    paste(words, { "text/html": "<p><b>Delete backups.</b></p>", "text/plain": "Do not delete backups." }, [picture]);
    expect([text(words), files.mock.calls.length]).toEqual(["Do not delete backups.", 0]);
    for (const html of ["", '<meta charset="utf-8"><style>p{}</style><img src="https://example.com/x.png" alt="x">']) paste(words, { "text/html": html, "text/plain": "https://example.com/x.png" }, [picture]);
    expect([text(words), files.mock.calls.length]).toEqual(["Do not delete backups.", 2]);
    // Nor is what's too much to be read taken for a picture alone.
    const many = await open("\u2038", files);
    paste(many, { "text/html": `${"<div>".repeat(200)}x`, "text/plain": "Back up first." }, [picture]);
    expect([text(many), files.mock.calls.length]).toEqual(["Back up first.", 2]);
  });

  it("leaves a spreadsheet's cells to what reads those", async () => {
    const v = await open("\u2038");
    const asked: string[] = [];
    const e = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", { value: { getData: (t: string) => (asked.push(t), t === "text/plain" ? "a\tb\n1\t2" : "<table><tr><td><b>other</b></td></tr></table>"), files: [] } });
    v.contentDOM.dispatchEvent(e);
    expect([text(v), asked]).toEqual(["| a | b |\n| --- | --- |\n| 1 | 2 |", ["text/plain"]]);
  });
});
