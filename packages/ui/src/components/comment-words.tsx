import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { EFFORT, findWords, type Place, placesOf, touches, type Words, WORDS_MAX, wordsAt } from "../../../../src/core/comment-words.js";
import { RESTRICTED_PLACEHOLDER } from "../page-copy.js";
import { type DrawnText, drawnText, isApart, placeOf, rangesOf, skipsRows, trimmed, UNSAID } from "../page-words.js";
import { pressed, shortcutLabel } from "../shortcuts.js";
import { showRow } from "../table-filter.js";
import { TOUCH, useMedia } from "../touch.js";
import type { CommentThread } from "../types.js";

// Comments on words of a page, as the page view has them: choosing the words, by a selection or by typing
// them, and showing in the page the words each comment is on. The page's own elements are left as they are:
// words are marked by the CSS Custom Highlight API, over them.

/** The page above the comments, a new object each time it's drawn. */
type DrawnPage = { root: HTMLElement } | null;

/** The page's text, while `wanted`, read again as its nodes change: a code block's are replaced once it's coloured, a diagram's once it's drawn. */
export function useDrawnText(page: DrawnPage, wanted: boolean): DrawnText | null {
  const [text, setText] = useState<DrawnText | null>(null);
  useLayoutEffect(() => {
    if (!page || !wanted) return setText(null);
    const read = () => setText(drawnText(page.root));
    read();
    let later: ReturnType<typeof setTimeout> | undefined;
    const watch = new MutationObserver(() => {
      clearTimeout(later);
      later = setTimeout(read, 50); // one block after another
    });
    watch.observe(page.root, { childList: true, characterData: true, subtree: true });
    return () => {
      watch.disconnect();
      clearTimeout(later);
    };
  }, [page, wanted]);
  return text;
}

/** Where in the page the words each of `threads` is on are, by its id, and those the box is `on`. */
export function usePlaces(text: DrawnText | null, threads: readonly CommentThread[] | undefined, on: Words | null): { places: ReadonlyMap<string, Place>; here: Place | null } {
  const places = useMemo(() => {
    const found = new Map<string, Place>();
    const effort = { left: EFFORT };
    for (const { id, on } of threads ?? []) {
      if (!text || !on || !("words" in on)) continue;
      const place = findWords(text.page, { exact: on.words, before: on.before, after: on.after }, effort);
      if (place && place !== "several") found.set(id, place);
    }
    return found;
  }, [text, threads]);
  const here = useMemo(() => {
    const place = text && on && findWords(text.page, on);
    return place === "several" ? null : place;
  }, [text, on]);
  return { places, here };
}

/** Marks `places` as `name` in the page, in place of what was; nothing in a browser that can't (Firefox before 140). */
function mark(name: string, text: DrawnText | null, places: readonly (Place | null | undefined)[]) {
  if (typeof Highlight === "undefined" || typeof CSS === "undefined" || !CSS.highlights) return;
  const ranges = text ? places.flatMap((p) => (p ? rangesOf(text, p) : [])) : [];
  if (ranges.length) CSS.highlights.set(name, new Highlight(...ranges));
  else CSS.highlights.delete(name);
}

/** The words open comments are on, marked in the page, and the box's own (`here`) marked apart. */
export function useHighlights(text: DrawnText | null, open: readonly (Place | undefined)[], here: Place | null) {
  useEffect(() => {
    mark("dw-commented", text, open);
    mark("dw-chosen", text, [here]);
  });
  useEffect(
    () => () => {
      for (const name of ["dw-commented", "dw-chosen", "dw-shown"]) mark(name, null, []);
    },
    [],
  );
}

let shown: ReturnType<typeof setTimeout> | undefined;
/** Scrolls to `place`, opening the sections it's folded in and showing a table's rows left out, and marks it for a moment. A keyboard goes on from there. */
export function goTo(text: DrawnText, place: Place) {
  const range = rangesOf(text, place)[0];
  const at = range && (range.startContainer.nodeType === 1 ? (range.startContainer as HTMLElement) : range.startContainer.parentElement);
  if (!range || !at) return;
  for (let fold = at.closest("details"); fold; fold = fold.parentElement!.closest("details")) fold.open = true;
  // Any of the rows it's on, not only its first.
  for (const part of text.parts) if (part.start < place.end && part.end > place.start) showRow(part.node);
  const block = at.closest<HTMLElement>("p, li, td, th, h1, h2, h3, h4, h5, h6, pre, summary") ?? at;
  // Across, in a wide table or a long line of code; then down, to the words, however long their block is.
  at.scrollIntoView({ block: "nearest", inline: "nearest" });
  const { top } = range.getBoundingClientRect();
  scrollBy({ top: top - innerHeight / 3 });
  if (block.localName !== "summary" && !block.hasAttribute("tabindex")) block.tabIndex = -1;
  block.focus({ preventScroll: true });
  mark("dw-shown", text, [place]);
  clearTimeout(shown);
  shown = setTimeout(() => mark("dw-shown", null, []), 2500);
}

/** A click on words a comment is on goes to it: `places` are those, by comment. Not one that ends a selection, or is on something of its own to click. */
export function useClickedWords(page: DrawnPage, text: DrawnText | null, places: () => (readonly [string, Place])[], go: (comment: string) => void) {
  const latest = useRef({ text, places, go });
  latest.current = { text, places, go };
  useEffect(() => {
    if (!page) return;
    const onClick = (e: MouseEvent) => {
      const { text, places, go } = latest.current;
      if (!text || e.defaultPrevented || e.button !== 0 || !getSelection()?.isCollapsed) return;
      if ((e.target as Element | null)?.closest?.("a, button, summary, input")) return;
      const hit = places().find(([, p]) => rangesOf(text, p).flatMap((range) => [...range.getClientRects()]).some((r) => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom));
      if (hit) go(hit[0]);
    };
    page.root.addEventListener("click", onClick);
    return () => page.root.removeEventListener("click", onClick);
  }, [page]);
}

/** Why the words at `place` can't be commented on, as the server would refuse them; null where they can. */
function problemWith(text: DrawnText, place: Place): string | null {
  const words = wordsAt(text.page.text, place.start, place.end);
  if (words.exact.length > WORDS_MAX) return `That's too much to comment on: choose at most ${WORDS_MAX} characters.`;
  if (touches(text.page.text, RESTRICTED_PLACEHOLDER, place)) return "Part of that is a link you can't see: choose the words beside it.";
  if (words.exact.includes(UNSAID)) return "Part of that is an image with no words: choose the words beside it.";
  if (findWords(text.page, words) === "several") return "The page has those words again, with the same text around them: choose more of it.";
  return null;
}

/** The words selected in `page` now, or why they can't be commented on; null where nothing of it is. */
function selected(page: { root: HTMLElement }): { words: Words | null; problem: string | null; range: Range } | null {
  const selection = getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(page.root)) return null;
  const text = drawnText(page.root);
  if (isApart(text, range))
    return {
      words: null,
      problem: skipsRows(text, range)
        ? "The page has other rows between those: this table is filtered. Clear its filter, or choose words in one row."
        : "The page has those rows apart: this table is sorted. Put it back in the page's order, or choose words in one row.",
      range,
    };
  const place = placeOf(text, range);
  return place && { words: wordsAt(text.page.text, place.start, place.end), problem: problemWith(text, place), range };
}

/**
 * The words of `step` that a report of it is on: its own, not those of the steps in it, and no more than a comment can
 * be on. A link its reader can't see and an image with no words, which a comment can't run over, part them: the longest
 * part is taken. Null where none of it can be: the report is then on the page.
 */
export function stepWords(root: HTMLElement, step: Element): Words | null {
  const range = document.createRange();
  range.selectNodeContents(step);
  const within = step.querySelector("ol, ul");
  if (within) range.setEndBefore(within);
  const text = drawnText(root);
  const own = placeOf(text, range);
  if (!own) return null;
  const said = text.page.text.slice(own.start, own.end).replaceAll(RESTRICTED_PLACEHOLDER, UNSAID.repeat(RESTRICTED_PLACEHOLDER.length));
  const [longest] = [...said.matchAll(new RegExp(`[^${UNSAID}]+`, "g"))].sort((a, b) => b[0].length - a[0].length);
  const start = own.start + (longest?.index ?? 0);
  const place = longest && trimmed(text, { start, end: start + longest[0].length });
  if (!place) return null;
  if (place.end - place.start > WORDS_MAX) {
    // To the end of a word.
    const at = text.page.text.slice(place.start, place.start + WORDS_MAX + 1).search(/\s\S*$/);
    place.end = place.start + (at > 0 ? at : WORDS_MAX);
  }
  return problemWith(text, place) ? null : wordsAt(text.page.text, place.start, place.end);
}

/** The shortcut: `choose`s the words selected in `page`, or, with none that can be, asks to `type` them. */
export function useShortcut(page: DrawnPage, choose: (words: Words) => void, type: () => void) {
  const latest = useRef({ choose, type });
  latest.current = { choose, type };
  useEffect(() => {
    if (!page) return;
    const onKey = (e: KeyboardEvent) => {
      if (!pressed("words", e)) return;
      e.preventDefault();
      const s = selected(page);
      if (s?.words && !s.problem) latest.current.choose(s.words);
      else latest.current.type();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [page]);
}

/** "Comment", by the words selected in the page, or why they can't be; placed in `within`. */
export function SelectionButton({ page, within, onChoose }: { page: { root: HTMLElement }; within: RefObject<HTMLElement | null>; onChoose: (words: Words) => void }) {
  const [at, setAt] = useState<{ words: Words | null; problem: string | null; top: number; left: number } | null>(null);
  // By the words is where a phone puts its own menu for them: there it's near the foot of the screen (theme.css).
  const touch = useMedia(TOUCH);
  useEffect(() => {
    let down = false;
    let later: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      const s = selected(page);
      const box = within.current?.getBoundingClientRect();
      if (!s || !box) return setAt(null);
      const rects = s.range.getClientRects();
      const end = rects[rects.length - 1] ?? s.range.getBoundingClientRect();
      // Under where it ends, or over it at the window's foot; inside the page's column.
      const top = end.bottom + 48 > innerHeight ? end.top - 40 : end.bottom + 6;
      setAt({ ...s, top: top - box.top, left: Math.max(0, Math.min(end.right - box.left - 40, box.width - (s.problem ? 280 : 110))) });
    };
    const soon = () => {
      clearTimeout(later);
      if (!down) later = setTimeout(look, 120);
    };
    const onDown = () => {
      down = true;
      clearTimeout(later);
    };
    const onUp = () => {
      down = false;
      soon();
    };
    document.addEventListener("selectionchange", soon);
    document.addEventListener("pointerdown", onDown);
    for (const up of ["pointerup", "pointercancel"]) document.addEventListener(up, onUp);
    soon(); // selected before the comments loaded
    return () => {
      clearTimeout(later);
      document.removeEventListener("selectionchange", soon);
      document.removeEventListener("pointerdown", onDown);
      for (const up of ["pointerup", "pointercancel"]) document.removeEventListener(up, onUp);
    };
  }, [page]);
  if (!at) return null;
  return (
    // A press on it leaves the selection be.
    <div class="dw-comment-float" style={touch ? undefined : { top: `${at.top}px`, left: `${at.left}px` }} onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()}>
      {at.problem ? (
        <p role="status">{at.problem}</p>
      ) : (
        <button
          type="button"
          title={`Comment on these words (${shortcutLabel("words")})`}
          onClick={() => {
            setAt(null);
            onChoose(at.words!);
          }}
        >
          Comment
        </button>
      )}
    </div>
  );
}

/** Words of the page chosen by typing or pasting them, and which of them where they're there more than once: selecting text takes a mouse in most browsers. */
export function ChooseWords({ drawn, onChoose, onClose }: { drawn: DrawnText; onChoose: (words: Words) => void; onClose: () => void }) {
  const [text, setText] = useState("");
  const [nth, setNth] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => input.current?.focus(), []);
  const places = useMemo(() => (text.trim() ? placesOf(drawn.page, text) : []), [drawn, text]);
  const n = Math.min(nth, places.length - 1);
  const place = places[n];
  const words = place && wordsAt(drawn.page.text, place.start, place.end);
  const problem = place && problemWith(drawn, place);
  const step = (by: number) => setNth((was) => (Math.min(was, places.length - 1) + by + places.length) % places.length);
  return (
    <form
      class="dw-choose-words"
      aria-label="Choose words in the page"
      onSubmit={(e) => {
        e.preventDefault();
        if (words && !problem) onChoose(words);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        onClose();
      }}
    >
      <label>
        Words in the page
        <input
          ref={input}
          type="text"
          autocomplete="off"
          value={text}
          onInput={(e) => {
            setText(e.currentTarget.value);
            setNth(0);
          }}
        />
      </label>
      <p class="dw-hint" role="status">
        {!text.trim() ? (
          "Type or paste them as the page has them: whole words, with its capitals and punctuation."
        ) : !words ? (
          "The page doesn't have those words, as you've typed them."
        ) : (
          <>
            {places.length > 1 && `${n + 1} of ${places.length}: `}…{words.before}
            <mark>{words.exact}</mark>
            {words.after}…{problem && ` ${problem}`}
          </>
        )}
      </p>
      <div class="dw-comment-acts">
        <button type="submit" class="dw-comment-send" disabled={!words || Boolean(problem)}>
          Use these words
        </button>
        {places.length > 1 && (
          <>
            <button type="button" class="dw-linklike" onClick={() => step(-1)}>
              Previous
            </button>
            <button type="button" class="dw-linklike" onClick={() => step(1)}>
              Next
            </button>
          </>
        )}
        <button type="button" class="dw-linklike" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}
