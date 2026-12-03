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
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { deleteMarkupBackward, insertNewlineContinueMarkup, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, LanguageSupport, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import { drawSelection, EditorView, keymap } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

export interface EditorOptions {
  doc: string;
  onChange: (text: string) => void;
  /** The editable area's accessible name. */
  label: string;
}

export interface MountedEditor {
  view: EditorView;
  /** Holds the text still (while a PR is being opened from it), or lets it be edited again. */
  setReadOnly(readOnly: boolean): void;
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
        new LanguageSupport(markdownLanguage),
        syntaxHighlighting(highlight),
        EditorView.lineWrapping,
        // Spellcheck stays off (CodeMirror's default): some browsers send a field's text to a
        // cloud service to check it, and this can be a team-only page.
        EditorView.contentAttributes.of({ "aria-label": opts.label }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) opts.onChange(u.state.doc.toString());
        }),
        theme,
        editing.of(editable(true)),
      ],
    }),
  });
  return {
    view,
    setReadOnly: (readOnly) => view.dispatch({ effects: editing.reconfigure(editable(!readOnly)) }),
    destroy: () => view.destroy(),
  };
}
