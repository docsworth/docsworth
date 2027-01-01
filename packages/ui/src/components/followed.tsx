import { useState } from "preact/hooks";
import type { Followed } from "../types.js";
import { WriteError } from "./start-again.js";

// Who followed the page and found that it worked (`ui_followed`), as its comments came with it. Under the page's date, and beside
// Verify, whose person is asked whether the page is still true. It decides nothing by itself.

/** A day, which has no time to show in anyone's own zone. */
const Day = ({ on }: { on: string }) => <time class="dw-num">{on}</time>;

/** What's said of it: of the page's text as it is now, or, where nobody has followed that, of an earlier one. */
export function FollowedLine({ followed: { now, before } }: { followed: Followed }) {
  if (now)
    return (
      <p class="dw-muted dw-followed">
        {now.people === 1 ? (
          <>
            {now.last.by} followed this page as it is now on <Day on={now.last.on} />, and it worked.
          </>
        ) : (
          <>
            {now.people}
            {now.more && " or more"} people followed this page as it is now, and it worked: last {now.last.by}, on <Day on={now.last.on} />.
          </>
        )}
      </p>
    );
  return before ? (
    <p class="dw-muted dw-followed">
      Last followed on <Day on={before.on} /> by {before.by}, before its text last changed.
    </p>
  ) : null;
}

/** "It worked", for whoever has followed the page, or what they said and the way to take it back. */
export function ItWorked({ mine, say, onFailed, repo, guests = false }: { /** The repository on GitHub it's kept in, whose every reader can find it there. */ repo?: string; /** A team server's guests are shown it too, on the pages they see. */ guests?: boolean; /** The day they last said so, of the page as it is now. */ mine?: string; say: (undo: boolean) => Promise<void>; /** Something didn't: opens the comments' box on a problem. */ onFailed?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const press = async (undo: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await say(undo);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="dw-steps dw-it-worked" role="group" aria-label="Did it work?">
      {mine ? (
        <>
          <span role="status">
            You said on <Day on={mine} /> that it worked.
          </span>
          {/* Followed again since, with the page as it was. The same day, there's nothing more to say. */}
          {mine !== new Date().toISOString().slice(0, 10) && (
            <button type="button" disabled={busy} onClick={() => void press(false)}>
              It worked again
            </button>
          )}
          <button type="button" class="secondary" disabled={busy} onClick={() => void press(true)}>
            Take it back
          </button>
        </>
      ) : (
        <>
          <span>Did it work?</span>
          <button type="button" disabled={busy} onClick={() => void press(false)}>
            {busy ? "Saying so\u2026" : "It worked"}
          </button>
          {onFailed && (
            <button type="button" class="secondary" disabled={busy} onClick={onFailed}>
              Something didn't
            </button>
          )}
          <span class="dw-muted">{repo ? `Anyone who can read ${repo} on GitHub can see your name and the day${guests ? ", and so can guests of a team server on the pages they see" : ""}.` : "Saying so shows your name and the day to everyone who can see this page."}</span>
        </>
      )}
      {error ? <WriteError error={error} /> : null}
    </div>
  );
}
