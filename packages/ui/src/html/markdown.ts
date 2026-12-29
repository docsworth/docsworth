// The copy of a page as markdown (R6, R9): turndown, set up as pro's mirror sets it up (ATX
// headings, fenced code, `-` bullets), with rules of ours for code blocks, tables and
// strikethrough, and an escape that also covers what would start HTML or an entity. Pages
// render through commonmark.js, which has no tables; GitHub, where they're reviewed, does.

import TurndownService from "turndown";

/** The rows of a table, in order, and not those of a table inside it. */
export const rowsOf = (table: Element) => [...table.querySelectorAll(":scope > tr, :scope > thead > tr, :scope > tbody > tr, :scope > tfoot > tr")];

/** A converter of its own, for someone to add rules to (paste.ts). */
export function converter(): TurndownService {
  const service = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-", emDelimiter: "_", hr: "---" });

  // The page's text is text: `<div>` in it must not become a tag, nor `&amp;` an ampersand.
  const escapeText = service.escape.bind(service);
  service.escape = (s: string) => escapeText(s).replace(/<(?=[A-Za-z/!?])/g, "\\<").replace(/&(?=#?[A-Za-z0-9]+;)/g, "\\&");

  // A code block: its text, in a fence longer than any run of backticks inside it. The copy
  // (clean.ts) leaves a `pre` holding only text, and its language in data-lang.
  service.addRule("code-block", {
    filter: "pre",
    replacement: (_content, node) => {
      const el = node as HTMLElement;
      // From a run's start alone: from each of its lines, a long one would take seconds.
      const code = (el.textContent ?? "").replace(/(?<!\n)\n+$/, "");
      let longest = 0;
      for (const [ticks] of code.matchAll(/`+/g)) longest = Math.max(longest, ticks.length);
      const fence = "`".repeat(Math.max(3, longest + 1));
      return `\n\n${fence}${el.getAttribute("data-lang") ?? ""}\n${code}\n${fence}\n\n`;
    },
  });

  // `strike` isn't in the DOM's typings (it's obsolete), so the filter is a function.
  service.addRule("strikethrough", { filter: (node) => ["DEL", "S", "STRIKE"].includes(node.nodeName), replacement: (content) => `~~${content}~~` });

  /** A cell as one line of a GFM table. */
  const cell = (el: Element) => service.turndown(el.cloneNode(true) as HTMLElement).replace(/\s*\n+\s*/g, " ").replace(/\|/g, "\\|").trim();

  // A GFM table, its first row as the header (GFM requires one), shorter rows padded.
  service.addRule("table", {
    filter: "table",
    replacement: (_content, node) => {
      const table = node as Element;
      const rows = rowsOf(table).map((tr) => [...tr.children].filter((c) => c.localName === "td" || c.localName === "th").map(cell));
      const width = Math.max(0, ...rows.map((r) => r.length));
      if (!width) return "";
      const line = (r: string[]) => `| ${[...r, ...Array<string>(width - r.length).fill("")].join(" | ")} |`;
      const caption = table.querySelector(":scope > caption");
      const head = caption ? `${cell(caption)}\n\n` : "";
      return `\n\n${head}${line(rows[0]!)}\n| ${Array<string>(width).fill("---").join(" | ")} |${rows
        .slice(1)
        .map((r) => `\n${line(r)}`)
        .join("")}\n\n`;
    },
  });
  return service;
}

const service = converter();

/** The copy of a page, or of a selection, as markdown. */
export function toMarkdown(root: Node): string {
  // Turndown already joins blocks with one blank line; anything more is inside a code block.
  return service.turndown(root as HTMLElement).trim();
}
