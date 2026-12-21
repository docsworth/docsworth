import { useEffect, useRef, useState } from "preact/hooks";
import type { ConnectView, Connector } from "./connect.js";

// The Connect button, the wait for the browser's connection or for Allow in Docsworth's dialog,
// and what happened. Shared by the
// options page and the side panel. It shows only its own words, and the port it talks to: never
// anything from a page.

export function useConnector(make: (onView: (v: ConnectView) => void) => Connector, onConnected?: () => void) {
  const [view, setView] = useState<ConnectView>({ kind: "idle" });
  const connector = useRef<Connector | null>(null);
  useEffect(() => {
    const c = make((v) => {
      setView(v);
      if (v.kind === "connected") onConnected?.();
    });
    connector.current = c;
    void c.resume();
    return () => c.stop();
  }, []);
  return { view, connect: () => void connector.current?.connect(), cancel: () => connector.current?.cancel() ?? Promise.resolve() };
}

/**
 * While `active`, tries `attempt` every `ms`, reporting each result, until one is done: the
 * kept token proven again on a schedule, so the right serve coming back reconnects without
 * pairing again, and what the page says stays current meanwhile.
 */
export function useRetry<R>(active: boolean, attempt: () => Promise<R>, onResult: (r: R) => void, isDone: (r: R) => boolean, ms = 5000) {
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let out = false; // an attempt still unanswered: skip the tick rather than stack another
    const timer = setInterval(() => {
      if (out) return;
      out = true;
      void attempt().then(
        (r) => {
          out = false;
          if (stopped) return;
          if (isDone(r)) {
            stopped = true;
            clearInterval(timer);
          }
          onResult(r);
        },
        () => void (out = false),
      );
    }, ms);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [active]);
}

export function ConnectBox({ view, connect, cancel }: { view: ConnectView; connect: () => void; cancel: () => unknown }) {
  if (view.kind === "waiting")
    return (
      <div class="dw-connect">
        <p class="dw-pair-waiting" role="status" data-pair-waiting>
          Click <strong>Allow</strong> in the Docsworth dialog for port {view.port}. If you don't see it, it may be behind a full-screen window or on another desktop.
        </p>
        {/* Connect again closes that dialog and shows a new one. */}
        <button type="button" onClick={connect}>
          Connect again
        </button>{" "}
        <button type="button" class="secondary" onClick={cancel}>
          Cancel
        </button>
      </div>
    );
  if (view.kind === "connected")
    return (
      <div class="dw-connect">
        <p role="status">Connected.</p>
      </div>
    );
  return (
    <div class="dw-connect">
      <p class="dw-muted">Connect uses this browser's Docsworth connection when it has one; otherwise click Allow in the dialog that opens.</p>
      <button type="button" onClick={connect} disabled={view.kind === "starting"}>
        {view.kind === "starting" ? "Connecting…" : "Connect"}
      </button>
      {/* While it asks the browser, which can take seconds: Cancel ends that, keeping nothing. */}
      {view.kind === "starting" && (
        <>
          {" "}
          <button type="button" class="secondary" onClick={cancel}>
            Cancel
          </button>
        </>
      )}
      {view.kind === "error" && (
        <p class="dw-error" role="alert">
          {view.message}
        </p>
      )}
    </div>
  );
}
