import { type Capabilities, DocsworthClient, DocsworthError, ErrorNotice } from "@docsworth/ui";
import type { TargetedEvent } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ConnectBox, useConnector, useRetry } from "../connect-box.js";
import { type ConnectView, type Connector, MESSAGES } from "../connect.js";
import { type ProofResult, provingToken, unrecognised } from "../prove.js";
import { DEFAULT_SERVER, parsePairing, serverOrigin } from "../settings.js";

// Connecting the extension to Docsworth on this computer. Connect asks serve to show its
// dialog; the person types the code shown here into it. Advanced keeps the old way, for a
// server with no dialog (off macOS, or with no display): paste the link `docsworth serve`
// printed. Either way the token is kept where pages and their scripts can't read it, and
// it's sent only to a server that proves it holds it.

export type OptionsEnv = {
  extensionId: string;
  server: string;
  /** Proves the kept token against the server: whether this page opens connected. */
  check: () => Promise<ProofResult | "none">;
  save: (server: string, token: string | null) => Promise<void>;
  connector: (onView: (v: ConnectView) => void) => Connector;
  /** For tests: the fetch the pasted link is checked with. */
  fetch?: typeof fetch;
  /** For tests: the client the connection test uses. */
  client?: (server: string, token: () => Promise<string>) => DocsworthClient;
  /** For tests: how often a kept token that didn't prove is tried again. */
  retryMs?: number;
  /** Calls back when a token was saved, here or in the panel; returns an unsubscribe. */
  onPaired?: (cb: () => void) => () => void;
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
  // form's unsaved field.
  const saved = serverOrigin(env.server) ?? DEFAULT_SERVER;
  const recheck = () => void env.check().then(setKept, () => setKept("unreachable"));
  useEffect(() => {
    recheck();
    return env.onPaired?.(recheck); // a token saved in the panel, too
  }, []);
  const pairing = useConnector(env.connector, () => setKept("ok"));
  // Not running, or not recognised: prove the kept token again on a schedule.
  useRetry(kept === "unreachable" || kept === "unrecognised", env.check, setKept, (r) => r === "ok" || r === "none", env.retryMs);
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
      await env.save(origin, parsed.token);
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

  const disconnect = async () => {
    await pairing.cancel(); // serve's dialog closes before the pairing records go
    try {
      await env.save(saved, null);
      setKept("none");
      setResult(null);
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <main class="dw-main">
      <h1>Connect Docsworth</h1>
      <p class="dw-sub">The extension talks only to Docsworth on this computer.</p>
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
