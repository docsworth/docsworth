import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { titleLine } from "../src/headings.js";
import { renderMarkdown } from "../src/markdown.js";
import { sectionLines } from "../src/sections.js";

// The editor's sections (src/sections.ts) carry the page view's heading ids: the same ids the
// page view writes (renderMarkdown, after its title line is dropped and counted first), so a link to
// /p/<id>/edit#<heading id> opens the editor at that heading. Over every acme page, and random
// pages with a title line or none, boxes, duplicate and explicit ids.

const ACME = join(__dirname, "../../../examples/acme/knowledge");
function pages(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? pages(p) : f.endsWith(".md") ? [p] : [];
  });
}

/** The ids the page view writes for a page with this title and body (its `content`). */
function pageViewIds(content: string, title: string): string[] {
  const line = titleLine(content, title);
  const body = line === null ? content : content.slice(line.length);
  const html = renderMarkdown(body, { pagePath: "knowledge/x.md", pageIds: new Map(), before: line ?? undefined });
  return [...html.matchAll(/<h[2-6] id="dw-h-([^"]+)"/g)].map((m) => decodeURIComponent(m[1]!.replace(/&amp;/g, "&")));
}

const bodyOf = (file: string) => {
  const text = readFileSync(file, "utf8");
  const end = text.indexOf("\n---", 3);
  return { content: text.slice(text.indexOf("\n", end + 1) + 1), title: /^title: (.*)$/m.exec(text)?.[1]?.trim() ?? "" };
};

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

describe("sections: ids as the page view gives them, and the line each starts on", () => {
  it("gives every acme page's headings the page view's ids", () => {
    const files = pages(ACME);
    expect(files.length).toBeGreaterThan(20);
    let headings = 0;
    for (const file of files) {
      const { content, title } = bodyOf(file);
      const ids = sectionLines(content).map((s) => s.id);
      expect(ids, file).toEqual(pageViewIds(content, title));
      headings += ids.length;
    }
    expect(headings).toBeGreaterThan(40);
  });

  it("says the line each heading starts on, in a box and after a table too", () => {
    const text = "# Title\n\n## Setup\n\ntext\n\n:::note\n\n### In a box\n\n:::\n\n| a |\n| - |\n| 1 |\n\n## Setup\n\n## Done {#finished}\n";
    expect(sectionLines(text)).toEqual([
      { id: "setup", line: 3 },
      { id: "in-a-box", line: 9 },
      { id: "setup-1", line: 17 },
      { id: "finished", line: 19 },
    ]);
  });

  it("agrees with the page view over random pages, with a title line or none", () => {
    const BLOCKS = ["## Setup", "## Setup", "### Deep", "## Title", "text", "", ":::tip", ":::", ":::note Custom", "| a |\n| - |\n| 1 |", "- ## in a list", "> ## quoted", "## Done {#done}", "```\n## not a heading\n```", "Setext\n---", "## Größe", "#### Four"];
    for (let seed = 1; seed <= 400; seed++) {
      const next = rng(seed);
      const titled = next() < 0.6;
      const lines = Array.from({ length: 3 + Math.floor(next() * 12) }, () => BLOCKS[Math.floor(next() * BLOCKS.length)]!);
      const content = `${titled ? "# Title\n\n" : ""}${lines.join("\n\n")}\n`;
      expect(sectionLines(content).map((s) => s.id), `seed ${seed}: ${JSON.stringify(content)}`).toEqual(pageViewIds(content, "Title"));
      // And each line holds its heading's text.
      for (const s of sectionLines(content)) expect(content.split("\n")[s.line - 1], `seed ${seed}`).toMatch(/#|^Setext$/);
    }
  });
});
