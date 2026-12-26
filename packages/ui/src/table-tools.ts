import { completionStatus } from "@codemirror/autocomplete";
import { isolateHistory } from "@codemirror/commands";
import { type EditorState, type Extension, Prec, StateField } from "@codemirror/state";
import { type Command, EditorView, keymap, type Panel, showPanel } from "@codemirror/view";
import { canEdit, editTable, nextCell, tableAt, type TableOp } from "./tables.js";
import { SMALL_TOUCH } from "./touch.js";

// The table the cursor is in, in the editor: a bar of buttons for its rows, its columns and their
// alignment, and Tab from cell to cell. The bar is a panel inside the editor's own fixed height, at
// its bottom, so neither the page nor the text moves when it comes and goes. What each button does to
// the text is tables.ts's. Only the edit chunk imports this.

type Here = ReturnType<typeof tableAt>;

/** The table at the cursor. The page is read only where a line could be in one: it, the one under it or one right above it has a `|`. */
function find(state: EditorState): Here {
  if (state.readOnly) return null;
  const { head } = state.selection.main;
  let line = state.doc.lineAt(head);
  const header = line.number < state.doc.lines && state.doc.line(line.number + 1).text.includes("|");
  while (!header && !line.text.includes("|")) {
    if (!line.text.trim() || line.number === 1) return null;
    line = state.doc.line(line.number - 1);
  }
  return tableAt(state.doc.toString(), head);
}

const here = StateField.define<Here>({
  create: find,
  update: (value, tr) => (tr.docChanged || tr.selection || tr.state.readOnly !== tr.startState.readOnly ? find(tr.state) : value),
  provide: (field) => showPanel.from(field, (at) => (at ? tableBar : null)),
});

/** Each button: what it shows, its name, and what's said once it's done. */
const BUTTONS: readonly { group: string; tools: readonly { op: TableOp; text: string; name: string; said: string }[] }[] = [
  {
    group: "Row",
    tools: [
      { op: "row-above", text: "+ Above", name: "Add a row above", said: "Row added above" },
      { op: "row-below", text: "+ Below", name: "Add a row below", said: "Row added below" },
      { op: "row-up", text: "↑", name: "Move the row up", said: "Row moved up" },
      { op: "row-down", text: "↓", name: "Move the row down", said: "Row moved down" },
      { op: "row-delete", text: "Delete", name: "Delete the row", said: "Row deleted" },
    ],
  },
  {
    group: "Column",
    tools: [
      { op: "column-before", text: "+ Left", name: "Add a column to the left", said: "Column added to the left" },
      { op: "column-after", text: "+ Right", name: "Add a column to the right", said: "Column added to the right" },
      { op: "column-back", text: "←", name: "Move the column left", said: "Column moved left" },
      { op: "column-on", text: "→", name: "Move the column right", said: "Column moved right" },
      { op: "column-delete", text: "Delete", name: "Delete the column", said: "Column deleted" },
    ],
  },
  {
    group: "Align",
    tools: [
      { op: "align-left", text: "Left", name: "Align the column left", said: "Alignment changed" },
      { op: "align-center", text: "Center", name: "Align the column center", said: "Alignment changed" },
      { op: "align-right", text: "Right", name: "Align the column right", said: "Alignment changed" },
    ],
  },
];
const SAID = new Map(BUTTONS.flatMap((b) => b.tools.map((t) => [t.op, t.said])));
const HINT = "Tab moves between cells. Esc, then Tab, moves here.";
export const REFUSED = "That would change how the page reads, so nothing was changed";

/** Makes `op` at `pos` (the cursor), as one undo step; says so where the page wouldn't read as it should. */
function change(view: EditorView, op: TableOp, pos = view.state.selection.main.head): void {
  const edit = view.state.readOnly ? null : editTable(view.state.doc.toString(), pos, op);
  if (!edit) return view.dispatch({ effects: EditorView.announce.of(REFUSED) }); // and the bar shows it
  view.dispatch({
    changes: edit.change,
    selection: { anchor: edit.selection.from, head: edit.selection.to },
    scrollIntoView: true,
    userEvent: "input.table",
    annotations: isolateHistory.of("full"),
    effects: EditorView.announce.of(SAID.get(op)!),
  });
}

/** The bar: one stop for Tab, the arrows between its buttons, Escape back to the text. */
function tableBar(view: EditorView): Panel {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = "") => {
    const el = document.createElement(tag);
    el.className = className;
    el.textContent = text;
    return el;
  };
  const dom = make("div", "cm-table-bar");
  dom.setAttribute("role", "toolbar");
  dom.setAttribute("aria-label", "Table");
  const buttons: { op: TableOp; el: HTMLButtonElement }[] = [];
  for (const { group, tools } of BUTTONS) {
    const set = make("span", "cm-table-set");
    set.setAttribute("role", "group");
    set.setAttribute("aria-label", group);
    const label = make("span", "cm-table-group", group);
    label.setAttribute("aria-hidden", "true");
    set.append(label);
    for (const { op, text, name } of tools) {
      const el = make("button", "cm-table-tool", text);
      el.type = "button";
      el.title = name;
      el.setAttribute("aria-label", name);
      el.addEventListener("click", () => {
        if (el.getAttribute("aria-disabled") !== "true") change(view, op);
      });
      buttons.push({ op, el });
      set.append(el);
    }
    dom.append(set);
  }
  const note = make("span", "cm-table-note", HINT);
  dom.append(note);
  const say = (text: string) => {
    note.textContent = text;
    note.classList.toggle("cm-table-refused", text === REFUSED);
    if (text === REFUSED) dom.scrollLeft = 0;
  };
  // The text keeps its focus and selection under a click.
  dom.addEventListener("mousedown", (e) => e.preventDefault());
  const stop = (at: number) => buttons.forEach(({ el }, i) => (el.tabIndex = i === at ? 0 : -1));
  stop(0);
  dom.addEventListener("keydown", (e) => {
    if (e.key === "Escape") return view.focus();
    const at = buttons.findIndex(({ el }) => el === e.target);
    const to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: buttons.length - 1 }[e.key];
    if (at < 0 || to === undefined) return;
    e.preventDefault();
    const next = (to + buttons.length) % buttons.length;
    stop(next);
    buttons[next]!.el.focus();
  });
  // Not `disabled`: a button that has just done all it can would lose the focus it has.
  const show = (at: Here) => {
    for (const { op, el } of buttons) {
      el.setAttribute("aria-disabled", String(!at || !canEdit(at.table, at.cell, op)));
      if (op.startsWith("align-")) el.setAttribute("aria-pressed", String(at?.table.align[at.cell.column] === op.slice("align-".length)));
    }
  };
  show(view.state.field(here));
  return {
    dom,
    // It takes its height from the text's, and stays in the window while the editor's bottom is below that: a
    // cursor it covers is scrolled back into view. Not when nobody's typing here, as when the page opens.
    mount: () =>
      queueMicrotask(() => {
        if (view.hasFocus) view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { yMargin: 8 }) });
      }),
    update(u) {
      if (u.docChanged || u.selectionSet) {
        show(u.state.field(here));
        say(HINT);
      }
      if (u.transactions.some((tr) => tr.effects.some((e) => e.is(EditorView.announce) && e.value === REFUSED))) say(REFUSED);
    },
  };
}

/** To the next cell, its text selected, or the one before. Past the last, a row is added; before the first, it stays. */
const toCell = (step: 1 | -1): Command => (view) => {
  const { state } = view;
  const { main } = state.selection;
  const at = state.field(here);
  // Several lines selected are still indented, as they are anywhere else.
  if (!at || state.doc.lineAt(main.from).number !== state.doc.lineAt(main.to).number) return false;
  const next = nextCell(at.table, at.cell, step);
  if (next) view.dispatch({ selection: { anchor: next.from, head: next.to }, scrollIntoView: true, userEvent: "select" });
  else if (step === 1) change(view, "row-below", at.table.lines[at.cell.row]!.start);
  return true;
};

const barTheme = EditorView.theme({
  ".cm-panels": { backgroundColor: "var(--dw-surface)", color: "var(--dw-fg)", zIndex: "1" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--dw-line)", borderRadius: "0 0 6px 6px" },
  ".cm-table-bar": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 14px", padding: "6px 10px", font: "13px system-ui, sans-serif" },
  ".cm-table-set": { display: "inline-flex", alignItems: "center", gap: "3px" },
  ".cm-table-group": { color: "var(--dw-muted)", marginRight: "3px" },
  ".cm-table-tool": { font: "inherit", fontWeight: "550", padding: "2px 7px", color: "var(--dw-fg)", backgroundColor: "var(--dw-surface)", border: "1px solid var(--dw-line)", borderRadius: "6px", cursor: "pointer" },
  ".cm-table-tool:hover": { borderColor: "var(--dw-accent)" },
  ".cm-table-tool:focus-visible": { outline: "2px solid var(--dw-accent)", outlineOffset: "1px" },
  ".cm-table-tool[aria-pressed=true]": { backgroundColor: "color-mix(in srgb, var(--dw-accent) 24%, var(--dw-surface))", borderColor: "var(--dw-accent)" },
  ".cm-table-tool[aria-disabled=true]": { opacity: "0.45", cursor: "default", borderColor: "var(--dw-line)" },
  ".cm-table-note": { color: "var(--dw-muted)", fontSize: "12px" },
  "@media (pointer: coarse)": {
    ".cm-table-tool": { minWidth: "44px", minHeight: "44px" },
    // Over a phone's save bar, or its keyboard.
    ".cm-panels.cm-panels-bottom": { bottom: "var(--dw-foot, 0px) !important", display: "var(--dw-table-bar, block)" },
  },
  // One row, which scrolls sideways.
  [`@media ${SMALL_TOUCH}`]: {
    ".cm-table-bar": { flexWrap: "nowrap", overflowX: "auto", scrollbarWidth: "none", padding: "5px 10px" },
    ".cm-table-set, .cm-table-tool, .cm-table-note": { flex: "none" },
    // The hint is about keys; a refusal is said at the start of the row.
    ".cm-table-note:not(.cm-table-refused)": { display: "none" },
    ".cm-table-note.cm-table-refused": { order: "-1" },
  },
});

/** The bar, and its keys; before `autocompletion` in the editor's extensions, for its Escape to be asked first. */
export function tableTools(): Extension {
  return [
    here,
    barTheme,
    Prec.high(keymap.of([{ key: "Tab", run: toCell(1), shift: toCell(-1) }])),
    // CodeMirror lets the Tab after an Escape leave the editor, unless a binding took the Escape. One does
    // where text is selected, as it is in a cell just tabbed to; another right after a letter, while
    // what completes it is still being asked. So it's let here, but for an Escape that closes a list.
    Prec.highest(
      keymap.of([
        {
          key: "Escape",
          run: (view) => {
            if (completionStatus(view.state) !== "active") view.setTabFocusMode(2000);
            return false;
          },
        },
      ]),
    ),
  ];
}
