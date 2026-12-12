import type { MountedEditor } from "./codemirror.js";
import { type Section, sectionLines } from "./sections.js";

// Scroll sync between the editor and its preview. Each heading is an anchor: where its line is in
// the editor, and where the preview shows it (its `dw-h-<id>`, paired by id, so a heading the
// preview shows and the source doesn't, or the other way, is skipped). Between anchors, scrolling
// one side moves the other in proportion; above the first and below the last, the tops and the
// ends pair up. Only the edit chunk imports this.

/** A heading's top, in each side's scroll offsets. */
export interface Anchor {
  source: number;
  preview: number;
}

/**
 * The anchors to map with: the tops, then the pairs that keep both sides in order, then the ends.
 * A pair out of order on either side is dropped, and so is one past where either side can scroll:
 * held at that end instead, the first such heading would claim it, and a short editor's end would
 * map to the middle of a long preview rather than its end.
 */
export function anchorsFor(pairs: readonly Anchor[], sourceEnd: number, previewEnd: number): Anchor[] {
  const out: Anchor[] = [{ source: 0, preview: 0 }];
  for (const p of pairs) {
    if (p.source >= sourceEnd || p.preview >= previewEnd) continue;
    const a = { source: Math.max(0, p.source), preview: Math.max(0, p.preview) };
    const last = out[out.length - 1]!;
    if (a.source > last.source && a.preview >= last.preview) out.push(a);
  }
  const last = out[out.length - 1]!;
  if (sourceEnd > last.source) out.push({ source: sourceEnd, preview: Math.max(previewEnd, last.preview) });
  return out;
}

/** Where `at` on side `from` maps on the other side, linearly between the anchors around it. */
export function mapScroll(anchors: readonly Anchor[], at: number, from: keyof Anchor): number {
  const to: keyof Anchor = from === "source" ? "preview" : "source";
  if (anchors.length === 0) return 0;
  if (at <= anchors[0]![from]) return anchors[0]![to];
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1]!;
    const b = anchors[i]!;
    if (at <= b[from]) {
      const span = b[from] - a[from];
      return span <= 0 ? b[to] : a[to] + ((at - a[from]) / span) * (b[to] - a[to]);
    }
  }
  return anchors[anchors.length - 1]![to];
}

/**
 * Keeps `preview` scrolled with `editor`, both ways, for the text `text()` returns. A scroll one
 * side made for the other is ignored for a moment, so the two don't chase each other. Returns
 * the cleanup.
 */
export function syncScroll(editor: Pick<MountedEditor, "scroller" | "lineTop">, preview: HTMLElement, text: () => string): () => void {
  let cached: { text: string; sections: Section[] } | null = null;
  const sections = () => {
    const now = text();
    if (cached?.text !== now) cached = { text: now, sections: sectionLines(now) };
    return cached.sections;
  };
  const anchors = () => {
    const box = preview.getBoundingClientRect().top - preview.scrollTop;
    const pairs: Anchor[] = [];
    for (const s of sections()) {
      const heading = preview.ownerDocument.getElementById(`dw-h-${s.id}`);
      if (heading && preview.contains(heading)) pairs.push({ source: editor.lineTop(s.line), preview: heading.getBoundingClientRect().top - box });
    }
    const end = (el: HTMLElement) => Math.max(0, el.scrollHeight - el.clientHeight);
    return anchorsFor(pairs, end(editor.scroller), end(preview));
  };
  let led: keyof Anchor | null = null;
  let until = 0;
  const follow = (from: keyof Anchor) => () => {
    if (led !== null && led !== from && Date.now() < until) return;
    led = from;
    until = Date.now() + 150;
    const a = anchors();
    if (from === "source") preview.scrollTop = mapScroll(a, editor.scroller.scrollTop, "source");
    else editor.scroller.scrollTop = mapScroll(a, preview.scrollTop, "preview");
  };
  const onSource = follow("source");
  const onPreview = follow("preview");
  editor.scroller.addEventListener("scroll", onSource, { passive: true });
  preview.addEventListener("scroll", onPreview, { passive: true });
  // Where the editor opened (at a section, say), the preview starts.
  onSource();
  return () => {
    editor.scroller.removeEventListener("scroll", onSource);
    preview.removeEventListener("scroll", onPreview);
  };
}
