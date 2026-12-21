import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { DocsworthError } from "../client.js";
import { ErrorNotice } from "./basics.js";

// Tool calls in a view, shared by the web app and the extension's side panel.

export type Call<T> = { data?: T; error?: unknown; loading: boolean };

/**
 * A tool call that reruns when `key` changes; the latest answer wins. A view whose session
 * ended reloads the page, so every view is read again in a new session (the client refuses
 * everything until then). A write form shows that error instead, keeping what was typed. A view
 * that has gone never reloads: the app may have moved on (another token, another mount), and a
 * live view's next call reloads if the session really ended. Gone is known at once: Preact runs
 * a layout effect's cleanup as the view unmounts, an effect's only a frame later.
 */
export function useCall<T>(run: () => Promise<T>, key: string): Call<T> {
  const [state, setState] = useState<Call<T>>({ loading: true });
  const gone = useRef(false);
  useLayoutEffect(
    () => () => {
      gone.current = true;
    },
    [],
  );
  useEffect(() => {
    let live = true;
    setState({ loading: true });
    run().then(
      (data) => live && setState({ data, loading: false }),
      (error: unknown) => {
        if (!live || gone.current) return;
        if (error instanceof DocsworthError && error.code === "session_expired") location.reload();
        setState({ error, loading: false });
      },
    );
    return () => {
      live = false;
    };
  }, [key]);
  return state;
}

export function Loaded<T>({ call, children }: { call: Call<T>; children: (data: T) => ComponentChildren }) {
  if (call.error) return <ErrorNotice error={call.error} />;
  if (call.loading || call.data === undefined) return <p class="dw-muted">Loading…</p>;
  return <>{children(call.data)}</>;
}
