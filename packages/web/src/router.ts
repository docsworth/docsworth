import { hashTarget, type Target } from "@docsworth/ui";
import { useEffect, useRef, useState } from "preact/hooks";

// A small history router: the server answers every extensionless path with the app, so
// /p/<id>, /t/<team> and the rest are real URLs that survive a reload or a new tab.

export type Route =
  | { name: "overview" }
  | { name: "search"; q: string }
  | { name: "page"; id: string }
  /** `retire`: opened by Retire this page, with the status set to deprecated. */
  | { name: "edit"; id: string; retire: boolean }
  | { name: "team"; team: string }
  | { name: "graph"; team: string | null }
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
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 0) return { name: "overview" };
  const [head, arg] = parts;
  if (head === "search" && parts.length === 1) return { name: "search", q: new URLSearchParams(search).get("q") ?? "" };
  if (head === "p" && arg && parts.length === 2) return { name: "page", id: decode(arg) };
  if (head === "p" && arg && parts.length === 3 && parts[2] === "edit") return { name: "edit", id: decode(arg), retire: new URLSearchParams(search).has("retire") };
  if (head === "t" && arg && parts.length === 2) return { name: "team", team: decode(arg) };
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

/**
 * The current route, a navigate() that pushes history without a reload, and where to scroll.
 * A link to a heading sets a target, on the same page too (without leaving or asking); a load
 * sets one from the URL's fragment; Back and Forward set one only on arriving at another page,
 * since within a page the browser puts the reader back where they were.
 */
export function useRoute(): [Route, (href: string) => void, Scroll] {
  const where = () => parseRoute(location.pathname, location.search);
  const [route, setRoute] = useState<Route>(where);
  const [target, setTarget] = useState<Target | null>(() => targetOf(route, location.hash, false));
  // Where the app is, to go back to when Back is refused: the URL has already moved by then.
  const at = useRef({ route, href: `${location.pathname}${location.search}${location.hash}` });
  const arrive = (next: Route, nextTarget: Target | null) => {
    at.current = { route: next, href: `${location.pathname}${location.search}${location.hash}` };
    setRoute(next);
    setTarget(nextTarget);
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
  const navigate = (href: string) => {
    const url = new URL(href, location.href);
    // A link to where the app already is does nothing, unless it names a heading to go to again.
    if (url.href === location.href && hashTarget(href) === null) return;
    const next = parseRoute(url.pathname, url.search);
    if (!mayLeave(at.current.route, next)) return;
    const same = sameRoute(at.current.route, next);
    // Push before any scroll, so the entry being left keeps the reader's place for Back.
    if (url.href !== location.href) history.pushState(null, "", href);
    arrive(next, targetOf(next, href, same));
    if (!same) scrollTo(0, 0);
  };
  const settled = (key: number) => setTarget((t) => (t?.key === key ? null : t));
  return [route, navigate, { target, settled }];
}
