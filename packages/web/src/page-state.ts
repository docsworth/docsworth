import { useLayoutEffect } from "preact/hooks";

// What the page says of itself to the Mac app, whose window shows it: two attributes on <html>,
// which the app reads and nothing else does. The title is there and not in `document.title`: a
// browser writes that to its history on disk, and a restricted page's title would go with it.

/**
 * `connecting`: a sign-in code is being traded. `connected`: this browser keeps a token, and the
 * page uses it. Otherwise why the connect screen shows: `unrevoked`, while the browser holds a
 * token still to revoke, before any other reason; `disconnected`, since someone disconnected it;
 * the server `refused` its token; its link `expired`; or it has `none`.
 */
export type PageState = "connecting" | "connected" | "unrevoked" | "disconnected" | "refused" | "expired" | "none";

export function sayState(state: PageState): void {
  document.documentElement.dataset.dwState = state;
}

/** Says the title of the page on screen, for as long as it's there: a layout effect, so it goes in the same step. */
export function usePageTitle(title: string | null | undefined): void {
  useLayoutEffect(() => {
    if (!title) return;
    document.documentElement.dataset.dwTitle = title;
    return () => void delete document.documentElement.dataset.dwTitle;
  }, [title]);
}
