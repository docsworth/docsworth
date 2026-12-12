import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOCAL_IDENTITY } from "../../../src/core/identity.js";
import { loadRepo } from "../../../src/core/repo.js";
import { pageSections } from "../../../src/core/search.js";
import { KnowledgeService, RepoLoader } from "../../../src/core/service.js";
import { fixedIdentity, NOW } from "../../../test/helpers.js";
import { titleLine } from "../src/headings.js";
import { renderMarkdown } from "../src/markdown.js";
import { headingIdFor } from "../src/search.js";

// A people's search result links to the heading it matched under: the server sends the text of
// every heading through that one (core's pageSections), and the app makes the id with the page
// view's own slugger (headingIdFor). That id must be the one the page view gives the heading, or
// the link lands on another section. Here, for every h2-h6 of every page tried, both ways.

/** The h2-h6 ids the page view gives `content` (PageView: the title line split off, then renderMarkdown). */
function pageViewIds(content: string, title: string): string[] {
  const line = titleLine(content, title);
  const html = renderMarkdown(line === null ? content : content.slice(line.length), { pagePath: "", pageIds: new Map(), before: line ?? undefined });
  const box = document.createElement("div");
  box.innerHTML = html;
  return [...box.querySelectorAll("h2, h3, h4, h5, h6")].map((h) => (h.id ? h.id.replace(/^dw-h-/, "") : ""));
}

/** The same ids from what ui_search sends: each h2-h6 section's heading trail, through headingIdFor. */
function searchIds(content: string, title: string): string[] {
  const { headings, sections } = pageSections(content, title);
  return sections.filter((s) => s.level >= 2).map((s) => headingIdFor(headings.slice(0, s.heading + 1)) ?? "");
}

describe("a search result's heading link", () => {
  // Read in place: ui_page and loading write nothing (only an agent's read goes in the usage log).
  const acme = { root: join(dirname(fileURLToPath(import.meta.url)), "../../../examples/acme") };

  it("names the id the page view gives the heading, on every acme page as ui_page shows it", async () => {
    const service = new KnowledgeService(acme.root, fixedIdentity(LOCAL_IDENTITY), () => NOW, new RepoLoader(acme.root, { positions: true }));
    const security = new KnowledgeService(acme.root, fixedIdentity({ ...LOCAL_IDENTITY, teams: new Set(["security"]) }), () => NOW, new RepoLoader(acme.root, { positions: true }));
    let headings = 0;
    for (const s of [service, security])
      for (const p of loadRepo(acme.root).pages) {
        const page = await s.uiPage({ id: p.id }).catch(() => null);
        if (!page) continue; // hidden from this identity
        const ids = pageViewIds(page.content, page.title);
        headings += ids.length;
        expect(searchIds(page.content, page.title), p.id).toEqual(ids);
      }
    expect(headings).toBeGreaterThan(50);
  });

  it("and on pages built to trip it: duplicates, explicit ids, markup in headings, odd title lines", () => {
    let seed = 5;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
    const HEADINGS = [
      "## Steps",
      "### Steps",
      "## steps",
      "## Steps!",
      "## Steps {#custom}",
      "## {#only-id}",
      "## Use `kubectl` now",
      "## See [the guide](guide.md) first",
      "## ![diagram](d.png) Diagram",
      "## <kbd>Ctrl</kbd> K",
      "## Trailing hashes ##",
      "##   Spaced   out   ",
      "## \u00dcber caf\u00e9",
      "## \u65e5\u672c\u8a9e",
      "# Another title",
      "Setext heading\n--------------",
      "Two line\nsetext\n---",
      "- ## In a list",
      "> ## In a quote",
      ":::note\n\n## Inside a box\n\n:::",
      ":::tip Titled\n\nText\n\n:::",
      "## [restricted page]",
      "## Steps 1",
      "## Steps-1",
      // Slugs a title line's heading takes: `title`, or `titleref` when it's parsed apart.
      "## Title",
      "## TitleRef",
      "## [Title][ref]",
    ];
    const TITLE_LINES = ["# Title\n", "    # Title\n", "\u00a0# Title\n", "\n\n# Title\n", "# Title #\n", "# [Title][ref]\n", "# Title {#t}\n", ""];
    let pages = 0;
    for (let i = 0; i < 400; i++) {
      const title = rand() < 0.2 ? "[Title][ref]" : "Title";
      const parts = [pick(TITLE_LINES)];
      for (let k = 0, n = 2 + Math.floor(rand() * 10); k < n; k++) parts.push(pick(HEADINGS), "Some text.");
      if (rand() < 0.5) parts.push("[ref]: other.md");
      const content = parts.join("\n\n");
      const ids = pageViewIds(content, title);
      expect(searchIds(content, title), JSON.stringify(content)).toEqual(ids);
      pages += ids.length > 0 ? 1 : 0;
    }
    expect(pages).toBeGreaterThan(300);
  });
});
