import { createContext } from "preact";
import { useContext } from "preact/hooks";
import type { Capabilities } from "./types.js";

// A guest on a team server: someone with no GitHub account, let in by its admin. They read internal pages and comment
// on them, and the server answers them nothing else: not the repository's other files, nor its pull requests, nor any change
// to a page. So what asks for those isn't drawn for them, rather than drawn to say that it was refused.

/** Whether the person is a guest; null on a team server until it has said who they are, when nothing that a guest isn't answered is asked for yet. */
export const Guest = createContext<boolean | null>(false);
export const useGuest = (): boolean | null => useContext(Guest);

/** The person, as the app names them. */
export function personLabel(caps: Pick<Capabilities, "mode" | "login" | "guest">): string {
  return caps.guest ? `${caps.guest} (guest)` : caps.mode === "github" ? `@${caps.login}` : "local mode";
}
