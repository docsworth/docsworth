import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { saveBlob } from "../attachments.js";
import { useGuest } from "../guest.js";
import { canCopy, onlyHere, pageLink, pageMarkdown } from "../page-copy.js";
import type { UiReadResponse } from "../types.js";
import { Link, type Navigate } from "./basics.js";
import { type Steps, stepsLabel } from "./steps.js";

// A page's actions in the web app, beside its title: Edit, which people use, shown; the rarer
// ones (Verify, taking the page elsewhere, Retire) behind More, so the page reads first.
//
// More is a disclosure, a button with aria-expanded and the panel it controls, not role="menu":
// the panel holds Verify as it is, with its confirm, its error and the PR it opened, and a menu
// holds menu items only. From the keyboard it works as a menu does: opening it moves focus to
// its first control, the arrows and Home and End move between its controls, and Escape closes
// it and gives focus back to More. A click outside it, or Tab out of it, closes it too. Closed,
// the panel is hidden rather than taken away, so what Verify was showing is there when it opens
// again. A control marked `data-dw-closes` takes the person to the page, so it closes the panel too.

const FOCUSABLE = "a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])";

/** More: a button that shows and hides `children` in a panel under it. */
export function MoreMenu({ label, children }: { label: string; children: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const controls = () => [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
  // Opened, focus goes to its first control, or to the panel when none can take it (Verify off,
  // and nothing else), so its text is read and Escape still closes it.
  useEffect(() => {
    if (!open) return;
    (controls()[0] ?? panel.current)?.focus();
    // A press anywhere outside closes it; a press inside (a confirm's button) doesn't.
    const outside = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    // Escape closes it, with focus inside it or nowhere: a control that had focus can go away
    // (Verify's button, once its PR is open), and focus then falls to the body.
    const escape = (e: KeyboardEvent) => {
      const at = document.activeElement;
      if (e.key !== "Escape" || e.defaultPrevented || (at && at !== document.body && !box.current?.contains(at))) return;
      e.preventDefault();
      setOpen(false);
      toggle.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target === toggle.current) {
      if (e.key === "ArrowDown" && !open) {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    const items = controls();
    const at = items.indexOf(e.target as HTMLElement);
    if (at < 0 || !items.length) return;
    const to = { ArrowDown: (at + 1) % items.length, ArrowUp: (at - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    items[to]!.focus();
  };
  // Tab out of it closes it. Focus that goes nowhere (a control that went away or was disabled
  // while it was pressed) leaves it open.
  const onFocusOut = (e: FocusEvent) => {
    const next = e.relatedTarget as Node | null;
    if (open && next && !box.current?.contains(next)) setOpen(false);
  };
  return (
    <div class="dw-more" ref={box} onKeyDown={onKeyDown} onFocusOut={onFocusOut}>
      <button
        type="button"
        class="secondary dw-more-toggle"
        ref={toggle}
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        More
      </button>
      <div id={id} ref={panel} class="dw-more-panel" role="group" aria-label={label} tabIndex={-1} hidden={!open} onClick={(e) => (e.target as Element).closest("[data-dw-closes]") && setOpen(false)}>
        {children}
      </div>
    </div>
  );
}

/**
 * Prints the page, or saves it as a PDF, by the browser's own dialog. While that's open the
 * document is named by the page's id, which browsers suggest as the PDF's name. Never by its title:
 * a browser keeps the titles of documents in its history.
 */
export function printPage(id: string): void {
  const name = document.title;
  addEventListener("afterprint", () => (document.title = name), { once: true });
  document.title = id;
  print();
}

/**
 * In More: the page's link, its Markdown (as this reader is shown it: nothing is asked for again),
 * its printed form, and the way to a move or a copy of it. What a click did is said under them.
 */
export function PageMenu({ page, navigate, steps, onReport, onWorked }: { /** Says that the person followed the page, and it worked. */ onWorked?: () => void; page: UiReadResponse; navigate: Navigate; /** Working through its steps, where that isn't offered above the text. */ steps?: Steps | null; /** Opens the comments' box on a problem with the page, where one can be reported. */ onReport?: () => void }) {
  const [said, setSaid] = useState<ComponentChildren>(null);
  const mayChange = useGuest() === false;
  const link = pageLink(page.id, location.origin);
  const audience = page.acl === "internal" ? "" : ` Docsworth shows this page only to the ${page.acl} team.`;
  const copy = (text: string, done: string, refused: ComponentChildren) => {
    // Refused by the browser, or not there at all.
    const asked = navigator.clipboard?.writeText(text) ?? Promise.reject(new Error("no clipboard"));
    void asked.then(
      () => setSaid(done),
      () => setSaid(refused),
    );
  };
  const path = `/p/${encodeURIComponent(page.id)}`;
  return (
    <div class="dw-more-group" role="group" aria-label="Report, copy, print, move">
      {onReport && (
        <button type="button" data-dw-closes onClick={onReport}>
          Report a problem
        </button>
      )}
      {onWorked && (
        <button type="button" data-dw-closes onClick={onWorked}>
          I followed this, and it worked
        </button>
      )}
      {steps && (
        <button type="button" data-dw-closes onClick={steps.start}>
          {stepsLabel(steps)}
        </button>
      )}
      <button
        type="button"
        onClick={() =>
          copy(
            link,
            `Link copied.${onlyHere(location.hostname) ? " It opens only on this computer." : ""}${audience}`,
            <>
              The browser didn't let the link be copied. Here it is:
              <input type="text" readOnly value={link} aria-label="Link to this page" onFocus={(e) => e.currentTarget.select()} />
            </>,
          )
        }
      >
        Copy link
      </button>
      <button type="button" onClick={() => copy(pageMarkdown(page), `Copied as Markdown.${audience}`, "The browser didn't let the page be copied. Download it instead.")}>
        Copy as Markdown
      </button>
      <button
        type="button"
        onClick={() => {
          saveBlob(new Blob([pageMarkdown(page)], { type: "text/markdown" }), `${page.id}.md`);
          setSaid(`Saved as ${page.id}.md.${audience}`);
        }}
      >
        Download as Markdown
      </button>
      <button type="button" onClick={() => printPage(page.id)}>
        Print or save as PDF
      </button>
      {mayChange && (
        <Link href={`${path}/edit?move`} navigate={navigate}>
          Move…
        </Link>
      )}
      {mayChange && canCopy(page.type) && (
        <Link href={`/capture?${new URLSearchParams({ from: page.id })}`} navigate={navigate}>
          Make a copy…
        </Link>
      )}
      {said && (
        <div class="dw-note" role="status">
          {said}
        </div>
      )}
    </div>
  );
}

/** `marks` (the reader's own: star, watch), Edit, then More with `children` (Verify, the page's menu, Retire): the page view's actions, beside its title. */
export function PageActions({ editHref, navigate, marks, children }: { /** Null for a guest, who edits nothing. */ editHref: string | null; navigate: Navigate; marks?: ComponentChildren; children: ComponentChildren }) {
  return (
    <div class="dw-page-tools">
      {marks}
      {editHref !== null && (
        <Link href={editHref} navigate={navigate} class="dw-button secondary">
          Edit
        </Link>
      )}
      <MoreMenu label="More page actions">{children}</MoreMenu>
    </div>
  );
}
