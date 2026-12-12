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
import { defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory } from "@codemirror/commands";
import { deleteMarkupBackward, insertNewlineContinueMarkup, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, LanguageSupport, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, Prec } from "@codemirror/state";
import { type Command, drawSelection, EditorView, keymap } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { applyFormat, type FormatOp } from "./format.js";
import { type LinkTarget, linkMarkdown, relativeLink } from "./page-links.js";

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
}

export interface MountedEditor {
  view: EditorView;
  /** Holds the text still (while a PR is being opened from it), or lets it be edited again. */
  setReadOnly(readOnly: boolean): void;
  /** Applies a toolbar format to each selection, and gives the editor focus back. */
  format(op: FormatOp): void;
  /** Starts a link to a page: `[[` at the cursor, and the suggestions. */
  startPageLink(): void;
  /** Replaces the whole text, as one change that undoes. */
  setDoc(text: string): void;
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
    height: "min(70vh, 640px)",
  },
  "&.cm-focused": { outline: "2px solid var(--dw-accent)", outlineOffset: "-1px" },
  ".cm-scroller": { font: "var(--dw-mono)", overflow: "auto" },
  ".cm-content": { padding: "10px 0", caretColor: "var(--dw-fg)" },
  ".cm-line": { padding: "0 12px" },
  "&.cm-focused .cm-cursor": { borderLeftColor: "var(--dw-fg)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "color-mix(in srgb, var(--dw-accent) 28%, transparent)",
  },
  // `[[`'s suggestions, in the app's colours.
  ".cm-tooltip": { backgroundColor: "var(--dw-surface)", color: "var(--dw-fg)", border: "1px solid var(--dw-line)", borderRadius: "6px", overflow: "hidden" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "system-ui, sans-serif", fontSize: "14px", maxHeight: "16em" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "4px 10px" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "color-mix(in srgb, var(--dw-accent) 30%, var(--dw-surface))", color: "var(--dw-fg)" },
  ".cm-completionDetail": { marginLeft: "1em", color: "var(--dw-muted)", fontStyle: "normal", fontSize: "12px" },
  ".cm-completionMatchedText": { textDecoration: "none", fontWeight: "650" },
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
    { key: "Mod-b", run: formatCommand("bold") },
    { key: "Mod-i", run: formatCommand("italic") },
    { key: "Mod-e", run: formatCommand("code") },
    { key: "Mod-k", run: formatCommand("link"), stopPropagation: true },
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

/** Mounts an editor holding `doc` in `host`'s (new or existing) open shadow root. */
export function mountEditor(host: HTMLElement, opts: EditorOptions): MountedEditor {
  const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  const editing = new Compartment();
  const editable = (yes: boolean) => [EditorView.editable.of(yes), EditorState.readOnly.of(!yes)];
  const view = new EditorView({
    root,
    parent: root,
    state: EditorState.create({
      doc: opts.doc,
      extensions: [
        history(),
        drawSelection(),
        // Enter continues a list or quote; Backspace at its start removes the marker.
        keymap.of([{ key: "Enter", run: insertNewlineContinueMarkup }, { key: "Backspace", run: deleteMarkupBackward }, ...defaultKeymap, ...historyKeymap, indentWithTab]),
        formatKeys,
        ...(opts.pageLinks ? [autocompletion({ override: [pageLinkSource(opts.pageLinks)], icons: false })] : []),
        new LanguageSupport(markdownLanguage),
        syntaxHighlighting(highlight),
        EditorView.lineWrapping,
        // Spellcheck stays off (CodeMirror's default): some browsers send a field's text to a
        // cloud service to check it, and this can be a team-only page.
        EditorView.contentAttributes.of({ "aria-label": opts.label }),
        ...(opts.onFiles ? [filesHandler(opts.onFiles)] : []),
        EditorView.updateListener.of((u) => {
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
    setDoc: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, annotations: isolateHistory.of("full") }),
    // `[[` before a selected word, which then narrows the suggestions; after a selection that
    // can't (it spans lines, or holds a `]`), which is left as it was.
    startPageLink: () => {
      if (view.state.readOnly) return;
      view.focus();
      const { from, to } = view.state.selection.main;
      const selected = view.state.sliceDoc(from, to);
      const at = /[\n\]]/.test(selected) ? to : from;
      view.dispatch({ changes: { from: at, insert: "[[" }, selection: { anchor: to + 2 }, userEvent: "input" });
      startCompletion(view);
    },
    destroy: () => view.destroy(),
  };
}
