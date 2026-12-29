import { useEffect, useRef, useState } from "preact/hooks";
import { rangesOf, rankPages } from "../fuzzy.js";
import { Highlighted } from "./search.js";

// A new page's "Replaces": the pages it takes over from (`draft_page`'s `supersedes`), found by title
// or id as quick open finds them, among the pages the host offers. Another page's id can be typed
// whole: the server says whether it can be named.

export interface Replaceable {
  id: string;
  title: string;
}

/** How many pages it offers at once. */
const ROWS = 6;
/** A page's id, as the schema has it (core's `ID_RE`). */
const ID = /^[a-z0-9][a-z0-9-]*$/;

export function Replaces(props: {
  ids: readonly string[];
  onChange: (ids: string[]) => void;
  /** What's typed and not picked yet, held by the form: it isn't sent, so the form has to say so. */
  typed: string;
  onTyped: (typed: string) => void;
  /** The pages to offer, asked for once the field is used. */
  loadPages: () => Promise<readonly Replaceable[]>;
}) {
  const { ids, typed } = props;
  const [pages, setPages] = useState<readonly Replaceable[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const asked = useRef(false);
  const load = () => {
    if (asked.current) return;
    asked.current = true;
    props.loadPages().then(
      (list) => {
        setPages(list);
        setFailed(false);
      },
      () => {
        asked.current = false; // the next use asks again
        setFailed(true);
      },
    );
  };
  // A restored draft holds ids alone: their titles are looked up.
  useEffect(() => {
    if (ids.length) load();
  }, [ids.length > 0]);

  const q = typed.trim();
  const found = q ? rankPages(q, (pages ?? []).filter((p) => !ids.includes(p.id)), ROWS) : [];
  // Last, as it's typed, for a page that isn't offered (a team's, say). Not before the pages are here,
  // when Enter would take part of a title for an id.
  const whole = (pages !== null || failed) && ID.test(q) && !ids.includes(q) && !found.some((r) => r.page.id === q);
  const options = [...found.map((r) => r.page.id), ...(whole ? [q] : [])];
  const at = Math.min(active, options.length - 1);
  const pick = (id: string) => {
    props.onChange([...ids, id]);
    props.onTyped("");
    setActive(0);
    input.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    // An input method's Enter confirms what it's composing (Safari sends it as key code 229).
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault(); // it picks, and never sends the page
      if (options[at]) pick(options[at]);
    } else if (options.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      setActive((at + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
    } else if (e.key === "Escape" && typed) {
      e.preventDefault();
      props.onTyped("");
    }
  };

  return (
    <div class="dw-field dw-replaces">
      <label for="dw-replaces">
        <span>
          Replaces<span class="dw-muted"> · optional, the pages this one takes over from</span>
        </span>
      </label>
      {ids.length > 0 && (
        <ul class="dw-picked" aria-label="Pages it replaces">
          {ids.map((id) => {
            const title = pages?.find((p) => p.id === id)?.title;
            return (
              <li key={id}>
                <span>
                  {title && <>{title} </>}
                  <code>{id}</code>
                </span>
                <button
                  type="button"
                  class="secondary dw-small"
                  aria-label={`Take off ${title ?? id}`}
                  onClick={() => {
                    props.onChange(ids.filter((x) => x !== id));
                    input.current?.focus();
                  }}
                >
                  Take off
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <input
        id="dw-replaces"
        ref={input}
        type="text"
        role="combobox"
        aria-expanded={options.length > 0}
        aria-controls="dw-replaces-list"
        aria-autocomplete="list"
        aria-activedescendant={options.length ? `dw-replaces-${at}` : undefined}
        aria-describedby="dw-replaces-hint"
        placeholder="A page's title or id"
        autocomplete="off"
        spellcheck={false}
        value={typed}
        onFocus={load}
        onInput={(e) => {
          load();
          props.onTyped(e.currentTarget.value);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
      />
      {options.length > 0 && (
        <ul id="dw-replaces-list" class="dw-pick-list" role="listbox" aria-label="Pages">
          {found.map((r, i) => (
            <li key={r.page.id} id={`dw-replaces-${i}`} role="option" aria-selected={i === at} onMouseMove={() => setActive(i)} onClick={() => pick(r.page.id)}>
              <span>
                <Highlighted text={r.page.title} marks={r.field === "title" ? rangesOf(r.positions) : []} />
              </span>
              <code>
                <Highlighted text={r.page.id} marks={r.field === "id" ? rangesOf(r.positions) : []} />
              </code>
            </li>
          ))}
          {whole && (
            <li id={`dw-replaces-${found.length}`} role="option" aria-selected={at === found.length} onMouseMove={() => setActive(found.length)} onClick={() => pick(q)}>
              <span>
                The page with the id <code>{q}</code>
              </span>
            </li>
          )}
        </ul>
      )}
      <p id="dw-replaces-hint" class="dw-hint">
        {failed
          ? "Pages can't be suggested now: type a page's whole id."
          : q && pages && !options.length
            ? "No internal page has that title or id. For a team's page, type its whole id."
            : "Once this page is canonical, agents given one of those are told to read this one first. Internal pages are suggested; for a team's page, type its whole id."}
      </p>
    </div>
  );
}
