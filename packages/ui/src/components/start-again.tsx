import { createContext } from "preact";
import { useContext, useState } from "preact/hooks";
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

/** Copies what someone has typed, where it can't be saved from here: it's page text, and theirs to take. */
export function CopyText({ text }: { text: string }) {
  const [said, setSaid] = useState("");
  const copy = () => {
    const asked = navigator.clipboard?.writeText(text) ?? Promise.reject(new Error("no clipboard"));
    void asked.then(
      () => setSaid("Copied."),
      () => setSaid("The browser didn't let it be copied: select all of the text, and copy it."),
    );
  };
  return (
    <>
      <button type="button" class="secondary dw-small" onClick={copy}>
        Copy your text
      </button>{" "}
      <span role="status">{said}</span>
    </>
  );
}

/**
 * This tab can't save here, for having shown pages of `teams`. What's typed doesn't come along: it may
 * be copied from those pages, and a draft is restored only in the session it was typed in.
 */
export function CannotSave({ teams, refused, typed }: { teams: readonly string[]; refused?: boolean; /** What's typed, to copy first. */ typed?: string }) {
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
      )}{" "}
      {typed !== undefined && <CopyText text={typed} />}
    </div>
  );
}

/** A refused write's error: for what this tab has read, the way on. Only where a clean session could make the same write. */
export function WriteError({ error, typed }: { error: unknown; typed?: string }) {
  const teams = teamsRead(error);
  return teams ? <CannotSave teams={teams} refused typed={typed} /> : <ErrorNotice error={error} />;
}
