import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren, TargetedEvent } from "preact";
import { draftSlug, NEW_PAGE_PREFIX } from "../../../../src/core/draft-name.js";
import { fromRoot } from "../../../../src/core/from-root.js";
import { type Collection, collectionAt, fieldLabel, type FieldValue } from "../../../../src/core/page-fields.js";
import { NEW_PAGE_DIR, PAGE_TEMPLATES } from "../../../../src/core/templates.js";
import { draftKey, type DraftStore, DraftKeeper, type Kept, keptAt, SESSION_ENDED_HINT } from "../drafts.js";
import { DocsworthError } from "../client.js";
import { asSent as fieldAsSent, fieldProblem } from "../fields.js";
import { RESTRICTED_PLACEHOLDER } from "../page-copy.js";
import { filesIn, NO_FILES, ownOf, type SourceFile } from "../source-files.js";
import type { Capabilities, DiscardResult, DraftResult, PageTemplate, PageType, RecordResult, VerifiedSources, VerifyResult, WaitingChange, WriteResult } from "../types.js";
import { ErrorNotice, Link, type Navigate } from "./basics.js";
import { shortcutAria, shortcutLabel } from "../shortcuts.js";
import { FieldInputs } from "./fields.js";
import { pageHref } from "./rail.js";
import { type Replaceable, Replaces } from "./replaces.js";
import { SaveLine } from "./save-line.js";
import { ADD_IT, SourceFiles } from "./source-files.js";
import { WriteError } from "./start-again.js";
import { NAME_THE_FILE, truthNeeds, TruthQuestion } from "./truth.js";

export interface DraftInput {
  type: Exclude<PageType, "adr">;
  title: string;
  owner_team: string;
  acl?: string;
  dir?: string;
  description?: string;
  /** The ids of the pages it replaces. */
  supersedes?: string[];
  /** The files it describes. */
  sources?: SourceFile[];
  /** Where its truth lives: `page`, `code` or a link; "" where that isn't said. */
  source_of_truth?: string;
  /** Its values for the fields of the collection it goes in: as they're typed, until it's sent. */
  fields?: Record<string, FieldValue>;
  body: string;
  source_url?: string;
  reason: string;
  /**
   * The path the body's links are written from, where that isn't where the page will land: a copied
   * page's, or a template's. The host writes them for the page's own folder as it's sent (`draft_page`
   * takes no such field).
   */
  links_from?: string;
}

const FIELDS = ["title", "owner_team", "acl", "dir", "description", "body", "source_url", "source_of_truth", "reason", "links_from"] as const;
type TextField = (typeof FIELDS)[number];
/** A kept draft over a fresh form: its text fields, the pages it replaces, and its type if it's one Capture offers. */
function restored(fresh: DraftInput, kept: Partial<Record<keyof DraftInput, unknown>>): DraftInput {
  const out: DraftInput = { ...fresh };
  for (const k of FIELDS) if (typeof kept[k] === "string") out[k] = kept[k] as string;
  if (Array.isArray(kept.supersedes)) out.supersedes = kept.supersedes.filter((id) => typeof id === "string");
  if (filesIn(kept.sources).length) out.sources = filesIn(kept.sources);
  if (kept.fields && typeof kept.fields === "object") out.fields = Object.fromEntries(Object.entries(kept.fields).filter(([, v]) => typeof v === "string"));
  if (typeof kept.type === "string" && Object.hasOwn(PAGE_TEMPLATES, kept.type)) out.type = kept.type as DraftInput["type"];
  return out;
}

/** What a page's text can start from: one of the repository's own templates, or Docsworth's for a type (its body alone). */
type Start = Pick<PageTemplate, "body"> & Partial<PageTemplate>;
const BUILT_IN: readonly Start[] = Object.values(PAGE_TEMPLATES).map((body) => ({ body }));
/** The template a form's text still is, or undefined once it's the person's. */
const startOf = (d: DraftInput, own: readonly PageTemplate[]): Start | undefined => (d.links_from ? own.find((t) => t.path === d.links_from && t.body === d.body) : BUILT_IN.find((t) => t.body === d.body));
const isForType = (t: PageTemplate) => Object.hasOwn(PAGE_TEMPLATES, t.name);

/**
 * Sent as a change's reason in local mode, where the person isn't asked for one: a folder keeps none, in no file, history or
 * log (there's no pull request to say it in), and the server wants some words.
 */
export const NO_REASON = "Not asked for: a folder keeps no reasons.";

/** Why a write tool can't be used here, or null when it can. */
export function writeBlocked(caps: Capabilities | null, tool: string): string | null {
  if (!caps) return "checking what this server allows…";
  const listed = caps.write_tools.includes(tool);
  // A guest changes no page, and may comment.
  if (!caps.writes && !(caps.guest && listed)) return caps.writes_off ?? "writes are off";
  return listed ? null : `the policy doesn't allow you \`${tool}\``;
}

/** Whether they can report a problem with a page: a server that knows of no such report doesn't list the agents' tool for it. A guest has the comments' alone, on a server that does. */
export const canReportProblem = (caps: Capabilities | null): boolean => writeBlocked(caps, caps?.guest ? "ui_comment" : "report_problem") === null;

function Field(props: { label: string; hint?: string; children: ComponentChildren }) {
  return (
    <label>
      <span>
        {props.label}
        {props.hint && <span class="dw-muted"> · {props.hint}</span>}
      </span>
      {props.children}
    </label>
  );
}

/** What a page keeps, and nothing shows, once it's moved out of its collection. */
const Unshown = ({ fields = [] }: { fields?: string[] }) => (fields.length ? <> It keeps its fields ({fields.map(fieldLabel).join(", ")}), but nothing shows them there.</> : null);

/**
 * What a write did: the PR it opened, and that nothing changes until its owners merge it; or, in
 * local mode, that it's saved, and a draft until someone on `team` verifies it. `waiting`: the page
 * kept its verified version, and agents cite it till then (not one past its review date).
 */
export function PrDone({ result, what, team, waiting }: { result: WriteResult; what: string; team?: string; waiting?: boolean }) {
  const who = team ?? "its owning team";
  if (result.applied)
    return (
      <div class="dw-note" role="status">
        Saved
        {result.moved && (
          <>
            , moving the page to <code>{result.moved.to}</code>
          </>
        )}
        .
        <Unshown fields={result.fields_unshown} />
        {result.status === "draft" &&
          (waiting
            ? ` It's a draft until someone on ${who} verifies the change; till then agents cite the version verified before it.`
            : ` It's a draft, which agents don't cite, until someone on ${who} verifies it.`)}
      </div>
    );
  return (
    <div class="dw-note" role="status">
      {result.updated ? "Added to your " : `${what}: `}
      <a href={result.pr_url} target="_blank" rel="noopener noreferrer">
        PR #{result.pr_number}
      </a>
      {result.moved && (
        <>
          , moving the page to <code>{result.moved.to}</code>
        </>
      )}
      . Its owners review it there; nothing changes until they merge it.
      <Unshown fields={result.fields_unshown} />
      {result.sources?.named.map((s) => {
        if (s.newest) return <div key={`${s.repo}/${s.path}`}>{s.path} is named as it is now: GitHub doesn't have it as it stood when the page was last verified, so a change since isn't known.</div>;
        const href = s.changed_since && httpsOnly(s.changed_since);
        return (
          href && (
            <div key={`${s.repo}/${s.path}`}>
              {s.path} has changed since the page was last verified:{" "}
              <a href={href} target="_blank" rel="noopener noreferrer">
                what changed
              </a>
              . Check the page against it.
            </div>
          )
        );
      })}
    </div>
  );
}

/** The pages a new one is close to: two that cover one subject come to disagree, and only a person can say which stays. */
function CloseTo({ pages, navigate, local }: { pages: NonNullable<DraftResult["similar"]>; navigate: Navigate; local: boolean }) {
  return (
    <div class="dw-note">
      Close to what's already here:{" "}
      {pages.flatMap((p, i) => [
        i > 0 && ", ",
        <Link key={p.id} href={pageHref(p.id)} navigate={navigate}>
          {p.title}
        </Link>,
      ])}
      . If {pages.length > 1 ? "one of them" : "it"} covers the same subject, {local ? "keep one of the two" : "say in the PR which should stay"}.
    </div>
  );
}

/** The collection a new page goes in, by where the form has it; undefined for none. */
function collectionFor({ type, dir }: DraftInput, collections: readonly Collection[], root: string): Collection | undefined {
  const given = dir?.trim().replace(/\/+$/, "");
  // A service with no directory of its own gets one under the type's, whose name isn't known yet: one no folder has.
  return collectionAt(collections, `${given ? fromRoot(root, given) : `${NEW_PAGE_DIR[type]}${type === "service" ? "/\0" : ""}`}/a.md`);
}
/**
 * The page as it's sent: trimmed, without what's empty or says the default. `collection`: the one it goes in, whose fields it can say.
 * (A field is read by its name as it is, here and wherever one is: the config refuses a name that every object has, `nameProblem`.)
 */
function asSent(v: DraftInput, collection: Collection | undefined): DraftInput {
  const input: DraftInput = { ...v, title: v.title.trim(), reason: v.reason.trim() };
  for (const k of ["dir", "description", "source_url", "source_of_truth"] as const) if (!input[k]?.trim()) delete input[k];
  if (input.acl === "internal") delete input.acl;
  if (!input.supersedes?.length) delete input.supersedes;
  if (!input.sources?.length) delete input.sources;
  const fields = (collection?.fields ?? []).flatMap((def) => ((sent) => (sent === null ? [] : [[def.name, sent] as const]))(fieldAsSent(def, String(v.fields?.[def.name] ?? ""))));
  delete input.fields;
  if (fields.length) input.fields = Object.fromEntries(fields);
  return input;
}

/**
 * A new page as a draft PR (draft_page). The server names it and checks every rule again.
 * `bodyEditor` shows the body in an editor of the host's choosing (the web app's Markdown
 * editor); without it, the body is a textarea.
 */
export function CaptureForm(props: {
  caps: Capabilities | null;
  teams: string[];
  initial?: Partial<DraftInput>;
  onSubmit: (input: DraftInput) => Promise<DraftResult>;
  /**
   * The body's editor, given the body, a way to set it, the rest of the form (where the page will
   * land), and a count that goes up each time the form itself replaces the body (a template, a
   * restored draft, Cancel), for an editor that reads its text once.
   */
  bodyEditor?: (body: string, setBody: (body: string) => void, input: DraftInput, replaced: number) => ComponentChildren;
  /** The pages to offer for "Replaces", which only a form given this has (the web app's: internal pages, as `[[` offers there). */
  replaceable?: () => Promise<readonly Replaceable[]>;
  /** Whether it asks where the page's truth lives and, on GitHub, which files it describes (the web app's). */
  describes?: boolean;
  /** The collections that a page for team `acl` can be in too, which asking for tells this session of (`ui_capabilities`' `with_acl`). */
  teamCollections?: (acl: string) => Promise<readonly Collection[]>;
  /** The repository's own templates (`ui_templates`), once they're known. */
  templates?: readonly PageTemplate[];
  /** Where an unsent page is kept so a reload doesn't lose it (the web app's: this tab's session storage). */
  drafts?: DraftStore | null;
  /** Which draft this form keeps: "capture", unless it's a page's copy, which keeps one of its own. */
  draftName?: string;
  /** Cancel: the form is emptied and its draft dropped, then this (the web app leaves the screen). */
  onCancel?: () => void;
  /**
   * With `drafts`: the MCP session this tab is in, null until a call has been answered in one. A
   * draft kept in another session is only offered to discard (it holds none of that one's taint),
   * and none is offered, or kept, before the session is known.
   */
  session?: string | null;
  /** For a form that is its screen: Cmd-S (Ctrl-S elsewhere) saves, and a line by the button says what that still needs. */
  saveKey?: boolean;
  /** Whether the form holds writing a reload would lose (the web app keeps its session alive then). */
  onWritten?: (written: boolean) => void;
  /** Opens a page: with it, the form names the pages the new one is close to. */
  navigate?: Navigate;
}) {
  const { caps, teams } = props;
  const local = caps?.mode === "local";
  const own = props.templates ?? [];
  const unwritten = (d: DraftInput) => !d.body.trim() || startOf(d, own) !== undefined;
  /** What a page of `type` starts from: the repository's template named for it, else Docsworth's (which lints clean where the page lands). */
  const startFor = (type: DraftInput["type"]): Start => own.find((t) => t.name === type) ?? { body: PAGE_TEMPLATES[type] };
  /** Is the directory the person's: neither the one the form was opened for, nor the one its template named? */
  const ownDir = (d: DraftInput) => ![props.initial?.dir ?? "", own.find((t) => t.path === d.links_from)?.dir ?? props.initial?.dir ?? ""].includes((d.dir ?? "").trim());
  /**
   * The form with `t` for its text. A directory the person wrote stays (`t`'s links are written for
   * it as the page is sent). Else the page starts where `t` says, if the person picked it, or where
   * the form was opened for, and the last template's directory goes with it.
   */
  const fill = (d: DraftInput, t: Start, picked = false): DraftInput => {
    const kept = ownDir(d);
    return { ...d, type: t.type ?? d.type, body: t.body, links_from: t.path, dir: (kept && d.dir) || (picked && t.dir) || (kept ? "" : props.initial?.dir || t.dir) };
  };
  /** An unwritten body starts as its type's template. */
  const started = (d: DraftInput) => (unwritten(d) ? fill(d, startFor(d.type)) : d);
  const fresh = () => started({ type: "runbook", title: "", owner_team: teams[0] ?? "", body: "", reason: "", acl: "internal", ...props.initial });
  const [v, setV] = useState<DraftInput>(fresh);
  // What the form opened with: only what differs from it is the person's writing.
  const [opened] = useState(v);
  // Each time the form replaces the body itself, rather than the person typing it.
  const [replaced, setReplaced] = useState(0);
  const replace = (next: DraftInput | ((cur: DraftInput) => DraftInput)) => {
    setV(next);
    setReplaced((n) => n + 1);
  };
  // The draft: offered back on return, kept while anything's written, gone once the PR opens
  // or the person cancels. Nothing here writes over one that's still on offer.
  const session = props.session ?? null;
  const [keeper] = useState(() => (props.drafts ? new DraftKeeper<{ input: DraftInput; session: string | null }>(props.drafts, draftKey(props.draftName ?? "capture")) : null));
  const [offer, setOffer] = useState<Kept<{ input: DraftInput; session: string | null }> | null>(() => {
    const d = keeper?.read() ?? null;
    return d && d.input && typeof d.input === "object" && typeof d.input.body === "string" ? d : null;
  });
  const restorable = offer !== null && session !== null && offer.session === session;
  // Only the person's own writing declines an offer, never the form filling itself in (its
  // owner, once the capabilities arrive).
  const wrote = useRef(false);
  const changed = (...fields: (TextField | "type")[]) => fields.some((k) => (v[k] ?? "").trim() !== (opened[k] ?? "").trim());
  const start = startOf(v, own);
  const written =
    changed("title", "description", "source_url", "source_of_truth", "reason", "acl") ||
    Boolean(v.supersedes?.length) ||
    Boolean(v.sources?.length) ||
    Object.values(v.fields ?? {}).some(Boolean) ||
    ownDir(v) ||
    // Opened with a page's text, any change is the person's; opened blank, not its template (with
    // the directory that names), the type that picks one, or the owner it fills in.
    (props.initial?.body ? changed("type", "owner_team", "body") : !unwritten(v));
  // The repository's templates arrive after the first render: a form still blank takes its type's,
  // and one the person has chosen a template for by the time this runs keeps that.
  useEffect(() => {
    const chosen = (d: DraftInput) => startOf(d, own)?.path !== undefined;
    if (startFor(v.type).path && unwritten(v) && !chosen(v)) replace((cur) => (chosen(cur) ? cur : started(cur)));
  }, [props.templates]);
  useEffect(() => props.onWritten?.(written), [written]);
  // The fields the page's folder has: of a collection everyone is told of, or of one of the team's that the page is for.
  // Those are absent until they're looked up, and null where they couldn't be.
  const [theirs, setTheirs] = useState<ReadonlyMap<string, readonly Collection[] | null>>(new Map());
  const [tries, setTries] = useState(0);
  const audience = (v.acl ?? "").trim();
  const ofTeam = props.teamCollections !== undefined && audience !== "internal" && (caps?.on_teams ?? caps?.teams ?? []).includes(audience);
  useEffect(() => {
    if (!ofTeam || theirs.get(audience)) return;
    let live = true;
    const found = (collections: readonly Collection[] | null | undefined) => live && setTheirs((all) => new Map(collections === undefined ? [...all].filter(([acl]) => acl !== audience) : [...all, [audience, collections]]));
    found(undefined);
    props.teamCollections!(audience).then(found, () => found(null));
    return () => {
      live = false;
    };
  }, [audience, ofTeam, tries]);
  const placed = (collections: readonly Collection[]) => collectionFor(v, collections, caps?.knowledge_root?.replace(/\/+$/, "") ?? "");
  const everyones = placed(caps?.collections ?? []);
  const asked = ofTeam ? theirs.get(audience) : undefined;
  // Not known, it's none: the team's own can be inside one everyone is told of, whose fields it needn't have.
  const pending = ofTeam && !asked;
  const collection = pending ? undefined : asked ? placed(asked) : everyones;
  const filled = Object.entries(v.fields ?? {}).flatMap(([name, value]) => (value ? [name] : []));
  const unknown = pending && filled.length > 0;
  const unsent = pending ? [] : filled.filter((name) => !collection?.fields.some((def) => def.name === name));
  const fieldText = (name: string) => String(v.fields?.[name] ?? "");
  // What the last PR opened from: kept no more, though the form still shows it. What's written
  // after it (a second page) is kept as the first was.
  const [sent, setSent] = useState<string | null>(null);
  const isSent = JSON.stringify(asSent(v, collection)) === sent;
  // Writing instead of answering an offer declines it: the new writing is kept.
  useEffect(() => {
    if (!keeper) return;
    if (offer) {
      // Nothing written over it until the person answers it, or writes while it's on screen.
      if (session === null || !wrote.current) return;
      keeper.clear();
      setOffer(null);
      return;
    }
    if (session === null) return; // kept once the session is known, with it
    if (written && !isSent) keeper.save({ input: v, session });
    else keeper.clear();
  }, [JSON.stringify(v), offer, sent, session]);
  // What leaving keeps: the form as it is now, unless an offer is still unanswered.
  const latest = useRef<{ input: DraftInput; session: string | null } | null>(null);
  latest.current = offer || session === null || !written || isSent ? null : { input: v, session };
  useEffect(() => {
    if (!keeper) return;
    const flush = () => keeper.flush();
    addEventListener("pagehide", flush);
    return () => {
      removeEventListener("pagehide", flush);
      keeper.retire(latest.current);
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<DraftResult | null>(null);
  const blocked = writeBlocked(caps, "draft_page");
  // The teams arrive with the capabilities, after the first render: default to the first then.
  useEffect(() => {
    if (!v.owner_team && teams[0]) setV((cur) => (cur.owner_team ? cur : { ...cur, owner_team: teams[0]! })); // one picked before this ran stays
  }, [teams.join(",")]);
  // From the form as it is now, not as this render saw it: two inputs before a render keep both.
  const set = (k: TextField) => (e: TargetedEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    const value = e.currentTarget.value;
    if (session !== null) wrote.current = true; // writing declines only an offer that's on screen
    setV((cur) => ({ ...cur, [k]: value }));
  };
  // Typed in "Replaces" and not picked: it wouldn't be sent, so it's asked about.
  const [replacing, setReplacing] = useState("");
  const [typedFile, setTypedFile] = useState("");
  // As Edit never sends it: it stands for a link the person can't see, and a new page would hold it as text.
  const withheld = (["title", "description", "body"] as const).filter((k) => v[k]?.includes(RESTRICTED_PLACEHOLDER));
  // Why it can't be saved, if it can't: what the button, Cmd-S and the line beside them all go by.
  const askWhy = "Say why it's needed.";
  const missing = blocked
    ? [`Drafting is off here: ${blocked}.`]
    : isSent
      ? [`${local ? "It's saved" : "Its PR is open"}. Change it to ${local ? "save" : "draft"} another page.`]
      : [
          ...(withheld.length ? [`Take ${RESTRICTED_PLACEHOLDER} out of the ${withheld.join(" and the ")}.`] : []),
          ...(v.title.trim() ? [] : ["A title is needed."]),
          ...(v.owner_team ? [] : ["An owning team is needed."]),
          ...(v.body.trim() ? [] : ["The page has no text yet."]),
          ...(replacing.trim() ? ["Pick the page it replaces from the list, or clear that field."] : []),
          ...(typedFile.trim() ? [ADD_IT] : []),
          ...(unknown ? [asked === null ? "The fields you filled in couldn't be looked up: try again, beside them." : "The fields you filled in are being looked up."] : []),
          ...(collection?.fields ?? []).flatMap((def) => fieldProblem(def, fieldText(def.name)) ?? []),
          ...(truthNeeds(v.source_of_truth ?? "") ? [truthNeeds(v.source_of_truth ?? "")!] : []),
          ...(v.source_of_truth === "code" && !v.sources?.length ? [NAME_THE_FILE] : []),
          ...(local || v.reason.trim() ? [] : [askWhy]),
        ];
  const ready = !missing.length;
  const whole = useRef<HTMLFormElement>(null);
  const whyField = useRef<HTMLInputElement>(null);

  const submit = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    // What's being sent stays kept until the PR opens, in case it doesn't: as it is now, which an
    // effect may not have saved yet.
    if (latest.current) keeper?.save(latest.current);
    keeper?.flush();
    keeper?.suspend();
    try {
      const input = asSent(v, collection);
      const result = await props.onSubmit(local ? { ...input, reason: NO_REASON } : input);
      // Opened: that draft goes, and keeping starts again for whatever's written next. What the
      // screen last showed was what was sent: leaving now (the cleanup may run after this) keeps none of it.
      latest.current = null;
      keeper?.clear();
      keeper?.resume();
      setSent(JSON.stringify(input));
      setDone(result);
    } catch (err) {
      keeper?.resume();
      if (latest.current) keeper?.save(latest.current);
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => {
    // Nothing of this form is kept, even if leaving (onCancel) comes before it shows empty.
    latest.current = null;
    keeper?.clear();
    setOffer(null);
    setReplacing("");
    setTypedFile("");
    replace(fresh());
    props.onCancel?.();
  };

  const named = own.filter((t) => !isForType(t));
  const preview = [
    "---",
    `title: ${v.title || "…"}`,
    // The name the server tries first (core's draftSlug); it numbers it where that's taken.
    `id: ${NEW_PAGE_PREFIX[v.type]}-${draftSlug(v.title)}  # -2, -3 if a page has it`,
    `type: ${v.type}`,
    "status: draft",
    `owner_team: ${v.owner_team || "…"}`,
    "review_every: 90d",
    ...(v.supersedes?.length ? [`supersedes: [${v.supersedes.join(", ")}]`] : []),
    ...(v.sources?.length ? ["sources:  # each with its newest commit, looked up as this is sent", ...v.sources.flatMap((s) => [`  - repo: ${s.repo}`, `    path: ${s.path}`])] : []),
    ...(v.acl && v.acl !== "internal" ? [`acl: ${v.acl}`] : []),
    ...(v.description ? [`description: ${v.description}`] : []),
    ...(v.source_of_truth ? [`source_of_truth: ${v.source_of_truth}`] : []),
    ...Object.entries(asSent(v, collection).fields ?? {}).flatMap(([name, value], i) => [...(i ? [] : ["fields:"]), `  ${name}: ${Array.isArray(value) ? `[${value.join(", ")}]` : value}`]),
    "---",
    ...(v.source_url ? [`> Captured from <${v.source_url}>.`, ""] : []),
    v.body || "…",
  ].join("\n");

  return (
    <form class="dw-form" onSubmit={submit} ref={whole}>
      {blocked && <div class="dw-note">Drafting is off here: {blocked}.</div>}
      {offer && (restorable || session !== null) && (
        <div class="dw-note dw-draft" role="status">
          {restorable
            ? `You were writing a page here at ${keptAt(offer.saved)} and didn't ${local ? "save it" : "open a PR"}. Restore it, or discard it; writing here instead discards it. `
            : `You were writing a page here at ${keptAt(offer.saved)}, but this tab's session with the server has ended since, so it can't be restored here; writing here discards it. `}
          {restorable && (
            <button
              type="button"
              onClick={() => {
                // Its own directory and links, or none: not the ones this form was opened with.
                replace(restored({ ...fresh(), dir: undefined, links_from: undefined }, offer.input));
                setOffer(null);
              }}
            >
              Restore it
            </button>
          )}{" "}
          <button
            type="button"
            class="secondary"
            onClick={() => {
              keeper?.clear();
              setOffer(null);
            }}
          >
            Discard it
          </button>
        </div>
      )}
      {named.length > 0 && (
        <Field label="Template" hint="your repository's own, or the type's">
          <select
            name="template"
            value={named.find((t) => t === start)?.name ?? ""}
            onChange={(e) => {
              const t: Start = named.find((n) => n.name === e.currentTarget.value) ?? startFor(v.type);
              if (!unwritten(v) && !confirm(`Replace what you've written with the “${t.title}” template?`)) {
                e.currentTarget.value = "";
                return;
              }
              if (session !== null) wrote.current = true;
              replace((cur) => fill(cur, t, true));
            }}
          >
            <option value="">{unwritten(v) ? `The ${v.type} template` : "What you've written"}</option>
            {named.map((t) => (
              <option value={t.name} key={t.name}>
                {t.title}
              </option>
            ))}
          </select>
        </Field>
      )}
      <div class="dw-row">
        <Field label="Type">
          <select
            value={v.type}
            onChange={(e) => {
              const type = e.currentTarget.value as DraftInput["type"];
              if (session !== null) wrote.current = true;
              replace((cur) => (unwritten(cur) ? fill({ ...cur, type }, startFor(type)) : { ...cur, type }));
            }}
          >
            {(["runbook", "service", "guide", "policy"] as const).map((t) => (
              <option value={t} key={t}>
                {t}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Owning team" hint="CODEOWNERS must give it the directory, or <team>- names in it">
          <select value={v.owner_team} onChange={set("owner_team")}>
            {teams.map((t) => (
              <option value={t} key={t}>
                {t}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Audience" hint="internal, or a team you're on">
          <input value={v.acl} onInput={set("acl")} />
        </Field>
      </div>
      <Field label="Title">
        <input value={v.title} maxLength={200} onInput={set("title")} required />
      </Field>
      <Field label="Description" hint="optional, one line">
        <input value={v.description ?? ""} maxLength={280} onInput={set("description")} />
      </Field>
      {/* While a team's own aren't known, those everyone is told of are shown and can't be filled in: the page's may be others. */}
      {(collection ?? (pending && everyones)) && (
        <FieldInputs
          collection={(collection ?? everyones)!}
          readOnly={pending}
          value={fieldText}
          onChange={(name, text) => {
            if (session !== null) wrote.current = true;
            setV((cur) => ({ ...cur, fields: { ...cur.fields, [name]: text } }));
          }}
        />
      )}
      {pending && (asked === null || unknown) && (
        <div class="dw-note dw-fields-asked" role="status">
          {asked === null ? (
            <>
              The fields that {audience}'s pages have here couldn't be looked up.{" "}
              <button type="button" class="secondary dw-small" onClick={() => setTries((n) => n + 1)}>
                Try again
              </button>
            </>
          ) : (
            `Looking up the fields that ${audience}'s pages have here, to send what you filled in…`
          )}
        </div>
      )}
      {/* Said once a page can be sent: until then what the folder's pages have may not be known. */}
      {!blocked && unsent.length > 0 && (
        <div class="dw-note dw-fields-unsent">
          Not sent: {new Intl.ListFormat("en").format(unsent.map(fieldLabel))}, which the pages of this folder don't have.
        </div>
      )}
      {props.bodyEditor ? (
        // Not in a <label>: a click in the editor or its preview would go to the label's control.
        <div class="dw-field">
          <span>
            Body<span class="dw-muted"> · markdown</span>
          </span>
          {props.bodyEditor(
            v.body,
            (body) => {
              // The editor reports the form's own replacements too: only a different body is the person's.
              setV((cur) => {
                if (cur.body !== body && session !== null) wrote.current = true;
                return { ...cur, body };
              });
            },
            v,
            replaced,
          )}
        </div>
      ) : (
        <Field label="Body" hint="markdown">
          <textarea value={v.body} onInput={set("body")} required />
        </Field>
      )}
      {start && (
        <div class="dw-hint" role="note">
          The body is still the {start.title && start.name !== v.type ? `“${start.title}”` : v.type} template: replace each section's prompt, and delete the sections that don't apply.
        </div>
      )}
      <div class="dw-row">
        <Field label="Captured from" hint="optional link, shown at the top of the page">
          <input type="url" value={v.source_url ?? ""} onInput={set("source_url")} placeholder="https://" />
        </Field>
        <Field label="Directory" hint="optional, under the knowledge root">
          <input value={v.dir ?? ""} onInput={set("dir")} placeholder="runbooks" />
        </Field>
      </div>
      {props.replaceable && (
        <Replaces
          ids={v.supersedes ?? []}
          onChange={(supersedes) => {
            if (session !== null) wrote.current = true;
            setV((cur) => ({ ...cur, supersedes }));
          }}
          typed={replacing}
          onTyped={setReplacing}
          loadPages={props.replaceable}
        />
      )}
      {props.describes && (
        <TruthQuestion
          value={v.source_of_truth ?? ""}
          onChange={(source_of_truth) => {
            if (session !== null) wrote.current = true;
            setV((cur) => ({ ...cur, source_of_truth }));
          }}
          code={caps?.mode === "github"}
        />
      )}
      {props.describes && caps?.mode === "github" && (
        <SourceFiles
          value={{ ...NO_FILES, add: v.sources ?? [] }}
          onChange={({ add }) => {
            if (session !== null) wrote.current = true;
            setV((cur) => ({ ...cur, sources: add }));
          }}
          typed={typedFile}
          onTyped={setTypedFile}
          host={caps.github_host}
          own={ownOf(caps)}
        />
      )}
      {!local && (
        <Field label="Why it's needed" hint="goes in the PR">
          <input ref={whyField} value={v.reason} onInput={set("reason")} required />
        </Field>
      )}
      <details>
        <summary>Preview</summary>
        <div class="dw-preview">{preview}</div>
      </details>
      <div class="dw-note">
        {local ? (
          <>It's saved in the folder as a draft, so agents won't cite it until someone on its owning team verifies it.</>
        ) : (
          <>
            It opens as a draft PR{caps?.repo ? ` on ${caps.repo}` : ""}. Once the PR exists, everyone who can read the repository can read it,
            whatever its audience. The page is a draft, so agents won't cite it until, once the PR is merged, someone on its owning team verifies it and their verify PR is merged too.
          </>
        )}
      </div>
      {withheld.length > 0 && (
        <div class="dw-note dw-error" role="alert">
          The {withheld.join(" and the ")} can't hold {RESTRICTED_PLACEHOLDER}, which stands in for a link you can't see. Take it out, or write something in its place.
        </div>
      )}
      {/* A copy reads its page again each time, so a clean session would be refused the same way. */}
      {error ? props.draftName ? <ErrorNotice error={error} /> : <WriteError error={error} /> : null}
      {error instanceof DocsworthError && error.code === "session_expired" && <div class="dw-note">{SESSION_ENDED_HINT}</div>}
      {done && <PrDone result={done} what={`Drafted ${done.id}`} team={v.owner_team} />}
      {done?.similar && props.navigate && <CloseTo pages={done.similar} navigate={props.navigate} local={local} />}
      <div class="dw-actions">
        <button type="submit" disabled={!ready || busy} {...(props.saveKey && { title: `${local ? "Save as a draft" : "Open a draft PR"} (${shortcutLabel("save")})`, "aria-keyshortcuts": shortcutAria("save"), "aria-describedby": "dw-capture-why" })}>
          {local ? (busy ? "Saving…" : "Save as a draft") : busy ? "Opening the PR…" : "Open a draft PR"}
        </button>
        {props.onCancel && (
          <button type="button" class="secondary" disabled={busy} onClick={cancel}>
            Cancel
          </button>
        )}
      </div>
      {props.saveKey && (
        <SaveLine
          id="dw-capture-why"
          line={busy ? "" : missing.join(" ") || `Ready to ${local ? "save" : "open the PR"}.`}
          // As the button does it: the browser checks the fields first.
          save={ready ? () => whole.current?.requestSubmit() : null}
          unmet={() => missing.length === 1 && missing[0] === askWhy && whyField.current?.focus()}
          came={busy ? null : (error ?? done)}
        />
      )}
    </form>
  );
}

/** A section added to the end of a page, as a PR (propose_edit with append). */
export function AppendForm(props: { caps: Capabilities | null; pageTitle: string; ownerTeam?: string; initial?: string; onSubmit: (append: string, reason: string) => Promise<WriteResult> }) {
  const local = props.caps?.mode === "local";
  const [text, setText] = useState(props.initial ?? "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<WriteResult | null>(null);
  const blocked = writeBlocked(props.caps, "propose_edit");
  const why = local ? NO_REASON : reason.trim();
  const submit = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (blocked || busy || !text.trim() || !why) return;
    setBusy(true);
    setError(null);
    try {
      setDone(await props.onSubmit(text, why));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="dw-form" onSubmit={submit} aria-label={`Add to ${props.pageTitle}`}>
      {blocked && <div class="dw-note">Adding is off here: {blocked}.</div>}
      <Field label={`Add to “${props.pageTitle}”`} hint="markdown, added at the end">
        <textarea value={text} onInput={(e) => setText(e.currentTarget.value)} />
      </Field>
      {!local && (
        <Field label="Why" hint="goes in the PR">
          <input value={reason} onInput={(e) => setReason(e.currentTarget.value)} />
        </Field>
      )}
      {error ? <WriteError error={error} /> : null}
      {done && <PrDone result={done} what="Proposed" team={props.ownerTeam} />}
      <div>
        <button type="submit" disabled={Boolean(blocked) || busy || !text.trim() || !why}>
          {local ? (busy ? "Saving…" : "Add it") : busy ? "Opening the PR…" : "Propose the addition"}
        </button>
      </div>
    </form>
  );
}

/** A link the server gave for a change: GitHub's, over https, or none. */
const httpsOnly = (url: string) => (/^https:\/\/[^\s<>"']+$/.test(url) ? url : null);

/**
 * What verify found of the page's sources. A record moves the pins at once, with no PR to hold
 * them, and `stale` no longer reports a change it moved past: so the owner sees each change, and
 * each pin it couldn't move, here.
 */
function SourceNotes({ sources }: { sources: VerifiedSources }) {
  const notes = [
    ...sources.repinned.flatMap((p) => {
      if (p.change?.state === "changed") {
        const href = httpsOnly(p.change.compare_url);
        return [
          <li>
            {p.path} in {p.repo} changed since the version the page named
            {href && (
              <>
                {": "}
                <a href={href} target="_blank" rel="noopener noreferrer">
                  the change
                </a>
              </>
            )}
            . Check the page against it, and propose an edit if it no longer matches.
          </li>,
        ];
      }
      if (p.change?.state === "unchecked")
        return [
          <li>
            {p.path} in {p.repo}: whether it changed couldn't be read ({p.change.reason}). Check the page against the {p.folder ? "folder" : "file"} by hand.
          </li>,
        ];
      return [];
    }),
    ...sources.left.map((l) => <li>{"repo" in l ? `Left the pin of ${l.path} in ${l.repo}: ${l.reason}.` : `Left a source's pin: ${l.reason}.`}</li>),
  ];
  return notes.length ? <ul class="dw-source-notes">{notes}</ul> : null;
}

/** A verification recorded (verify on a canonical page): no PR, the record's link, and what it found of the sources. */
function RecordDone({ result, shown }: { result: RecordResult; shown: boolean }) {
  const href = httpsOnly(result.recorded.url);
  return (
    <div class="dw-note" role="status">
      Verified today:{" "}
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer">
          the record
        </a>
      ) : (
        "the record"
      )}{" "}
      is on the {result.recorded.branch} branch, and the page's review date is renewed.{shown ? "" : " Reload the page to see its new date."}
      {result.sources && <SourceNotes sources={result.sources} />}
    </div>
  );
}

/** What a verify did. `shown`: the page on screen, if it's this one, shows it already. */
export function VerifyDone({ title, result, shown }: { title: string; result: VerifyResult; shown: boolean }) {
  if ("recorded" in result) return <RecordDone result={result} shown={shown} />;
  if (!result.applied) return <PrDone result={result} what="Verification opened" />;
  return (
    <div class="dw-note" role="status">
      Verified: “{title}” is canonical, reviewed today.{shown ? "" : " Reload the page to see it."}
      {"sources" in result && result.sources ? <SourceNotes sources={result.sources as VerifiedSources} /> : null}
    </div>
  );
}

/**
 * For the page's owners: confirm it's still true as it stands (verify). A canonical page's
 * verification is a record, with no PR; a draft's is a PR that sets its review date, for its team
 * to merge. The server refuses anyone not on the owning team, and says so.
 *
 * `onVerified` runs after a verification that changed the page in place (a record, or a local
 * write), once its result shows: the host shows the page as it is now, and says whether it could.
 * The result asks for a reload when there's no host to, or it couldn't.
 */
export function VerifyAction(props: {
  caps: Capabilities | null;
  page: { title: string; owner_team: string; status?: string; verified?: WaitingChange };
  onVerify: () => Promise<VerifyResult>;
  onVerified?: () => Promise<boolean>;
  /** Shown above the question, once it's asked for. */
  first?: ComponentChildren;
}) {
  const local = props.caps?.mode === "local";
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<VerifyResult | null>(null);
  // The page as it is now couldn't be shown (onVerified said so, or failed).
  const [unshown, setUnshown] = useState(false);
  const blocked = writeBlocked(props.caps, "verify");
  const records = props.page.status === undefined || props.page.status === "canonical";
  if (done) return <VerifyDone title={props.page.title} result={done} shown={Boolean(props.onVerified) && !unshown} />;
  const verify = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await props.onVerify();
      setDone(result);
      // A PR changes nothing until it merges; a record or a local write already has.
      if (props.onVerified && ("recorded" in result || result.applied)) setUnshown(!(await props.onVerified().catch(() => false)));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" class="secondary dw-verify" disabled={Boolean(blocked) || busy || asking} onClick={() => setAsking(true)}>
        Verify (still true)
      </button>
      {blocked && <span class="dw-muted">Verifying is off here: {blocked}.</span>}
      {asking && !blocked && props.first}
      {asking && !blocked && (
        <div class="dw-note dw-confirm">
          {props.page.status === "deprecated" ? (
            // Verify refuses a deprecated page in every mode, so there's nothing to confirm.
            <>
              “{props.page.title}” is deprecated, and verifying doesn't make a deprecated page citable again. To bring it back, edit it and set its status.{" "}
            </>
          ) : local ? (
            <>
              {props.page.verified
                ? `Confirm that “${props.page.title}” is still true with the change made since it was verified on ${props.page.verified.last_verified}, as you see it here. This makes it canonical, so agents cite this version from now on, and sets its review date to today, in the folder.`
                : `Confirm that “${props.page.title}” is still true, as you see it here. This makes it canonical, so agents cite it again, and sets its review date to today, in the folder.`}{" "}
              If it changed since you opened it, you'll be asked to reload it first. Only members of {props.page.owner_team} can do this.{" "}
              <button type="button" disabled={busy} onClick={verify}>
                {busy ? "Verifying…" : "Verify it"}
              </button>{" "}
            </>
          ) : records ? (
            <>
              Confirm that “{props.page.title}” is still true as it stands. This records that you verified it today, on its own branch, and renews its review date at
              once: no PR, and nothing on the page changes. If someone changed it since you opened it, you'll be asked to read it again first. Only members of {props.page.owner_team} can do this.{" "}
              <button type="button" disabled={busy} onClick={verify}>
                {busy ? "Recording…" : "Record that it's still true"}
              </button>{" "}
            </>
          ) : (
            <>
              Confirm that “{props.page.title}” is still true as it stands. This opens a PR that makes it canonical, so agents can cite it once it's merged, and sets its review date to today, for {props.page.owner_team} to merge;
              only members of {props.page.owner_team} can do this.{" "}
              <button type="button" disabled={busy} onClick={verify}>
                {busy ? "Opening the PR…" : "Open the verify PR"}
              </button>{" "}
            </>
          )}
          <button type="button" class="secondary" disabled={busy} onClick={() => setAsking(false)}>
            Not now
          </button>
        </div>
      )}
      {error ? <ErrorNotice error={error} /> : null}
    </>
  );
}

/**
 * Local mode, for the page's owners: discard the change waiting on it, so the version verified
 * before it is the page again (ui_discard). Only at the versions shown, which the host sends; the
 * server refuses anyone not on the owning team, and says so. `onDiscarded`, as VerifyAction's.
 */
export function DiscardAction(props: {
  caps: Capabilities | null;
  page: { title: string; owner_team: string; verified: WaitingChange };
  onDiscard: () => Promise<DiscardResult>;
  onDiscarded?: () => Promise<boolean>;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<DiscardResult | null>(null);
  const [unshown, setUnshown] = useState(false);
  const blocked = writeBlocked(props.caps, "ui_discard");
  if (done)
    return (
      <div class="dw-note" role="status">
        Discarded: “{props.page.title}” is the version verified on {done.last_verified} again.{props.onDiscarded && !unshown ? "" : " Reload the page to see it."}
      </div>
    );
  const discard = async () => {
    setBusy(true);
    setError(null);
    try {
      setDone(await props.onDiscard());
      if (props.onDiscarded) setUnshown(!(await props.onDiscarded().catch(() => false)));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" class="secondary" disabled={Boolean(blocked) || busy || asking} onClick={() => setAsking(true)}>
        Discard the change…
      </button>
      {blocked && <span class="dw-muted">Discarding is off here: {blocked}.</span>}
      {asking && !blocked && (
        <div class="dw-note dw-confirm">
          Discard the change made to “{props.page.title}” since it was verified on {props.page.verified.last_verified}? The page goes back to that version, in the folder,
          and the change is taken out of it; files the change attached stay beside the page. If either changed since you opened the page, you'll be asked to reload it
          first. Only members of {props.page.owner_team} can do this.{" "}
          <button type="button" disabled={busy} onClick={discard}>
            {busy ? "Discarding…" : "Discard it"}
          </button>{" "}
          <button type="button" class="secondary" disabled={busy} onClick={() => setAsking(false)}>
            Not now
          </button>
        </div>
      )}
      {error ? <ErrorNotice error={error} /> : null}
    </>
  );
}
