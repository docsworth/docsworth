import { useEffect, useRef, useState } from "preact/hooks";
import type { EditorOptions, MountedEditor, PageLinkOptions } from "../codemirror.js";
import type { FormatOp } from "../format.js";

// A Markdown editor: CodeMirror (../codemirror.ts), loaded the first time one is shown. Until it
// arrives, and if it never does (an old tab after an upgrade, say), it's a plain textarea, which
// edits the same text. The editor keeps nothing itself (the screens keep a draft in this tab's
// session storage, ../drafts.ts), and the textarea asks the browser not to keep its text in the
// form history, or spellcheck it (some browsers send a field's text to a cloud service for that).

export type LoadEditor = () => Promise<{ mountEditor: (host: HTMLElement, opts: EditorOptions) => MountedEditor }>;

const loadCodeMirror: LoadEditor = () => import("../codemirror.js");

const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const shortcut = (key: string) => (MAC ? `⌘${key}` : `Ctrl+${key}`);

/** The toolbar: what each button shows, its name, and its shortcut (codemirror.ts's keymap). */
const TOOLS: readonly { op: FormatOp; text: string; name: string; key?: string }[] = [
  { op: "bold", text: "B", name: "Bold", key: "B" },
  { op: "italic", text: "I", name: "Italic", key: "I" },
  { op: "heading", text: "H", name: "Heading" },
  { op: "list", text: "List", name: "Bulleted list" },
  { op: "checklist", text: "Tasks", name: "Checklist" },
  { op: "code", text: "Code", name: "Code", key: "E" },
  { op: "link", text: "Link", name: "Link", key: "K" },
  { op: "table", text: "Table", name: "Table" },
  { op: "admonition", text: "Note", name: "Note box (admonition)" },
];

/** What the Attach button offers to pick: the five types the server takes (it checks the bytes). */
const ATTACH_ACCEPT = "image/png,image/jpeg,image/gif,image/webp,application/pdf,.png,.jpg,.jpeg,.gif,.webp,.pdf";

function Toolbar(props: { onFormat: (op: FormatOp) => void; onPageLink?: () => void; onFiles?: (files: File[]) => void; disabled: boolean }) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <div class="dw-toolbar" role="toolbar" aria-label="Formatting">
      {TOOLS.map((t) => (
        <button
          type="button"
          key={t.op}
          class={`dw-tool dw-tool-${t.op}`}
          aria-label={t.name}
          title={t.key ? `${t.name} (${shortcut(t.key)})` : t.name}
          disabled={props.disabled}
          // Keep the editor's selection: a click would otherwise take focus first.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => props.onFormat(t.op)}
        >
          {t.text}
        </button>
      ))}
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
    </div>
  );
}

/**
 * `value` is the starting text, read once; after that the editor holds the text and reports each
 * change. A parent that feeds the reports back as `value` can be a keystroke behind, so `value`
 * never replaces the text: `replace` does (a template filled in, a draft restored), once for each
 * new `seq`, as one change that undoes.
 */
export function MarkdownEditor(props: {
  value: string;
  replace?: { text: string; seq: number };
  /** Text put at the cursor (an attachment's link), once for each new `seq`. */
  insert?: { text: string; seq: number };
  /** Files picked with Attach, pasted or dropped: read at mount for paste and drop. */
  onFiles?: (files: File[]) => void;
  onChange: (text: string) => void;
  label: string;
  readOnly?: boolean;
  /** `[[` suggests pages to link to: read at mount. */
  pageLinks?: PageLinkOptions;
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
  // Each new replacement, once.
  const [, redraw] = useState(0);
  useEffect(() => {
    const r = props.replace;
    if (!r || r.seq === replaced.current) return;
    replaced.current = r.seq;
    text.current = r.text;
    // The same text again (a type changed over the person's own body) leaves the cursor be.
    if (mounted.current) {
      if (mounted.current.view.state.doc.toString() !== r.text) mounted.current.setDoc(r.text);
    } else redraw((n) => n + 1); // the textarea shows text.current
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
  return (
    <div class="dw-editor">
      {state === "ready" && (
        <Toolbar
          disabled={Boolean(props.readOnly)}
          onFormat={(op) => mounted.current?.format(op)}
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
