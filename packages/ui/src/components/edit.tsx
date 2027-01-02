import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { AttachmentResponse } from "../attachments.js";
import { fromRoot, inFull } from "../../../../src/core/from-root.js";
import { DocsworthError } from "../client.js";
import { type Apart, apart, together } from "../apart.js";
import { draftKey, type DraftStore, DraftKeeper, fingerprint, type Kept, keptAt, SESSION_ENDED_HINT } from "../drafts.js";
import { changedFields, fieldProblem, fieldsOf, formText, isFieldKey, keyOf, nameOf } from "../fields.js";
import { bodyChanged, EditRefused, lf, movedOn, type Proposal, proposePage, RESTRICTED_PLACEHOLDER } from "../edits.js";
import { firstHeadingText } from "../headings.js";
import type { Drawer } from "../diagrams.js";
import { resolveRelative } from "../markdown.js";
import type { MountedEditor } from "../codemirror.js";
import { type Field, fieldsIn, type Form, isClash, isField, joined, joinFields, joinText, type Part } from "../join.js";
import type { LinkTarget } from "../page-links.js";
import { syncScroll } from "../scroll-sync.js";
import { sectionLines } from "../sections.js";
import { shortcutAria, shortcutLabel } from "../shortcuts.js";
import { SMALL_TOUCH, useMedia } from "../touch.js";
import { prepareUpload, toBase64, type Upload, uploadMarkdown } from "../uploads.js";
import type { Capabilities, FieldChanges, PageSources, ReadResponse, UiReadResponse, WriteResult } from "../types.js";
import type { Navigate } from "./basics.js";
import { type Chosen, ClashDialog, fieldName, sideOf, WhatChanged } from "./clash.js";
import { CannotSave, CopyText, WriteError } from "./start-again.js";
import { changesFiles, type FilesChange, filesIn, NO_FILES, ownOf } from "../source-files.js";
import { type Details, DetailsForm, detailProblems, detailsOf, fieldChanges, wordsFor } from "./details.js";
import { ADD_IT } from "./source-files.js";
import { type LoadEditor, MarkdownEditor } from "./editor.js";
import { NO_REASON, writeBlocked } from "./forms.js";
import { LinkCheck, type LinkCheckAnswer } from "./link-check.js";
import { Preview } from "./preview.js";
import { SaveLine } from "./save-line.js";
import { NAME_THE_FILE } from "./truth.js";

// The edit screen: a page's details (./details.tsx) and its Markdown in the editor, beside the
// preview the page view would show (the same safe renderer), a reason, and a PR for the owning
// team. What changed goes in one propose_edit call: the text's change as `edits` (../edits.ts),
// the fields as `frontmatter`. All but the reason and Save is in an area that scrolls, with them
// under it (theme.css), so they're always in reach and never over the text.

// Someone else may change the page meanwhile. A save that no longer fits it is refused; then the page is asked
// for as it is now, and what changed there is joined with what's here (../join.ts), or both are shown for the
// person to choose. Nothing is sent again by itself. None of what's said of it is the server's own words.

export const FIELDS_HINT =
  "This page's details are written in a way this form can't change one by one. Ask its owners, or change the file itself.";
/** The page now reads as it did when it was opened, and still the change doesn't fit it. */
export const UNPLACED = "What you changed can't be placed on the page. It may be next to a link to a page you can't see: change less around that spot, then save again.";
export const BEHIND =
  "This page has changed on GitHub, and this server's copy of the repository hasn't, so what changed can't be shown here yet. Your text is kept. Whoever runs the server updates its copy with git pull; then save again. If it's up to date already, what you changed may be next to a link to a page you can't see: change less around that spot.";
export const GONE = "This page isn't here any more, or you can't see it now, so nothing can be saved to it. Your text is still here: copy it if you want to keep it.";
export const NO_ANSWER = "This page has changed since you opened it, and it couldn't be loaded as it is now. Your text is kept: save again in a moment.";
export const NOT_CHOSEN = "Nothing is changed or saved. The page still has someone else's change where yours is: save again to choose what to have there.";
const prGone = (n: number) => `Your PR #${n} can't take this change any more: it was merged or closed, or it changes something else now. Your text is kept: use “Open a new PR instead” at the top, then restore it there.`;

/** A page being edited: `ui_page`'s, or its version in the caller's own open PR. */
export type EditedPage = ReadResponse & { links: Record<string, string> } & Partial<Pick<UiReadResponse, "description" | "description_redacted" | "title_redacted" | "source_of_truth" | "truth_redacted" | "verified" | "blocked_by" | "source_count" | "collection" | "fields" | "invalid_fields" | "redacted_fields">>;

/** How long after each other a folder's page is asked for, while it reads as it did: its watcher sees a change on disk a moment later, or its sweep does within 5 s. */
const LOOKS = [0, 300, 700, 1500, 3500];

/** A refusal after which this text can't be saved from here at all, so it comes with a way to copy it. */
class Stranded extends EditRefused {}

/** What someone typed, to copy where it can't be saved or put back: the fields a line each, and the text. */
function typedText(fields: FieldChanges & { path?: string }, dropped: readonly [Field, string][], text: string | null, why = ""): string {
  const { fields: its = {}, ...own } = fields;
  const typed: Partial<Record<Field, string | null>> = { ...(own as Partial<Record<Field, string | null>>), ...Object.fromEntries(Object.entries(its).map(([name, v]) => [keyOf(name), formText(v)])) };
  const lines = [...fieldsIn(typed as Partial<Form>).flatMap((f): [Field, string][] => (typed[f] === undefined ? [] : [[f, typed[f] ?? ""]])), ...dropped].map(([f, value]) => `${fieldName(f)}: ${wordsFor(f, value)}`);
  for (const [what, files] of [["Files it describes", fields.sources?.add], ["Files it no longer describes", fields.sources?.remove]] as const) if (files?.length) lines.push(`${what}: ${files.map((f) => `${f.repo}/${f.path}`).join(", ")}`);
  if (why.trim()) lines.push(`What changed and why: ${why.trim()}`);
  return [lines.join("\n"), text].filter(Boolean).join("\n\n");
}

/** What a change is worked out from: the page as it was opened, or as it was when what changed there since was last joined in. */
interface Basis {
  page: EditedPage;
  loaded: Form;
  /** What this person typed in fields that can't be changed on it: theirs, and nowhere else. */
  dropped?: [Field, string][];
  /** The basis this one took the place of, with the form as it was then and as that left it: undo goes back to it. */
  before?: { basis: number; found: Form; left: Form };
}
/** Whether two of a page's versions differ in anything this screen shows or sends. */
const differs = (a: Basis, b: Basis) =>
  a.page.content !== b.page.content || fieldsIn(a.loaded, b.loaded).some((f) => a.loaded[f] !== b.loaded[f]) || (["path", "owner_team", "acl", "last_verified"] as const).some((k) => a.page[k] !== b.page[k]);

/** The fields of a page that name one this person can't see, so they can't change them (details.tsx). */
const lockedOn = (page: EditedPage): Field[] => [...(page.title_redacted ? (["title"] as const) : []), ...(page.description_redacted ? (["description"] as const) : []), ...(page.truth_redacted ? (["source_of_truth"] as const) : []), ...(page.redacted_fields ?? []).map(keyOf)];

/** What this person has and the page now has, side by side: joined where they can be, and what to choose where not. */
interface Meeting {
  now: Basis;
  parts: Part[];
  form: Form;
  mine: Form;
  clashes: Field[];
  lost: Field[];
}

/**
 * What an edit's draft holds: which text it was made from (a fingerprint, not the text: the page
 * may be a megabyte, and none of it is the person's), its audience, and the person's changes.
 */
interface EditDraft {
  base: string;
  acl: string;
  /** The MCP session it was kept in: another holds none of that one's taint. */
  session: string | null;
  text: string;
  fields: FieldChanges;
  reason: string;
  /** The files attached here that the text linked: their names, not their bytes, which a draft can't hold. */
  uploads?: string[];
  /** The page's new path under the knowledge root, when the change moves it. */
  path?: string;
  /** The files it's to name, or to stop naming. */
  files?: FilesChange;
  /**
   * The page it was made from, for the change to be joined with the page by where that has changed since: its fields,
   * those that couldn't be changed on it, and its text as the difference from this one (line endings aside; `base` proves it).
   */
  was?: { form: Form; locked: Field[]; /** Absent where storage had no room. */ page?: Apart };
  /** Fields typed that can't be saved now (`Basis`). */
  dropped?: [Field, string][];
}

/** What was kept, with the fields a version of the app before this one didn't have: not stated. */
const upToDate = (d: Kept<object> | null): Kept<object> | null => {
  const form = (d as { was?: { form?: Record<string, unknown> } } | null)?.was?.form;
  if (form && typeof form === "object") form.source_of_truth ??= "";
  return d;
};

const isEditDraft = (d: Kept<object> | null): d is Kept<EditDraft> => {
  const fields = (d as { fields?: unknown } | null)?.fields;
  // One with no session (kept before drafts named theirs) counts as another session's: discard only.
  const session = (d as { session?: unknown } | null)?.session;
  const uploads = (d as { uploads?: unknown } | null)?.uploads;
  const path = (d as { path?: unknown } | null)?.path;
  const { was, dropped } = (d ?? {}) as { was?: { form?: Record<string, unknown>; locked?: unknown; page?: Partial<Apart> }; dropped?: unknown };
  return (
    Boolean(d) &&
    ["base", "acl", "text", "reason"].every((k) => typeof (d as Record<string, unknown>)[k] === "string") &&
    typeof fields === "object" &&
    fields !== null &&
    (uploads === undefined || (Array.isArray(uploads) && uploads.every((n) => typeof n === "string"))) &&
    (path === undefined || typeof path === "string") &&
    (was === undefined ||
      (fieldsIn((was?.form ?? {}) as Partial<Form>).every((f) => typeof was?.form?.[f] === "string") &&
        Array.isArray(was.locked) &&
        (was.page === undefined || (Number.isInteger(was.page?.head) && Number.isInteger(was.page?.tail) && typeof was.page?.text === "string")))) &&
    (dropped === undefined || (Array.isArray(dropped) && dropped.every((x) => Array.isArray(x) && isField(x[0]) && typeof x[1] === "string"))) &&
    (session === undefined || session === null || typeof session === "string")
  );
};

/** The form's fields with a draft's changes on them: only the form's own, as text (the form checks them again). */
function withFields(loaded: Form, { fields, path }: Pick<EditDraft, "fields" | "path">): Form {
  const out: Form = { ...loaded, path: path ?? loaded.path };
  for (const k of ["title", "type", "status", "review_every"] as const) if (typeof fields[k] === "string") (out as unknown as Record<string, string>)[k] = fields[k]!;
  if (fields.description === null) out.description = "";
  else if (typeof fields.description === "string") out.description = fields.description;
  if (fields.source_of_truth === null) out.source_of_truth = "";
  else if (typeof fields.source_of_truth === "string") out.source_of_truth = fields.source_of_truth;
  // Only what the page still has a field for, as the form's own: the rest is `dropped` where it's joined.
  for (const [name, v] of Object.entries(fields.fields ?? {})) if (keyOf(name) in loaded) out[keyOf(name)] = formText(v);
  return out;
}

/** What propose_edit takes beyond the change: a move, attachments, and the caller's own PR to add to. */
export interface WriteExtras {
  move_to?: string;
  attachments?: { name: string; data: string }[];
  pr_number?: number;
}

/** At most this many files, and this many bytes in all, go with one change (the server's caps). */
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENTS_BYTES = 10 * 1024 * 1024;

/** An upload ready to send: its bytes as base64. Where it goes, and so what links it, is by where the page is. */
interface Pending extends Upload {
  data: string;
}
/** The destination that links `u` from the page at `path`, as the text has it; null where nothing can. */
const refOf = (u: Pick<Upload, "name" | "kind">, path: string) => {
  const md = uploadMarkdown(u, path, "");
  return md && md.slice(md.lastIndexOf("](") + 2, -1);
};
const placeOf = (u: Pick<Upload, "name">, path: string) => `${path.replace(/\.md$/, "")}.assets/${u.name}`;

const MIME: Record<Upload["kind"], string> = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf" };

/** The attachment names a text already links to under some `.assets/`: an upload takes another. */
const linkedNames = (text: string) => new Set([...text.matchAll(/\.assets\/([a-z0-9_-]+\.(?:png|jpe?g|gif|webp|pdf))/g)].map((m) => m[1]!));

/** One open Docsworth PR on a page. */
export interface PagePr {
  number: number;
  url: string | null;
  kind: "propose" | "verify" | "draft" | "move";
  author: string | null;
  opened: string;
  draft: boolean;
  /** A verify PR's: merging it now would make citable text its verifier didn't read (absent before 0.8). */
  outdated?: boolean;
  /** The caller's own, to add to: in team mode by the server's ledger, since its account opens every PR. */
  yours?: boolean;
  /** Team mode: the person a PR the server's account opened is for, by its ledger; null if it doesn't say. */
  for?: string | null;
}


/**
 * The open Docsworth PRs that change a page (ui_page_prs), or why they couldn't be checked: no
 * GitHub (local mode), or a token that can't read pull requests.
 */
export type PagePrs = { id: string; checked: true; prs: PagePr[]; /** More PRs were open than were checked. */ truncated: boolean } | { id: string; checked: false; why: string };

const KIND: Record<PagePr["kind"], string> = { propose: "a change", verify: "a verification", draft: "a new page", move: "a folder's move" };

/**
 * The open PRs on the page but the one being added to, while editing it: nothing when there's no
 * other (whatever the check said), since the screen already names that PR.
 */
function othersThan(pending: PagePrs | { error: unknown } | null, number: number): PagePrs | null {
  if (!pending || "error" in pending || !pending.checked) return null;
  const prs = pending.prs.filter((p) => p.number !== number);
  return prs.length ? { ...pending, prs } : null;
}

/**
 * The open PRs already changing this page, each linked. Nothing when there are none, or when
 * there's no GitHub to ask and the screen already says saving is off (`blocked`).
 */
function PendingPrs({ pending, blocked }: { pending: PagePrs | { error: unknown } | null; blocked: boolean }) {
  if (!pending) return null;
  if ("error" in pending) return <p class="dw-hint">Couldn't check for open pull requests on this page: {pending.error instanceof Error ? pending.error.message : String(pending.error)}</p>;
  if (!pending.checked) return blocked ? null : <p class="dw-hint">Open pull requests on this page weren't checked: {pending.why}.</p>;
  if (!pending.prs.length) return pending.truncated ? <p class="dw-hint">No open pull request found changing this page, but only the newest open pull requests were checked.</p> : null;
  return (
    <div class="dw-note dw-pending" role="status">
      {pending.prs.length === 1 ? "An open pull request already changes this page: " : `${pending.prs.length} open pull requests already change this page: `}
      {pending.prs.map((pr, i) => (
        <span key={pr.number}>
          {i > 0 && "; "}
          {pr.url ? (
            <a href={pr.url} target="_blank" rel="noopener noreferrer">
              PR #{pr.number}
            </a>
          ) : (
            `PR #${pr.number}`
          )}{" "}
          ({KIND[pr.kind]}
          {/* In team mode, the person a PR is for, rather than the server's account that opened it. */}
          {pr.for ? `, for @${pr.for}, opened` : pr.author ? `, opened by @${pr.author}` : ", opened"} on {pr.opened.slice(0, 10)}
          {pr.draft ? ", a draft" : ""})
        </span>
      ))}
      . A change here to the same lines may conflict with {pending.prs.length === 1 ? "it" : "them"}; you can look first.
      {pending.truncated && " Only the newest open pull requests were checked."}
    </div>
  );
}

/** What's said once a change on the page has been joined with what's here: all of it that a person may want to act on. */
function joinedNote(from: EditedPage, now: EditedPage, dirty: boolean, local: boolean): string {
  return [
    "This page changed while you were editing it.",
    lf(from.content) === lf(now.content) ? "Its text is as it was; its details have changed." : "What changed there is in the text here now, with what you changed.",
    ...(from.acl === now.acl ? [] : [`Its audience is ${now.acl} now; it was ${from.acl}.`]),
    ...(from.owner_team === now.owner_team ? [] : [`It belongs to ${now.owner_team} now.`]),
    ...(from.path === now.path ? [] : [`It has moved to ${now.path}: check any link you added.`]),
    dirty ? `Nothing is saved yet: read it over, then ${local ? "save" : "open the PR"}.` : "It says what you changed already, so there's nothing left to save.",
  ].join(" ");
}

export function EditPage(props: {
  page: EditedPage;
  /** The page (or the PR's version of it) as it is now, asked again: for a save that no longer fits it. */
  now?: () => Promise<EditedPage>;
  caps: Capabilities | null;
  navigate: Navigate;
  /** Fields already changed when the screen opens (Retire this page sets the status). */
  preset?: Partial<Details>;
  /** One propose_edit call with this change and reason. */
  onSubmit: (proposal: Proposal & WriteExtras, reason: string) => Promise<WriteResult>;
  /** Editing the version in the caller's own open PR (ui_pr_page): the change goes into it. */
  pr?: { number: number; url: string | null } | null;
  /** Leaves that PR's version for the page on the default branch: "open a new PR instead". */
  onNewPr?: () => void;
  /** Said at the top: why this edits what it does (the caller's PR couldn't take the change). */
  notice?: string;
  /** One of the page's attachments as it is now (ui_attachment), for the preview. */
  attachment?: (src: string) => Promise<AttachmentResponse | null>;
  /** The PR opened; the screen has reported itself clean first. */
  onDone: (result: WriteResult) => void;
  /** Leaves the screen; false when the person chose to stay (the draft is then kept). */
  onCancel: () => boolean | void;
  /** Whether there are changes that leaving would lose. */
  onDirty?: (dirty: boolean) => void;
  /** Whether a PR is being opened: leaving then doesn't stop it. */
  onSaving?: (saving: boolean) => void;
  /** The pages `[[` may link to (ui_link_targets for this page), asked when first needed. */
  linkTargets?: () => Promise<{ root: string; pages: LinkTarget[] }>;
  /** Which of these paths are no page this person can see (ui_link_check), for a page of audience `acl`. */
  checkLinks?: (paths: string[], acl: string) => Promise<LinkCheckAnswer>;
  /** Where an unsent change is kept so a reload doesn't lose it: this tab's session storage. */
  drafts?: DraftStore | null;
  /** The open PRs that already change this page (ui_page_prs), asked once. */
  pendingPrs?: () => Promise<PagePrs>;
  /** The MCP session this screen's page was read in: a draft kept in another is only offered to discard. */
  session?: string | null;
  /** A heading's id (as the page view gives it) to open the editor at: "edit this section". */
  section?: string | null;
  /** Opens at the page's path, to change it: Move. */
  move?: boolean;
  /** Opens at the files it describes, to name one. */
  naming?: boolean;
  /** Opens at where its truth lives, to say it. */
  telling?: boolean;
  /** The files the page names (`ui_sources`). With it, and on GitHub, they can be changed. */
  sources?: () => Promise<PageSources>;
  /** For tests: how long a folder's page is waited for, how the editor loads, and what draws the preview's diagrams. */
  looks?: readonly number[];
  load?: LoadEditor;
  drawer?: () => Drawer;
}) {
  // Where the page's file is, under the knowledge root ("" where that isn't known): changed, the PR moves it there.
  const root = props.caps?.knowledge_root?.replace(/\/+$/, "") ?? null;
  const basisOf = (page: EditedPage): Basis => ({ page, loaded: { ...detailsOf(page), path: root && page.path.startsWith(`${root}/`) ? inFull(root, page.path.slice(root.length + 1)) : "" } });
  // What the change is worked out from: the page as it was opened, whatever re-renders after, until what changed
  // there since is joined in. Numbered by their place here, which the editor keeps with its text (codemirror.ts).
  const bases = useRef<Basis[]>([]);
  if (!bases.current.length) bases.current.push(basisOf(props.page));
  const [basis, setBasis] = useState(0);
  const onBasis = useRef(basis);
  const { page, loaded } = bases.current[basis]!;
  const base = page.content;
  const [text, setText] = useState(base);
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const blocked = writeBlocked(props.caps, "propose_edit");
  // Local mode: a change is saved to the folder at once, with no pull request.
  const local = props.caps?.mode === "local";
  // The fields as they are now, and the page's path.
  const [form, setForm] = useState<Form>(() => ({ ...loaded, ...props.preset }) as Form);
  const [where, movePath] = [loaded.path || null, form.path];
  const moveTo = where !== null && !props.pr && movePath.trim() !== where ? movePath.trim() : null;
  const moveProblem = moveTo !== null && !/^[^/].*\.md$/.test(moveTo) ? "The new path must end with .md, under the knowledge root." : null;
  // Files attached here: sent with the PR while the text still links them.
  const [uploads, setUploads] = useState<Pending[]>([]);
  const [uploadProblem, setUploadProblem] = useState<string | null>(null);
  const [insert, setInsert] = useState<{ text: string; seq: number } | undefined>(undefined);
  const locked = Boolean(page.description_redacted);
  const titleLocked = Boolean(page.title_redacted);
  const truthLocked = Boolean(page.truth_redacted);
  const { collection, redacted_fields: fieldsLocked } = page;
  const frontmatter = fieldChanges(loaded, form, { descriptionLocked: locked, titleLocked, truthLocked, collection, fieldsLocked });
  // The files it describes: a change of its own, beside the fields. Two people naming different ones never clash.
  const [files, setFiles] = useState<FilesChange>(NO_FILES);
  const [typedFile, setTypedFile] = useState("");
  const canName = props.caps?.mode === "github" && !props.pr && props.sources !== undefined;
  const filesChanged = canName && changesFiles(files);
  // A PR's version may name other files than the page's count says: the server knows.
  const follows = form.source_of_truth === "code" && ("source_of_truth" in frontmatter || filesChanged) && !props.pr;
  const nameless = follows && (page.source_count ?? 0) - (filesChanged ? files.remove.length - files.add.length : 0) < 1;
  const problems = [...detailProblems(frontmatter), ...changedFields(collection, loaded, form, fieldsLocked).flatMap((def) => fieldProblem(def, form[keyOf(def.name)]!) ?? []), ...(nameless ? [NAME_THE_FILE] : [])];
  /** The fields as they're sent, the files with them. */
  const sent: FieldChanges = filesChanged ? { ...frontmatter, sources: { ...(files.add.length ? { add: files.add } : {}), ...(files.remove.length ? { remove: files.remove } : {}) } } : frontmatter;
  // Changed as the edits see it (blank lines alone add nothing to a page with no text), or a field.
  const textChanged = bodyChanged(base, text);
  const dirty = textChanged || Object.keys(sent).length > 0 || moveTo !== null;
  const { dropped = [] } = bases.current[basis]!;
  // What leaving would lose: a change, or what was typed and can't be one.
  const unsaved = dirty || dropped.length > 0;
  const linkedAt = (u: Pending) => {
    const ref = refOf(u, page.path);
    return ref !== null && text.includes(ref);
  };
  const linked = uploads.filter(linkedAt);
  // A restored draft's uploads: their links came back, their bytes didn't. While one is still
  // linked without its file, no PR opens (it would link a file that isn't there).
  const [lost, setLost] = useState<string[]>([]);
  const lostLinked = lost.filter((n) => linkedNames(text).has(n) && !uploads.some((u) => u.name === n));
  // Kept with the draft: the uploads linked now, and any a restore lost that are still linked,
  // so a draft kept and restored again still knows which files aren't there.
  const keptNames = [...linked.map((u) => u.name), ...lostLinked];
  const kept = keptNames.length ? { uploads: keptNames } : {};
  const told = useRef(false);
  const tell = (d: boolean) => {
    if (told.current === d) return;
    told.current = d;
    props.onDirty?.(d);
  };
  // At once, not a frame later: whoever is told asks before the change is lost.
  useLayoutEffect(() => tell(unsaved), [unsaved]);
  // A PR still being opened when the person leaves still opens. Nothing here acts on it then:
  // not onDone, which would bring them back to this page.
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  // The preview routes links as the page view will: to the pages this one links to, and to any
  // page `[[` has offered, which ui_page will list once the link is in the page.
  const [targets, setTargets] = useState<readonly LinkTarget[]>([]);
  const [linksOff, setLinksOff] = useState<string | null>(null);
  const pageIds = useMemo(() => new Map([...targets.map((t) => [t.path, t.id] as const), ...Object.entries(page.links)]), [page.links, targets]);
  const pagePath = useRef(page.path);
  pagePath.current = page.path;
  const [pageLinks] = useState(() => {
    const ask = props.linkTargets;
    if (!ask) return undefined;
    return {
      load: () =>
        ask().then(
          (r) => {
            if (live.current) {
              setTargets(r.pages);
              setLinksOff(null);
            }
            return r.pages;
          },
          (err: unknown) => {
            if (live.current) setLinksOff(err instanceof Error ? err.message : String(err));
            throw err;
          },
        ),
      from: () => pagePath.current,
    };
  });
  // Files being readied (a photo re-encoded): until they're linked, a PR would go without them.
  const [preparing, setPreparing] = useState(0);
  // Why Save can't be used, if it can't: what the button, Cmd-S and the line beside them all go by.
  const askWhy = "To open a PR, say what changed and why.";
  const missing = blocked
    ? [`Saving is off here: ${blocked}.`]
    : page.blocked_by
      ? ["You can't save from this tab: see the note at the top."]
      : preparing
        ? ["Files are still being attached."]
        : !dirty
          ? [typedFile.trim() ? ADD_IT : "Nothing is changed yet."]
          : [...problems, ...(typedFile.trim() ? [ADD_IT] : []), ...(moveProblem ? [moveProblem] : []), ...(lostLinked.length ? ["Some files need attaching again."] : []), ...(local || why.trim() ? [] : [askWhy])];
  const ready = !busy && !missing.length;
  const line = busy ? "" : missing.length ? missing.join(" ") : `Ready to ${local ? "save" : "open the PR"}.`;
  const busyNow = useRef(busy);
  busyNow.current = busy;

  // The draft: offered back when there is one, kept while there are changes, gone once the PR
  // opens or the person cancels. One made from other text, or for another audience (the page
  // changed since), is only offered to discard: restored, its edits would undo what changed, and
  // its text isn't shown, which a different person in this tab might not be allowed to read. So
  // is one kept in another MCP session (the last one expired, or the server restarted): the new
  // one holds none of the old one's taint, which would refuse a PR carrying what was pasted then.
  // Changing anything instead of answering the offer declines it: the new change is kept.
  const session = props.session ?? null;
  const [keeper] = useState(() => (props.drafts ? new DraftKeeper<EditDraft>(props.drafts, draftKey(`edit:${page.id}`), undefined, undefined, (d) => (d.was ? { ...d, was: { form: d.was.form, locked: d.was.locked } } : d)) : null));
  const baseMark = useMemo(() => fingerprint(lf(base)), [base]);
  const [offer, setOffer] = useState<{ draft: Kept<EditDraft>; fits: boolean; /** The page it was made from, where that's another than this. */ was?: Basis; /** It can't be put back, but it's this person's to copy. */ copy?: true } | null>(() => {
    const draft = upToDate(keeper?.read() ?? null);
    if (!isEditDraft(draft)) return null;
    if (session === null || draft.session !== session) return { draft, fits: false };
    const same = draft.base === baseMark && draft.acl === page.acl;
    if (same && (!draft.was || fieldsIn(draft.was.form, loaded).every((f) => draft.was!.form[f] === loaded[f]))) return { draft, fits: true };
    // Changed since. One that only a team could read isn't shown, once the page isn't that team's.
    if (draft.acl !== page.acl && draft.acl !== "internal") return { draft, fits: false };
    // Its own page is put together from what it kept, for what changed there to be joined in.
    const content = !draft.was ? null : draft.base === baseMark ? lf(base) : draft.was.page ? together(draft.was.page, draft.text) : null;
    if (content === null || fingerprint(content) !== draft.base) return { draft, fits: false, copy: true };
    const { form, locked } = draft.was!;
    const { path, title, type, status, review_every, description, source_of_truth } = form;
    // Whether a field shows redacted, or fits, is that page's to say, not this one's.
    const { title_redacted: _t, description_redacted: _d, truth_redacted: _s, redacted_fields: _f, invalid_fields: _i, ...rest } = page;
    const flags = { ...(locked.includes("title") ? { title_redacted: true as const } : {}), ...(locked.includes("description") ? { description_redacted: true as const } : {}), ...(locked.includes("source_of_truth") ? { truth_redacted: true as const } : {}), redacted_fields: locked.filter(isFieldKey).map(nameOf) };
    return { draft, fits: true, was: { page: { ...rest, ...flags, title, type, status, review_every, description, source_of_truth, fields: fieldsOf(page.collection, form), content, acl: draft.acl, path: path && root ? `${root}/${fromRoot(root, path)}` : page.path }, loaded: form } };
  });
  // A move is a change too: kept with the draft, and changing it declines an offer.
  const [opened] = useState(() => JSON.stringify({ form, why, files }));
  const touched = text !== base || JSON.stringify({ form, why, files }) !== opened;
  const from = useMemo(() => apart(lf(base), text), [base, text]);
  const draft = (): EditDraft => ({ base: baseMark, acl: page.acl, session, text, fields: frontmatter, reason: why, ...kept, ...(moveTo ? { path: moveTo } : {}), ...(filesChanged ? { files } : {}), was: { form: loaded, locked: lockedOn(page), page: from }, ...(dropped.length ? { dropped } : {}) });
  useEffect(() => {
    if (!keeper) return;
    if (offer) {
      if (!touched) return; // nothing here writes over it until the person answers, or changes something
      keeper.clear();
      setOffer(null);
      return;
    }
    if (unsaved) keeper.save(draft());
    else keeper.clear();
  }, [text, why, JSON.stringify(sent), unsaved, offer, touched, kept.uploads?.join("\n"), moveTo, basis]);
  // What leaving keeps: the screen as it is now, unless an offer is still unanswered.
  const latest = useRef<EditDraft | null>(null);
  latest.current = offer || !unsaved ? null : draft();
  useEffect(() => {
    if (!keeper) return;
    const flush = () => keeper.flush();
    addEventListener("pagehide", flush);
    return () => {
      removeEventListener("pagehide", flush);
      keeper.retire(latest.current);
    };
  }, []);
  // Edit this section: the editor opens at that heading's line, and scroll sync brings the
  // preview there too. A heading this page doesn't have opens at the top.
  const [initialLine] = useState(() => (props.section ? sectionLines(base).find((s) => s.id === props.section)?.line : undefined));
  const [editor, setEditor] = useState<MountedEditor | null>(null);
  const mountedEditor = useRef<MountedEditor | null>(null);
  mountedEditor.current = editor;
  const preview = useRef<HTMLElement>(null);
  const current = useRef(text);
  current.current = text;
  useEffect(() => (editor && preview.current ? syncScroll(editor, preview.current, () => current.current) : undefined), [editor]);
  const [pending, setPending] = useState<PagePrs | { error: unknown } | null>(null);
  useEffect(() => {
    props.pendingPrs?.().then(
      (r) => live.current && setPending(r),
      (error: unknown) => live.current && setPending({ error }),
    );
  }, []);
  const [replace, setReplace] = useState<{ text: string; seq: number; basis?: number } | undefined>(undefined);
  const putText = (text: string, basis?: number) => {
    setText(text);
    setReplace((r) => ({ text, seq: (r?.seq ?? 0) + 1, ...(basis === undefined ? {} : { basis }) }));
  };

  // What changed on the page since, and what's here, joined.
  const [choosing, setChoosing] = useState<Meeting | null>(null);
  // Said once they're joined, for as long as the text stands on that: undo takes it back too.
  const [met, setMet] = useState<{ basis: number; from: EditedPage } | null>(null);
  const [showing, setShowing] = useState(false);
  /** `text` and `mine`, made from `was`, beside the page `now`. */
  const meet = (was: Basis, text: string, mine: Form, now: Basis): Meeting => {
    // The page moved, and its attachments with it: the links to files that go with this change follow.
    const moved = uploads.reduce((t, u) => {
      const [then, here] = [refOf(u, was.page.path), refOf(u, now.page.path)];
      return then && here ? t.split(`](${then})`).join(`](${here})`) : t;
    }, text);
    const { form, clashes, lost } = joinFields(was.loaded, mine, now.loaded, lockedOn(now.page));
    return { now, parts: joinText(was.page.content, moved, now.page.content), form, mine, clashes, lost };
  };
  const agreed = (m: Meeting) => !m.clashes.length && !m.parts.some(isClash);
  /** From here on the change is one to `next`, with `left` in its fields. */
  const standOn = (next: Basis, text: string, left: Form) => {
    const n = bases.current.push({ ...next, before: { basis: onBasis.current, found: form, left } }) - 1;
    onBasis.current = n;
    setBasis(n);
    setForm(left);
    putText(text, n);
    return n;
  };
  const take = (m: Meeting, chosen: Chosen = { takes: [], fields: {} }, from = page) => {
    const left = { ...m.form };
    for (const f of m.clashes) if (chosen.fields[f] === "now") (left as unknown as Record<Field, string>)[f] = m.now.loaded[f]!;
    const before = bases.current[onBasis.current]!.dropped ?? [];
    const dropped: [Field, string][] = [...before.filter(([f]) => !m.lost.includes(f)), ...m.lost.map((f): [Field, string] => [f, m.mine[f]!])];
    const n = standOn({ ...m.now, dropped }, joined(m.parts, chosen.takes), left);
    setMet({ basis: n, from });
    setChoosing(null);
    setError(null);
  };
  /** The editor's text is one made from another page than it was: undo, or redo, past a join. The fields that set go with it, but for one changed since. */
  const turnTo = (to: number) => {
    const was = onBasis.current;
    if (to === was) return;
    const undone = bases.current[was]!.before?.basis === to;
    const { found, left } = bases.current[undone ? was : to]!.before!;
    const [had, has] = undone ? [left, found] : [found, left];
    setForm((f) => Object.fromEntries(fieldsIn(has).map((k) => [k, f[k] === had[k] ? has[k] : (f[k] ?? has[k])])) as unknown as Form);
    onBasis.current = to;
    setBasis(to);
  };

  const restore = ({ draft: d, was }: NonNullable<typeof offer>) => {
    const mine = withFields(was?.loaded ?? loaded, d);
    if (props.pr) mine.path = loaded.path; // a PR's version can't move
    setWhy(d.reason);
    setLost(d.uploads ?? []);
    setFiles({ add: filesIn(d.files?.add), remove: filesIn(d.files?.remove) });
    setOffer(null);
    bases.current[basis] = { ...bases.current[basis]!, dropped: d.dropped ?? [] };
    if (!was) {
      setForm(mine);
      putText(d.text);
      return;
    }
    // The page has changed since: what was typed comes back over the page it was typed over, then the two are joined.
    const m = meet(was, d.text, mine, bases.current[basis]!);
    if (agreed(m)) take(m, undefined, was.page);
    else {
      standOn({ ...was, dropped: d.dropped ?? [] }, d.text, mine);
      setChoosing(m);
    }
  };
  const discard = () => {
    keeper?.clear();
    setOffer(null);
  };
  const cancel = () => {
    if (props.onCancel() !== false) keeper?.close();
  };

  // Each file checked and readied in the browser (its type by its bytes, a photo saved again
  // without its metadata), then linked at the cursor, beside this page as it is now.
  const latestUploads = useRef(uploads);
  latestUploads.current = uploads;
  // Batches one after another (a photo's re-encoding takes a while, and a second pick may come
  // first), each name reserved as it's chosen, so two picks never take one name; each batch's links
  // go into the editor as it ends, so a later one can't write over an earlier one's.
  const batches = useRef<Promise<void>>(Promise.resolve());
  const reserved = useRef(new Set<string>());
  const addFiles = (files: File[]) => {
    // While a PR is being opened from this text, nothing more goes into it.
    if (busyNow.current) {
      setUploadProblem("A PR is being opened from this change: attach files once it's done.");
      return;
    }
    setPreparing((n) => n + 1);
    const run = () =>
      addBatch(files).finally(() => {
        if (live.current) setPreparing((n) => n - 1);
      });
    batches.current = batches.current.then(run, run);
  };
  const addBatch = async (files: File[]) => {
    setUploadProblem(null);
    const added: Pending[] = [];
    const links: string[] = [];
    for (const file of files) {
      const taken = new Set([...reserved.current, ...linkedNames(current.current)]);
      const r = await prepareUpload(file, taken);
      if ("refused" in r) {
        setUploadProblem(r.refused);
        continue;
      }
      const md = uploadMarkdown(r, pagePath.current, (file.name ?? "").replace(/\.[a-z0-9]+$/i, ""));
      if (!md) {
        setUploadProblem("This page's file name holds # or ?, which no link can name: move it to another name before attaching files.");
        break;
      }
      reserved.current.add(r.name);
      added.push({ ...r, data: toBase64(r.bytes) });
      links.push(md);
    }
    if (!live.current || !added.length) return;
    // Known to the preview at once, before the render the insertion brings.
    latestUploads.current = [...latestUploads.current, ...added];
    setUploads((u) => [...u, ...added]);
    const text = links.join("\n\n");
    // CodeMirror, at the cursor. Without it there's no Attach, paste or drop (they're its own), so
    // the plain text box's path is only a fallback.
    if (mountedEditor.current) mountedEditor.current.insertText(text);
    else setInsert((i) => ({ text, seq: (i?.seq ?? 0) + 1 }));
  };
  // The preview draws an upload from its own bytes until the PR exists, and the page's other
  // attachments as the page view does.
  const attachment = useRef(props.attachment);
  attachment.current = props.attachment;
  const previewAttachment = useMemo(() => {
    const asked = new Map<string, Promise<AttachmentResponse | null>>();
    return (src: string): Promise<Pick<AttachmentResponse, "path" | "mime" | "data"> | null> => {
      let to: string | null = null;
      try {
        to = resolveRelative(pagePath.current, decodeURI(src.split(/[?#]/)[0]!));
      } catch {
        to = null;
      }
      const upload = latestUploads.current.find((u) => placeOf(u, pagePath.current) === to);
      if (upload) return Promise.resolve({ path: to!, mime: MIME[upload.kind], data: upload.data });
      const ask = attachment.current;
      if (!ask) return Promise.resolve(null);
      let answer = asked.get(src);
      if (!answer) asked.set(src, (answer = ask(src).catch(() => null)));
      return answer;
    };
  }, [basis]); // asked again for the page as it is now

  /** The page as it is now, as a basis. In a folder, asked again for a while where it reads as it did: a change on disk is seen a moment later. */
  const look = async (): Promise<Basis> => {
    const here = bases.current[onBasis.current]!;
    let now = here;
    for (const wait of local ? (props.looks ?? LOOKS) : [0]) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      now = basisOf(await props.now!());
      if (differs(here, now)) break;
    }
    return now;
  };
  /** Why a save was refused, for the person: joined with what changed, or put to them to choose, where that's why. */
  const refused = async (err: unknown) => {
    const code = err instanceof DocsworthError ? err.code : null;
    const gone = () => setError(new Stranded(props.pr ? prGone(props.pr.number) : GONE));
    if (code === "session_expired") return setError(new Stranded(SESSION_ENDED_HINT));
    if (code === "not_found") return gone();
    const taken = code === "invalid" && /^`([^`]+)` already exists; give the file another name$/.exec((err as Error).message)?.[1];
    if (taken)
      return setError(new EditRefused(`A file named ${taken} is on this page already, and it isn't the one you attached. Take your link to it out, then attach yours again: it gets another name.`));
    if (code === "invalid" && /^this page's frontmatter on the default branch can't be changed field by field/.test((err as Error).message)) return setError(new EditRefused(FIELDS_HINT));
    if (!movedOn(err)) return setError(err);
    if (!props.now) return setError(new EditRefused(NO_ANSWER));
    let now: Basis;
    try {
      now = await look();
    } catch (failed) {
      if (!live.current) return;
      const why = failed instanceof DocsworthError ? failed.code : null;
      return why === "not_found" ? gone() : setError(why === "session_expired" ? new Stranded(SESSION_ENDED_HINT) : new EditRefused(NO_ANSWER));
    }
    if (!live.current) return;
    const here = bases.current[onBasis.current]!;
    if (!differs(here, now)) return setError(new EditRefused(local || props.pr ? UNPLACED : BEHIND));
    settle(meet(here, text, form, now));
  };
  const settle = (m: Meeting) => (agreed(m) ? take(m) : setChoosing(m));

  const save = async () => {
    // Two presses before a render are one change.
    if (!ready || busyNow.current) return;
    if (linked.length > MAX_ATTACHMENTS || linked.reduce((n, u) => n + u.bytes.length, 0) > MAX_ATTACHMENTS_BYTES) {
      setError(new EditRefused(`At most ${MAX_ATTACHMENTS} files, and 10 MiB in all, go with one change: remove some of their links, and attach them in another.`));
      return;
    }
    setBusy(true);
    busyNow.current = true; // at once: a paste before the next render is held off too
    setError(null);
    props.onSaving?.(true);
    // What's being sent stays kept until the PR opens, in case it doesn't: as it is now, which an
    // effect may not have saved yet.
    if (latest.current) keeper?.save(latest.current);
    keeper?.flush();
    keeper?.suspend();
    const keepOn = () => {
      keeper?.resume();
      if (latest.current) keeper?.save(latest.current);
    };
    try {
      const fields = Object.keys(frontmatter).length > 0;
      // A field is set over whatever the page has, so one someone else has set since is put to the person first. Asked
      // once: where there's no answer, or it's behind, the save goes as it would have.
      const now = (fields || moveTo) && props.now ? await props.now().then(basisOf, () => null) : null;
      const m = now && meet(bases.current[onBasis.current]!, text, form, now);
      if (m && (m.clashes.length || m.lost.length)) {
        keepOn();
        if (live.current) settle(m);
        return;
      }
      const extras: WriteExtras = {
        ...(moveTo ? { move_to: moveTo } : {}),
        ...(linked.length ? { attachments: linked.map((u) => ({ name: u.name, data: u.data })) } : {}),
        ...(props.pr ? { pr_number: props.pr.number } : {}),
      };
      const send = (proposal: Proposal) => props.onSubmit({ ...proposal, ...extras }, local ? NO_REASON : why.trim());
      // A move alone changes neither the text nor a field: it goes as it is.
      const result = textChanged || Object.keys(sent).length > 0 ? await proposePage(base, text, sent, send) : await send({});
      // Opened: the draft goes, whether or not the person is still here.
      keeper?.close();
      if (!live.current) return;
      tell(false);
      props.onDone(result);
    } catch (err) {
      keepOn();
      if (live.current) await refused(err);
    } finally {
      if (live.current) {
        setBusy(false);
        props.onSaving?.(false);
      }
    }
  };

  const whyField = useRef<HTMLInputElement>(null);
  // On a phone the page is one flow, the text as long as it is, and Save and Cancel stay at the foot of the
  // screen (theme.css). What changed is above them, a long way down, so Save there can always be pressed,
  // and does what Cmd-S does.
  const small = useMedia(SMALL_TOUCH);
  const press = useRef(() => {});
  // Cmd-S goes to the reason once that's all there is.
  const typed = typedText({ ...sent, ...(moveTo ? { path: moveTo } : {}) }, dropped, textChanged ? text : null);
  const said = met?.basis === basis ? met : null;
  const waitsFor = (
    <SaveLine id="dw-edit-why" line={line} save={ready ? () => void save() : null} unmet={() => missing.length === 1 && missing[0] === askWhy && whyField.current?.focus()} press={press} came={error ?? said} />
  );
  // Local mode: whether agents cite the version verified before the change while it waits (one past
  // its review date, say, they don't): the page's verified copy's, or the page's own.
  const cited = page.verified ? page.verified.citable : page.status === "canonical" && page.citable;
  return (
    <article class="dw-edit-page">
      <div class="dw-edit-scroll">
        <header class="dw-edit-head">
          <h1>Edit “{page.title}”</h1>
          <p class="dw-sub">
            {local
              ? cited
                ? `Your change is saved to the folder at once. A canonical page becomes a draft until someone on ${page.owner_team} verifies the change; till then agents cite the version verified before it.`
                : `Your change is saved to the folder at once. A canonical page becomes a draft, which agents don't cite, until someone on ${page.owner_team} verifies it.`
              : `Your change opens a pull request for ${page.owner_team} to review; nothing changes until they merge it.`}
          </p>
        </header>
        {blocked && <div class="dw-note">Saving is off here: {blocked}.</div>}
        {!blocked && page.blocked_by && <CannotSave teams={page.blocked_by} typed={unsaved ? typed : undefined} />}
        {props.notice && (
          <div class="dw-note" role="status">
            {props.notice}
          </div>
        )}
        {props.pr ? (
          <>
            <div class="dw-note dw-your-pr" role="status">
              You're changing this page as your open{" "}
              {props.pr.url ? (
                <a href={props.pr.url} target="_blank" rel="noopener noreferrer">
                  PR #{props.pr.number}
                </a>
              ) : (
                `PR #${props.pr.number}`
              )}{" "}
              has it: your change goes into that PR as one more commit.{" "}
              {props.onNewPr && (
                <button type="button" class="secondary" disabled={busy} onClick={props.onNewPr}>
                  Open a new PR instead
                </button>
              )}
            </div>
            {/* Another person's open PR on this page can still conflict with yours: on a team's
                server everyone's PRs are on one page, so they're listed here too. */}
            <PendingPrs pending={othersThan(pending, props.pr.number)} blocked={false} />
          </>
        ) : local ? null : (
          <PendingPrs pending={pending} blocked={Boolean(blocked)} />
        )}
        {offer?.fits && (
          <div class="dw-note dw-draft" role="status">
            You changed this page in this tab at {keptAt(offer.draft.saved)} and didn't {local ? "save them" : "open a PR"}
            {offer.was ? ". The page has changed since: restored, your changes are joined with it" : ""}. Restore those changes, or discard them; changing anything here instead discards them.{" "}
            <button type="button" onClick={() => restore(offer)}>
              Restore those changes
            </button>{" "}
            <button type="button" class="secondary" onClick={discard}>
              Discard them
            </button>
          </div>
        )}
        {offer && !offer.fits && (
          <div class="dw-note dw-draft" role="status">
            You changed this page in this tab at {keptAt(offer.draft.saved)}, but{" "}
            {(offer.draft.session ?? session) !== session || (offer.draft.base === baseMark && offer.draft.acl === page.acl) ? "this tab's session with the server has ended since" : "the page has changed since"}, so those changes can't
            be restored here; changing anything here discards them.{" "}
            <button type="button" class="secondary" onClick={discard}>
              Discard them
            </button>{" "}
            {offer.copy && <CopyText text={typedText({ ...offer.draft.fields, ...(offer.draft.files ? { sources: { add: filesIn(offer.draft.files.add), remove: filesIn(offer.draft.files.remove) } } : {}), ...(offer.draft.path === undefined ? {} : { path: offer.draft.path }) }, offer.draft.dropped ?? [], offer.draft.text, offer.draft.reason)} />}
          </div>
        )}
        <DetailsForm
          page={page}
          loaded={loaded}
          value={form}
          onChange={(update) => setForm((f) => ({ ...f, ...update(f) }))}
          descriptionLocked={locked}
          titleLocked={titleLocked}
          truthLocked={truthLocked}
          collection={collection}
          fieldsLocked={fieldsLocked}
          code={canName || (page.source_count ?? 0) > 0 || Boolean(props.pr)}
          problem={nameless ? NAME_THE_FILE : null}
          heading={firstHeadingText(text)}
          path={where !== null && root !== null ? { root, loaded: where, value: movePath, onChange: (path: string) => setForm((f) => ({ ...f, path })), readOnly: Boolean(props.pr), problem: moveProblem } : undefined}
          files={canName ? { count: page.source_count ?? 0, host: props.caps?.github_host, own: ownOf(props.caps), load: props.sources!, value: files, onChange: setFiles, typed: typedFile, onTyped: setTypedFile } : undefined}
          move={props.move}
          naming={props.naming}
          telling={props.telling}
          readOnly={busy}
        />
        {base.trim() === "" && (
          <div class="dw-note">
            This page has no text yet. What you write is added after its frontmatter, after a blank line, without the whitespace at its start and end (so a first
            line that's indented, as a code block is, loses its indent).
          </div>
        )}
        <div class="dw-edit">
          <section aria-label="Markdown">
            {/* Held still while a PR is being opened from it: a change typed then would be in neither. */}
            <MarkdownEditor
              value={base}
              replace={replace}
              onBasis={turnTo}
              held={RESTRICTED_PLACEHOLDER}
              onChange={setText}
              label={`Markdown of ${page.title}`}
              readOnly={busy}
              pageLinks={pageLinks}
              initialLine={initialLine}
              onMounted={setEditor}
              load={props.load}
              insert={insert}
              onFiles={blocked ? undefined : (files) => void addFiles(files)}
            />
            {preparing > 0 && (
              <p class="dw-hint" role="status">
                Attaching files: the PR can be opened once they're linked.
              </p>
            )}
            {lostLinked.length > 0 && (
              <div class="dw-note dw-error" role="alert">
                Files attached before aren't kept with a draft: {lostLinked.join(", ")}. Remove their links, then attach the files again.
              </div>
            )}
            {uploadProblem && (
              <div class="dw-note dw-error" role="alert">
                {uploadProblem}
              </div>
            )}
            {linked.length > 0 && (
              <p class="dw-hint">
                Attached with this change: {linked.map((u) => u.name).join(", ")}. Removing a link here drops its file.
              </p>
            )}
            {props.checkLinks && <LinkCheck text={text} from={page.path} root={root} acl={page.acl} check={(paths) => props.checkLinks!(paths, page.acl)} />}
            {(pageLinks || editor) && (
              <p class="dw-hint">
                {pageLinks && (linksOff ? `Pages can't be suggested here: ${linksOff}` : "Type [[ to link to a page. Only pages every reader of this one can see are offered.")}
                {/* CodeMirror's: in the plain text box, Tab leaves as anywhere. */}
                {editor && " Escape, then Tab, leaves the text."}
              </p>
            )}
          </section>
          <Preview at={preview} drawer={props.drawer} markdown={text} pagePath={page.path} pageIds={pageIds} navigate={props.navigate} knowledgeRoot={root} loadAttachment={previewAttachment} />
        </div>
      </div>
      <form
        class="dw-form dw-edit-save"
        onSubmit={(e) => {
          e.preventDefault();
          if (small) press.current();
          else void save();
        }}
      >
        {!local && (
          <label>
            <span>
              What changed and why<span class="dw-muted"> · goes in the PR</span>
            </span>
            <input ref={whyField} name="reason" autocomplete="off" aria-describedby="dw-edit-why" value={why} onInput={(e) => setWhy(e.currentTarget.value)} />
          </label>
        )}
        <div class="dw-actions">
          <button type="submit" title={`${local ? "Save" : "Open a PR"} (${shortcutLabel("save")})`} aria-keyshortcuts={shortcutAria("save")} aria-describedby={local ? "dw-edit-why" : undefined} disabled={small ? busy : !ready} aria-disabled={small && !ready ? true : undefined}>
            {local ? (busy ? "Saving…" : "Save") : busy ? "Opening the PR…" : "Open a PR"}
          </button>
          <button type="button" class="secondary" onClick={cancel}>
            Cancel
          </button>
          {small && waitsFor}
        </div>
        {!small && waitsFor}
        {dropped.map(([f, value]) => (
          <div class="dw-note" role="status" key={f}>
            {f === "source_of_truth" ? "Where its truth lives is a page you can't see now" : isFieldKey(f) ? `${fieldName(f)} names a page you can't see now, or isn't a field of this page any more` : `The ${f} names a page you can't see now`}, so it can't be changed here. You'd typed: {wordsFor(f, value)}
          </div>
        ))}
        {error instanceof EditRefused ? (
          <div class="dw-note" role="alert">
            {error.message} {error instanceof Stranded && <CopyText text={typed} />}
          </div>
        ) : error ? (
          <WriteError error={error} typed={typed} />
        ) : (
          said && (
            <div class="dw-note" role="status">
              {joinedNote(said.from, page, dirty, local)}{" "}
              <button type="button" class="secondary dw-small" onClick={() => setShowing(true)}>
                See what changed
              </button>
            </div>
          )
        )}
      </form>
      {said && showing && <WhatChanged before={sideOf(said.from)} after={sideOf(page)} onClosed={() => setShowing(false)} />}
      {choosing && (
        <ClashDialog
          choices={{ parts: choosing.parts, fields: choosing.clashes, mine: choosing.mine, now: choosing.now.loaded }}
          save={local ? "Save" : "Open a PR"}
          onChosen={(chosen) => take(choosing, chosen)}
          onClosed={() => {
            setChoosing(null);
            setError(new EditRefused(NOT_CHOSEN));
          }}
        />
      )}
    </article>
  );
}
