// CodeMirror 6 as a Markdown source editor. Only ever `import()`ed (MarkdownEditor), so a
// bundler gives it a chunk of its own that reading a page never loads.
//
// It runs inside a shadow root. There CodeMirror's style module mounts its rules as adopted
// constructable stylesheets; on the document it would insert a <style> element, which serve's
// CSP (style-src 'self') blocks. theme.css's custom properties inherit into the shadow root.
//
// Only the Markdown (GFM) language itself is loaded: `markdown()` would also pull in the HTML,
// CSS and JavaScript grammars to highlight code inside fences. Page text is shown as text:
// nothing in the editor renders it as HTML.
import { autocompletion, type Completion, type CompletionContext, type CompletionResult, startCompletion } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab, invertedEffects, isolateHistory } from "@codemirror/commands";
import { deleteMarkupBackward, insertNewlineContinueMarkup, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, LanguageSupport, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, Prec, StateEffect, StateField } from "@codemirror/state";
import { type Command, drawSelection, EditorView, keymap, tooltips, ViewPlugin } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { cellsIn, pastedTable } from "./cells.js";
import { apart } from "./apart.js";
import { findTools, openFind } from "./find.js";
import { applyFormat, type FormatOp } from "./format.js";
import { hasWords, pastedMarkdown, placed } from "./html/paste.js";
import { insertMenu } from "./insert-menu.js";
import { type LinkTarget, linkMarkdown, relativeLink } from "./page-links.js";
import { editorKey } from "./shortcuts.js";
import { tableTools } from "./table-tools.js";
import { keyboardUp, matches, ON_ITS_SIDE, seen, SMALL_TOUCH, TOUCH } from "./touch.js";

/** Links to pages: `[[` suggests them by title (ui_link_targets), and writes a relative link. */
export interface PageLinkOptions {
  /** The pages a link may name; asked the first time `[[` is typed, and again after a failure. */
  load: () => Promise<readonly LinkTarget[]>;
  /** The repo path the links are relative to: the edited page's, or where a new page will be. */
  from: () => string;
}

export interface EditorOptions {
  doc: string;
  onChange: (text: string) => void;
  /** The editable area's accessible name. */
  label: string;
  pageLinks?: PageLinkOptions;
  /** A 1-based line to open at: the cursor at its start, scrolled to the top (edit this section). */
  initialLine?: number;
  /** Files pasted or dropped into the editor (attachments): they're the host's, and insert nothing themselves. */
  onFiles?: (files: File[]) => void;
  /** Lines with this in them can't be saved changed, so no replacement is made there (find.ts). */
  held?: string;
  /** Which of its host's texts `doc` was made from (`basis`, below), and a new one, told before the text it's of. */
  basis?: number;
  onBasis?: (basis: number) => void;
}

export interface MountedEditor {
  view: EditorView;
  /** Holds the text still (while a PR is being opened from it), or lets it be edited again. */
  setReadOnly(readOnly: boolean): void;
  /** Applies a toolbar format to each selection, and gives the editor focus back. */
  format(op: FormatOp): void;
  /** Starts a link to a page: `[[` at the cursor, and the suggestions. */
  startPageLink(): void;
  /** Opens the insert menu (as `/` on an empty line does) for the block the cursor is in. */
  startInsert(): void;
  /** Opens the find bar, on what's selected. */
  startFind(): void;
  /** Replaces the whole text, as one change that undoes; with `basis`, one made from another of the host's texts. */
  setDoc(text: string, basis?: number): void;
  /** Puts `text` where the cursor is, in place of any selection, and the cursor after it. */
  insertText(text: string): void;
  /** The element that scrolls. */
  scroller: HTMLElement;
  /** Where a 1-based line's top is, in the scroller's own offsets. */
  lineTop(line: number): number;
  destroy(): void;
}

const theme = EditorView.theme({
  "&": {
    color: "var(--dw-fg)",
    backgroundColor: "var(--dw-surface)",
    border: "1px solid var(--dw-line)",
    borderRadius: "6px",
    // The edit screen's flex column sets its own (theme.css).
    height: "var(--dw-editor-h, min(70vh, 640px))",
    flex: "1 1 0",
    minHeight: "0",
  },
  "&.cm-focused": { outline: "2px solid var(--dw-accent)", outlineOffset: "-1px" },
  ".cm-scroller": { font: "var(--dw-mono)", overflow: "auto" },
  ".cm-content": { padding: "10px 0", caretColor: "var(--dw-fg)" },
  ".cm-line": { padding: "0 12px" },
  "&.cm-focused .cm-cursor": { borderLeftColor: "var(--dw-fg)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "color-mix(in srgb, var(--dw-accent) 28%, transparent)",
  },
  // `[[`'s suggestions and the insert menu, in the app's colours.
  ".cm-tooltip": { backgroundColor: "var(--dw-surface)", color: "var(--dw-fg)", border: "1px solid var(--dw-line)", borderRadius: "6px", overflow: "hidden" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "system-ui, sans-serif", fontSize: "14px", maxHeight: "16em" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "4px 10px" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "color-mix(in srgb, var(--dw-accent) 30%, var(--dw-surface))", color: "var(--dw-fg)" },
  ".cm-completionDetail": { marginLeft: "1em", color: "var(--dw-muted)", fontStyle: "normal", fontSize: "12px" },
  ".cm-completionMatchedText": { textDecoration: "none", fontWeight: "650" },
  "@media (pointer: coarse)": {
    ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontSize: "16px" },
    ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { boxSizing: "border-box", minHeight: "44px", padding: "10px 12px", lineHeight: "24px" },
  },
});

/** On a phone, where text shows: under the header and the toolbar, and above the save bar or the keyboard, and a table's bar. */
function betweenTheBars(view: EditorView): { top: number; bottom: number } {
  const { top, bottom } = seen();
  const typing = keyboardUp();
  const table = view.dom.querySelector<HTMLElement>(".cm-panels-bottom")?.offsetHeight ?? 0;
  const over = !typing ? 110 : matches(ON_ITS_SIDE) ? 4 : 58;
  return { top: top + over, bottom: bottom - table - (typing ? 4 : 65) };
}

/** What `/` and `[[` list opens there too: by itself it would go by the whole window, behind a keyboard. */
const listsBetweenBars = tooltips({ tooltipSpace: (view) => ({ left: 0, right: document.documentElement.clientWidth, ...betweenTheBars(view) }) });

/**
 * On a phone the page scrolls, not the editor, and bars of ours are stuck over it (theme.css): the caret's line
 * is kept between them. CodeMirror's own way goes by the whole window, which a keyboard covers half of. Every
 * scroll this editor asks for is to the caret.
 *
 * It looks again after a scroll: the lines that brings near are drawn for the first time, and aren't as tall as
 * was guessed. No look is within 100 ms of a scroll, whoever asks for it: for some frames an iPhone gives every
 * place as it was, and would be scrolled twice. And while a keyboard comes up, grows or turns with the phone, no
 * place can be gone by: it looks once that's over.
 */
const betweenBars = ViewPlugin.define(
  (view) => {
    const v = globalThis.visualViewport;
    let [height, scrolled, coming] = [0, -100, false];
    let soon: ReturnType<typeof setTimeout> | undefined;
    const keep = (first: boolean, looks = 4) => {
      if (coming) return;
      clearTimeout(soon);
      const wait = scrolled + 100 - performance.now();
      if (wait > 0) return void (soon = setTimeout(() => keep(first, looks), wait));
      view.requestMeasure({
        key: "between bars",
        read: () => {
          const { head, assoc } = view.state.selection.main;
          const line = view.coordsAtPos(head, assoc || 1);
          if (!line) return 0;
          const { top, bottom } = betweenTheBars(view);
          return line.top < top || first ? line.top - top : Math.max(0, line.bottom - bottom);
        },
        write: (off) => {
          if (Math.abs(off) < 1) return;
          window.scrollBy(0, off);
          scrolled = performance.now();
          if (looks > 1) keep(first, looks - 1);
        },
      });
    };
    const look = () => {
      const now = keyboardUp() ? Math.round(v!.height * v!.scale) : 0;
      if (now && now !== height && matches(SMALL_TOUCH)) {
        clearTimeout(soon);
        coming = true;
        soon = setTimeout(() => {
          coming = false;
          if (view.hasFocus) keep(false);
        }, 400);
      }
      height = now;
    };
    v?.addEventListener("resize", look);
    return {
      keep,
      destroy() {
        clearTimeout(soon);
        v?.removeEventListener("resize", look);
      },
    };
  },
  {
    provide: (plugin) =>
      EditorView.scrollHandler.of((view, _, { y }) => {
        if (!matches(SMALL_TOUCH)) return false;
        view.plugin(plugin)?.keep(y === "start");
        return true;
      }),
  },
);

/**
 * A tap that starts the typing puts the caret where the finger was. iPhone does so in two steps, at the start of
 * the text and then there, and has left out the second (2 of 10 taps, on a busy Simulator): what's typed would
 * go to the top of the page.
 */
const caretAtTap = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (view.hasFocus || !matches(TOUCH)) return false;
    const [doc, was] = [view.state.doc, view.state.selection];
    const at = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
    setTimeout(() => {
      const now = view.state.selection;
      const left = now.eq(was) || (now.main.empty && now.main.head === 0);
      if (left && view.hasFocus && view.state.doc === doc) view.dispatch({ selection: { anchor: at } });
    }, 350);
    return false;
  },
});

const highlight = HighlightStyle.define([
  { tag: t.heading, fontWeight: "650" },
  { tag: t.strong, fontWeight: "650" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--dw-accent)" },
  { tag: t.monospace, backgroundColor: "var(--dw-code)", borderRadius: "3px" },
  { tag: t.quote, color: "var(--dw-muted)" },
  // The marks themselves: #, *, `, >, list bullets, link brackets.
  { tag: [t.processingInstruction, t.meta, t.contentSeparator], color: "var(--dw-muted)" },
]);

/**
 * A toolbar format (./format.ts) as a command, on the selection (this editor allows one: CodeMirror's
 * default), computed on the text as it was. Refused while the text is held still.
 */
export function formatCommand(op: FormatOp): Command {
  return (view) => {
    if (view.state.readOnly) return false;
    const doc = view.state.doc.toString();
    view.dispatch(
      view.state.changeByRange((range) => {
        const r = applyFormat(op, doc, { from: range.from, to: range.to });
        return { changes: r.change, range: EditorSelection.range(r.selection.from, r.selection.to) };
      }),
      { scrollIntoView: true, userEvent: "input.format" },
    );
    return true;
  };
}

/**
 * The format shortcuts. High precedence: `defaultKeymap` binds Mod-i to selectParentSyntax, and it
 * comes first. Mod-k is the app's quick open everywhere else: here it's a link, and it stops there
 * (the editor is in a shadow root, where the quick open's own check can't see it).
 */
const formatKeys = Prec.high(
  keymap.of([
    { key: editorKey("bold"), run: formatCommand("bold") },
    { key: editorKey("italic"), run: formatCommand("italic") },
    { key: editorKey("code"), run: formatCommand("code") },
    { key: editorKey("link"), run: formatCommand("link"), stopPropagation: true },
  ]),
);

/** Code, where `[[` is code too: inline code, a fenced block or an indented one. */
const CODE_NODES = new Set(["InlineCode", "FencedCode", "CodeBlock", "CodeText"]);

/**
 * `[[` and what follows it on the line, matched against the pages' titles. A choice replaces it
 * with a relative link to the page's file, titled with the title. Each option is a label and a
 * detail, which CodeMirror shows as text: a title is page text.
 */
function pageLinkSource(opts: PageLinkOptions) {
  let pages: Promise<readonly LinkTarget[]> | null = null;
  // A refusal is kept a few seconds, so each keystroke after `[[` doesn't ask again.
  let refusedAt = 0;
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const typed = ctx.matchBefore(/\[\[[^\]\n]*$/);
    if (!typed) return null;
    for (let n: { name: string; parent: unknown } | null = syntaxTree(ctx.state).resolveInner(typed.from, 1); n; n = n.parent as typeof n)
      if (CODE_NODES.has(n.name)) return null;
    if (!pages && Date.now() - refusedAt < 5000) return null;
    pages ??= opts.load().catch((err: unknown) => {
      pages = null;
      refusedAt = Date.now();
      throw err;
    });
    let list: readonly LinkTarget[];
    try {
      list = await pages;
    } catch {
      return null;
    }
    const from = opts.from();
    const options: Completion[] = [];
    for (const page of list) {
      const destination = relativeLink(from, page.path);
      if (!destination) continue;
      options.push({
        label: page.title || page.path,
        detail: page.path,
        apply: (view, _completion, start, end) => {
          const insert = linkMarkdown(page.title, destination, page.path);
          view.dispatch({ changes: { from: start - 2, to: end, insert }, selection: { anchor: start - 2 + insert.length }, userEvent: "input.complete" });
        },
      });
    }
    return { from: typed.from + 2, options, validFor: /^[^\]\n]*$/ };
  };
}

/**
 * Files pasted or dropped: handed to `onFiles`, the default (a browser inserting a file's name or
 * opening it) prevented. Text pasted or dropped is left to the editor.
 */
function filesHandler(onFiles: (files: File[]) => void) {
  const take = (e: Event, data: DataTransfer | null, view: EditorView) => {
    const files = data ? [...data.files] : [];
    if (!files.length || view.state.readOnly) return false;
    e.preventDefault();
    onFiles(files);
    return true;
  };
  return EditorView.domEventHandlers({
    paste: (e, view) => take(e, e.clipboardData, view),
    drop: (e, view) => {
      // Dropped where it lands: the cursor moves there first, so the link goes there.
      const at = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (at !== null && e.dataTransfer?.files.length) view.dispatch({ selection: { anchor: at } });
      return take(e, e.dataTransfer, view);
    },
  });
}

/**
 * Text pasted that's more than text: cells copied from a spreadsheet, as a table (cells.ts), or a page's or a
 * document's headings, links and lists, as Markdown (html/paste.ts). It goes in as text first, as any paste does, then
 * what it's made into takes its place in a step of its own: undo gives the text back. Copied text may come with a
 * picture of itself, so this is before `filesHandler` sees that; any other is left to the editor.
 */
const richHandler = EditorView.domEventHandlers({
  paste: (e, view) => {
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (!text || view.state.readOnly) return false;
    // Cells are read from the plain text alone, so a table copied from a page, without its links, is one too.
    const cells = text.includes("\t") ? cellsIn(text) : null;
    const html = cells ? "" : e.clipboardData!.getData("text/html");
    const markdown = html ? pastedMarkdown(html, text) : null;
    // Text with tabs and a picture is still a spreadsheet's, and so are words with one: the picture is of them. (One copied by itself may come with its name, or its address.)
    const files = [...e.clipboardData!.files];
    if (!cells && markdown === null && !(files.length && (text.includes("\t") || (hasWords(html) && !files.some((file) => file.name === text.trim()))))) return false;
    e.preventDefault();
    const { from } = view.state.selection.main;
    view.dispatch(view.state.replaceSelection(text), { userEvent: "input.paste", scrollIntoView: true });
    const [doc, to] = [view.state.doc.toString(), view.state.selection.main.head];
    const made = cells ? pastedTable(doc, from, to, cells) : markdown === null ? null : placed(doc, from, to, markdown);
    // Where that's what the text is already, undo has nothing to give back.
    if (made?.text === doc) view.dispatch({ selection: { anchor: made.selection.from }, scrollIntoView: true });
    else if (made)
      view.dispatch({
        changes: made.change,
        selection: { anchor: made.selection.from },
        scrollIntoView: true,
        userEvent: cells ? "input.table" : "input.markdown",
        annotations: isolateHistory.of("full"),
        effects: EditorView.announce.of(`Pasted ${cells ? "as a table" : "with its formatting"}; undo for the plain text`),
      });
    return true;
  },
});

/**
 * What the text was made from, as the host numbers it: the edit screen's page, which someone else may change and
 * whose new version is then joined in. The history keeps it with the text, so undo past that gives back both: a
 * text left standing on a version it wasn't made from would, saved, put back what they changed.
 */
const setBasis = StateEffect.define<number>();
const basis = StateField.define<number>({ create: () => 0, update: (now, tr) => tr.effects.reduce((n, e) => (e.is(setBasis) ? e.value : n), now) });
const basisInHistory = invertedEffects.of((tr) => (tr.effects.some((e) => e.is(setBasis)) ? [setBasis.of(tr.startState.field(basis))] : []));

/** Mounts an editor holding `doc` in `host`'s (new or existing) open shadow root. */
export function mountEditor(host: HTMLElement, opts: EditorOptions): MountedEditor {
  const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  const editing = new Compartment();
  const inserting = insertMenu();
  const editable = (yes: boolean) => [EditorView.editable.of(yes), EditorState.readOnly.of(!yes)];
  const view = new EditorView({
    root,
    parent: root,
    state: EditorState.create({
      doc: opts.doc,
      extensions: [
        history(),
        basis.init(() => opts.basis ?? 0),
        basisInHistory,
        drawSelection(),
        // Enter continues a list or quote; Backspace at its start removes the marker.
        keymap.of([{ key: "Enter", run: insertNewlineContinueMarkup }, { key: "Backspace", run: deleteMarkupBackward }, ...defaultKeymap, ...historyKeymap, indentWithTab]),
        formatKeys,
        tableTools(),
        findTools(opts.held),
        autocompletion({ override: [inserting.source, ...(opts.pageLinks ? [pageLinkSource(opts.pageLinks)] : [])], icons: false }),
        new LanguageSupport(markdownLanguage),
        syntaxHighlighting(highlight),
        EditorView.lineWrapping,
        betweenBars,
        ...(matches(SMALL_TOUCH) ? [listsBetweenBars] : []),
        caretAtTap,
        // Spellcheck stays off (CodeMirror's default): some browsers send a field's text to a
        // cloud service to check it, and this can be a team-only page.
        EditorView.contentAttributes.of({ "aria-label": opts.label }),
        richHandler,
        ...(opts.onFiles ? [filesHandler(opts.onFiles)] : []),
        EditorView.updateListener.of((u) => {
          const from = u.state.field(basis);
          if (from !== u.startState.field(basis)) opts.onBasis?.(from);
          if (u.docChanged) opts.onChange(u.state.doc.toString());
        }),
        theme,
        editing.of(editable(true)),
      ],
    }),
  });
  const lineTop = (line: number) => {
    const doc = view.state.doc;
    return view.lineBlockAt(doc.line(Math.min(Math.max(1, line), doc.lines)).from).top + view.documentPadding.top;
  };
  if (opts.initialLine !== undefined && opts.initialLine >= 1 && opts.initialLine <= view.state.doc.lines) {
    const at = view.state.doc.line(opts.initialLine).from;
    view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "start" }) });
  }
  return {
    view,
    scroller: view.scrollDOM,
    lineTop,
    setReadOnly: (readOnly) => view.dispatch({ effects: editing.reconfigure(editable(!readOnly)) }),
    // Focus first: a browser reports the selection that focusing sets, which must not land mid-update.
    format: (op) => {
      view.focus();
      formatCommand(op)(view);
    },
    insertText: (text) => {
      if (view.state.readOnly) return;
      view.focus();
      view.dispatch(view.state.replaceSelection(text), { userEvent: "input", scrollIntoView: true });
    },
    // Its own step in the history, so undo takes back the replacement alone.
    // Only the stretch that differs, so a cursor before it, and what's on screen there, stay where they are.
    setDoc: (text, from) => {
      const was = view.state.doc.toString();
      const { head, tail, text: insert } = apart(text, was);
      view.dispatch({
        changes: { from: head, to: was.length - tail, insert },
        ...(from === undefined ? {} : { effects: setBasis.of(from) }),
        annotations: isolateHistory.of("full"),
      });
    },
    // `[[` before a selected word, which then narrows the suggestions; after a selection that
    // can't (it spans lines, or holds a `]`), which is left as it was.
    startPageLink: () => {
      if (view.state.readOnly) return;
      view.focus();
      const { from, to } = view.state.selection.main;
      const selected = view.state.sliceDoc(from, to);
      const at = /[\n\]]/.test(selected) ? to : from;
      // On a phone the button shows wherever the page is scrolled to, and the list opens at the cursor.
      view.dispatch({ changes: { from: at, insert: "[[" }, selection: { anchor: to + 2 }, userEvent: "input", scrollIntoView: matches(SMALL_TOUCH) });
      startCompletion(view);
    },
    startInsert: () => inserting.open(view),
    startFind: () => void openFind(view),
    destroy: () => view.destroy(),
  };
}
