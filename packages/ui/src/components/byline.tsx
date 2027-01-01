import { Fragment } from "preact";
import { useState } from "preact/hooks";
import type { DocsworthClient } from "../client.js";
import type { HistoryEntry, PageByline } from "../types.js";
import { saidWords } from "../../../../src/core/words.js";
import { useCall } from "./call.js";

export { wordsIn } from "../../../../src/core/words.js";

// The line under a page's status in the web app: when it last changed and by whom, when it was
// created, who has changed it, and how long it is. A change isn't a verification: the verified
// date stays above, in PageMeta. Everything here is text nodes.

/** `Ana`, `Ana and Bo`, `Ana, Bo and 3 others`. */
function named(people: readonly string[]): string {
  if (people.length <= 2) return people.join(" and ");
  if (people.length === 3) return `${people[0]}, ${people[1]} and ${people[2]}`;
  return `${people[0]}, ${people[1]} and ${people.length - 2} others`;
}

/** Who a change in the history is by: `Ana, with an agent`, or `merged by Bo, written with an agent`. `by` goes before a name that isn't a merger's. */
export function whoMade({ author, merged, agent }: HistoryEntry, by = ""): string {
  return [author && `${merged ? "merged by " : by}${author}`, agent && `${merged ? "written " : ""}with an agent`].filter(Boolean).join(", ");
}

/** What `words` alone says, for a page with no history here (a mirrored one). */
export function PageLength({ words }: { words: number | null }) {
  return <p class="dw-byline">{words ? saidWords(words) : null}</p>;
}

/**
 * `words` is the rendered page's, once it's drawn. Its history is asked for on its own, and says
 * nothing where there's none. `comments` is how many threads are open under the page, once known.
 */
export function Byline({ client, id, words, comments = 0, onComments }: { client: DocsworthClient; id: string; words: number | null; comments?: number; onComments?: () => void }) {
  const [open, setOpen] = useState(false);
  const { data } = useCall(() => client.call<PageByline>("ui_byline", { id }), `byline:${id}`);
  const h = data?.checked ? data : null;
  const changed = h?.changed;
  // The people who changed it are worth a word where they aren't simply who changed it last.
  const people = h && (h.people.some((p) => !changed?.by.includes(p)) || (h.more_people && h.people.length > 0)) ? h.people : null;
  const parts = [
    changed && (
      <span class="dw-num">
        Changed {changed.date}
        {changed.by.length > 0 && ` by ${named(changed.by)}`}
        {changed.agent && ", with an agent"}
        {h.uncommitted && ", and on disk since"}
      </span>
    ),
    h?.text_by_agent && <span class="dw-num">Text written with an agent, {h.text_by_agent}</span>,
    h?.created && (
      <span class="dw-num">
        Created {h.created}
      </span>
    ),
    people && (
      <button type="button" class="dw-linklike" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {h!.more_people && "at least "}
        {people.length} {people.length === 1 ? "contributor" : "contributors"}
      </button>
    ),
    words ? <span>{saidWords(words)}</span> : null,
    comments > 0 && (
      <button type="button" class="dw-linklike" onClick={onComments}>
        {comments} open {comments === 1 ? "comment" : "comments"}
      </button>
    ),
  ].filter(Boolean);
  return (
    <div class="dw-byline">
      {parts.map((part, i) => (
        <Fragment key={i}>
          {i > 0 && <span>{"\u00B7"}</span>}
          {part}
        </Fragment>
      ))}
      {open && people && <div class="dw-byline-people">{people.join(", ")}</div>}
    </div>
  );
}
