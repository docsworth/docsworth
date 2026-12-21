import { appPath, hashTarget, type SearchParams, searchParams, stripBase, type Target } from "@docsworth/ui";
import { useEffect, useRef, useState } from "preact/hooks";

// A small history router: the server answers every extensionless path with the app, so
// /p/<id>, /t/<team> and the rest are real URLs that survive a reload or a new tab. Under a
// repo's base (`/r/<name>`, on the login service) they're /r/<name>/p/<id> and so on: routes
// are read with the base taken off, and every navigation puts it on (appPath).

export type Route =
  | { name: "overview" }
  | ({ name: "search" } & SearchParams)
  | { name: "page"; id: string }
  /** `retire`: opened by Retire this page, with the status set to deprecated. */
  | { name: "edit"; id: string; retire: boolean }
  | { name: "team"; team: string }
  | { name: "graph"; team: string | null }
  /** A page and its neighbours. */
  | { name: "page-graph"; id: string }
  /** Every visible page, filtered: as in the URL. */
  | { name: "pages"; type: string; team: string; status: string; sort: string; path: string }
  | { name: "capture" }
  | { name: "settings" }
  | { name: "missing" };

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export function parseRoute(pathname: string, search: string): Route {
  const parts = stripBase(pathname).split("/").filter(Boolean);
  if (parts.length === 0) return { name: "overview" };
  const [head, arg] = parts;
  if (head === "search" && parts.length === 1) return { name: "search", ...searchParams(search) };
  if (head === "p" && arg && parts.length === 2) return { name: "page", id: decode(arg) };
  if (head === "p" && arg && parts.length === 3 && parts[2] === "edit") return { name: "edit", id: decode(arg), retire: new URLSearchParams(search).has("retire") };
  if (head === "p" && arg && parts.length === 3 && parts[2] === "graph") return { name: "page-graph", id: decode(arg) };
  if (head === "t" && arg && parts.length === 2) return { name: "team", team: decode(arg) };
  if (head === "pages" && parts.length === 1) {
    const q = new URLSearchParams(search);
    return { name: "pages", type: q.get("type") ?? "", team: q.get("team") ?? "", status: q.get("status") ?? "", sort: q.get("sort") ?? "title", path: q.get("path") ?? "" };
  }
  if (head === "graph" && parts.length === 1) return { name: "graph", team: new URLSearchParams(search).get("team") || null };
  if (parts.length === 1 && (head === "capture" || head === "settings")) return { name: head };
  return { name: "missing" };
}

/**
 * Asked before the app leaves the current route (an edit with unsaved changes sets one); false
 * stays. Only a change of route asks: a #fragment link within the page doesn't.
 */
let leaveGuard: (() => boolean) | null = null;
export function setLeaveGuard(guard: (() => boolean) | null): void {
  leaveGuard = guard;
}

/** Whether the app may leave for another page altogether (another repo, say): the guard's answer. */
export const mayLeaveApp = () => !leaveGuard || leaveGuard();

const sameRoute = (a: Route, b: Route) => JSON.stringify(a) === JSON.stringify(b);
const mayLeave = (from: Route, to: Route) => sameRoute(from, to) || !leaveGuard || leaveGuard();

let keys = 0;
/** The heading `href`'s fragment names on a page route, for the page view to scroll to; else null. */
function targetOf(route: Route, href: string, focus: boolean): Target | null {
  const fragment = route.name === "page" ? hashTarget(href) : null;
  return fragment === null || route.name !== "page" ? null : { page: route.id, fragment, key: ++keys, focus };
}

/** Where the page view should scroll, and how it says it has. */
export interface Scroll {
  target: Target | null;
  settled: (key: number) => void;
}

/** Pushes history, or with `replace` (the search page as someone types) replaces the entry. */
export type RouteNavigate = (href: string, opts?: { replace?: boolean }) => void;

/**
 * The current route, a navigate() that pushes history without a reload, where to scroll, and
 * which history entry this is: a number that changes on each push, Back and Forward but not on
 * a replace, so a view that keeps its own state (the search page) is remounted only for those.
 * A link to a heading sets a target, on the same page too (without leaving or asking); a load
 * sets one from the URL's fragment; Back and Forward set one only on arriving at another page,
 * since within a page the browser puts the reader back where they were.
 */
export function useRoute(): [Route, RouteNavigate, Scroll, number] {
  const where = () => parseRoute(location.pathname, location.search);
  const [route, setRoute] = useState<Route>(where);
  const [target, setTarget] = useState<Target | null>(() => targetOf(route, location.hash, false));
  const [entry, setEntry] = useState(0);
  // Where the app is, to go back to when Back is refused: the URL has already moved by then.
  const at = useRef({ route, href: `${location.pathname}${location.search}${location.hash}` });
  const arrive = (next: Route, nextTarget: Target | null, newEntry = true) => {
    at.current = { route: next, href: `${location.pathname}${location.search}${location.hash}` };
    setRoute(next);
    setTarget(nextTarget);
    if (newEntry) setEntry((n) => n + 1);
  };
  useEffect(() => {
    const onPop = () => {
      const next = where();
      if (!mayLeave(at.current.route, next)) {
        history.pushState(null, "", at.current.href);
        return;
      }
      arrive(next, sameRoute(at.current.route, next) ? null : targetOf(next, location.hash, false));
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  const navigate: RouteNavigate = (to, opts = {}) => {
    const href = appPath(to);
    const url = new URL(href, location.href);
    // A link to where the app already is does nothing, unless it names a heading to go to again.
    if (url.href === location.href && hashTarget(href) === null) return;
    const next = parseRoute(url.pathname, url.search);
    if (!mayLeave(at.current.route, next)) return;
    if (opts.replace) {
      // The same entry, rewritten: no scroll, no new entry.
      history.replaceState(null, "", href);
      arrive(next, null, false);
      return;
    }
    const same = sameRoute(at.current.route, next);
    // Push before any scroll, so the entry being left keeps the reader's place for Back.
    if (url.href !== location.href) history.pushState(null, "", href);
    arrive(next, targetOf(next, href, same));
    if (!same) scrollTo(0, 0);
  };
  const settled = (key: number) => setTarget((t) => (t?.key === key ? null : t));
  return [route, navigate, { target, settled }, entry];
}
