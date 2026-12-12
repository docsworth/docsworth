import { explicitId, isHeadingId, pageSlugger } from "./headings.js";

// What the app makes of a people's search result (`ui_search`): the ranges to mark, and the id of
// the heading it matched under. Both come from the server; neither is trusted further than this.

/** A `[start, end)` range of a text to mark, in UTF-16 units. */
export type Mark = readonly [number, number];

const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/**
 * `marks` if they are ranges `text` can be cut at: integers, each non-empty, in order, none
 * overlapping, within the text, and none splitting a surrogate pair. Otherwise none at all, and
 * the text shows plain: a range is only ever a place to cut text, never markup.
 */
export function usableMarks(text: string, marks: unknown): Mark[] {
  if (!Array.isArray(marks)) return [];
  let last = 0;
  for (const m of marks) {
    if (!Array.isArray(m) || m.length !== 2) return [];
    const [a, b] = m as unknown[];
    if (!Number.isInteger(a) || !Number.isInteger(b)) return [];
    const [start, end] = [a as number, b as number];
    if (start < last || end <= start || end > text.length) return [];
    if (isLow(text.charCodeAt(start)) || (end < text.length && isLow(text.charCodeAt(end)))) return [];
    last = end;
  }
  return marks as Mark[];
}

/**
 * The id the page view gives the last heading of `trail`: the text of every heading from the
 * page's start through it, as `ui_search` sends them. The same reading as `assignHeadingIds`:
 * an explicit `{#id}` is the id, else the page's slugger's next slug of the text, each counted in
 * order. Null if that id couldn't be a heading's.
 */
export function headingIdFor(trail: readonly string[]): string | null {
  const slug = pageSlugger();
  let id = "";
  for (const text of trail) {
    const explicit = explicitId(text);
    id = explicit ? explicit.id : slug(text);
  }
  return trail.length > 0 && isHeadingId(id) ? id : null;
}
