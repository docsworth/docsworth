import { linkMarkdown, newPagePath, relativeLink } from "@docsworth/ui/edit";
import { describe, expect, it } from "vitest";
import { linkPath, pageLinks } from "../../../src/core/links.js";
import { resolveLink } from "../../../src/core/repo.js";
import { renderMarkdown } from "../../ui/src/markdown.js";

// The editor's links to pages (packages/ui/src/page-links.ts), over random file names and titles,
// read back the ways a page is read: parsed by CommonMark as lint and ui_page's links parse it
// (pageLinks, then resolveLink), and rendered by the preview and page view (renderMarkdown, which
// routes a link only to a page it knows by path). Each must find the same file, and show the
// title as written.

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Characters a file name may hold, with everything Markdown or a URL reads specially among them
// (but `?` and `#`, which no relative link can name), entity references and non-ASCII.
const NAME = [..."abcxyz019 ()[]<>|&;:\\`~!'*+,=@$%-_.", "&amp;", "&lt;", "é", "日", "😀"];
// A title: the same, and newlines, entity-like runs and Markdown's own marks.
// And what GFM would make an autolink of: a link inside the link would split it.
const TITLE = [...NAME, "\n", "\t", "&#x41;", "**", "_", "# ", "[x](y)", "<b>", "\\", "www.x.io", "https://a.b", " a@example.com"];

function generate(next: () => number) {
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!;
  const segment = () => {
    let s = "";
    const n = 1 + Math.floor(next() * 8);
    for (let i = 0; i < n; i++) s += pick(NAME);
    return s === "." || s === ".." ? `${s}x` : s;
  };
  const path = () => ["knowledge", ...Array.from({ length: Math.floor(next() * 3) }, segment), `${segment()}.md`].join("/");
  let title = "";
  for (let i = 0, n = Math.floor(next() * 10); i < n; i++) title += pick(TITLE);
  return { from: path(), to: path(), title };
}

/** The text a reader sees of the rendered link, and where it goes. */
function rendered(html: string): { href: string | null; text: string } {
  const box = document.createElement("div");
  box.innerHTML = html;
  const a = box.querySelector("a");
  return { href: a?.getAttribute("href") ?? null, text: a?.textContent ?? "" };
}

describe("links to pages, read back by every reader", () => {
  it("resolve to the file they name and show the title as written, over random names and titles", () => {
    for (let seed = 1; seed <= 1500; seed++) {
      const { from, to, title } = generate(rng(seed));
      const dest = relativeLink(from, to)!;
      expect(dest, `seed ${seed}`).not.toBeNull();
      expect(dest, `seed ${seed}`).toMatch(/^\.\.?\//);
      const md = linkMarkdown(title, dest, to);
      const where = `seed ${seed}: ${JSON.stringify({ from, to, title, md })}`;
      // Lint and ui_page: CommonMark's destination, cut at ? and #, resolved against the page.
      const dests = pageLinks(md);
      expect(dests, where).toHaveLength(1);
      expect(resolveLink(from, linkPath(dests[0]!)), where).toBe(to);
      // The preview and the page view: a route to the page, and the title as its text.
      const { href, text } = rendered(renderMarkdown(md, { pagePath: from, pageIds: new Map([[to, "the-page"]]) }));
      expect(href, where).toBe("/p/the-page");
      expect(text, where).toBe(title.replace(/\s+/g, " ").trim() || to);
    }
  });

  it("can't name a file with ? or # in its name, so offers no link to one", () => {
    expect(relativeLink("knowledge/a.md", "knowledge/what?.md")).toBeNull();
    expect(relativeLink("knowledge/a.md", "knowledge/c#.md")).toBeNull();
  });

  it("never takes a new service's unknown folder for a real one: a link out of it climbs out", () => {
    // draft_page names the folder at random: a service whose folder happens to be the placeholder's
    // is another page, so the link climbs out of the new folder and back in, as to any other.
    const from = newPagePath("knowledge", "service", undefined);
    expect(relativeLink(from, "knowledge/services/new-page/index.md")).toBe("../new-page/index.md");
    expect(relativeLink(from, "knowledge/services/payments/index.md")).toBe("../payments/index.md");
    expect(relativeLink(from, "knowledge/runbooks/deploy-production.md")).toBe("../../runbooks/deploy-production.md");
  });
});
