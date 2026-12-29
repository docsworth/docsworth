// A capture's markdown (R6, R9): the shared converter's (packages/ui/src/html/markdown.ts), and how
// much of it a capture keeps.

import { clip, MAX_TEXT_BYTES } from "../contract.js";

export { toMarkdown } from "@docsworth/ui/html";

const bytes = (s: string) => new TextEncoder().encode(s).length;
const FENCE = /^(`{3,}|~{3,})/;

/** The fence of a code block `markdown` leaves open at its end, or null. */
function openFence(markdown: string): string | null {
  let open: string | null = null;
  for (const line of markdown.split("\n")) {
    const m = FENCE.exec(line);
    if (!m) continue;
    if (open === null) open = m[1]!;
    else if (m[1]![0] === open[0] && m[1]!.length >= open.length && line.trim() === m[1]) open = null;
  }
  return open;
}

/**
 * `markdown` within `max` bytes of UTF-8: whole, or cut at the last blank line in its second
 * half, so no paragraph or list is cut in half, and with a code block it cut open closed.
 * `cut` says whether anything was left out.
 */
export function cutMarkdown(markdown: string, max = MAX_TEXT_BYTES): { markdown: string; cut: boolean } {
  if (bytes(markdown) <= max) return { markdown, cut: false };
  const head = clip(markdown, max);
  const at = head.lastIndexOf("\n\n");
  let out = (at > head.length / 2 ? head.slice(0, at) : head).trimEnd();
  // Close a code block left open, making room for its fence (as long as its opening one):
  // cutting more may cut the opening fence away too, so look again each time.
  for (let open = openFence(out); open !== null; open = openFence(out)) {
    const close = `\n${open}`;
    if (bytes(out) + bytes(close) <= max) return { markdown: out + close, cut: true };
    out = clip(out, max - bytes(close)).trimEnd();
  }
  return { markdown: out, cut: true };
}
