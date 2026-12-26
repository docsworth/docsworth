import type { RefObject } from "preact";
import { useEffect, useState } from "preact/hooks";

// What the app asks of the screen. theme.css asks the same two things: its touch blocks, at its end.

/** A screen pressed with a finger. */
export const TOUCH = "(pointer: coarse)";
/** One with little room too: a phone, either way up. */
export const SMALL_TOUCH = "(pointer: coarse) and (max-width: 760px), (pointer: coarse) and (max-height: 500px)";
/** On its side a keyboard leaves two or three lines, so the bars let go and the text has them (theme.css). */
export const ON_ITS_SIDE = "(max-height: 500px)";

export const matches = (query: string): boolean => globalThis.matchMedia?.(query).matches ?? false;

const TYPED_IN = ".dw-editor-host, textarea, select, input:not([type='checkbox'], [type='radio'], [type='button'], [type='submit'], [type='file'])";

/**
 * Whether a phone's keyboard is up, as far as a page can tell: something typed in is active, and the part of
 * the window that shows is far shorter than the window. Android can close its keyboard and leave the field
 * active; a browser's own bars, coming and going, take less.
 */
export function keyboardUp(): boolean {
  const seen = globalThis.visualViewport;
  return Boolean(seen && document.activeElement?.matches(TYPED_IN) && document.documentElement.clientHeight - seen.height * seen.scale > 130);
}

/** What shows of the window, in the terms `getBoundingClientRect` answers in: with the keyboard up, Chrome's are the whole window's and Safari's are not. */
export function seen(): { top: number; bottom: number } {
  const v = globalThis.visualViewport;
  const top = v ? v.pageTop - window.scrollY : 0;
  return { top, bottom: top + (v ? v.height : window.innerHeight) };
}

/**
 * Whether the keyboard is up. While it is, what's stuck to the window's top or foot is out of sight: a browser
 * keeps the window as tall as it was. So `within` is told how much of it is above what shows, and under it.
 */
export function useKeyboard(within: RefObject<HTMLElement | null>): boolean {
  const [up, setUp] = useState(false);
  useEffect(() => {
    const v = globalThis.visualViewport;
    if (!v) return;
    const look = () => {
      const now = keyboardUp();
      setUp(now);
      const style = within.current?.style;
      const under = document.documentElement.clientHeight - v.offsetTop - v.height;
      for (const [name, px] of [["--dw-above", v.offsetTop], ["--dw-foot", Math.max(0, under)]] as const) {
        if (now) style?.setProperty(name, `${Math.round(px)}px`);
        else style?.removeProperty(name);
      }
    };
    // Once the focus is where it goes: between leaving one field and reaching the next, nothing is typed in.
    let soon: ReturnType<typeof setTimeout> | undefined;
    const moved = () => {
      clearTimeout(soon);
      soon = setTimeout(look, 0);
    };
    look();
    for (const e of ["resize", "scroll"]) v.addEventListener(e, look);
    for (const e of ["focusin", "focusout"]) document.addEventListener(e, moved);
    return () => {
      clearTimeout(soon);
      for (const e of ["resize", "scroll"]) v.removeEventListener(e, look);
      for (const e of ["focusin", "focusout"]) document.removeEventListener(e, moved);
    };
  }, []);
  return up;
}

/** Whether the screen matches `query`, now and as it changes: a phone turned on its side, say. */
export function useMedia(query: string): boolean {
  const [now, setNow] = useState(() => matches(query));
  useEffect(() => {
    const list = globalThis.matchMedia?.(query);
    if (!list) return;
    const look = () => setNow(list.matches);
    look();
    list.addEventListener("change", look);
    return () => list.removeEventListener("change", look);
  }, [query]);
  return now;
}
