import type { Ref } from "preact";
import { useState } from "preact/hooks";
import { type FilesChange, type Own, pathShown, type ReadAs, readFile, sameSource, type SourceFile, withFile } from "../source-files.js";

// "Files it describes": the scripts, configs and folders a page is about, in New page and in an edit's
// Details. Docsworth looks each one's commit up as it's saved, so nobody is asked for one.

/** What a form says while something typed here wasn't added: it wouldn't be sent. */
export const ADD_IT = "Add the file you typed, or clear that field.";

export function SourceFiles(props: {
  /** Those the page names already, as this person is told of them. */
  named?: readonly (SourceFile & { folder?: true })[];
  value: FilesChange;
  onChange: (value: FilesChange) => void;
  /** What's typed and not added yet, held by the form: it isn't sent, so the form has to say so. */
  typed: string;
  onTyped: (typed: string) => void;
  /** Said of the page's own list: that it's being looked up, or what isn't shown of it. */
  note?: string | null;
  /** The GitHub the files are on (`github_host`). */
  host?: string;
  /** This repository, whose files are named by their path alone. */
  own?: Own;
  field?: Ref<HTMLInputElement>;
}) {
  const { named = [], value, typed } = props;
  const [why, setWhy] = useState<string | null>(null);
  // How the last one was read, where it could be another: where an address's branch ends is a guess, as whose a path is.
  const [readAs, setReadAs] = useState<ReadAs | null>(null);
  /** Adds what `text` names; false, saying why, where it's no file. */
  const add = (text: string): boolean => {
    const added = take(readFile(text, props.host, props.own));
    if (added) props.onTyped("");
    return added;
  };
  const take = (read: ReturnType<typeof readFile>, change = value): boolean => {
    const next = "why" in read ? read : withFile(change, read.file, named);
    if ("why" in next) {
      setWhy(next.why);
      return false;
    }
    props.onChange(next);
    setWhy(null);
    setReadAs("file" in read && (read.branch || read.or) ? read : null);
    return true;
  };
  const off = (f: SourceFile) => value.remove.some((r) => sameSource(r, f));
  const rows = [...named.map((f) => ({ f, is: off(f) ? ("off" as const) : ("named" as const) })), ...value.add.map((f) => ({ f, is: "new" as const }))];
  const press = {
    named: ["Take off", (f: SourceFile) => ({ ...value, remove: [...value.remove, { repo: f.repo, path: f.path }] })],
    off: ["Keep", (f: SourceFile) => ({ ...value, remove: value.remove.filter((r) => !sameSource(r, f)) })],
    new: ["Take off", (f: SourceFile) => ({ ...value, add: value.add.filter((a) => !sameSource(a, f)) })],
  } as const;
  return (
    <div class="dw-field dw-source-files">
      <label for="dw-source-files">
        <span>
          Files it describes<span class="dw-muted"> · optional, a script or config: its path in this repository, its address on GitHub, or owner/name/path</span>
        </span>
      </label>
      {rows.length > 0 && (
        <ul class="dw-picked" aria-label="Files it describes">
          {rows.map(({ f, is }) => {
            const [label, after] = press[is];
            return (
              <li key={`${f.repo.toLowerCase()}/${f.path}`}>
                <span>
                  {is === "off" ? <s><code>{pathShown(f)}</code></s> : <code>{pathShown(f)}</code>} <span class="dw-muted">in {f.repo}</span>
                  {is === "new" && named.length > 0 && <span class="dw-badge warn">new</span>}
                </span>
                <button type="button" class="secondary dw-small" aria-label={`${label} ${f.path}`} onClick={() => props.onChange(after(f))}>
                  {label}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {props.note && <p class="dw-hint">{props.note}</p>}
      {readAs && value.add.some((f) => sameSource(f, readAs.file)) && (
        <p class="dw-hint dw-read-as" role="status">
          {readAs.or ? (
            <>
              Read as <code>{readAs.file.path}</code> in the repository <code>{readAs.file.repo}</code>.{" "}
              <button type="button" class="dw-linklike" onClick={() => take({ file: readAs.or! }, { ...value, add: value.add.filter((f) => !sameSource(f, readAs.file)) })}>
                It's a path in this repository
              </button>
            </>
          ) : (
            <>
              Read as <code>{readAs.file.path}</code> on the branch <code>{readAs.branch}</code>. Not that file? Take it off, and type owner/name/path.
            </>
          )}
        </p>
      )}
      <div class="dw-add-file">
        <input
          id="dw-source-files"
          ref={props.field}
          type="text"
          placeholder={`https://${props.host ?? "github.com"}/…/blob/main/deploy.sh`}
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          aria-describedby="dw-source-files-hint"
          value={typed}
          onInput={(e) => {
            props.onTyped(e.currentTarget.value);
            setWhy(null);
          }}
          onPaste={(e) => {
            // A whole address pasted in the empty field is one to add: seen in the list, not left to be forgotten.
            const text = e.clipboardData?.getData("text/plain") ?? "";
            if (!typed && !e.currentTarget.value && /^\s*https?:\/\//i.test(text) && add(text)) e.preventDefault();
          }}
          onKeyDown={(e) => {
            // An input method's Enter confirms what it's composing (Safari sends it as key code 229).
            if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
            e.preventDefault(); // it adds, and never sends the form
            if (typed.trim()) add(typed);
          }}
        />
        <button type="button" class="secondary" onClick={() => add(typed)}>
          Add
        </button>
      </div>
      <p id="dw-source-files-hint" class={`dw-hint${why ? " dw-error" : ""}`} role={why ? "alert" : undefined}>
        {why ??
          "The page then says when it changes. Naming it is no check: Verify is. Everyone who can read this page's repository sees the name."}
      </p>
    </div>
  );
}
