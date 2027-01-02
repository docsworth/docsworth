import { describe, expect, it } from "vitest";
import { type El, MAX_DEPTH, parseStorage, textOf } from "../src/core/storage-format.js";
import { type Names, writePage } from "../src/core/page-markdown.js";
import { readStorage } from "../src/core/storage-blocks.js";
import { missIn, storageDocument } from "../scripts/fuzz-storage.js";
import { bestInTurns } from "./helpers.js";

// A Confluence page's storage format, as a page's Markdown: no space, no network. What pages name is
// answered here by `names`.

const show = (el: El): string => el.kids.map((k) => (typeof k === "string" ? JSON.stringify(k) : `${k.name}${[...k.attrs].map(([a, v]) => `[${a}=${v}]`).join("")}(${show(k)})`)).join(" ");
const names: Names = {
  link: (r) => ("url" in r ? { to: r.url } : "page" in r ? { to: "other.md", ...("id" in r.page ? { title: "Its title" } : {}) } : "file" in r ? { note: "file not imported" } : "issue" in r ? { to: `https://acme.atlassian.net/browse/${r.issue}` } : { to: "#here" }),
  image: (r) => ({ to: "url" in r ? r.url : "file" in r && /gone/.test(r.file) ? null : "page.assets/a.png" }),
  user: (id) => (id === "1:ada" ? "Ada" : "someone"),
  children: () => [{ title: "Child (1)", to: "page/child.md" }],
};
/** The page's Markdown after its title, and that it reads back as it should. */
const md = (storage: string) => {
  const { body, same } = writePage("T", readStorage(storage), names);
  expect(same, body).toBe(true);
  return body.replace(/^# T\n\n?/, "").trimEnd();
};
const macro = (name: string, params: Record<string, string> = {}, body = "") => `<ac:structured-macro ac:name="${name}" ac:schema-version="1">${Object.entries(params).map(([k, v]) => `<ac:parameter ac:name="${k}">${v}</ac:parameter>`).join("")}${body}</ac:structured-macro>`;
const rich = (body: string) => `<ac:rich-text-body>${body}</ac:rich-text-body>`;
const plain = (body: string) => `<ac:plain-text-body><![CDATA[${body}]]></ac:plain-text-body>`;

describe("the storage format's parser", () => {
  it.each([
    ["references, HTML's named ones too", "<p>a &amp; b&nbsp;&rsquo;c&#8217;&#x2019; &bogus; &lt;b></p>", 'p("a & b\u00a0\u2019c\u2019\u2019 &bogus; <b>")'],
    ["CDATA, as it is", "<x><![CDATA[a]] &amp; <b>]]></x>", 'x("a]] &amp; <b>")'],
    ["attributes, in either quotes, with their references", `<ri:page ri:content-title="X &quot;y&quot; > z" b='&apos;' c/>`, `ri:page[ri:content-title=X "y" > z][b='][c=]()`],
    ["elements that hold nothing, closed or not", "a<br>b<hr/>c</br>", '"a" br() "b" hr() "c"'],
    ["a `<` that starts no tag", "a < b <3 <", '"a " "<" " b " "<" "3 " "<"'],
    ["tags closed twice, out of order or never", "</p>x<b>y<i>z</b>w</i><p>end", '"x" b("y" i("z")) "w" p("end")'],
    ["comments, which say nothing", "a<!-- <b> -->c<!-- never", '"a" "c"'],
    ["CDATA that never ends", "<![CDATA[a <p>", '"a <p>"'],
    ["a reference to no character", "&#0;&#xD800;&#99999999;", '"\ufffd\ufffd&#99999999;"'],
  ])("reads %s", (_, xml, tree) => expect(show(parseStorage(xml))).toBe(tree));

  it("lets a closing tag past its limit close only what was opened past it", () => {
    const depthOf = (el: El, text: string): number => {
      for (const k of el.kids) {
        const d = typeof k === "string" ? (k === text ? 0 : -1) : depthOf(k, text);
        if (d >= 0) return d + 1;
      }
      return -1;
    };
    expect(depthOf(parseStorage(`${"<div>".repeat(MAX_DEPTH + 5)}${"</div>".repeat(5)}here`), "here")).toBe(MAX_DEPTH + 1);
  });

  it("keeps the text of what's nested past its limit, at the limit", () => {
    const deep = `${"<div>".repeat(5000)}deep${"</div>".repeat(5000)}<p>after</p>`;
    const root = parseStorage(deep);
    let n = 0;
    for (let el: El | undefined = root; el; el = el.kids.find((k): k is El => typeof k !== "string")) n++;
    expect(n).toBeLessThanOrEqual(MAX_DEPTH + 2);
    expect(textOf(root)).toBe("deepafter");
    expect(root.kids.length).toBe(2); // every `</div>` closed its own
  });
});

describe("a Confluence page as Markdown", () => {
  it.each<[string, string, string]>([
    ["marks", "<p>a <strong>bold </strong>b, <em>e</em> <s>gone</s> <u>u</u> <code>x</code></p>", "a **bold** b, *e* ~~gone~~ u `x`"],
    ["a mark that CommonMark can't start or end there, as text", "<p>x<strong>(y)</strong>z and <strong>a</strong><em>b</em></p>", "x(y)z and **a***b*"],
    ["code right after code, and code with backticks", "<p><code>a</code><code>b</code> <code>`c`</code></p>", "`ab` `` `c` ``"],
    ["raised and lowered digits, which would change a number", "<p>10<sup>6</sup> H<sub>2</sub>O 4<sup>th</sup> x<sup>[1]</sup></p>", "10⁶ H₂O 4th x^([1])"],
    ["line breaks, two of them a new paragraph", "<p>one<br/>two<br/><br/>three<br/></p><p><br/></p>", "one\\\ntwo\n\nthree"],
    ["what would start a list, a heading or a quote", "<p>1. a</p><p># b</p><p>- c</p><p>&gt; d</p><p>---</p><p>:::note</p>", "1\\. a\n\n\\# b\n\n\\- c\n\n\\> d\n\n\\-\\-\\-\n\n\\:::note"],
    ["HTML, references and links typed as text", "<p>&lt;b&gt; &amp;amp; [a](b) *x* a_b ![c](d)</p>", "\\<b> \\&amp; \\[a\\](b) \\*x\\* a_b !\\[c\\](d)"],
    ["a URL typed as text, unescaped", "<p>*see* https://x.dev/_a_ now</p>", "\\*see\\* https://x.dev/_a_ now"],
    ["lists in lists, and an empty item", "<ul><li>a<ul><li><p>b</p></li></ul></li><li/><li><p>c</p><p>d</p></li></ul>", "- a\n  - b\n- c\n\n  d"],
    ["numbers that go on, and two lists in a row apart", `<ol start="3"><li>c</li><li/><li>e</li></ol><ol><li>again</li></ol>`, "3. c\n4.\n5. e\n\n1) again"],
    ["a list of nothing under text, which would be read as text", `<ol><li>a<ol><li>${macro("code", {}, plain(""))}</li></ol></li></ol>`, "1. a"],
    ["a numbered list under text, where CommonMark reads one only from 1", `<ul><li>a<ol start="4"><li>b</li></ol></li></ul>`, "- a\n\n  4. b"],
    ["tasks, ticked or not, and no empty one", "<ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body><span>done</span></ac:task-body></ac:task><ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>to do</ac:task-body></ac:task><ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body> </ac:task-body></ac:task></ac:task-list>", "- [x] done\n- [ ] to do"],
    ["a task typed in a list", "<ul><li>[x] done</li></ul>", "- [x] done"],
    ["headings, one down where the page has an h1", "<h1>A<br/>b</h1><h2><strong>C</strong> #</h2><h6>d</h6>", "## A b\n\n### C \\#\n\n###### d"],
    ["headings as they are where it has none", "<h2>A</h2><h3>b</h3>", "## A\n\n### b"],
    ["code with its language and title, in a fence its text can't end", `<p>${macro("code", { language: "c#", title: "T" }, plain("```\nx\n"))}</p>`, "**T**\n\n````csharp\n```\nx\n````"],
    ["code with a language no fence can hold", macro("code", { language: "a b`" }, plain("x")), "```\nx\n```"],
    ["preformatted text", "<pre>a<br/>  b</pre>", "```\na\n  b\n```"],
    ["preformatted text that's marked, as code still", "<pre><span>a</span>\n<strong>b</strong><br/><code>c</code></pre>", "```\na\nb\nc\n```"],
    ["preformatted text with what no code block holds, as text, its lines kept", `<pre>\nask <ac:link><ri:user ri:account-id="1:ada"/></ac:link>\r\nsee <ac:link><ri:page ri:content-title="Other"/></ac:link>\n\n<a href="https://x.dev">x\ny</a> <ac:image><ri:attachment ri:filename="a.png"/></ac:image>${macro("anchor", { "": "k" })}\n</pre>`, "ask @Ada\\\nsee [Other](other.md)\n\n[x](https://x.dev)\\\n[y](https://x.dev) ![a](page.assets/a.png)"],
    ["preformatted text with a raised digit, which would change a number", "<pre>10<sup>6</sup></pre>", "10\u2076"],
    ["a space in a link that's an address alone", `<p>see<a href="https://x.dev/a"> https://x.dev/a </a>now</p>`, "see <https://x.dev/a> now"],
    ["the same of a macro's plain text, which has only text in it in Confluence", macro("code", {}, '<ac:plain-text-body>a <ac:link><ri:page ri:content-title="Other"/></ac:link></ac:plain-text-body>'), "a [Other](other.md)"],
    ["the four boxes", ["info", "tip", "note", "warning"].map((n) => macro(n, {}, rich("<p>t</p>"))).join(""), "> [!NOTE]\n> t\n\n> [!TIP]\n> t\n\n> [!WARNING]\n> t\n\n> [!CAUTION]\n> t"],
    ["a box's title, and a list in one", macro("info", { title: "Hi" }, rich("<p>t</p>")) + macro("info", {}, rich("<ul><li>x</li></ul>")), "> [!NOTE]\n> **Hi**\n>\n> t\n\n> [!NOTE]\n>\n> - x"],
    ["code in a box, with a break that ends no line in Markdown", macro("info", {}, rich(macro("code", {}, plain("a\u2028b\n\nc")))), "> [!NOTE]\n>\n> ```\n> a\u2028b\n>\n> c\n> ```"],
    ["a box in a list, where no alert is drawn", `<ul><li>${macro("note", {}, rich("<p>t</p>"))}</li></ul>`, "- > **Warning**\n  >\n  > t"],
    ["the purple box, once and not its fallback too", `<ac:adf-extension><ac:adf-node type="panel"><ac:adf-attribute key="panel-type">note</ac:adf-attribute><ac:adf-content><p>t</p></ac:adf-content></ac:adf-node><ac:adf-fallback><div class="panel"><p>t</p></div></ac:adf-fallback></ac:adf-extension>`, "> [!IMPORTANT]\n> t"],
    ["another new node, by its fallback", `<ac:adf-extension><ac:adf-node type="decision-list"><ac:adf-attribute key="local-id">9</ac:adf-attribute></ac:adf-node><ac:adf-fallback><ul><li>ship it</li></ul></ac:adf-fallback></ac:adf-extension>`, "- ship it"],
    ["a panel", macro("panel", { title: "P", bgColor: "#fff" }, rich("<p>t</p>")), "> **P**\n>\n> t"],
    ["an expand with nothing in it, by its title", macro("expand", { title: "Old steps" }, rich("")), "> **Old steps**"],
    ["a link to something it doesn't know", `<p><ac:link><ri:shortcut ri:key="jira" ri:parameter="AB-1"/></ac:link> <ac:link><ri:shortcut ri:key="x"/><ac:link-body>text</ac:link-body></ac:link></p>`, "*(link, not imported: jira AB-1)* text"],
    ["one it knows nothing of, whose name it can't tell", `<p><ac:link><ri:new-thing ri:content-title="Layoffs"/></ac:link></p>`, "*(link, not imported)*"],
    ["an expand", macro("expand", { title: "More &amp; &lt;b&gt;" }, rich("<p>t</p>")), "<details>\n<summary>More &amp; &lt;b&gt;</summary>\n\nt\n\n</details>"],
    ["layouts and columns, in order", `<ac:layout><ac:layout-section ac:type="two_equal"><ac:layout-cell><p>a</p></ac:layout-cell><ac:layout-cell><p>b</p></ac:layout-cell></ac:layout-section></ac:layout>${macro("section", {}, rich(macro("column", { width: "50%" }, rich("<p>c</p>"))))}`, "a\n\nb\n\nc"],
    ["a table, its cells' lists and code on one line", `<table><colgroup><col/></colgroup><tbody><tr><th>A</th><th><p>B|C</p></th></tr><tr><td>x<br/>y</td><td><ul><li>i</li><li>j</li></ul></td></tr><tr><th>r</th><td>${macro("code", {}, plain("a | b\n  c"))}</td></tr></tbody></table>`, "| A | B\\|C |\n| --- | --- |\n| x<br>y | • i<br>• j |\n| **r** | `a \\| b`<br>`c` |"],
    ["a table with no header, and merged cells", `<table><tbody><tr><td rowspan="2">a</td><td>b</td></tr><tr><td>c</td></tr><tr><td colspan="2">d</td></tr></tbody></table>`, "|  |  |\n| --- | --- |\n| a | b |\n|  | c |\n| d |  |"],
    ["a table in a table", "<table><tbody><tr><td><table><tbody><tr><td>a</td><td>b</td></tr></tbody></table></td></tr></tbody></table>", "|  |\n| --- |\n| a \\| b |"],
    ["links, their text marked", `<p><a href="https://x.dev/a_b(c)?q=1&amp;copy=2;">t <strong>u</strong></a> <a href="https://x.dev/a">https://x.dev/a</a>!</p>`, "[t **u**](https://x.dev/a_b%28c%29?q=1&copy=2;) <https://x.dev/a>!"],
    ["a link to a page: by its title, with text, and as a card", `<p><ac:link><ri:page ri:content-title="Other"/></ac:link> <ac:link><ri:page ri:content-title="Other"/><ac:plain-text-link-body><![CDATA[see]]></ac:plain-text-link-body></ac:link> <ac:link><ri:content-entity ri:content-id="5"/></ac:link></p>`, "[Other](other.md) [see](other.md) [Its title](other.md)"],
    ["two cards with a space between them", `<p><ac:link><ri:content-entity ri:content-id="5"/></ac:link> <ac:link><ri:content-entity ri:content-id="6"/></ac:link></p>`, "[Its title](other.md) [Its title](other.md)"],
    ["a card's text, which is Confluence's own, and an author's", `<p><ac:link ac:card-appearance="inline"><ri:content-entity ri:content-id="5"/><ac:link-body>Old title</ac:link-body></ac:link> <ac:link><ri:content-entity ri:content-id="5"/><ac:link-body>the plan</ac:link-body></ac:link></p>`, "[Its title](other.md) [the plan](other.md)"],
    ["a space at a card's end", `<p><ac:link ac:card-appearance="inline"><ri:content-entity ri:content-id="5"/><ac:link-body>Old </ac:link-body></ac:link>(see it)</p>`, "[Its title](other.md) (see it)"],
    ["a `!` before a link, which would be an image", `<p>Stop!<a href="https://x.dev">x</a></p>`, "Stop\\![x](https://x.dev)"],
    ["code right after code marked otherwise, where the mark can't be", "<p><code>*</code><em><code>)</code></em>t</p>", "`*)`t"],
    ["a `!` before a link, and no more escaped for it", `<p>It's (so) #1, a+b = c!<a href="https://x.dev">x</a></p>`, "It's (so) #1, a+b = c\\![x](https://x.dev)"],
    ["an image in a link, its name a bracket", `<p><a href="https://x.dev"><ac:image ac:alt="["><ri:attachment ri:filename="a.png"/></ac:image></a></p>`, "[![\\[](page.assets/a.png)](https://x.dev)"],
    ["the child pages twice, once", `${macro("children")}${macro("children")}`, "- [Child (1)](page/child.md)\n\n*(the child pages, listed above)*"],
    ["a file that isn't taken", `<p><ac:link><ri:attachment ri:filename="f.xlsx"/><ac:link-body>the <em>sheet</em></ac:link-body></ac:link>.</p>`, "the *sheet* (file not imported)."],
    ["images, one that isn't there, and a caption", `<p><ac:image ac:alt="A b"><ri:attachment ri:filename="x.png"/></ac:image></p><ac:image><ri:attachment ri:filename="gone.png"/><ac:caption><p>Cap</p></ac:caption></ac:image><ac:image><ri:url ri:value="https://x.dev/i.png"/></ac:image>`, "![A b](page.assets/a.png)\n\n*(image not imported: gone)*\n\n*Cap*\n\n![](https://x.dev/i.png)"],
    ["an image of something it doesn't know, whose name it can't tell", `<ac:image ac:alt="Layoffs"><ri:new-thing ri:content-id="5"/></ac:image><p>a <ac:image/></p>`, "*(image not imported)*\n\na *(image not imported)*"],
    ["spaces in an address that aren't ASCII's", `<p><a href="https://x.dev/a&#x3000;b&nbsp;c?d=%E9 e">t</a></p>`, "[t](https://x.dev/a%E3%80%80b%C2%A0c?d=%E9%20e)"],
    ["an image's name from its file", `<ac:image><ri:attachment ri:filename="Flow v2.png"/></ac:image>`, "![Flow v2](page.assets/a.png)"],
    ["mentions: a `userkey` holds an account id, and a link's own words win", `<p><ac:link><ri:user ri:userkey="1:ada"/></ac:link>, <ac:link><ri:user ri:account-id="9"/></ac:link>, <ac:link><ri:user ri:userkey="ff80"/><ac:plain-text-link-body><![CDATA[Cole Shaw]]></ac:plain-text-link-body></ac:link></p>`, "@Ada, @someone, Cole Shaw"],
    ["emoji: carried, by id, by old name, or none known", `<p><ac:emoticon ac:name="blue-star" ac:emoji-fallback="\u{1f609}"/><ac:emoticon ac:name="x" ac:emoji-id="1f680" ac:emoji-fallback=":rocket:"/><ac:emoticon ac:name="tick"/><ac:emoticon ac:name="x" ac:emoji-id="atl-1" ac:emoji-fallback=":party:"/></p>`, "\u{1f609}\u{1f680}\u2705:party:"],
    ["an emoticon that is an image", `<p><ac:image ac:alt="cross (x)" ac:class="emoticon emoticon-cross"><ri:url ri:value="https://x.dev/error.svg"/></ac:image></p>`, "\u274c"],
    ["a status, a date, and a template's hint, which no reader sees", `<p>${macro("status", { colour: "Green", title: "DONE" })} <time datetime="2026-01-05"/><ac:placeholder>Add a date</ac:placeholder></p>`, "**DONE** 2026-01-05"],
    ["a Jira issue, linked where it's the site's own Jira", `<p>${macro("jira", { server: "System Jira", key: "AB-1" })} ${macro("jira", { server: "Other", key: "CD-2" })} ${macro("jira", { jqlQuery: "project = X" })}</p>`, "[AB-1](https://acme.atlassian.net/browse/AB-1) CD-2 *(jira macro, not imported: `project = X`)*"],
    ["a diagram's picture, and one that isn't there", `<p>${macro("drawio", { diagramName: "Arch" })} ${macro("drawio", { diagramName: "gone" })}</p>`, "![Arch](page.assets/a.png) *(drawio diagram, not imported: gone)*"],
    ["the child pages", macro("children"), "- [Child (1)](page/child.md)"],
    ["a file shown", `<p>${macro("view-file", { name: '<ri:attachment ri:filename="a.docx"/>' })}</p>`, "a.docx (file not imported)"],
    ["a macro it doesn't know: its text, rich or plain", macro("table-filter", { id: "7" }, rich("<p>t</p>")) + macro("plantuml", {}, plain("a -> b")), "t\n\n```plantuml\na -> b\n```"],
    ["one with no text, and what it names", `<p>${macro("gallery")}</p><p>${macro("include", { "": '<ac:link><ri:page ri:content-title="Other"/></ac:link>' })}</p><p>${macro("widget", { url: '<ri:url ri:value="https://y.be/x"/>' })}</p>`, "*(gallery macro, not imported)*\n\n*(include macro, not imported:* [*Other*](other.md)*)*\n\n*(widget macro, not imported:* <https://y.be/x>*)*"],
    ["an older macro", `<ac:macro ac:name="attachments"><ac:parameter ac:name="upload">true</ac:parameter></ac:macro>`, "*(attachments macro, not imported)*"],
  ])("writes %s", (_, storage, markdown) => expect(md(storage)).toBe(markdown));

  it("names each macro that came over as something else, and how", () => {
    expect([...readStorage(macro("toc") + macro("gallery") + macro("table-filter", {}, rich("x")) + macro("info", {}, rich("x")) + macro("details", {}, rich("x")) + macro("gallery")).macros]).toEqual([["toc", "nothing"], ["gallery", "named"], ["table-filter", "text"]]);
  });

  it("puts an anchor at the heading it's in, before, or under", () => {
    const at = (name: string) => macro("anchor", { "": name });
    const doc = readStorage(`<p>${at("top")}x</p><h2>One ${at("In it")}</h2><p>a ${at("under")}</p><p>${at("before")}</p><h2>Two</h2>`);
    expect([...doc.anchors]).toEqual([["top", -1], ["init", 0], ["under", 0], ["before", 1]]);
  });

  it("says so where a page doesn't read back as it was written, or lost a text as it was read", () => {
    const doc = readStorage("<p>a</p>");
    doc.blocks.push({ k: "code", lang: "\n```\n\nlost", title: "", text: "b" });
    expect(writePage("T", doc, names).same).toBe(false);
    // What the blocks left out, they can't say they left out: the page's own texts can.
    const read = readStorage("<p>one</p><p>two</p><ul><li>[x] three</li></ul>");
    expect(read.words).toEqual(["one", "two", "[x] three"]);
    expect(writePage("T", read, names).same).toBe(true);
    for (const lost of [0, 1, 2]) expect(writePage("T", { ...read, blocks: read.blocks.filter((_, i) => i !== lost) }, names).same).toBe(false);
    expect(writePage("T", { ...read, blocks: [...read.blocks].reverse() }, names).same).toBe(false);
  });

  it("counts as a page's texts what a reader sees, once", () => {
    const words = (storage: string) => readStorage(storage).words;
    expect(words(macro("expand", { title: "More" }, rich("a")) + macro("toc", { title: "no" }) + macro("code", {}, plain("b")))).toEqual(["More", "a", "b"]);
    expect(words('<ac:adf-extension><ac:adf-node type="panel"><ac:adf-attribute key="panel-type">note</ac:adf-attribute><ac:adf-content>c</ac:adf-content></ac:adf-node><ac:adf-fallback>c</ac:adf-fallback></ac:adf-extension>')).toEqual(["c"]);
    expect(words('<a href="https://x.dev">https://x.dev</a><a href="https://x.dev">d</a><ac:placeholder>e</ac:placeholder>')).toEqual(["d"]);
  });

  it("takes names someone else writes for no more than names", () => {
    expect(md('<p><ac:emoticon ac:name="constructor"/> <ac:image ac:class="emoticon emoticon-constructor"><ri:url ri:value="https://x.dev/i.png"/></ac:image> <constructor>a</constructor></p>')).toBe(":constructor: ![](https://x.dev/i.png) a");
    expect(md(macro("code", { language: "constructor" }, plain("x")) + macro("constructor", {}, rich("<p>b</p>")))).toBe("```constructor\nx\n```\n\nb");
  });

  it("writes no control character, which a terminal would act on", () => {
    expect(md("<p>a\u001b[31m&#27;[2J&#x9b;b</p>" + macro("code", {}, plain("\u001b]0;x\u0007\ty")) + '<p><ac:emoticon ac:name="x" ac:emoji-id="001b"/><a href="#%1B]52;c%07">#%1B]52;c%07</a></p>')).toBe("a[31m[2Jb\n\n```\n]0;x\ty\n```\n\n[\\]52;c](#here)");
  });

  it("says what random pages say, whatever's in them (scripts/fuzz-storage.ts)", () => {
    let seed = 20261231;
    const rand = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const docs = Array.from({ length: 250 }, (_, i) => [storageDocument(rand, i % 10 === 9), i % 10 === 9] as const);
    expect(new Set(docs.map(([d]) => d)).size).toBeGreaterThan(230);
    for (const [doc, broken] of docs) expect(missIn(doc, broken), doc).toBeNull();
  }, 60_000);
});

describe("hostile pages", () => {
  const convert = (storage: string) => writePage("T", readStorage(storage), names);
  const SIZE = 128 * 1024;
  const fill = (unit: string, size = SIZE) => unit.repeat(Math.ceil(size / unit.length));
  const prose = fill("<p>Restart the service, then check its log.</p>");

  // Each against prose of its size, in turns: a slow machine slows both.
  it.each([
    ["elements opened and never closed", fill("<div>")],
    ["lists in lists", fill("<ul><li>")],
    ["quotes in quotes", fill("<blockquote>a")],
    ["tables in tables", fill("<table><tr><td>")],
    ["closing tags that close nothing", `<p>${fill("</b>")}`],
    ["a tag that never ends", `<a ${fill("b ")}`],
    ["`<` after `<`", fill("<")],
    ["CDATA that never ends", fill("<![CDATA[")],
    ["references, each another", Array.from({ length: SIZE / 8 }, (_, i) => `&a${i.toString(36)};`).join("")],
    ["escapes after a link's start", `<p>[a](b "${fill("*")}</p>`],
    ["backslashes", `<p>${fill("\\")}</p>`],
    ["`|` in a cell", `<table><tr><td>${fill("\\|")}</td></tr></table>`],
    ["`!` and links", `<p>${fill('!<a href="https://x.dev">b</a>')}</p>`],
    ["spaces", `<p>a${fill(" ")}b</p>`],
    ["marks in marks", fill("<b><i>a</i></b>")],
    ["tasks typed in a list", `<ul>${fill("<li>[x] a</li>")}</ul>`],
    ["the child pages, again and again", fill(macro("children"))],
    ["a heading that ends in `#`s, then doesn't", `<h1>${fill("#")}x</h1>`],
  ])("%s: under 2 s, or within 20× of prose of the same size", (_, hostile) => {
    const [slow, benign] = bestInTurns(convert, [hostile, prose]);
    expect(slow, `${Math.round(slow)} ms against ${Math.round(benign)} ms`).toBeLessThan(Math.max(2000, 20 * benign));
  }, 120_000);

  it("a code block of very many lines in a cell, and lists of very many items", () => {
    const cell = (body: string) => `<table><tr><td>${body}</td></tr></table>`;
    const [code, list] = [convert(cell(macro("code", {}, plain("a\n".repeat(200_000))))), convert(`<ul><li>a</li><ul>${"<li>b</li>".repeat(150_000)}</ul></ul>`)];
    expect([code.same, list.same]).toEqual([true, true]);
  }, 120_000);

  it("writes lists in lists no deeper than its limit, their text kept", () => {
    const { body, same } = convert("<ul><li>a".repeat(60));
    expect(same).toBe(true);
    expect(Math.max(...body.split("\n").map((l) => /^ */.exec(l)![0].length))).toBeLessThanOrEqual(2 * 12);
    expect(body.match(/a/g)).toHaveLength(60);
  });

  it("writes no more cells for merged ones than its limit", () => {
    const rows = Array.from({ length: 40 }, () => `<tr>${'<td colspan="1000" rowspan="1000">a</td>'.repeat(5)}</tr>`).join("");
    expect(convert(`<table>${rows}</table>`).body.split("|").length).toBeLessThan(30_000);
  });
});
