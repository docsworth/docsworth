import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useState } from "preact/hooks";
import { Dialog } from "./dialog.js";

// A page's image or diagram at its own size, over the app: what the page already shows, with nothing
// fetched. Its `src` is one the app wrote (attachments.ts, diagrams.ts), a `data:` URL, and any other
// isn't opened, so no address in a page's text gets here.

const DRAWN = "img.dw-attachment, .dw-diagram > img";

/** What of `target` can be opened: an image of the page with its picture. One whose file is missing has no `src` (attachments.ts). */
function openable(target: EventTarget | null): HTMLImageElement | null {
  const img = target as HTMLImageElement | null;
  return img?.matches?.(DRAWN) && img.src.startsWith("data:image/") ? img : null;
}

/** Makes `img` a button in place: nothing is put around it, since comments read the page's text from its elements. */
function offer(img: HTMLImageElement): void {
  img.tabIndex = 0;
  img.setAttribute("role", "button");
  img.setAttribute("aria-haspopup", "dialog");
  img.setAttribute("aria-label", `View full size: ${img.closest(".dw-diagram") ? "diagram" : img.alt || "image"}`);
}
/** Undoes `offer`: its file is asked for again, and may be gone. */
export function withdraw(root: ParentNode): void {
  for (const img of root.querySelectorAll<HTMLImageElement>("img.dw-attachment[role]")) for (const name of ["tabindex", "role", "aria-haspopup", "aria-label"]) img.removeAttribute(name);
}

interface Shown {
  src: string;
  alt: string;
  width: number;
  height: number;
  diagram: boolean;
}

/** The images drawn in `root`, each opened full size by a click, or Enter or Space on it. */
export function FullSize({ root }: { root: RefObject<HTMLElement | null> }) {
  const [shown, setShown] = useState<Shown | null>(null);
  useLayoutEffect(() => {
    const page = root.current;
    if (!page) return;
    // An image's load doesn't bubble: caught on its way down. Those drawn already are offered now.
    const onLoad = (e: Event) => {
      const img = openable(e.target);
      if (img) offer(img);
    };
    for (const img of page.querySelectorAll<HTMLImageElement>(DRAWN)) if (img.complete && (img.naturalWidth || img.closest(".dw-diagram")) && openable(img)) offer(img);
    const open = (e: MouseEvent | KeyboardEvent) => {
      const img = openable(e.target);
      if (!img || !img.hasAttribute("role") || e.defaultPrevented) return;
      if (e.type === "click" ? (e as MouseEvent).button !== 0 : !["Enter", " "].includes((e as KeyboardEvent).key) || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      // A diagram's own size is what diagrams.ts gave it: an SVG with none fills what it's let.
      const size = (side: "width" | "height") => Number(img.getAttribute(side)) || img[side === "width" ? "naturalWidth" : "naturalHeight"];
      setShown({ src: img.src, alt: img.alt, width: size("width"), height: size("height"), diagram: img.closest(".dw-diagram") !== null });
    };
    page.addEventListener("load", onLoad, true);
    // On its way down too: a comment on the image takes a click that nothing else has.
    page.addEventListener("click", open, true);
    page.addEventListener("keydown", open);
    return () => {
      page.removeEventListener("load", onLoad, true);
      page.removeEventListener("click", open, true);
      page.removeEventListener("keydown", open);
    };
  }, []);
  return shown && <Picture shown={shown} onClosed={() => setShown(null)} />;
}

/** What the dialog keeps for its edges, its caption and its buttons. */
const [ASIDE, ABOVE] = [64, 128];

function Picture({ shown: { src, alt, width, height, diagram }, onClosed }: { shown: Shown; onClosed: () => void }) {
  const [whole, setWhole] = useState(false);
  const [, resized] = useState(0);
  useEffect(() => {
    const onResize = () => resized((n) => n + 1);
    addEventListener("resize", onResize);
    return () => removeEventListener("resize", onResize);
  }, []);
  const fits = Math.min(1, (innerWidth - ASIDE) / width, (innerHeight - ABOVE) / height);
  const by = whole ? 1 : fits;
  return (
    <Dialog class="dw-full" label={diagram ? "Diagram, full size" : "Image, full size"} onClosed={onClosed}>
      {/* It takes the focus where it scrolls, so the arrow keys go through it. */}
      <div class="dw-full-scroll" tabIndex={whole && fits < 1 ? 0 : undefined}>
        <img class={diagram ? "dw-full-diagram" : undefined} src={src} alt={diagram ? "The diagram" : alt} width={Math.round(width * by)} height={Math.round(height * by)} />
      </div>
      <div class="dw-full-foot">
        {!diagram && alt && <span>{alt}</span>}
        {fits < 1 && (
          <button type="button" class="secondary" onClick={() => setWhole(!whole)}>
            {whole ? "Fit to the window" : "Actual size"}
          </button>
        )}
      </div>
    </Dialog>
  );
}
