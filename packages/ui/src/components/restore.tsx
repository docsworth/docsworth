import type { TargetedEvent } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { DocsworthClient } from "../client.js";
import type { Capabilities, HistoryVersion, WriteResult } from "../types.js";
import { AlsoSaid } from "./also-said.js";
import { ErrorNotice, type Navigate, Link } from "./basics.js";
import { NO_REASON, PrDone, writeBlocked } from "./forms.js";
import { compareHref } from "./rail.js";

// Putting an old version of a page back (ui_restore), from the version's own view: a pull request,
// or, in local mode, a draft. The server checks every rule again.

/** How many of the links that would be broken the form names. */
const BROKEN_SHOWN = 10;

/** `newest` is the page's newest commit, `now` the page's version when this one was opened: one changed since is refused. */
export function RestoreForm(props: { client: DocsworthClient; caps: Capabilities | null; id: string; sha: string; newest: string; data: HistoryVersion; now: string; navigate: Navigate }) {
  const { client, caps, id, sha, data } = props;
  const local = caps?.mode === "local";
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<WriteResult | null>(null);
  const why = local ? NO_REASON : reason.trim();
  const whyField = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  // The button that opened it is gone, and the keyboard's place with it. Never to "Restore it": a key held down would press it.
  useEffect(() => {
    if (open) (whyField.current ?? form.current)?.focus();
  }, [open]);
  const blocked = data.redacted ? "it links to pages you can't see, or that aren't there" : writeBlocked(caps, "ui_restore");
  if (done)
    return (
      <>
        <PrDone result={done} what="Restore proposed" />
        <AlsoSaid said={done} navigate={props.navigate} />
      </>
    );
  const submit = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (blocked || busy || !why) return;
    setBusy(true);
    setError(null);
    try {
      setDone(await client.call<WriteResult>("ui_restore", { id, at: sha, reason: why, version: props.now }));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  if (!open || blocked)
    return (
      <div class="dw-restore">
        <button type="button" class="secondary dw-small" disabled={Boolean(blocked)} onClick={() => setOpen(true)}>
          Restore this version…
        </button>
        {blocked && <span class="dw-muted"> You can't restore it here: {blocked}.</span>}
      </div>
    );
  const more = data.broken.length - BROKEN_SHOWN;
  return (
    <form ref={form} class="dw-form dw-restore" tabIndex={-1} onSubmit={submit} aria-label="Restore this version">
      <p>
        {local ? "Puts" : "Opens a pull request that puts"} the page's text, title and description back to this version{local && ", as a draft until someone on its owning team verifies it"}. Everything
        else stays as it is today, its owner, audience and verified date included.{" "}
        {!data.uncommitted && props.newest !== sha && (
          <Link href={compareHref(id, props.newest, sha)} navigate={props.navigate}>
            See what would change
          </Link>
        )}
      </p>
      {local && data.uncommitted && <p>Today's page has changes that aren't committed. This replaces them, and its history can't bring them back.</p>}
      {data.attachments > 0 && <p>Its images and files don't come back with it: the page would show the ones there now.</p>}
      {data.broken.length > 0 && (
        <div>
          <p>{data.broken.length === 1 ? "One link in it leads" : `${data.broken.length} links in it lead`} nowhere now, or to another page:</p>
          <ul>
            {data.broken.slice(0, BROKEN_SHOWN).map((link) => (
              <li key={link}>
                <code>{link}</code>
              </li>
            ))}
            {more > 0 && <li>and {more} more</li>}
          </ul>
        </div>
      )}
      {data.broken_cut && <p>It links more files than are looked for, so there may be others.</p>}
      {!local && (
        <label>
          <span>
            Why<span class="dw-muted"> · goes in the PR</span>
          </span>
          <input ref={whyField} value={reason} onInput={(e) => setReason(e.currentTarget.value)} />
        </label>
      )}
      {error ? <ErrorNotice error={error} /> : null}
      <div>
        <button type="submit" disabled={busy || !why}>
          {local ? (busy ? "Restoring…" : "Restore it") : busy ? "Opening the PR…" : "Propose the restore"}
        </button>{" "}
        <button type="button" class="secondary" disabled={busy} onClick={() => setOpen(false)}>
          Not now
        </button>
      </div>
    </form>
  );
}
