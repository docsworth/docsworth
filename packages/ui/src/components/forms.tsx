import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren, TargetedEvent } from "preact";
import { PAGE_TEMPLATES } from "../../../../src/core/templates.js";
import { DRAFT_PREFIX, type DraftStore, DraftKeeper, type Kept, keptAt, SESSION_ENDED_HINT } from "../drafts.js";
import { DocsworthError } from "../client.js";
import type { Capabilities, DraftResult, PageType, WriteResult } from "../types.js";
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

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "page";
const PREFIX: Record<DraftInput["type"], string> = { runbook: "rb", service: "svc", guide: "guide", policy: "pol" };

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

/** A PR a write opened: where it is, and that nothing changes until its owners merge it. */
export function PrDone({ result, what }: { result: WriteResult; what: string }) {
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
  const [keeper] = useState(() => (props.drafts ? new DraftKeeper<{ input: DraftInput; session: string | null }>(props.drafts, `${DRAFT_PREFIX}capture`) : null));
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
    `id: ${PREFIX[v.type]}-${slug(v.title)}-<12 random hex>`,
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
            ? `You were writing a page here at ${keptAt(offer.saved)} and didn't open a PR. Restore it, or discard it; writing here instead discards it. `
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
      <Field label="Why it's needed" hint="goes in the PR">
        <input value={v.reason} onInput={set("reason")} required />
      </Field>
      <details>
        <summary>Preview</summary>
        <div class="dw-preview">{preview}</div>
      </details>
      <div class="dw-note">
        It opens as a draft PR{caps?.repo ? ` on ${caps.repo}` : ""}. Once the PR exists, everyone who can read the repository can read it,
        whatever its audience. The page is a draft, so agents won't cite it until its owners make it canonical.
      </div>
      {error ? <ErrorNotice error={error} /> : null}
      {error instanceof DocsworthError && error.code === "session_expired" && <div class="dw-note">{SESSION_ENDED_HINT}</div>}
      {done && <PrDone result={done} what={`Drafted ${done.id}`} />}
      <div class="dw-actions">
        <button type="submit" disabled={!ready || busy}>
          {busy ? "Opening the PR…" : "Open a draft PR"}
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
export function AppendForm(props: { caps: Capabilities | null; pageTitle: string; initial?: string; onSubmit: (append: string, reason: string) => Promise<WriteResult> }) {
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
      <Field label="Why" hint="goes in the PR">
        <input value={reason} onInput={(e) => setReason(e.currentTarget.value)} />
      </Field>
      {error ? <ErrorNotice error={error} /> : null}
      {done && <PrDone result={done} what="Proposed" />}
      <div>
        <button type="submit" disabled={Boolean(blocked) || busy || !text.trim() || !reason.trim()}>
          {busy ? "Opening the PR…" : "Propose the addition"}
        </button>
      </div>
    </form>
  );
}

/**
 * For the page's owners: confirm it's still true as it stands, as a PR that sets its review date
 * to today (verify). The server refuses anyone not on the owning team, and says so.
 */
export function VerifyAction(props: { caps: Capabilities | null; page: { title: string; owner_team: string }; onVerify: () => Promise<WriteResult> }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<WriteResult | null>(null);
  const blocked = writeBlocked(props.caps, "verify");
  if (done) return <PrDone result={done} what="Verification opened" />;
  const verify = async () => {
    setBusy(true);
    setError(null);
    try {
      setDone(await props.onVerify());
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
          Confirm that “{props.page.title}” is still true as it stands. This opens a PR that sets its review date to today, for {props.page.owner_team} to merge;
          only members of {props.page.owner_team} can do this.{" "}
          <button type="button" disabled={busy} onClick={verify}>
            {busy ? "Opening the PR…" : "Open the verify PR"}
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
