import { useRef, useState } from "preact/hooks";
import { plainText } from "../../../../src/core/search.js";
import { commentFragment, hashFor } from "../headings.js";
import type { CommentThread } from "../types.js";
import { Link, type Navigate } from "./basics.js";
import { refocus, Time } from "./comments.js";
import { pageHref } from "./rail.js";
import { WriteError } from "./start-again.js";

// The problems reported with a page that are still open, said where someone reading it sees them, and beside
// Verify. They're the page's comments as Comments shows them, so nothing is asked for here, and what adds to
// what this tab has read isn't here until its reader asks the comments for it.

export interface Problems {
  /** The last reported first. */
  open: readonly CommentThread[];
  /** Absent where the person may not. */
  resolve?: (t: CommentThread) => Promise<void>;
}

/** Characters of a report shown before it's gone to. */
const FIRST = 140;
/** Its first words, quoted, on one line; nothing where it has none. */
function firstWords(text: string): string {
  const said = [...plainText(text)];
  return said.length ? `\u201C${said.slice(0, FIRST).join("")}${said.length > FIRST ? "\u2026" : ""}\u201D` : "";
}
/** What's said of one its reader can't read, beside Verify: no more than that it's there. */
const UNREAD = "One whose text you can't see";
const by = (t: CommentThread) => (t.agent ? `by an agent for ${t.by}` : `by ${t.by}`);
const count = (n: number) => `${n} ${n === 1 ? "problem" : "problems"}`;

/** Above the page's text: that a problem is reported, by whom, when and in what words, and the way to it. Of one its reader can't read, that it's there. */
export function ProblemBanner({ problems: { open }, id, navigate }: { problems: Problems; id: string; navigate: Navigate }) {
  const last = open[0]!;
  const words = last.text === null ? "" : firstWords(last.text);
  const several = open.length > 1;
  return (
    <div class="dw-note dw-problem" role="status">
      <span class="dw-problem-said">
        <b>{several ? `${count(open.length)} reported` : "Problem reported"}</b>
        {last.text === null ? (
          " with this page"
        ) : (
          <>
            {several && ", the latest"} {by(last)}, <Time at={last.at} />
            {words && `: ${words}`}
          </>
        )}
      </span>
      <Link href={`${pageHref(id)}${hashFor(commentFragment(last.id))}`} navigate={navigate}>
        {several ? "See the latest" : "See it"}
      </Link>
    </div>
  );
}

/** How many are listed beside Verify, where there's more than one. */
const LISTED = 5;

/**
 * Beside Verify: that a problem is still open, which verifying leaves as it is, and Resolve. `go`: Verify is above the
 * text, in sight, so this stands for the banner too, with what each report says and the way to it.
 */
export function StillOpen({ problems: { open, resolve }, go }: { problems: Problems; go?: { id: string; navigate: Navigate } }) {
  const listed = open.length > 1 || go !== undefined;
  const box = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const settle = async (t: CommentThread) => {
    const near = box.current?.parentElement; // still there once the last of them has gone
    setBusy(true);
    setError(null);
    try {
      await resolve!(t);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
      refocus(() => near?.querySelector<HTMLElement>(".dw-still-open button:not(:disabled), button:not(:disabled)"));
    }
  };
  const action = (t: CommentThread) =>
    resolve && (
      <button type="button" class="dw-linklike" aria-label={t.text === null ? "Resolve a problem whose text you can't see" : `Resolve the problem reported ${by(t)}`} disabled={busy} onClick={() => void settle(t)}>
        Resolve
      </button>
    );
  return (
    <div ref={box} class="dw-still-open">
      {count(open.length)} {open.length === 1 ? "is" : "are"} still open: verifying the page doesn't resolve {open.length === 1 ? "it" : "them"}. {!listed && action(open[0]!)}
      {listed && (
        <ul>
          {open.slice(0, LISTED).map((t) => (
            <li key={t.id}>
              {t.text === null ? UNREAD : `${firstWords(t.text)} ${by(t)}`}{" "}
              {go && (
                <>
                  {t.text !== null && <Time at={t.at} />}
                  {t.text !== null && " "}·{" "}
                  <Link href={`${pageHref(go.id)}${hashFor(commentFragment(t.id))}`} navigate={go.navigate}>
                    See it
                  </Link>
                  {resolve && " · "}
                </>
              )}
              {action(t)}
            </li>
          ))}
        </ul>
      )}
      {open.length > LISTED && `The other ${open.length - LISTED} are under the page.`}
      {error ? <WriteError error={error} /> : null}
    </div>
  );
}
