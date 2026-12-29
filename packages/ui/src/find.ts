import { isolateHistory } from "@codemirror/commands";
import { closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel, replaceNext, search, SearchQuery, setSearchQuery } from "@codemirror/search";
import { type EditorState, type Extension, Prec } from "@codemirror/state";
import { type Command, EditorView, keymap, type Panel, runScopeHandlers, type ViewUpdate } from "@codemirror/view";
import { editorKey } from "./shortcuts.js";
import { matches, SMALL_TOUCH } from "./touch.js";

// Find and replace in the editor. The browser's own find sees only the lines CodeMirror has drawn, which on
// a long page is a screen of them. The search and its marks are @codemirror/search's; the bar is this file's,
// a panel inside the editor as the table's is (table-tools.ts), and what's typed in it is words, never a
// pattern. Only the edit chunk imports this.

/** More than this many places aren't counted: the count is for a person. */
const MOST = 999;

interface Place {
  from: number;
  to: number;
  /** False where it's only a part of a character: CodeMirror finds a 1 in ½. */
  precise?: boolean;
}

/** Where what's looked for is, in order, up to `most` of them, from `from` to `to`. */
function places(state: EditorState, query: SearchQuery, most = Infinity, from = 0, to = state.doc.length): Place[] {
  const out: Place[] = [];
  if (!query.valid) return out;
  const cursor: Iterator<Place> = query.getCursor(state, from, to);
  for (let next = cursor.next(); !next.done && out.length < most; next = cursor.next()) out.push({ ...next.value });
  return out;
}

/** Selects the first place from `from`, or from the start again, and brings it into view. */
function goToFirst(view: EditorView, from: number): void {
  const query = getSearchQuery(view.state);
  const [first] = [...places(view.state, query, 1, from), ...places(view.state, query, 1)];
  if (first) view.dispatch({ selection: { anchor: first.from, head: first.to }, effects: EditorView.scrollIntoView(first.from, { y: "center" }), userEvent: "select.search" });
}

/**
 * Opens the bar, or goes back to it, on the words that are selected, if they're on one line, as its field is;
 * what they're replaced with is kept.
 */
export const openFind: Command = (view) => {
  const [was, { from }] = [getSearchQuery(view.state), view.state.selection.main];
  openSearchPanel(view);
  const { search, caseSensitive } = getSearchQuery(view.state);
  view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: search.includes("\n") ? was.search : search, caseSensitive, replace: was.replace, literal: true })) });
  goToFirst(view, from);
  // At once, or a phone, which only shows a keyboard for a press, shows none.
  const field = view.dom.querySelector<HTMLInputElement>(".cm-find [main-field]");
  field?.focus();
  field?.select();
  return true;
};

/**
 * The bar. `held`: a text whose line can't be changed here (edits.ts refuses one showing `[restricted page]`,
 * and with it the whole save), so no replacement is made on one.
 */
function findBar(view: EditorView, held: string | null): Panel {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, attributes: Record<string, string> = {}, text = "") => {
    const el = document.createElement(tag);
    el.className = className;
    el.textContent = text;
    for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
    return el;
  };
  // Not spellchecked, as the text isn't (codemirror.ts): some browsers send a field's text away for that.
  const field = (name: string) => make("input", "cm-find-field", { type: "text", placeholder: name, "aria-label": name, autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
  const button = (text: string, name: string, run: () => unknown) => {
    const el = make("button", "cm-find-tool", { type: "button", title: name, "aria-label": name }, text);
    // The field keeps the focus, and on a phone its keyboard.
    el.addEventListener("mousedown", (e) => e.preventDefault());
    el.addEventListener("click", () => el.getAttribute("aria-disabled") !== "true" && run());
    return el;
  };
  const dom = make("div", "cm-find", { role: "search", "aria-label": "Find and replace in the text" });
  const find = field("Find");
  find.setAttribute("main-field", "true"); // openSearchPanel's name for the one it goes to
  const count = make("span", "cm-find-count", { role: "status" });
  const replace = field("Replace with");
  const anyCase = button("Aa", "Match case", () => ask({ caseSensitive: !query.caseSensitive }));
  const [previous, next] = [button("↑", "Previous", () => findPrevious(view)), button("↓", "Next", () => findNext(view))];
  const one = button("Replace", "Replace this one", () => replaceOne());
  const all = button("All", "Replace all", () => replaceAll());
  const row = (...els: HTMLElement[]) => {
    const el = make("div", "cm-find-row");
    el.append(...els);
    dom.append(el);
  };
  row(find, count, previous, next, button("\u00d7", "Close", () => closeSearchPanel(view)));
  row(replace, one, all, anyCase);

  let query = getSearchQuery(view.state);
  // Where the cursor was before anything was looked for: typing more of a word starts from there again.
  let from = view.state.selection.main.from;
  let found: Place[] = [];
  /** Looks for `change`d words, and goes to the first place from where the person was. */
  const ask = (change: Partial<Pick<SearchQuery, "search" | "replace" | "caseSensitive">>) => {
    const to = new SearchQuery({ search: query.search, replace: query.replace, caseSensitive: query.caseSensitive, literal: true, ...change });
    view.dispatch({ effects: setSearchQuery.of(to) });
    if (change.replace === undefined) goToFirst(view, from);
  };
  const isHeld = (at: number) => held !== null && view.state.doc.lineAt(at).text.includes(held);
  const left = (n: number) => (n ? `${n} left: ${n === 1 ? "its line links" : "their lines link"} to a page you can't see` : "");
  let said = "";
  const say = (text: string) => {
    said = text;
    view.dispatch({ effects: EditorView.announce.of(text) });
    show();
  };
  function replaceOne() {
    const { from, to } = view.state.selection.main;
    // Asked of the text, not of what's been counted, which may stop short of here.
    const [here] = places(view.state, query, 1, from, to);
    if (here?.to === to && isHeld(from)) {
      findNext(view);
      say(left(1));
    } else replaceNext(view); // which does nothing while the text is held still
  }
  // Only its button does this, which is off then.
  function replaceAll() {
    const every = places(view.state, query).filter((m) => m.precise !== false);
    const changes = every.filter((m) => !isHeld(m.from)).map(({ from, to }) => ({ from, to, insert: query.replace }));
    if (changes.length) view.dispatch({ changes, userEvent: "input.replace.all", annotations: isolateHistory.of("full") });
    say([`${changes.length} replaced`, left(every.length - changes.length)].filter(Boolean).join(", "));
  }

  const show = () => {
    const { main } = view.state.selection;
    const at = found.findIndex((m) => m.from === main.from && m.to === main.to) + 1;
    const total = found.length > MOST ? `${MOST}+` : `${found.length}`;
    count.textContent = said || (!query.search ? "" : !found.length ? "None" : at ? `${at} of ${total}` : total);
    count.classList.toggle("cm-find-said", said !== "");
    for (const el of [previous, next]) el.setAttribute("aria-disabled", String(!found.length));
    for (const el of [one, all]) el.setAttribute("aria-disabled", String(!found.length || view.state.readOnly));
    anyCase.setAttribute("aria-pressed", String(query.caseSensitive));
  };
  const look = () => {
    query = getSearchQuery(view.state);
    found = places(view.state, query, MOST + 1);
    if (find.value !== query.search) find.value = query.search;
    if (replace.value !== query.replace) replace.value = query.replace;
  };
  find.addEventListener("input", () => ask({ search: find.value }));
  replace.addEventListener("input", () => ask({ replace: replace.value }));
  dom.addEventListener("keydown", (e) => {
    // An input method's Enter chooses a word.
    if (e.isComposing) return;
    if (runScopeHandlers(view, e, "search-panel")) return e.preventDefault();
    if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement)) return;
    e.preventDefault();
    if (e.target === replace) replaceOne();
    else (e.shiftKey ? findPrevious : findNext)(view);
  });
  look();
  show();
  return {
    dom,
    top: !matches(SMALL_TOUCH),
    update(u: ViewUpdate) {
      const asked = u.transactions.some((tr) => tr.effects.some((e) => e.is(setSearchQuery)));
      if (!asked && !u.docChanged && !u.selectionSet && u.startState.readOnly === u.state.readOnly) return;
      if (asked || u.docChanged) look();
      // Moved by hand, it's from there that more is looked for.
      if (u.selectionSet && !u.transactions.some((tr) => tr.isUserEvent("select.search") || tr.isUserEvent("input.replace"))) from = u.state.selection.main.from;
      said = "";
      show();
    },
  };
}

const theme = EditorView.theme({
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--dw-line)", borderRadius: "6px 6px 0 0" },
  ".cm-find": { display: "flex", flexWrap: "wrap", gap: "6px 14px", padding: "6px 10px", font: "13px system-ui, sans-serif" },
  ".cm-find-row": { display: "flex", alignItems: "center", gap: "4px", flex: "1 1 300px", minWidth: "0" },
  ".cm-find-field": { flex: "1 1 90px", minWidth: "0", boxSizing: "border-box", font: "inherit", padding: "4px 8px", color: "var(--dw-fg)", backgroundColor: "var(--dw-bg)", border: "1px solid var(--dw-line)", borderRadius: "6px" },
  ".cm-find-field:focus": { outline: "2px solid var(--dw-accent)", outlineOffset: "-1px" },
  ".cm-find-count": { flex: "none", minWidth: "4.5em", padding: "0 4px", color: "var(--dw-muted)", fontSize: "12px", textAlign: "center", fontVariantNumeric: "tabular-nums" },
  ".cm-find-count.cm-find-said": { flex: "0 1 auto", color: "var(--dw-fg)" },
  ".cm-find-tool": { flex: "none", font: "inherit", fontWeight: "550", padding: "3px 8px", color: "var(--dw-fg)", backgroundColor: "var(--dw-surface)", border: "1px solid var(--dw-line)", borderRadius: "6px", cursor: "pointer" },
  ".cm-find-tool:hover": { borderColor: "var(--dw-accent)" },
  ".cm-find-tool:focus-visible": { outline: "2px solid var(--dw-accent)", outlineOffset: "1px" },
  ".cm-find-tool[aria-pressed=true]": { backgroundColor: "color-mix(in srgb, var(--dw-accent) 24%, var(--dw-surface))", borderColor: "var(--dw-accent)" },
  ".cm-find-tool[aria-disabled=true]": { opacity: "0.45", cursor: "default", borderColor: "var(--dw-line)" },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, #d9a441 30%, transparent)", borderRadius: "2px" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, #d9a441 65%, transparent)" },
  "@media (pointer: coarse)": {
    ".cm-find-field": { fontSize: "16px", minHeight: "44px" },
    ".cm-find-tool": { minWidth: "44px", minHeight: "44px" },
  },
  [`@media ${SMALL_TOUCH}`]: {
    ".cm-find": { gap: "5px 14px", padding: "5px 10px" },
    ".cm-find-count": { minWidth: "3em", padding: "0" },
    // The table's bar gives way: a keyboard leaves room for one.
    ".cm-panels-bottom:has(.cm-find)": { display: "block !important" },
    ".cm-panels-bottom:has(.cm-find) .cm-table-bar": { display: "none" },
  },
});

/** Find and replace, and its keys. `held`: see `findBar`. */
export function findTools(held: string | null = null): Extension {
  return [
    search({ literal: true, createPanel: (view) => findBar(view, held), scrollToMatch: (range) => EditorView.scrollIntoView(range, { y: "center" }) }),
    theme,
    // CodeMirror's own search keys that aren't here (Mod-d, Mod-Alt-g) stay the browser's.
    Prec.high(
      keymap.of([
        { key: editorKey("find"), run: openFind, scope: "editor search-panel", preventDefault: true },
        { key: editorKey("findNext"), run: findNext, shift: findPrevious, scope: "editor search-panel", preventDefault: true },
        { key: "Escape", run: closeSearchPanel, scope: "editor search-panel" },
      ]),
    ),
  ];
}
