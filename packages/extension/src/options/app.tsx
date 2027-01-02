import { type Capabilities, DocsworthClient, DocsworthError, ErrorNotice } from "@docsworth/ui";
import type { TargetedEvent } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ConnectBox, useConnector, useRetry } from "../connect-box.js";
import { type ConnectView, type Connector, MESSAGES } from "../connect.js";
import { type ProofResult, provingToken, unrecognised } from "../prove.js";
import { DEFAULT_SERVER, extensionServer, parsePairing, type Save, serverOrigin } from "../settings.js";
import { type Joined, TEAM, type TeamCheck } from "../team.js";

// Connecting the extension to Docsworth on this computer. Connect takes the browser's
// connection, when the web app in this Chrome has one (from-browser.ts), else asks serve to
// show its dialog, and the person clicks Allow. Advanced keeps the old way, for a server with
// no dialog (off macOS, or with no display): paste the link `docsworth serve` printed. Every
// way, the token is kept where pages and their scripts can't read it, and it's sent only to a
// server that proves it holds it. Or, in team mode, it joins a team's server with an invite
// link (team.ts): no pairing there, no hand-off from the browser, and its certificate proves it.

export type OptionsEnv = {
  extensionId: string;
  server: string;
  /** Proves the kept token against the server: whether this page opens connected. */
  check: () => Promise<ProofResult | "none">;
  /**
   * Reads the token store as the page acts (a click), and gives the save for what it then does:
   * Advanced's pasted link, or Disconnect (settings.ts's localSave). False: another page
   * connected or disconnected meanwhile, and nothing was kept or forgotten.
   */
  saving: () => Promise<Save>;
  connector: (onView: (v: ConnectView) => void) => Connector;
  /** For tests: the fetch the pasted link is checked with. */
  fetch?: typeof fetch;
  /** For tests: the client the connection test uses. */
  client?: (server: string, token: () => Promise<string>) => DocsworthClient;
  /** For tests: how often a kept token that didn't prove is tried again. */
  retryMs?: number;
  /** Calls back when a token was saved, here or in the panel; returns an unsubscribe. */
  onPaired?: (cb: () => void) => () => void;
  /** Joins a team's server with a pasted invite (team.ts's joinTeam): call it straight from the submit. */
  join?: (invite: string) => Promise<Joined>;
  /** When the kept server is a team's: who the kept token is, and Disconnect. */
  team?: {
    check: () => Promise<TeamCheck | { state: "none" }>;
    /**
     * Revokes the kept token on the server, then forgets it and goes back to Docsworth on this
     * computer (team.ts's forgetKept). False, changing nothing, when the server couldn't be told,
     * unless `anyway`.
     */
    disconnect: (anyway: boolean) => Promise<boolean>;
  };
  /**
   * A team server let go of when joining another, that couldn't be told to revoke its token: said
   * until dismissed, across the reload the switch makes.
   */
  unrevoked?: { hosts: string[]; dismiss: () => Promise<void> };
};

/** What a failed connection test means, in the words a person needs. */
export function explain(error: unknown, server: string, extensionId: string): string {
  if (error instanceof DocsworthError) {
    if (error.code === "unauthorized") return "The server didn't accept that token. `docsworth serve --print-token` shows the current one.";
    if (error.code === "forbidden") return `The server doesn't answer this extension yet. Start it with: docsworth serve --allow-extension ${extensionId}`;
    return error.message;
  }
  return `No docsworth serve answered at ${server}. Is it running, on that port?`;
}

export function Options({ env }: { env: OptionsEnv }) {
  const [kept, setKept] = useState<ProofResult | "none" | "checking">("checking");
  const [advanced, setAdvanced] = useState(false);
  // The address the kept token is for: what the page proves against and says, never the
  // form's unsaved field. A team's (https) only when the page was opened for one.
  const saved = (env.team ? extensionServer(env.server) : serverOrigin(env.server)) ?? DEFAULT_SERVER;
  const host = new URL(saved).host;
  const [login, setLogin] = useState<string | null>(null);
  // A team's server is asked who the token is (no proof: its certificate proves it); a local one proves it holds it.
  const check = async (): Promise<ProofResult | "none"> => {
    if (!env.team) return env.check();
    const r = await env.team.check();
    if (r.state === "ok") setLogin(r.login);
    return r.state;
  };
  const recheck = () => void check().then(setKept, () => setKept("unreachable"));
  useEffect(() => {
    recheck();
    return env.onPaired?.(recheck); // a token saved in the panel, too
  }, []);
  const pairing = useConnector(env.connector, () => setKept("ok"));
  // Not running, or not recognised: prove the kept token again on a schedule. A team server's
  // refusal is a revoke, which no retry undoes: only one that didn't answer is tried again.
  useRetry(kept === "unreachable" || (kept === "unrecognised" && !env.team), check, setKept, (r) => r === "ok" || r === "none", env.retryMs);
  useEffect(() => {
    if (pairing.view.kind === "error" && pairing.view.advanced) setAdvanced(true);
  }, [pairing.view]);

  const [server, setServer] = useState(env.server || DEFAULT_SERVER);
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: true; caps: Capabilities } | { ok: false; message: string } | null>(null);

  const submit = async (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    const parsed = parsePairing(pasted);
    const origin = serverOrigin(parsed?.server ?? server);
    if (!parsed || !origin) {
      setResult({ ok: false, message: !parsed ? "Paste the link docsworth serve printed, or its token (43 characters)." : "Docsworth runs at http://127.0.0.1:<port>; that address isn't one." });
      return;
    }
    setBusy(true);
    setResult(null);
    // The pasted token is sent only once the server proves it holds the same one.
    const token = provingToken(origin, async () => parsed.token, env.fetch ?? fetch.bind(globalThis));
    const client = env.client?.(origin, token) ?? new DocsworthClient({ url: origin, token, name: "docsworth-extension", fetch: env.fetch });
    try {
      // The store as the page acts: a page that connects or disconnects while the link is tested wins.
      const save = await env.saving();
      let caps: Capabilities | null = null;
      let failure: unknown = null;
      try {
        caps = await client.call<Capabilities>("ui_capabilities");
      } catch (err) {
        failure = err;
      }
      await client.close(); // the test's session is closed before anything is saved or said
      if (!caps) {
        setResult({ ok: false, message: explain(failure, origin, env.extensionId) });
        return;
      }
      if (!(await save(origin, parsed.token))) return setResult({ ok: false, message: MESSAGES.changed });
      setServer(origin);
      setPasted(""); // the token isn't kept in the form
      setKept("ok");
      setResult({ ok: true, caps });
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  // Joining a team's server with a pasted invite: shown on a click, so nothing outside Advanced
  // is a field until the person asks for one; open at once when the kept team token doesn't work.
  const [inviting, setInviting] = useState(false);
  const [invite, setInvite] = useState("");
  const [joining, setJoining] = useState(false);
  const [joined, setJoined] = useState<Joined | null>(null);
  const join = (e: TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!env.join) return;
    // Straight from the submit, with nothing awaited first: Chrome asks for the host permission
    // only while the click's gesture lasts.
    const run = env.join(invite);
    setInvite(""); // the link isn't kept in the form
    setJoining(true);
    setJoined(null);
    void run.then(
      (r) => {
        setJoined(r);
        if (r.ok) setKept("ok");
        if (r.ok && r.unrevoked) {
          const at = new URL(r.unrevoked).host;
          setLeftBehind((hosts) => (hosts.includes(at) ? hosts : [...hosts, at]));
        }
      },
      (err: unknown) => setJoined({ ok: false, message: err instanceof Error ? err.message : String(err) }),
    ).finally(() => setJoining(false));
  };
  const [unrevoked, setUnrevoked] = useState(false);
  const [leftBehind, setLeftBehind] = useState<string[]>(env.unrevoked?.hosts ?? []);
  const dismiss = () => void env.unrevoked?.dismiss().then(() => setLeftBehind([]));
  const leftNotice = leftBehind.length > 0 && (
    <div class="dw-error" role="alert">
      {leftBehind.map((at) => (
        <p key={at}>{TEAM.unrevoked(at)}</p>
      ))}
      {env.unrevoked && (
        <button type="button" class="secondary" onClick={dismiss}>
          Dismiss
        </button>
      )}
    </div>
  );

  /** Disconnect from a team's server: the token is revoked there first; then this extension goes back to Docsworth on this computer. */
  const leaveTeam = async (anyway = false) => {
    try {
      if (!(await env.team!.disconnect(anyway))) return setUnrevoked(true);
      setKept("none");
      setLogin(null);
      setUnrevoked(false);
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  };

  const disconnect = async () => {
    try {
      // The store as the page acts: a page that connects or disconnects before this one forgets wins.
      const save = await env.saving();
      await pairing.cancel(); // serve's dialog closes before the pairing records go
      if (!(await save(saved, null))) return setResult({ ok: false, message: MESSAGES.changed });
      setKept("none");
      setResult(null);
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  };

  const teamBox = env.join && (
    <section class="dw-team">
      <h2>Your team's server</h2>
      {!inviting && !(env.team && kept !== "ok" && kept !== "checking") ? (
        <p>
          If your team runs one Docsworth for everyone, its admin sends you an invite link.{" "}
          <button type="button" class="secondary" onClick={() => setInviting(true)}>
            Use an invite link
          </button>
        </p>
      ) : (
        <form class="dw-form" onSubmit={join}>
          <p class="dw-muted">Paste the invite link your team's Docsworth admin sent you. Chrome then asks to let the extension reach that server, and it connects as you.</p>
          <label>
            <span>Invite link</span>
            <input type="password" autocomplete="off" value={invite} onInput={(e) => setInvite(e.currentTarget.value)} placeholder="https://docs.example.com/#i=…" />
          </label>
          <div>
            <button type="submit" disabled={joining || !invite.trim()}>
              {joining ? "Connecting…" : "Connect with this invite"}
            </button>
          </div>
        </form>
      )}
      {joined?.ok && (
        <p class="dw-note" role="status">
          Connected to {new URL(joined.origin).host} as @{joined.login}.
        </p>
      )}
      {joined && !joined.ok && (
        <p class="dw-error" role="alert">
          {joined.message}
        </p>
      )}
    </section>
  );

  if (env.team)
    return (
      <main class="dw-main">
        <h1 class="dw-logo">Connect Docsworth</h1>
        <p class="dw-sub">The extension talks to your team's Docsworth at {host}.</p>
        {leftNotice}
        {kept === "ok" && <p role="status">{login ? `Connected to ${host} as @${login}.` : "Connected."}</p>}
        {kept === "unrecognised" && (
          <p class="dw-error" role="alert">
            {TEAM.refused(host)}
          </p>
        )}
        {kept === "unreachable" && (
          <p class="dw-error" role="alert">
            {TEAM.unreachable(host)}
          </p>
        )}
        {kept !== "none" && (
          <p>
            <button type="button" class="secondary" onClick={() => void leaveTeam()}>
              Disconnect
            </button>
          </p>
        )}
        {unrevoked && (
          <div class="dw-error" role="alert">
            <p>{host} didn't answer, so it wasn't told to revoke this extension's token. Try again once it answers, or forget the token here anyway: it may then still work wherever it was copied, until your admin revokes it.</p>
            <button type="button" class="secondary" onClick={() => void leaveTeam(true)}>
              Forget it here anyway
            </button>
          </div>
        )}
        {teamBox}
        {result && !result.ok && <ErrorNotice error={result.message} />}
      </main>
    );

  return (
    <main class="dw-main">
      <h1 class="dw-logo">Connect Docsworth</h1>
      <p class="dw-sub">The extension talks only to Docsworth on this computer.</p>
      {leftNotice}
      {kept === "ok" && <p role="status">Connected.</p>}
      {kept === "unrecognised" && (
        <p class="dw-error" role="alert">
          {unrecognised(saved).message}
        </p>
      )}
      {kept === "unreachable" && (
        <p class="dw-error" role="alert">
          {MESSAGES.notRunning}
        </p>
      )}
      {kept !== "ok" && kept !== "checking" && <ConnectBox {...pairing} />}
      {teamBox}
      <details class="dw-advanced" open={advanced} onToggle={(e) => setAdvanced((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>Advanced</summary>
        <p class="dw-muted">
          Without the dialog: start the server, then paste the link it printed, or the token from <code>docsworth serve --print-token</code>. A development build of the extension with
          another id also needs <code>docsworth serve --allow-extension {env.extensionId}</code>.
        </p>
        <form class="dw-form" onSubmit={submit}>
          <label>
            <span>Server</span>
            <input value={server} onInput={(e) => setServer(e.currentTarget.value)} placeholder={DEFAULT_SERVER} />
          </label>
          <label>
            <span>Link or token</span>
            <input type="password" autocomplete="off" value={pasted} onInput={(e) => setPasted(e.currentTarget.value)} placeholder="http://127.0.0.1:4747/#t=…" />
          </label>
          <div>
            <button type="submit" disabled={busy || !pasted.trim()}>
              {busy ? "Connecting…" : "Connect with this link"}
            </button>{" "}
            {kept !== "none" && (
              <button type="button" class="secondary" onClick={disconnect}>
                Disconnect
              </button>
            )}
          </div>
        </form>
        {result?.ok && (
          <div class="dw-note" role="status">
            Connected to {result.caps.repo ?? `${result.caps.org} (local)`}, {result.caps.mode === "github" ? `as @${result.caps.login}` : "in local mode"}.
          </div>
        )}
        {result && !result.ok && <ErrorNotice error={result.message} />}
      </details>
    </main>
  );
}
