import { HtmlRenderer } from "commonmark";
import { describe, expect, it } from "vitest";
import { parseGfm } from "../src/core/gfm.js";
import { markMentions, mentionsIn } from "../src/core/mentions.js";
import { rng } from "./acl-oracle.js";

// Who a comment's text names, and that what's drawn as a mention is what's read as one.

const names = (text: string) => [...mentionsIn(text)];
const drawn = (text: string) => new HtmlRenderer({ safe: true }).render(markMentions(parseGfm(text)));
const marked = (text: string) => [...drawn(text).matchAll(/<span class="dw-mention">@([^<]*)<\/span>/g)].map((m) => m[1]!.toLowerCase());

describe("a mention", () => {
  it.each([
    ["@bob can you check?", "bob"],
    ["Done.@bob", "bob"],
    ["(@bob)", "bob"],
    ["@bob's step", "bob"],
    ["Ask @bob.", "bob"],
    ["Ask @bob, @Carol; @dan-smith!", "bob carol dan-smith"],
    ["@octo_acme, an Enterprise Managed User", "octo_acme"],
    ["**@bob** and *@carol*", "bob carol"],
    ["- @bob\n- [ ] @carol", "bob carol"],
    ["| who |\n| --- |\n| @bob |", "bob"],
    ["> @bob", "bob"],
    ["@al&#105;ce, written with an entity", "alice"],
    ["&#64;bob too", "bob"],
    [`@${"a".repeat(100)}`, "a".repeat(100)],
  ])("%s", (text, who) => {
    expect(names(text)).toEqual(who.split(" "));
    expect(marked(text)).toEqual(who.split(" "));
  });

  it.each([
    ["an address", "sam@example.com"],
    ["a package", "@types/node"],
    ["a team", "@acme/platform"],
    ["a host", "@bob.dev"],
    ["a path's end", "medium.com/@bob"],
    ["inline code", "`@bob`"],
    ["a code block", "```\n@bob\n```"],
    ["a link's text", "[@bob](https://example.com)"],
    ["a link's address", "[x](https://example.com/@bob)"],
    ["a bare address", "https://example.com/@bob"],
    ["raw HTML", '<b title="@bob">x</b>'],
    ["more of a word", "@bobé"],
    ["two signs", "@@bob"],
    ["a sign alone", "@ bob"],
    ["one too long to be a login", `@${"a".repeat(101)}`],
  ])("isn't %s", (_what, text) => {
    expect(names(text)).toEqual([]);
    expect(marked(text)).toEqual([]);
  });

  it("drawn apart leaves the rest as it was", () => {
    const plain = (html: string) => html.replace(/<span class="dw-mention">([^<]*)<\/span>/g, "$1");
    const r = rng(7);
    const parts = ["@bob", "@", "bob", " ", " ", "_", "*", "**", "`", "[", "](x.md)", "&#64;", "&amp;", "<b>", "</b>", "\\", "\n", "\n\n", "- ", "| ", "é", ".", "/", "~~", "https://e.com/@bob", "@a_b", "!"];
    let some = 0;
    for (let i = 0; i < 4000; i++) {
      const text = Array.from({ length: 1 + Math.floor(r() * 12) }, () => parts[Math.floor(r() * parts.length)]!).join("");
      expect(plain(drawn(text)), JSON.stringify(text)).toBe(new HtmlRenderer({ safe: true }).render(parseGfm(text)));
      expect([...new Set(marked(text))].sort(), JSON.stringify(text)).toEqual(names(text).sort());
      if (names(text).length) some++;
    }
    expect(some).toBeGreaterThan(500);
  });
});
