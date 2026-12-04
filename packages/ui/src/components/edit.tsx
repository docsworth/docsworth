import type { TargetedEvent } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { DocsworthError } from "../client.js";
import { bodyChanged, EditRefused, matchedTwice, type Proposal, proposePage } from "../edits.js";
import { firstHeadingText } from "../headings.js";
import type { Capabilities, ReadResponse, UiReadResponse, WriteResult } from "../types.js";
import { ErrorNotice, type Navigate } from "./basics.js";
import { type Details, DetailsForm, detailProblems, detailsOf, fieldChanges } from "./details.js";
import { type LoadEditor, MarkdownEditor } from "./editor.js";
import { writeBlocked } from "./forms.js";
import { Prose } from "./pages.js";

// The edit screen: a page's details (./details.tsx) and its Markdown in the editor, beside the
// preview the page view would show (the same safe renderer), a reason, and a PR for the owning
// team. What changed goes in one propose_edit call: the text's change as `edits` (../edits.ts),
// the fields as `frontmatter`.

export const CONFLICT_HINT =
  "Part of what you changed doesn't match the page on GitHub: it changed there since this copy was loaded, the server's checkout is behind, or it's next to a link to a page you can't see. Pull the knowledge repository, reload this page and make the change again; if it still fails, change less around that spot.";
export const ALREADY_HINT =
  "Nothing would change: the page on GitHub is already like that. Pull the knowledge repository and reload this page to see it as it is there.";
export const FIELDS_HINT =
  "This page's frontmatter on GitHub is written in a way this form can't change field by field. Ask its owners, or change the file on GitHub.";
export const TWICE_HINT =
  "Part of what you changed now appears more than once on the page on GitHub, so the change can't be placed exactly: the page changed there since this copy was loaded. Pull the knowledge repository, reload this page and make the change again.";

function hintFor(error: unknown): string | null {
  if (matchedTwice(error)) return TWICE_HINT;
  if (error instanceof DocsworthError && error.code === "invalid" && error.message === "the change is empty") return ALREADY_HINT;
  if (error instanceof DocsworthError && error.code === "invalid" && /^this page's frontmatter on the default branch can't be changed field by field/.test(error.message)) return FIELDS_HINT;
  if (error instanceof DocsworthError && error.code === "invalid" && /not found in the current page/.test(error.message)) return CONFLICT_HINT;
  return null;
}

export function EditPage(props: {
  page: ReadResponse & { links: Record<string, string> } & Partial<Pick<UiReadResponse, "description" | "description_redacted" | "title_redacted">>;
  caps: Capabilities | null;
  navigate: Navigate;
  /** Fields already changed when the screen opens (Retire this page sets the status). */
  preset?: Partial<Details>;
  /** One propose_edit call with this change and reason. */
  onSubmit: (proposal: Proposal, reason: string) => Promise<WriteResult>;
  /** The PR opened; the screen has reported itself clean first. */
  onDone: (result: WriteResult) => void;
  onCancel: () => void;
  /** Whether there are changes that leaving would lose. */
  onDirty?: (dirty: boolean) => void;
  /** Whether a PR is being opened: leaving then doesn't stop it. */
  onSaving?: (saving: boolean) => void;
  /** For tests: how the editor loads. */
  load?: LoadEditor;
}) {
  const { page } = props;
  // What the edits are worked out from: the text as it was opened, whatever re-renders after.
  const [base] = useState(page.content);
  const [text, setText] = useState(base);
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const blocked = writeBlocked(props.caps, "propose_edit");
  // The fields as opened, and as they are now.
  const [loaded] = useState(() => detailsOf(page));
  const [details, setDetails] = useState(() => ({ ...loaded, ...props.preset }));
  const locked = Boolean(page.description_redacted);
  const titleLocked = Boolean(page.title_redacted);
  const frontmatter = fieldChanges(loaded, details, { descriptionLocked: locked, titleLocked });
  const problems = detailProblems(frontmatter);
  // Changed as the edits see it (blank lines alone add nothing to a page with no text), or a field.
  const textChanged = bodyChanged(base, text);
  const dirty = textChanged || Object.keys(frontmatter).length > 0;
  const told = useRef(false);
  const tell = (d: boolean) => {
    if (told.current === d) return;
    told.current = d;
    props.onDirty?.(d);
  };
  useEffect(() => tell(dirty), [dirty]);
  // A PR still being opened when the person leaves still opens. Nothing here acts on it then:
  // not onDone, which would bring them back to this page.
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  const pageIds = useMemo(() => new Map(Object.entries(page.links)), [page.links]);
  const ready = !blocked && !busy && dirty && !problems.length && Boolean(why.trim());

  const submit = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    props.onSaving?.(true);
    try {
      const result = await proposePage(base, text, frontmatter, (proposal) => props.onSubmit(proposal, why.trim()));
      if (!live.current) return;
      tell(false);
      props.onDone(result);
    } catch (err) {
      if (live.current) setError(err);
    } finally {
      if (live.current) {
        setBusy(false);
        props.onSaving?.(false);
      }
    }
  };

  const hint = hintFor(error);
  return (
    <article class="dw-edit-page">
      <h1>Edit “{page.title}”</h1>
      <p class="dw-sub">
        Your change opens a pull request for {page.owner_team} to review; nothing changes until they merge it. Its owner, audience and last-verified date
        aren't changed here.
      </p>
      {blocked && <div class="dw-note">Saving is off here: {blocked}.</div>}
      <DetailsForm page={page} loaded={loaded} value={details} onChange={setDetails} descriptionLocked={locked} titleLocked={titleLocked} heading={firstHeadingText(text)} readOnly={busy} />
      {base.trim() === "" && (
        <div class="dw-note">
          This page has no text yet. What you write is added after its frontmatter, after a blank line, without the whitespace at its start and end (so a first
          line that's indented, as a code block is, loses its indent).
        </div>
      )}
      <div class="dw-edit">
        <section aria-label="Markdown">
          {/* Held still while a PR is being opened from it: a change typed then would be in neither. */}
          <MarkdownEditor value={base} onChange={setText} label={`Markdown of ${page.title}`} readOnly={busy} load={props.load} />
        </section>
        <section aria-label="Preview" class="dw-edit-preview">
          <Prose markdown={text} pagePath={page.path} pageIds={pageIds} navigate={props.navigate} />
        </section>
      </div>
      <form class="dw-form" onSubmit={submit}>
        <label>
          <span>
            What changed and why<span class="dw-muted"> · goes in the PR</span>
          </span>
          <input name="reason" autocomplete="off" value={why} onInput={(e) => setWhy(e.currentTarget.value)} />
        </label>
        {error instanceof EditRefused ? (
          <div class="dw-note" role="alert">
            {error.message}
          </div>
        ) : error ? (
          <ErrorNotice error={error} />
        ) : null}
        {hint && <div class="dw-note">{hint}</div>}
        <div class="dw-actions">
          <button type="submit" disabled={!ready}>
            {busy ? "Opening the PR…" : "Open a PR"}
          </button>
          <button type="button" class="secondary" onClick={props.onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </article>
  );
}
