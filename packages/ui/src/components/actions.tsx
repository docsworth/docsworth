import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { Link, type Navigate } from "./basics.js";

// A page's actions in the web app, beside its title: Edit, which people use, shown; the rarer
// ones (Verify, Retire) behind More, so the page reads first.
//
// More is a disclosure, a button with aria-expanded and the panel it controls, not role="menu":
// the panel holds Verify as it is, with its confirm, its error and the PR it opened, and a menu
// holds menu items only. From the keyboard it works as a menu does: opening it moves focus to
// its first control, the arrows and Home and End move between its controls, and Escape closes
// it and gives focus back to More. A click outside it, or Tab out of it, closes it too. Closed,
// the panel is hidden rather than taken away, so what Verify was showing is there when it opens
// again.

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
      <div id={id} ref={panel} class="dw-more-panel" role="group" aria-label={label} tabIndex={-1} hidden={!open}>
        {children}
      </div>
    </div>
  );
}

/** Edit, then More with `children` (Verify, Retire): the page view's actions, beside its title. */
export function PageActions({ editHref, navigate, children }: { editHref: string; navigate: Navigate; children: ComponentChildren }) {
  return (
    <div class="dw-page-tools">
      <Link href={editHref} navigate={navigate} class="dw-button secondary">
        Edit
      </Link>
      <MoreMenu label="More page actions">{children}</MoreMenu>
    </div>
  );
}
