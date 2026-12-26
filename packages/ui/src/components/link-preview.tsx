import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { pageRoute } from "../markdown.js";
import type { LinkedPage } from "../types.js";
import { Description, PageMeta } from "./basics.js";

// What a link in the page goes to, by resting on it or focusing it: that page's title, state, team and
// description, as text. The facts are the rail's own answer (`ui_links_out`), so nothing is asked for here,
// and only of the pages that add nothing to what this tab has read. Any other link shows nothing, and
// nothing says so.

/** How long a pointer or the focus rests on a link first, so crossing one shows nothing. */
const REST_MS = 400;
/** How long the pointer has to get from the link to the card. */
const CROSS_MS = 200;
const GAP = 6;
const ID = "dw-peek";

type Rested = { link: HTMLAnchorElement; by: "pointer" | "focus" };

const routeOf = (link: HTMLAnchorElement) => link.getAttribute("href")!.split("#")[0]!;

export function LinkPreview({ drawn, pages }: { drawn: { root: HTMLElement } | null; pages: readonly LinkedPage[] | null }) {
  const [rested, setRested] = useState<Rested | null>(null);
  const layer = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const byRoute = useMemo(() => new Map((pages ?? []).map((p) => [pageRoute(p.id), p])), [pages]);
  // Of the link rested on, once its page is listed: the rail may answer after the pointer gets there.
  const shown = useMemo(() => {
    const page = rested && byRoute.get(routeOf(rested.link));
    return page ? { ...rested, page } : null;
  }, [rested, byRoute]);
  const latest = useRef({ pages, byRoute, rested });
  latest.current = { pages, byRoute, rested };

  const later = (what: Rested | null, ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setRested(what), ms);
  };
  const close = () => {
    clearTimeout(timer.current);
    setRested(null);
  };

  useEffect(() => {
    if (!drawn) return;
    const { root } = drawn;
    const linkOf = (at: EventTarget | null) => (at as Element | null)?.closest?.<HTMLAnchorElement>("a[href]") ?? null;
    // One the list hasn't got leaves the last link's card to close when it would.
    const rest = (link: HTMLAnchorElement, by: Rested["by"]) => {
      const { pages, byRoute } = latest.current;
      if (!pages || byRoute.has(routeOf(link))) later({ link, by }, REST_MS);
    };
    const over = (e: PointerEvent) => {
      const link = linkOf(e.target);
      // Not for a finger, which taps; nor again as it moves among what the link holds.
      if (!link || e.pointerType === "touch" || link === linkOf(e.relatedTarget)) return;
      if (latest.current.rested?.link === link) clearTimeout(timer.current);
      else rest(link, "pointer");
    };
    const out = (e: PointerEvent) => {
      const link = linkOf(e.target);
      if (!link || link === linkOf(e.relatedTarget)) return;
      const { rested } = latest.current;
      if (rested?.by === "focus" && rested.link === document.activeElement) return clearTimeout(timer.current);
      if (rested) later(null, CROSS_MS);
      else clearTimeout(timer.current);
    };
    const focus = (e: FocusEvent) => {
      const link = linkOf(e.target);
      if (link?.matches(":focus-visible")) rest(link, "focus");
    };
    const on: [string, (e: never) => void][] = [
      ["pointerover", over],
      ["pointerout", out],
      ["focusin", focus],
      ["focusout", close],
      ["pointerdown", close],
    ];
    for (const [name, listener] of on) root.addEventListener(name, listener as EventListener);
    return () => {
      for (const [name, listener] of on) root.removeEventListener(name, listener as EventListener);
      close();
    };
  }, [drawn]);

  useEffect(() => {
    if (!shown) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      close();
    };
    shown.link.setAttribute("aria-describedby", ID);
    document.addEventListener("keydown", escape);
    return () => {
      shown.link.removeAttribute("aria-describedby");
      document.removeEventListener("keydown", escape);
    };
  }, [shown]);

  // Under the whole link, every line of it, or over it where there's more room: never on it.
  useLayoutEffect(() => {
    const [box, at] = [card.current, layer.current?.getBoundingClientRect()];
    if (!shown || !box || !at) return;
    const link = shown.link.getBoundingClientRect();
    const top = document.querySelector(".dw-header")?.getBoundingClientRect().bottom ?? 0;
    const [below, above] = [innerHeight - link.bottom - 2 * GAP, link.top - top - 2 * GAP];
    box.style.maxHeight = ""; // it may be the same card, cut for another link to the page
    const under = box.offsetHeight <= below || below >= above;
    box.style.maxHeight = `${Math.max(0, under ? below : above)}px`;
    box.style.top = `${under ? link.bottom + GAP - at.top : link.top - GAP - box.offsetHeight - at.top}px`;
    box.style.left = `${Math.max(GAP, Math.min(link.left, document.documentElement.clientWidth - box.offsetWidth - GAP)) - at.left}px`;
  }, [shown]);

  return (
    <div class="dw-peek-layer" ref={layer}>
      {shown && (
        <div key={shown.page.id} ref={card} id={ID} class="dw-peek" role="tooltip" onPointerEnter={() => clearTimeout(timer.current)} onPointerLeave={() => shown.by === "pointer" && later(null, CROSS_MS)}>
          <b>{shown.page.title}</b>
          <PageMeta page={shown.page} />
          {shown.page.description && <Description text={shown.page.description} />}
        </div>
      )}
    </div>
  );
}
