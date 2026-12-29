import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { EditorOptions, MountedEditor, PageLinkOptions } from "../codemirror.js";
import type { FormatOp } from "../format.js";
import { SHORTCUTS, type ShortcutName, shortcutLabel } from "../shortcuts.js";
import { ON_ITS_SIDE, seen, SMALL_TOUCH, useKeyboard, useMedia } from "../touch.js";

// A Markdown editor: CodeMirror (../codemirror.ts), loaded the first time one is shown. Until it
// arrives, and if it never does (an old tab after an upgrade, say), it's a plain textarea, which
// edits the same text. The editor keeps nothing itself (the screens keep a draft in this tab's
// session storage, ../drafts.ts), and the textarea asks the browser not to keep its text in the
// form history, or spellcheck it (some browsers send a field's text to a cloud service for that).

export type LoadEditor = () => Promise<{ mountEditor: (host: HTMLElement, opts: EditorOptions) => MountedEditor }>;

const loadCodeMirror: LoadEditor = () => import("../codemirror.js");

/** The toolbar: what each button shows, and its name. One with a shortcut (codemirror.ts's keymap) has it by its `op`. */
const TOOLS: readonly { op: FormatOp; text: string; name: string }[] = [
  { op: "bold", text: "B", name: "Bold" },
  { op: "italic", text: "I", name: "Italic" },
  { op: "heading", text: "H", name: "Heading" },
  { op: "list", text: "List", name: "Bulleted list" },
  { op: "checklist", text: "Tasks", name: "Checklist" },
  { op: "code", text: "Code", name: "Code" },
  { op: "link", text: "Link", name: "Link" },
  { op: "table", text: "Table", name: "Table" },
  { op: "admonition", text: "Note", name: "Note box (admonition)" },
];

/** What the Attach button offers to pick: the five types the server takes (it checks the bytes). */
const ATTACH_ACCEPT = "image/png,image/jpeg,image/gif,image/webp,application/pdf,.png,.jpg,.jpeg,.gif,.webp,.pdf";

function Toolbar(props: { onFormat: (op: FormatOp) => void; onInsert: () => void; onFind: () => void; onPageLink?: () => void; onFiles?: (files: File[]) => void; disabled: boolean }) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <div class="dw-toolbar" role="toolbar" aria-label="Formatting">
      {TOOLS.map((t) => (
        <button
          type="button"
          key={t.op}
          class={`dw-tool dw-tool-${t.op}`}
          aria-label={t.name}
          title={t.op in SHORTCUTS ? `${t.name} (${shortcutLabel(t.op as ShortcutName)})` : t.name}
          disabled={props.disabled}
          // Keep the editor's selection: a click would otherwise take focus first.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => props.onFormat(t.op)}
        >
          {t.text}
        </button>
      ))}
      <button
        type="button"
        class="dw-tool dw-tool-insert"
        aria-label="Insert"
        title="Insert a table, checklist, alert, collapsible section, code block or diagram (or type / on an empty line)"
        disabled={props.disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={props.onInsert}
      >
        / Insert
      </button>
      {props.onPageLink && (
        <button
          type="button"
          class="dw-tool dw-tool-page"
          aria-label="Link to a page"
          title="Link to a page (or type [[): the pages every reader of this one can see"
          disabled={props.disabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={props.onPageLink}
        >
          [[ Page
        </button>
      )}
      {props.onFiles && (
        <>
          <button
            type="button"
            class="dw-tool dw-tool-attach"
            aria-label="Attach an image or PDF"
            title="Attach an image or PDF (or paste or drop one): PNG, JPEG, GIF, WebP or PDF, up to 5 MiB"
            disabled={props.disabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => picker.current?.click()}
          >
            Attach
          </button>
          <input
            ref={picker}
            type="file"
            accept={ATTACH_ACCEPT}
            multiple
            hidden
            onChange={(e) => {
              const files = [...(e.currentTarget.files ?? [])];
              e.currentTarget.value = "";
              if (files.length) props.onFiles!(files);
            }}
          />
        </>
      )}
      <button
        type="button"
        class="dw-tool dw-tool-find"
        aria-label="Find and replace"
        title={`Find and replace (${shortcutLabel("find")})`}
        disabled={props.disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={props.onFind}
      >
        Find
      </button>
    </div>
  );
}

/**
 * `value` is the starting text, read once; after that the editor holds the text and reports each
 * change. A parent that feeds the reports back as `value` can be a keystroke behind, so `value`
 * never replaces the text: `replace` does (a template filled in, a draft restored), once for each
 * new `seq`, as one change that undoes. One that says its `basis` is made from another of the parent's
 * texts, and undoing it tells `onBasis` the one before.
 */
export function MarkdownEditor(props: {
  value: string;
  replace?: { text: string; seq: number; basis?: number };
  onBasis?: (basis: number) => void;
  /** Text put at the cursor (an attachment's link), once for each new `seq`. */
  insert?: { text: string; seq: number };
  /** Files picked with Attach, pasted or dropped: read at mount for paste and drop. */
  onFiles?: (files: File[]) => void;
  onChange: (text: string) => void;
  label: string;
  readOnly?: boolean;
  /** `[[` suggests pages to link to: read at mount. */
  pageLinks?: PageLinkOptions;
  /** Lines with this in them can't be saved changed: read at mount. */
  held?: string;
  /** A 1-based line to open at (edit this section): read at mount. */
  initialLine?: number;
  /** Told the CodeMirror editor once it's mounted (null when it goes): for scroll sync. */
  onMounted?: (editor: MountedEditor | null) => void;
  load?: LoadEditor;
}) {
  const host = useRef<HTMLDivElement>(null);
  const text = useRef(props.value);
  const replaced = useRef(props.replace?.seq);
  const inserted = useRef(props.insert?.seq);
  const onFiles = useRef(props.onFiles);
  onFiles.current = props.onFiles;
  const pageLinks = useRef(props.pageLinks);
  pageLinks.current = props.pageLinks;
  const onChange = useRef(props.onChange);
  onChange.current = props.onChange;
  const basis = useRef(0);
  const onBasis = useRef(props.onBasis);
  onBasis.current = props.onBasis;
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const mounted = useRef<MountedEditor | null>(null);
  const changed = (next: string) => {
    text.current = next;
    onChange.current(next);
  };
  useEffect(() => {
    let live = true;
    (props.load ?? loadCodeMirror)().then(
      (m) => {
        if (!live || !host.current) return;
        const links = pageLinks.current && { load: () => pageLinks.current!.load(), from: () => pageLinks.current!.from() };
        mounted.current = m.mountEditor(host.current, {
          doc: text.current,
          onChange: changed,
          label: props.label,
          basis: basis.current,
          ...(props.held ? { held: props.held } : {}),
          onBasis: (n) => {
            basis.current = n;
            onBasis.current?.(n);
          },
          ...(links ? { pageLinks: links } : {}),
          ...(props.initialLine !== undefined ? { initialLine: props.initialLine } : {}),
          ...(props.onFiles ? { onFiles: (files: File[]) => onFiles.current?.(files) } : {}),
        });
        setState("ready");
        props.onMounted?.(mounted.current);
      },
      () => live && setState("failed"),
    );
    return () => {
      live = false;
      if (mounted.current) props.onMounted?.(null);
      mounted.current?.destroy();
      mounted.current = null;
    };
  }, []);
  useEffect(() => mounted.current?.setReadOnly(Boolean(props.readOnly)), [props.readOnly, state]);
  // Each new replacement, once: with the render that brings it, so the text and what's around it are never of two pages.
  const [, redraw] = useState(0);
  useLayoutEffect(() => {
    const r = props.replace;
    if (!r || r.seq === replaced.current) return;
    replaced.current = r.seq;
    text.current = r.text;
    // The same text again (a type changed over the person's own body) leaves the cursor be.
    if (mounted.current) {
      if (r.basis !== undefined || mounted.current.view.state.doc.toString() !== r.text) mounted.current.setDoc(r.text, r.basis);
    } else {
      basis.current = r.basis ?? basis.current;
      redraw((n) => n + 1); // the textarea shows text.current
    }
  }, [props.replace?.seq]);
  // Each new insertion, once: at the cursor, or at the end of the plain text box.
  useEffect(() => {
    const r = props.insert;
    if (!r || r.seq === inserted.current) return;
    inserted.current = r.seq;
    if (mounted.current) mounted.current.insertText(r.text);
    else {
      changed(text.current + (text.current && !text.current.endsWith("\n") ? "\n\n" : "") + r.text);
      redraw((n) => n + 1);
    }
  }, [props.insert?.seq]);
  // A phone's keyboard leaves half a screen: the title and the rest above the toolbar scroll out of it, for
  // the text to have it all (theme.css, by the class).
  const whole = useRef<HTMLDivElement>(null);
  const keyboard = useKeyboard(whole);
  const small = useMedia(SMALL_TOUCH);
  const onItsSide = useMedia(ON_ITS_SIDE);
  useEffect(() => {
    const text = host.current;
    if (!small || !keyboard || onItsSide || !text) return;
    const clear = () => {
      if (document.activeElement !== text) return;
      const above = whole.current!.querySelector(".dw-toolbar")!.getBoundingClientRect().top - seen().top;
      if (above > 0) window.scrollBy(0, above);
    };
    clear();
    // Or the text comes to be what's typed in with the keyboard up already, from the title, say: once the tap
    // has put the caret where it was, which a scroll meanwhile would spoil.
    let soon: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      clearTimeout(soon);
      soon = setTimeout(clear, 380);
    };
    text.addEventListener("focusin", later);
    return () => {
      clearTimeout(soon);
      text.removeEventListener("focusin", later);
    };
  }, [small, keyboard, onItsSide]);
  return (
    <div ref={whole} class={`dw-editor${small && keyboard ? " dw-keyboard" : ""}`}>
      {state === "ready" && (
        <Toolbar
          disabled={Boolean(props.readOnly)}
          onFormat={(op) => mounted.current?.format(op)}
          onInsert={() => mounted.current?.startInsert()}
          onFind={() => mounted.current?.startFind()}
          onPageLink={props.pageLinks ? () => mounted.current?.startPageLink() : undefined}
          onFiles={props.onFiles}
        />
      )}
      {state === "failed" && <div class="dw-note">The editor didn't load, so this is a plain text box. Editing still works.</div>}
      {state !== "ready" && (
        <textarea
          autocomplete="off"
          // As an attribute: Preact would set the property where there is one, and a string there is truthy.
          ref={(el) => el?.setAttribute("spellcheck", "false")}
          readOnly={props.readOnly}
          aria-label={props.label}
          value={text.current}
          onInput={(e) => changed(e.currentTarget.value)}
        />
      )}
      <div ref={host} class="dw-editor-host" hidden={state !== "ready"} />
    </div>
  );
}
