import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { rangesOf, rankPages } from "../fuzzy.js";
import { pageRoute } from "../markdown.js";
import type { PageSummary } from "../types.js";
import type { Navigate } from "./basics.js";
import { Highlighted, PAGE_TYPES, searchHref } from "./search.js";

// Quick open: Cmd-K (Ctrl-K elsewhere) from any screen, a page by its title or id, matched in the
// browser over the pages the reader can see. The list is asked for the first time it opens in a
// tab, never before: every page it lists counts as read (taint), so a tab that never opens it
// stays as it was. Its last row searches the pages' text.

export type QuickPage = Pick<PageSummary, "id" | "title">;

/** Every page `client` may see: `list` once per page type (each filters by ACL and taints). */
export async function listVisiblePages(client: { call<T>(name: string, args?: Record<string, unknown>): Promise<T> }): Promise<QuickPage[]> {
  const lists = await Promise.all(PAGE_TYPES.map((type) => client.call<{ pages: QuickPage[] }>("list", { type })));
  return lists.flatMap((l) => l.pages.map(({ id, title }) => ({ id, title })));
}

const ROWS = 12;
const isMacLike = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

export function QuickOpen({ loadPages, navigate, isMac = isMacLike() }: { loadPages: () => Promise<QuickPage[]>; navigate: Navigate; isMac?: boolean }) {
  const [open, setOpen] = useState(false);
  const [pages, setPages] = useState<QuickPage[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const back = useRef<HTMLElement | null>(null);
  /** Which load of the list is the newest: an older one that answers late is dropped. */
  const loads = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const load = useRef(loadPages);
  load.current = loadPages;

  const show = () => {
    back.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQ("");
    setActive(0);
    setOpen(true);
    // The first open loads the list; a later one shows the last and refreshes it behind.
    const mine = ++loads.current;
    load.current().then(
      (list) => {
        if (mine !== loads.current) return;
        setPages(list);
        setFailed(false);
      },
      () => mine === loads.current && setFailed(true),
    );
  };
  const close = () => {
    setOpen(false);
    back.current?.focus();
  };

  // Listening from the first render (a layout effect runs before paint), so a key pressed at once works.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not while an input method composes, nor once something nearer took the key (the editor's
      // Mod-K), nor for a held key's repeats. The K key: by its letter, or by its place on a layout
      // whose letter there isn't Latin (Russian's types "\u043b"); a Latin layout's letter there is
      // that letter's own (Dvorak's "t", and Cmd-T).
      const name = (e.key ?? "").toLowerCase();
      const isK = name === "k" || (!/^[a-z]$/.test(name) && e.code === "KeyK");
      if (e.defaultPrevented || e.isComposing || e.repeat || e.altKey || e.shiftKey || !isK) return;
      if (isMac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return;
      // The editor keeps its own Mod-K (a link, say). It sits in a shadow root, so the event's
      // target out here is its host: look along the composed path.
      if (e.composedPath().some((n) => n instanceof Element && n.classList.contains("cm-editor"))) return;
      e.preventDefault();
      if (open) close();
      else show();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [isMac, open]);

  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);

  const ranked = useMemo(() => rankPages(q, pages ?? [], ROWS), [q, pages]);
  const rows = ranked.length + (q.trim() ? 1 : 0);
  const choose = (i: number) => {
    close();
    navigate(i < ranked.length ? pageRoute(ranked[i]!.page.id) : searchHref({ q: q.trim(), type: "", team: "", stale: false }));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    // An input method's Enter confirms what it's composing; its arrows and Escape are its own too.
    // Safari sends the Enter that confirms a conversion after compositionend, as key code 229.
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (rows) setActive((a) => (a + (e.key === "ArrowDown" ? 1 : rows - 1)) % rows);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (rows) choose(Math.min(active, rows - 1));
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "Tab") e.preventDefault(); // focus stays in the dialog
  };

  const shortcut = isMac ? "\u2318K" : "Ctrl K";
  return (
    <>
      <button type="button" class="dw-qo-open secondary" onClick={show} aria-keyshortcuts={isMac ? "Meta+K" : "Control+K"} title="Open a page by its title or id">
        <span>
          Find<span class="dw-wide"> a page</span>
        </span>{" "}
        <kbd>{shortcut}</kbd>
      </button>
      {open && (
        <div class="dw-qo-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
          <div class="dw-qo" role="dialog" aria-modal="true" aria-label="Open a page">
            <input
              ref={input}
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls="dw-qo-list"
              aria-autocomplete="list"
              aria-activedescendant={rows ? `dw-qo-${Math.min(active, rows - 1)}` : undefined}
              placeholder="Open a page by its title or id"
              autocomplete="off"
              spellcheck={false}
              value={q}
              onInput={(e) => {
                setQ(e.currentTarget.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
            />
            <ul id="dw-qo-list" role="listbox" aria-label="Pages">
              {ranked.map((r, i) => (
                <li key={r.page.id} id={`dw-qo-${i}`} role="option" aria-selected={i === Math.min(active, rows - 1)} onMouseMove={() => setActive(i)} onClick={() => choose(i)}>
                  <span class="dw-qo-title">
                    <Highlighted text={r.page.title} marks={r.field === "title" ? rangesOf(r.positions) : []} />
                  </span>
                  <span class="dw-qo-id">
                    <Highlighted text={r.page.id} marks={r.field === "id" ? rangesOf(r.positions) : []} />
                  </span>
                </li>
              ))}
              {q.trim() && (
                <li id={`dw-qo-${ranked.length}`} role="option" class="dw-qo-search" aria-selected={active >= ranked.length} onMouseMove={() => setActive(ranked.length)} onClick={() => choose(ranked.length)}>
                  Search the pages' text for <q>{q.trim()}</q>
                </li>
              )}
            </ul>
            {pages === null && !failed && <p class="dw-muted dw-qo-note">Loading the pages you can see…</p>}
            {failed && pages === null && <p class="dw-note dw-error dw-qo-note">The list of pages couldn't be loaded.</p>}
            <p class="dw-muted dw-qo-note">Lists every page you can see: opening it counts as reading their titles, so drafting from this tab follows their audiences.</p>
          </div>
        </div>
      )}
    </>
  );
}
