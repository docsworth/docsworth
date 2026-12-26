import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { AttachmentResponse } from "../attachments.js";
import { DocsworthError } from "../client.js";
import { draftKey, type DraftStore, DraftKeeper, fingerprint, type Kept, keptAt, SESSION_ENDED_HINT } from "../drafts.js";
import { bodyChanged, EditRefused, matchedTwice, type Proposal, proposePage } from "../edits.js";
import { firstHeadingText } from "../headings.js";
import type { Drawer } from "../diagrams.js";
import { resolveRelative } from "../markdown.js";
import type { MountedEditor } from "../codemirror.js";
import type { LinkTarget } from "../page-links.js";
import { syncScroll } from "../scroll-sync.js";
import { sectionLines } from "../sections.js";
import { shortcutAria, shortcutLabel } from "../shortcuts.js";
import { SMALL_TOUCH, useMedia } from "../touch.js";
import { prepareUpload, toBase64, type Upload, uploadMarkdown } from "../uploads.js";
import type { Capabilities, FieldChanges, ReadResponse, UiReadResponse, WriteResult } from "../types.js";
import type { Navigate } from "./basics.js";
import { CannotSave, WriteError } from "./start-again.js";
import { type Details, DetailsForm, detailProblems, detailsOf, fieldChanges } from "./details.js";
import { type LoadEditor, MarkdownEditor } from "./editor.js";
import { writeBlocked } from "./forms.js";
import { Preview } from "./preview.js";
import { SaveLine } from "./save-line.js";

// The edit screen: a page's details (./details.tsx) and its Markdown in the editor, beside the
// preview the page view would show (the same safe renderer), a reason, and a PR for the owning
// team. What changed goes in one propose_edit call: the text's change as `edits` (../edits.ts),
// the fields as `frontmatter`. All but the reason and Save is in an area that scrolls, with them
// under it (theme.css), so they're always in reach and never over the text.

export const CONFLICT_HINT =
  "Part of what you changed doesn't match the page on GitHub: it changed there since this copy was loaded, the server's checkout is behind, or it's next to a link to a page you can't see. Pull the knowledge repository, reload this page and make the change again; if it still fails, change less around that spot.";
export const ALREADY_HINT =
  "Nothing would change: the page on GitHub is already like that. Pull the knowledge repository and reload this page to see it as it is there.";
export const FIELDS_HINT =
  "This page's frontmatter on GitHub is written in a way this form can't change field by field. Ask its owners, or change the file on GitHub.";
export const TWICE_HINT =
  "Part of what you changed now appears more than once on the page on GitHub, so the change can't be placed exactly: the page changed there since this copy was loaded. Pull the knowledge repository, reload this page and make the change again.";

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
}

const isEditDraft = (d: Kept<object> | null): d is Kept<EditDraft> => {
  const fields = (d as { fields?: unknown } | null)?.fields;
  // One with no session (kept before drafts named theirs) counts as another session's: discard only.
  const session = (d as { session?: unknown } | null)?.session;
  const uploads = (d as { uploads?: unknown } | null)?.uploads;
  const path = (d as { path?: unknown } | null)?.path;
  return (
    Boolean(d) &&
    ["base", "acl", "text", "reason"].every((k) => typeof (d as Record<string, unknown>)[k] === "string") &&
    typeof fields === "object" &&
    fields !== null &&
    (uploads === undefined || (Array.isArray(uploads) && uploads.every((n) => typeof n === "string"))) &&
    (path === undefined || typeof path === "string") &&
    (session === undefined || session === null || typeof session === "string")
  );
};

/** The form's fields with a draft's changes on them: only the form's own, as text (the form checks them again). */
function withFields(loaded: Details, fields: FieldChanges): Details {
  const out: Details = { ...loaded };
  for (const k of ["title", "type", "status", "review_every"] as const) if (typeof fields[k] === "string") (out as unknown as Record<string, string>)[k] = fields[k]!;
  if (fields.description === null) out.description = "";
  else if (typeof fields.description === "string") out.description = fields.description;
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

/** An upload ready to send: where its link points (as written in the text), and its bytes as base64. */
interface Pending extends Upload {
  ref: string;
  path: string;
  data: string;
}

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

function hintFor(error: unknown): string | null {
  if (error instanceof DocsworthError && error.code === "session_expired") return SESSION_ENDED_HINT;
  if (matchedTwice(error)) return TWICE_HINT;
  if (error instanceof DocsworthError && error.code === "invalid" && error.message === "the change is empty") return ALREADY_HINT;
  if (error instanceof DocsworthError && error.code === "invalid" && /^this page's frontmatter on the default branch can't be changed field by field/.test(error.message)) return FIELDS_HINT;
  if (error instanceof DocsworthError && error.code === "invalid" && /not found in the current page/.test(error.message)) return CONFLICT_HINT;
  return null;
}

export function EditPage(props: {
  page: ReadResponse & { links: Record<string, string> } & Partial<Pick<UiReadResponse, "description" | "description_redacted" | "title_redacted" | "verified" | "blocked_by">>;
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
  /** For tests: how the editor loads, and what draws the preview's diagrams. */
  load?: LoadEditor;
  drawer?: () => Drawer;
}) {
  const { page } = props;
  // What the edits are worked out from: the text as it was opened, whatever re-renders after.
  const [base] = useState(page.content);
  const [text, setText] = useState(base);
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const blocked = writeBlocked(props.caps, "propose_edit");
  // Local mode: a change is saved to the folder at once, with no pull request.
  const local = props.caps?.mode === "local";
  // Where the page's file is, under the knowledge root: changed, the PR moves it there.
  const root = props.caps?.knowledge_root?.replace(/\/+$/, "") ?? null;
  const [where] = useState(() => (root && page.path.startsWith(`${root}/`) ? page.path.slice(root.length + 1) : null));
  const [movePath, setMovePath] = useState(where ?? "");
  const moveTo = where !== null && !props.pr && movePath.trim() !== where ? movePath.trim() : null;
  const moveProblem = moveTo !== null && !/^[^/].*\.md$/.test(moveTo) ? "The new path must end with .md, under the knowledge root." : null;
  // Files attached here: sent with the PR while the text still links them.
  const [uploads, setUploads] = useState<Pending[]>([]);
  const [uploadProblem, setUploadProblem] = useState<string | null>(null);
  const [insert, setInsert] = useState<{ text: string; seq: number } | undefined>(undefined);
  // The fields as opened, and as they are now.
  const [loaded] = useState(() => detailsOf(page));
  const [details, setDetails] = useState(() => ({ ...loaded, ...props.preset }));
  const locked = Boolean(page.description_redacted);
  const titleLocked = Boolean(page.title_redacted);
  const frontmatter = fieldChanges(loaded, details, { descriptionLocked: locked, titleLocked });
  const problems = detailProblems(frontmatter);
  // Changed as the edits see it (blank lines alone add nothing to a page with no text), or a field.
  const textChanged = bodyChanged(base, text);
  const dirty = textChanged || Object.keys(frontmatter).length > 0 || moveTo !== null;
  const linked = uploads.filter((u) => text.includes(u.ref));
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
  useLayoutEffect(() => tell(dirty), [dirty]);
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
      from: () => page.path,
    };
  });
  // Files being readied (a photo re-encoded): until they're linked, a PR would go without them.
  const [preparing, setPreparing] = useState(0);
  // Why Save can't be used, if it can't: what the button, Cmd-S and the line beside them all go by.
  const askWhy = `To ${local ? "save" : "open a PR"}, say what changed and why.`;
  const missing = blocked
    ? [`Saving is off here: ${blocked}.`]
    : page.blocked_by
      ? ["You can't save from this tab: see the note at the top."]
      : preparing
        ? ["Files are still being attached."]
        : !dirty
          ? ["Nothing is changed yet."]
          : [...problems, ...(moveProblem ? [moveProblem] : []), ...(lostLinked.length ? ["Some files need attaching again."] : []), ...(why.trim() ? [] : [askWhy])];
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
  const [keeper] = useState(() => (props.drafts ? new DraftKeeper<EditDraft>(props.drafts, draftKey(`edit:${page.id}`)) : null));
  const [baseMark] = useState(() => fingerprint(base));
  const [offer, setOffer] = useState<{ draft: Kept<EditDraft>; fits: boolean } | null>(() => {
    const draft = keeper?.read() ?? null;
    return isEditDraft(draft) ? { draft, fits: draft.base === baseMark && draft.acl === page.acl && session !== null && draft.session === session } : null;
  });
  // A move is a change too: kept with the draft, and changing it declines an offer.
  const [opened] = useState(() => JSON.stringify({ details, why, movePath }));
  const touched = text !== base || JSON.stringify({ details, why, movePath }) !== opened;
  const keptMove = moveTo ? { path: moveTo } : {};
  useEffect(() => {
    if (!keeper) return;
    if (offer) {
      if (!touched) return; // nothing here writes over it until the person answers, or changes something
      keeper.clear();
      setOffer(null);
      return;
    }
    if (dirty) keeper.save({ base: baseMark, acl: page.acl, session, text, fields: frontmatter, reason: why, ...kept, ...keptMove });
    else keeper.clear();
  }, [text, why, JSON.stringify(frontmatter), dirty, offer, touched, kept.uploads?.join("\n"), moveTo]);
  // What leaving keeps: the screen as it is now, unless an offer is still unanswered.
  const latest = useRef<EditDraft | null>(null);
  latest.current = offer || !dirty ? null : { base: baseMark, acl: page.acl, session, text, fields: frontmatter, reason: why, ...kept, ...keptMove };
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
  const [replace, setReplace] = useState<{ text: string; seq: number } | undefined>(undefined);
  const restore = (d: Kept<EditDraft>) => {
    setText(d.text);
    setReplace((r) => ({ text: d.text, seq: (r?.seq ?? 0) + 1 }));
    setDetails(withFields(loaded, d.fields));
    setWhy(d.reason);
    setLost(d.uploads ?? []);
    if (typeof d.path === "string" && where !== null && !props.pr) setMovePath(d.path);
    setOffer(null);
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
      const md = uploadMarkdown(r, page.path, (file.name ?? "").replace(/\.[a-z0-9]+$/i, ""));
      if (!md) {
        setUploadProblem("This page's file name holds # or ?, which no link can name: move it to another name before attaching files.");
        break;
      }
      reserved.current.add(r.name);
      const ref = md.slice(md.lastIndexOf("](") + 2, -1);
      added.push({ ...r, ref, path: `${page.path.replace(/\.md$/, "")}.assets/${r.name}`, data: toBase64(r.bytes) });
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
  const previewAttachment = useMemo(() => {
    const asked = new Map<string, Promise<AttachmentResponse | null>>();
    return (src: string): Promise<Pick<AttachmentResponse, "path" | "mime" | "data"> | null> => {
      let to: string | null = null;
      try {
        to = resolveRelative(page.path, decodeURI(src.split(/[?#]/)[0]!));
      } catch {
        to = null;
      }
      const upload = latestUploads.current.find((u) => u.path === to);
      if (upload) return Promise.resolve({ path: upload.path, mime: MIME[upload.kind], data: upload.data });
      const ask = props.attachment;
      if (!ask) return Promise.resolve(null);
      let answer = asked.get(src);
      if (!answer) asked.set(src, (answer = ask(src).catch(() => null)));
      return answer;
    };
  }, []);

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
    try {
      const extras: WriteExtras = {
        ...(moveTo ? { move_to: moveTo } : {}),
        ...(linked.length ? { attachments: linked.map((u) => ({ name: u.name, data: u.data })) } : {}),
        ...(props.pr ? { pr_number: props.pr.number } : {}),
      };
      const send = (proposal: Proposal) => props.onSubmit({ ...proposal, ...extras }, why.trim());
      // A move alone changes neither the text nor a field: it goes as it is.
      const result = textChanged || Object.keys(frontmatter).length > 0 ? await proposePage(base, text, frontmatter, send) : await send({});
      // Opened: the draft goes, whether or not the person is still here.
      keeper?.close();
      if (!live.current) return;
      tell(false);
      props.onDone(result);
    } catch (err) {
      keeper?.resume();
      if (latest.current) keeper?.save(latest.current);
      if (live.current) setError(err);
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
  const waitsFor = (
    <SaveLine id="dw-edit-why" line={line} save={ready ? () => void save() : null} unmet={() => missing.length === 1 && missing[0] === askWhy && whyField.current?.focus()} press={press} came={error} />
  );
  const hint = hintFor(error);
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
        {!blocked && page.blocked_by && <CannotSave teams={page.blocked_by} />}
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
            You changed this page in this tab at {keptAt(offer.draft.saved)} and didn't {local ? "save them" : "open a PR"}. Restore those changes, or discard them; changing anything here
            instead discards them.{" "}
            <button type="button" onClick={() => restore(offer.draft)}>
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
            {offer.draft.base === baseMark && offer.draft.acl === page.acl ? "this tab's session with the server has ended since" : "the page has changed since"}, so those changes can't
            be restored here; changing anything here discards them.{" "}
            <button type="button" class="secondary" onClick={discard}>
              Discard them
            </button>
          </div>
        )}
        <DetailsForm
          page={page}
          loaded={loaded}
          value={details}
          onChange={setDetails}
          descriptionLocked={locked}
          titleLocked={titleLocked}
          heading={firstHeadingText(text)}
          path={where !== null && root !== null ? { root, loaded: where, value: movePath, onChange: setMovePath, readOnly: Boolean(props.pr), problem: moveProblem } : undefined}
          move={props.move}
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
        <label>
          <span>
            What changed and why{!local && <span class="dw-muted"> · goes in the PR</span>}
          </span>
          <input ref={whyField} name="reason" autocomplete="off" aria-describedby="dw-edit-why" value={why} onInput={(e) => setWhy(e.currentTarget.value)} />
        </label>
        <div class="dw-actions">
          <button type="submit" title={`${local ? "Save" : "Open a PR"} (${shortcutLabel("save")})`} aria-keyshortcuts={shortcutAria("save")} disabled={small ? busy : !ready} aria-disabled={small && !ready ? true : undefined}>
            {local ? (busy ? "Saving…" : "Save") : busy ? "Opening the PR…" : "Open a PR"}
          </button>
          <button type="button" class="secondary" onClick={cancel}>
            Cancel
          </button>
          {small && waitsFor}
        </div>
        {!small && waitsFor}
        {error instanceof EditRefused ? (
          <div class="dw-note" role="alert">
            {error.message}
          </div>
        ) : error ? (
          <WriteError error={error} />
        ) : null}
        {hint && <div class="dw-note">{hint}</div>}
      </form>
    </article>
  );
}
