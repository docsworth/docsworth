import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { type DocsworthClient, DocsworthError } from "../client.js";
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

export interface Kept<T> {
  data?: T;
  error?: unknown;
  /** An answer is on its way: nothing yet, or the last one still up. */
  busy: boolean;
  /** What was last asked: "Show them" once, and later asks keep it. */
  args: Record<string, unknown>;
  /** Asks again, with these arguments. */
  ask: (args: Record<string, unknown>) => void;
}

/**
 * A list a view asks for beside its own call, whose last answer stays up while the next one comes
 * ("Show all", "Show them"). It's first asked, with `first`, once `ready` is true, and not again
 * when that changes: a view that asks its own call again doesn't ask this one again. A session that
 * ended reloads the page, as in useCall.
 */
export function useKept<T>(client: DocsworthClient, tool: string, first: Record<string, unknown>, ready = true): Kept<T> {
  const [args, setArgs] = useState(first);
  // The last answer, and the question it answers: busy until that's the one asked now.
  const [got, setGot] = useState<{ to?: Record<string, unknown>; data?: T; error?: unknown }>({});
  const busy = got.to !== args;
  const started = useRef(false);
  if (ready) started.current = true;
  // A layout effect, for its cleanup: it runs as the view unmounts, not a frame later.
  useLayoutEffect(() => {
    if (!started.current) return;
    let live = true;
    client.call<T>(tool, args).then(
      (data) => live && setGot({ to: args, data }),
      (error: unknown) => {
        if (!live) return;
        if (error instanceof DocsworthError && error.code === "session_expired") location.reload();
        setGot(({ data }) => ({ to: args, data, error }));
      },
    );
    return () => {
      live = false;
    };
  }, [started.current, args]);
  return { data: got.data, error: busy ? undefined : got.error, busy, args, ask: (next) => setArgs({ ...next }) };
}

export function Loaded<T>({ call, children }: { call: Call<T>; children: (data: T) => ComponentChildren }) {
  if (call.error) return <ErrorNotice error={call.error} />;
  if (call.loading || call.data === undefined) return <p class="dw-muted">Loading…</p>;
  return <>{children(call.data)}</>;
}
