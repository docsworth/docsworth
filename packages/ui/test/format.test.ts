import { describe, expect, it } from "vitest";
import { applyFormat, type FormatOp } from "../src/format.js";
import { renderMarkdown } from "../src/markdown.js";

// The toolbar's formatting, as pure text changes. Each case is written with the selection marked
// by `{` and `}` (a bare `{}` is the cursor), before and after, and states the exact text.

function run(op: FormatOp, marked: string): string {
  const from = marked.indexOf("{");
  const to = marked.indexOf("}") - 1;
  const doc = marked.replace("{", "").replace("}", "");
  const { text, selection } = applyFormat(op, doc, { from, to });
  return `${text.slice(0, selection.from)}{${text.slice(selection.from, selection.to)}}${text.slice(selection.to)}`;
}

describe("bold and italic", () => {
  it("wraps the selection, and selects what it wrapped", () => {
    expect(run("bold", "a {word} b")).toBe("a **{word}** b");
    expect(run("italic", "a {word} b")).toBe("a *{word}* b");
  });

  it("leaves the whitespace around a selection outside the markers, where emphasis can't take it", () => {
    expect(run("bold", "a{ word }b")).toBe("a **{word}** b");
  });

  it("an empty selection gets an empty pair, with the cursor inside", () => {
    expect(run("bold", "a {}b")).toBe("a **{}**b");
    expect(run("italic", "a {}b")).toBe("a *{}*b");
  });

  it("unwraps what's already wrapped, from outside or inside the markers", () => {
    expect(run("bold", "a **{word}** b")).toBe("a {word} b");
    expect(run("bold", "a {**word**} b")).toBe("a {word} b");
    expect(run("italic", "a *{word}* b")).toBe("a {word} b");
    expect(run("bold", "a **{}** b")).toBe("a {} b");
  });

  it("counts the stars: italic in bold adds one, bold in italic adds two, and each comes off alone", () => {
    expect(run("italic", "**{x}**")).toBe("***{x}***");
    expect(run("bold", "*{x}*")).toBe("***{x}***");
    expect(run("italic", "***{x}***")).toBe("**{x}**");
    expect(run("bold", "***{x}***")).toBe("*{x}*");
  });

  it("uses stars, which work inside a word", () => {
    const out = run("italic", "foo{bar}baz").replace(/[{}]/g, "");
    expect(out).toBe("foo*bar*baz");
    expect(renderMarkdown(out, { pagePath: "", pageIds: new Map() })).toContain("<em>bar</em>");
  });
});

describe("inline code", () => {
  it("wraps in backticks", () => {
    expect(run("code", "run {make test} now")).toBe("run `{make test}` now");
  });

  it("takes a run one longer than any inside, padded where the code starts or ends with a backtick", () => {
    expect(run("code", "{a `b` c}")).toBe("``{a `b` c}``");
    expect(run("code", "{`x}")).toBe("`` {`x} ``");
    const out = run("code", "{a ``b`` c}").replace(/[{}]/g, "");
    expect(renderMarkdown(out, { pagePath: "", pageIds: new Map() })).toContain("<code>a ``b`` c</code>");
  });

  it("unwraps a code span", () => {
    expect(run("code", "`{x}`")).toBe("{x}");
  });

  it("over several lines, fences the whole lines with a fence longer than any inside", () => {
    expect(run("code", "intro\n{a\nb}\nafter")).toBe("intro\n```\n{a\nb}\n```\nafter");
    const marked = "{x\n````\ny}";
    expect(run("code", marked)).toBe("`````\n{x\n````\ny}\n`````");
  });
});

describe("headings", () => {
  it("cycles a line through ##, ### and plain", () => {
    expect(run("heading", "Ti{}tle\n")).toBe("## Ti{}tle\n");
    expect(run("heading", "## Ti{}tle\n")).toBe("### Ti{}tle\n");
    expect(run("heading", "### Ti{}tle\n")).toBe("Ti{}tle\n");
  });

  it("over several lines, leaves the blank ones blank", () => {
    expect(run("heading", "{a\n\nb}")).toBe("{## a\n\n## b}");
  });

  it("never demotes the page's # title, and takes a deeper heading to plain", () => {
    expect(run("heading", "# Ti{}tle\n")).toBe("# Ti{}tle\n");
    expect(run("heading", "#### Ti{}tle\n")).toBe("Ti{}tle\n");
  });
});

describe("lists", () => {
  it("adds a bullet to each selected line, keeping indentation and skipping blank ones", () => {
    expect(run("list", "{a\n\n  b}")).toBe("{- a\n\n  - b}");
  });

  it("takes the bullets off when every selected line has one", () => {
    expect(run("list", "{- a\n- b}")).toBe("{a\nb}");
  });

  it("makes lines tasks, a bullet becoming a task in place, and takes tasks back off", () => {
    expect(run("checklist", "{a\n- b}")).toBe("{- [ ] a\n- [ ] b}");
    expect(run("checklist", "{- [ ] a\n- [x] b}")).toBe("{a\nb}");
  });

  it("puts the cursor after the marker it added", () => {
    expect(run("list", "{}")).toBe("- {}");
  });
});

describe("links", () => {
  it("links the selection and selects the URL to type", () => {
    expect(run("link", "see {the docs} here")).toBe("see [the docs]({url}) here");
  });

  it("with nothing selected, selects the text to type", () => {
    expect(run("link", "see {} here")).toBe("see [{text}](url) here");
  });

  it("a selected URL becomes the destination, and the text is selected", () => {
    expect(run("link", "see {https://example.com/a} here")).toBe("see [{text}](https://example.com/a) here");
  });
});

describe("blocks: tables and admonitions", () => {
  it("adds a table after the line, with a blank line on each side", () => {
    expect(run("table", "intro{}\nnext")).toBe("intro\n\n| {Column} | Column |\n| --- | --- |\n|  |  |\n\nnext");
  });

  it("on a blank line, adds the table there", () => {
    expect(run("table", "a\n\n{}\n\nb")).toBe("a\n\n| {Column} | Column |\n| --- | --- |\n|  |  |\n\nb");
  });

  it("at the end of a page with no final newline", () => {
    expect(run("table", "a{}")).toBe("a\n\n| {Column} | Column |\n| --- | --- |\n|  |  |");
  });

  it("puts the selected lines in a note, apart from what's around them", () => {
    expect(run("admonition", "before\n{a\nb}\nafter")).toBe("before\n\n:::note\n\n{a\nb}\n\n:::\n\nafter");
  });

  it("with nothing selected, adds a note to fill in", () => {
    expect(run("admonition", "a{}\n")).toBe("a\n\n:::note\n\n{Text}\n\n:::\n");
  });

  it("renders as the page view renders: a table, and a box", () => {
    const opts = { pagePath: "", pageIds: new Map<string, string>() };
    const table = run("table", "intro{}").replace(/[{}]/g, "");
    expect(renderMarkdown(table, opts)).toContain("<table>");
    const note = run("admonition", "intro\n{some text}").replace(/[{}]/g, "");
    const html = renderMarkdown(note, opts);
    expect(html).toContain("dw-admonition");
    expect(html).toContain("some text");
  });
});

describe("at the very start of a text that opens with a blank line", () => {
  it("formats the empty first line, as any other", () => {
    expect(run("heading", "{}\nabc")).toBe("## {}\nabc");
    expect(run("list", "{}\nabc")).toBe("- {}\nabc");
    expect(run("checklist", "{}\nabc")).toBe("- [ ] {}\nabc");
    expect(run("table", "{}\nabc")).toBe("| {Column} | Column |\n| --- | --- |\n|  |  |\n\nabc");
    expect(run("admonition", "{}\nabc")).toBe(":::note\n\n{Text}\n\n:::\n\nabc");
  });
});
