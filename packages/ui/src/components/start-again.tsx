import { createContext } from "preact";
import { useContext } from "preact/hooks";
import { DocsworthError } from "../client.js";
import { ErrorNotice } from "./basics.js";

// What a person is told when this tab has shown them a team's pages, so the server won't let it write
// where other people read: why, in their words, and the way on, a session that has read nothing.

/** Ends this tab's session and loads it again in a new one. Given by the app that holds the session. */
export const StartAgain = createContext<(() => void) | null>(null);

/** The teams the server's refusal names (core's `refuseLeak`), or null where it refused something else. */
function teamsRead(error: unknown): string[] | null {
  const named = error instanceof DocsworthError && error.code === "forbidden" && /^this session read pages restricted to ([^;]+);/.exec(error.message)?.[1];
  return named ? named.split(", ").map((t) => t.replace(/^@[^/]*\//, "")) : null;
}

/**
 * This tab can't save here, for having shown pages of `teams`. What's typed doesn't come along: it may
 * be copied from those pages, and a draft is restored only in the session it was typed in.
 */
export function CannotSave({ teams, refused }: { teams: readonly string[]; refused?: boolean }) {
  const again = useContext(StartAgain);
  const one = teams.length === 1;
  return (
    <div class="dw-note" role={refused ? "alert" : "status"}>
      You can't save this from this tab: it has shown you pages that only the {one ? teams[0] : `${teams.slice(0, -1).join(", ")} and ${teams.at(-1)}`} {one ? "team" : "teams"} can see, and other people would see
      this. {again ? "Start again for a clean tab. What you've typed here won't come with you: copy it first, but nothing that came from those pages." : "Open a new tab, and save it there."}{" "}
      {again && (
        <button type="button" onClick={again}>
          Start again
        </button>
      )}
    </div>
  );
}

/** A refused write's error: for what this tab has read, the way on. Only where a clean session could make the same write. */
export function WriteError({ error }: { error: unknown }) {
  const teams = teamsRead(error);
  return teams ? <CannotSave teams={teams} refused /> : <ErrorNotice error={error} />;
}
