import { useEffect, useRef, useState } from "preact/hooks";
import type { EditorOptions, MountedEditor } from "../codemirror.js";

// A Markdown editor: CodeMirror (../codemirror.ts), loaded the first time one is shown. Until it
// arrives, and if it never does (an old tab after an upgrade, say), it's a plain textarea, which
// edits the same text. Its text is the person's alone: kept in memory, never in storage, and the
// textarea asks the browser not to keep it in its form history, or spellcheck it (some browsers
// send a field's text to a cloud service for that).

export type LoadEditor = () => Promise<{ mountEditor: (host: HTMLElement, opts: EditorOptions) => MountedEditor }>;

const loadCodeMirror: LoadEditor = () => import("../codemirror.js");

/** `value` is the starting text; after that the editor holds it, and reports each change. */
export function MarkdownEditor(props: { value: string; onChange: (text: string) => void; label: string; readOnly?: boolean; load?: LoadEditor }) {
  const host = useRef<HTMLDivElement>(null);
  const text = useRef(props.value);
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
        mounted.current = m.mountEditor(host.current, { doc: text.current, onChange: changed, label: props.label });
        setState("ready");
      },
      () => live && setState("failed"),
    );
    return () => {
      live = false;
      mounted.current?.destroy();
      mounted.current = null;
    };
  }, []);
  useEffect(() => mounted.current?.setReadOnly(Boolean(props.readOnly)), [props.readOnly, state]);
  return (
    <div class="dw-editor">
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
