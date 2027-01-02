import { useEffect, useRef, useState } from "preact/hooks";
import type { DocsworthClient } from "../client.js";

// GitHub can't be reached, and the server answers from the pages everyone may read
// (`policy.github_unreachable`). A list then lacks a team's pages, and a page someone knows is there
// isn't found: the bar says why, on every screen, for as long as the last answer said so.

/** How often the server is asked whether GitHub is back, while the tab is looked at: nobody may be clicking. */
export const ASK_OUTAGE_MS = 30_000;

/** Since when GitHub can't be reached, by the server's last answer; null while it can, and for a client that can't say (some stand-ins). */
export function useOutage(client: Pick<DocsworthClient, "call"> & Partial<Pick<DocsworthClient, "outage" | "onOutage">>): string | null {
  const [since, setSince] = useState(client.outage ?? null);
  useEffect(() => {
    setSince(client.outage ?? null); // an answer may have come before this began to listen
    return client.onOutage?.(setSince);
  }, [client]);
  return since;
}

/** The time, and the day where it isn't today. */
const when = (iso: string) => {
  const at = new Date(iso);
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString(undefined, { hour: "numeric", minute: "2-digit", ...(today ? {} : { month: "short", day: "numeric" }) });
};

export function OutageBar(props: {
  client: DocsworthClient;
  /** The screen that's up: once another is, it was read with GitHub there. */
  screen: string | number;
  /** GitHub is back: what the app keeps of who this is is out of date. */
  onBack?: () => void;
  /** Reads the screen again. Without it nothing is offered: on a screen with something typed, it would be lost. */
  onAgain?: () => void;
}) {
  const { client, screen } = props;
  const since = useOutage(client);
  /** The screen that was read while GitHub was away. */
  const [stale, setStale] = useState<string | number | null>(null);
  const was = useRef<string | null>(since);
  useEffect(() => {
    if (since === null && was.current !== null) {
      setStale(screen);
      props.onBack?.();
    }
    was.current = since;
    if (since === null) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") client.call("ui_capabilities").catch(() => {}); // its answer says, as every one does
    }, ASK_OUTAGE_MS);
    return () => clearInterval(timer);
  }, [since]);
  if (since !== null)
    return (
      <div class="dw-note dw-outage" role="status">
        <strong>GitHub can't be reached</strong> (since {when(since)}). Until it answers, you see only the pages everyone may read, as they are on this computer. Your teams' own pages are closed, and nothing can be changed.
      </div>
    );
  if (stale !== screen || !props.onAgain) return null;
  return (
    <div class="dw-note" role="status">
      GitHub answers again. This screen was read without it.{" "}
      <button
        type="button"
        class="secondary"
        onClick={() => {
          setStale(null);
          props.onAgain!();
        }}
      >
        Read it again
      </button>
    </div>
  );
}
