import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren, TargetedEvent } from "preact";
import { draftSlug, NEW_PAGE_PREFIX } from "../../../../src/core/draft-name.js";
import { PAGE_TEMPLATES } from "../../../../src/core/templates.js";
import { draftKey, type DraftStore, DraftKeeper, type Kept, keptAt, SESSION_ENDED_HINT } from "../drafts.js";
import { DocsworthError } from "../client.js";
import type { Capabilities, DiscardResult, DraftResult, PageType, RecordResult, VerifiedSources, VerifyResult, WaitingChange, WriteResult } from "../types.js";
import { ErrorNotice } from "./basics.js";

export interface DraftInput {
  type: Exclude<PageType, "adr">;
  title: string;
  owner_team: string;
  acl?: string;
  dir?: string;
  description?: string;
  body: string;
  source_url?: string;
  reason: string;
}

const FIELDS = ["title", "owner_team", "acl", "dir", "description", "body", "source_url", "reason"] as const;
/** A kept draft over a fresh form: its text fields, and its type if it's one Capture offers. */
function restored(fresh: DraftInput, kept: Partial<Record<keyof DraftInput, unknown>>): DraftInput {
  const out: DraftInput = { ...fresh };
  for (const k of FIELDS) if (typeof kept[k] === "string") out[k] = kept[k] as string;
  if (typeof kept.type === "string" && Object.hasOwn(PAGE_TEMPLATES, kept.type)) out.type = kept.type as DraftInput["type"];
  return out;
}

/** Each type's template: a body that's still one of these hasn't been written yet. */
const TEMPLATES: ReadonlySet<string> = new Set(Object.values(PAGE_TEMPLATES));
/** The body for `type`: its template, unless something of the person's is there already. */
const bodyFor = (type: DraftInput["type"], body: string) => (!body.trim() || TEMPLATES.has(body) ? PAGE_TEMPLATES[type] : body);


/** Why a write tool can't be used here, or null when it can. */
export function writeBlocked(caps: Capabilities | null, tool: string): string | null {
  if (!caps) return "checking what this server allows…";
  if (!caps.writes) return caps.writes_off ?? "writes are off";
  if (!caps.write_tools.includes(tool)) return `the policy doesn't allow you \`${tool}\``;
  return null;
}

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
    </div>
  );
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
  /** Where an unsent page is kept so a reload doesn't lose it (the web app's: this tab's session storage). */
  drafts?: DraftStore | null;
  /** Cancel: the form is emptied and its draft dropped, then this (the web app leaves the screen). */
  onCancel?: () => void;
  /**
   * With `drafts`: the MCP session this tab is in, null until a call has been answered in one. A
   * draft kept in another session is only offered to discard (it holds none of that one's taint),
   * and none is offered, or kept, before the session is known.
   */
  session?: string | null;
  /** Whether the form holds writing a reload would lose (the web app keeps its session alive then). */
  onWritten?: (written: boolean) => void;
}) {
  const { caps, teams } = props;
  const local = caps?.mode === "local";
  // An empty body starts as the type's template (core's, which lints clean where the page lands).
  const fresh = (): DraftInput => {
    const start: DraftInput = { type: "runbook", title: "", owner_team: teams[0] ?? "", body: "", reason: "", acl: "internal", ...props.initial };
    return { ...start, body: bodyFor(start.type, start.body) };
  };
  const [v, setV] = useState<DraftInput>(fresh);
  // Each time the form replaces the body itself, rather than the person typing it.
  const [replaced, setReplaced] = useState(0);
  const replace = (next: DraftInput | ((cur: DraftInput) => DraftInput)) => {
    setV(next);
    setReplaced((n) => n + 1);
  };
  // The draft: offered back on return, kept while anything's written, gone once the PR opens
  // or the person cancels. Nothing here writes over one that's still on offer.
  const session = props.session ?? null;
  const [keeper] = useState(() => (props.drafts ? new DraftKeeper<{ input: DraftInput; session: string | null }>(props.drafts, draftKey("capture")) : null));
  const [offer, setOffer] = useState<Kept<{ input: DraftInput; session: string | null }> | null>(() => {
    const d = keeper?.read() ?? null;
    return d && d.input && typeof d.input === "object" && typeof d.input.body === "string" ? d : null;
  });
  const restorable = offer !== null && session !== null && offer.session === session;
  // Only the person's own writing declines an offer, never the form filling itself in (its
  // owner, once the capabilities arrive).
  const wrote = useRef(false);
  const written =
    ["title", "description", "source_url", "dir", "reason"].some((k) => Boolean((v[k as keyof DraftInput] as string | undefined)?.trim())) ||
    (Boolean(v.body.trim()) && !TEMPLATES.has(v.body)) ||
    (v.acl ?? "internal") !== "internal";
  useEffect(() => props.onWritten?.(written), [written]);
  // What the last PR opened from: kept no more, though the form still shows it. What's written
  // after it (a second page) is kept as the first was.
  const [sent, setSent] = useState<string | null>(null);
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
    if (written && JSON.stringify(v) !== sent) keeper.save({ input: v, session });
    else keeper.clear();
  }, [JSON.stringify(v), offer, sent, session]);
  // What leaving keeps: the form as it is now, unless an offer is still unanswered.
  const latest = useRef<{ input: DraftInput; session: string | null } | null>(null);
  latest.current = offer || session === null || !written || JSON.stringify(v) === sent ? null : { input: v, session };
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
    if (!v.owner_team && teams[0]) setV((cur) => ({ ...cur, owner_team: teams[0]! }));
  }, [teams.join(",")]);
  // From the form as it is now, not as this render saw it: two inputs before a render keep both.
  const set = (k: keyof DraftInput) => (e: TargetedEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    const value = e.currentTarget.value;
    if (session !== null) wrote.current = true; // writing declines only an offer that's on screen
    setV((cur) => ({ ...cur, [k]: value }));
  };
  const ready = !blocked && v.title.trim() && v.owner_team && v.body.trim() && v.reason.trim();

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
    const sending = JSON.stringify(v);
    try {
      const input: DraftInput = { ...v, title: v.title.trim(), reason: v.reason.trim() };
      for (const k of ["dir", "description", "source_url"] as const) if (!input[k]?.trim()) delete input[k];
      if (input.acl === "internal") delete input.acl;
      const result = await props.onSubmit(input);
      // Opened: that draft goes, and keeping starts again for whatever's written next. What the
      // screen last showed was what was sent: leaving now (the cleanup may run after this) keeps none of it.
      latest.current = null;
      keeper?.clear();
      keeper?.resume();
      setSent(sending);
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
    replace(fresh());
    props.onCancel?.();
  };

  const preview = [
    "---",
    `title: ${v.title || "…"}`,
    // The name the server tries first (core's draftSlug); it numbers it where that's taken.
    `id: ${NEW_PAGE_PREFIX[v.type]}-${draftSlug(v.title)}  # -2, -3 if a page has it`,
    `type: ${v.type}`,
    "status: draft",
    `owner_team: ${v.owner_team || "…"}`,
    "review_every: 90d",
    ...(v.acl && v.acl !== "internal" ? [`acl: ${v.acl}`] : []),
    ...(v.description ? [`description: ${v.description}`] : []),
    "---",
    ...(v.source_url ? [`> Captured from <${v.source_url}>.`, ""] : []),
    v.body || "…",
  ].join("\n");

  return (
    <form class="dw-form" onSubmit={submit}>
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
                replace(restored(fresh(), offer.input));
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
      <div class="dw-row">
        <Field label="Type">
          <select
            value={v.type}
            onChange={(e) => {
              const type = e.currentTarget.value as DraftInput["type"];
              if (session !== null) wrote.current = true;
              replace((cur) => ({ ...cur, type, body: bodyFor(type, cur.body) }));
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
      {TEMPLATES.has(v.body) && (
        <div class="dw-hint" role="note">
          The body is still the {v.type} template: replace each section's prompt, and delete the sections that don't apply.
        </div>
      )}
      <div class="dw-row">
        <Field label="Source" hint="optional link">
          <input type="url" value={v.source_url ?? ""} onInput={set("source_url")} placeholder="https://" />
        </Field>
        <Field label="Directory" hint="optional, under the knowledge root">
          <input value={v.dir ?? ""} onInput={set("dir")} placeholder="runbooks" />
        </Field>
      </div>
      <Field label="Why it's needed" hint={local ? undefined : "goes in the PR"}>
        <input value={v.reason} onInput={set("reason")} required />
      </Field>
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
      {error ? <ErrorNotice error={error} /> : null}
      {error instanceof DocsworthError && error.code === "session_expired" && <div class="dw-note">{SESSION_ENDED_HINT}</div>}
      {done && <PrDone result={done} what={`Drafted ${done.id}`} team={v.owner_team} />}
      <div class="dw-actions">
        <button type="submit" disabled={!ready || busy}>
          {local ? (busy ? "Saving…" : "Save as a draft") : busy ? "Opening the PR…" : "Open a draft PR"}
        </button>
        {props.onCancel && (
          <button type="button" class="secondary" disabled={busy} onClick={cancel}>
            Cancel
          </button>
        )}
      </div>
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
  const submit = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (blocked || busy || !text.trim() || !reason.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setDone(await props.onSubmit(text, reason.trim()));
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
      <Field label="Why" hint={local ? undefined : "goes in the PR"}>
        <input value={reason} onInput={(e) => setReason(e.currentTarget.value)} />
      </Field>
      {error ? <ErrorNotice error={error} /> : null}
      {done && <PrDone result={done} what="Proposed" team={props.ownerTeam} />}
      <div>
        <button type="submit" disabled={Boolean(blocked) || busy || !text.trim() || !reason.trim()}>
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
            {p.path} in {p.repo} changed since the page was last checked against it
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
            {p.path} in {p.repo}: whether it changed couldn't be read ({p.change.reason}). Check the page against the file by hand.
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
}) {
  const local = props.caps?.mode === "local";
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<VerifyResult | null>(null);
  // The page as it is now couldn't be shown (onVerified said so, or failed).
  const [unshown, setUnshown] = useState(false);
  const shown = Boolean(props.onVerified) && !unshown;
  const blocked = writeBlocked(props.caps, "verify");
  const records = props.page.status === undefined || props.page.status === "canonical";
  if (done)
    return "recorded" in done ? (
      <RecordDone result={done} shown={shown} />
    ) : done.applied ? (
      <div class="dw-note" role="status">
        Verified: “{props.page.title}” is canonical, reviewed today.{shown ? "" : " Reload the page to see it."}
        {"sources" in done && done.sources ? <SourceNotes sources={done.sources as VerifiedSources} /> : null}
      </div>
    ) : (
      <PrDone result={done} what="Verification opened" />
    );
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
      <button type="button" class="secondary" disabled={Boolean(blocked) || busy || asking} onClick={() => setAsking(true)}>
        Verify (still true)
      </button>
      {blocked && <span class="dw-muted">Verifying is off here: {blocked}.</span>}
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
              once: no PR, and nothing on the page changes. Only members of {props.page.owner_team} can do this.{" "}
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
