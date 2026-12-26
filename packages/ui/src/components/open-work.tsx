import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { type DocsworthClient, DocsworthError } from "../client.js";
import { explicitId, hashFor } from "../headings.js";
import { pageRoute } from "../markdown.js";
import { headingIdFor } from "../search.js";
import type { MyChanges, OpenTaskList } from "../types.js";
import { Link, type Navigate } from "./basics.js";
import { type Kept, useKept } from "./call.js";
import { Others } from "./personal.js";

// The overview's work to finish: the person's changes that aren't in yet (`ui_my_changes`), and the
// open tasks on the pages they can see (`ui_tasks`). Both are asked for once the overview has come,
// since one asks GitHub and the other reads page text, and each only for what taints nothing until
// the person asks for more. Titles and tasks are text nodes, never HTML.

/** Pages with open tasks to ask for first: with their tasks, a screenful. */
const TASK_PAGES = 10;
/** The most either list gives. */
const ALL = 1000;

export interface OpenWork {
  changes: Kept<MyChanges>;
  tasks: KeptTasks;
}
/** The open tasks, and the button that looks through the pages left. */
interface KeptTasks extends Kept<OpenTaskList> {
  looking: boolean;
  further: () => void;
}

/** Both lists, asked for once `ready`. Called above anything the overview draws again, so asking it for more of its own asks neither again. */
export function useOpenWork(client: DocsworthClient, ready: boolean): OpenWork {
  return { changes: useKept(client, "ui_my_changes", {}, ready), tasks: useTasks(client, ready) };
}

/**
 * The open tasks. "Look further" asks until every page is looked through, each call as much as the
 * server reads at once: `left` is how many were left at the last one, so it stops where a call got no
 * further (the server's pages changed, and it began again). Kept here, above what's drawn again, so
 * that doesn't stop it.
 */
function useTasks(client: DocsworthClient, ready: boolean): KeptTasks {
  const kept = useKept<OpenTaskList>(client, "ui_tasks", { limit: TASK_PAGES }, ready);
  const { data, error, busy, args, ask } = kept;
  const unread = data?.unread ?? 0;
  const [left, setLeft] = useState<number | null>(null);
  const further = () => {
    setLeft(unread);
    ask(args);
  };
  useEffect(() => {
    if (left === null || busy) return;
    if (error || unread === 0 || unread >= left) return setLeft(null);
    further();
  }, [left, busy]);
  return { ...kept, looking: left !== null, further };
}

/** A server from before the tool has no such list to show. */
export const missing = (error: unknown) => error instanceof DocsworthError && /^Tool \S+ not found$/i.test(error.message.trim());
const why = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** "The first 10 of 42", and a button for the rest. */
function First({ shown, total, busy, onAll }: { shown: number; total: number; busy: boolean; onAll: () => void }) {
  if (total <= shown) return null;
  if (shown >= ALL) return <p class="dw-muted">The first {shown} of {total}.</p>;
  return (
    <p class="dw-muted">
      The first {shown} of {total}.{" "}
      <button type="button" class="secondary" disabled={busy} onClick={onAll}>
        Show all {total}
      </button>
    </p>
  );
}

const KIND = { propose: "change", verify: "verification", draft: "new page", move: "folder move" } as const;

/** The person's open pull requests, each by its page; in a folder, the drafts another team's person verifies. Nothing at all when there are none. */
export function YourChanges({ list, navigate }: { list: Kept<MyChanges>; navigate: Navigate }) {
  const { data, error, busy, ask } = list;
  if (missing(error)) return null;
  const section = (label: string, body: ComponentChildren) => (
    <section class="dw-your-changes" aria-labelledby="dw-your-changes">
      <h2 id="dw-your-changes">{label}</h2>
      {body}
      {Boolean(error) && <p class="dw-muted">Couldn't check: {why(error)}</p>}
    </section>
  );
  if (!data) return error ? section("Your open changes", null) : null;
  if (!data.checked) return section("Your open changes", <p class="dw-muted">Not checked: {data.why}.</p>);
  // Every audience's only once asked for: the server counts what it leaves out, and a later ask keeps the choice.
  const { args } = list;
  if ("folder" in data) {
    const { drafts, total, others } = data;
    if (!drafts.length && !others && !error) return null;
    return section(
      "Waiting to be verified",
      <>
        <p class="dw-muted">Agents don't cite these as they are now until someone on each page's team verifies them.</p>
        <ul class="dw-drafts">
          {drafts.map((p) => (
            <li key={p.id}>
              <Link href={pageRoute(p.id)} navigate={navigate}>
                {p.title}
              </Link>{" "}
              <span class="dw-muted">
                · {p.owner_team} · {p.waiting === "change" ? "changed since it was verified" : "a draft"}
                {p.changed && (
                  <>
                    {" "}
                    · <span class="dw-num">{p.changed}</span>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
        <First shown={drafts.length} total={total} busy={busy} onAll={() => ask({ ...args, limit: ALL })} />
        <Others n={others} one="Another draft waits" many="more drafts wait" onShow={() => ask({ ...args, all: true })} />
      </>,
    );
  }
  const { changes, total, others, truncated } = data;
  if (!changes.length && !others && !truncated && !error) return null;
  return section(
    "Your open changes",
    <>
      {changes.length > 0 && (
        <ul class="dw-drafts">
          {changes.map((c) => (
            <li key={c.number}>
              {c.page.id === undefined ? (
                c.page.title
              ) : (
                <Link href={pageRoute(c.page.id)} navigate={navigate}>
                  {c.page.title}
                </Link>
              )}{" "}
              <span class="dw-muted">
                {c.more > 0 && `and ${c.more} more ${c.more === 1 ? "page" : "pages"} `}· {KIND[c.kind]} ·{" "}
                {c.url && /^https:\/\//.test(c.url) ? (
                  <a href={c.url} target="_blank" rel="noopener noreferrer">
                    #{c.number}
                  </a>
                ) : (
                  `#${c.number}`
                )}{" "}
                · opened <span class="dw-num">{c.opened.slice(0, 10)}</span>
                {c.draft && " · draft"}
              </span>
            </li>
          ))}
        </ul>
      )}
      <First shown={changes.length} total={total} busy={busy} onAll={() => ask({ ...args, limit: ALL })} />
      <Others n={others} one="Another is open, about a page not shown here" many="more are open, about pages not shown here" onShow={() => ask({ ...args, all: true })} />
      {truncated && <p class="dw-muted">{changes.length || others ? "Only" : "None of yours is among"} the newest 100 open pull requests{changes.length || others ? " were checked" : ", the ones checked"}.</p>}
    </>,
  );
}

/** Where a task goes: its page, at the heading it's under when it has one the app can name. */
function taskHref(page: OpenTaskList["pages"][number], heading: number | undefined): string {
  const id = heading === undefined ? null : headingIdFor(page.headings.slice(0, heading + 1));
  return pageRoute(page.id) + ((id !== null && hashFor(id)) || "");
}
/** A heading's words, without an id written after them (`## Setup {#setup}`). */
const headingWords = (text: string) => text.slice(0, explicitId(text)?.index ?? text.length);

/** The pages with open tasks, each with its first few. Nothing at all when there are none. */
export function OpenTasks({ list, navigate }: { list: KeptTasks; navigate: Navigate }) {
  const { data, error, busy, args, ask, looking, further } = list;
  const unread = data?.unread ?? 0;
  if (missing(error) || (!data && !error) || (data && !data.total && !data.others && !unread && !error)) return null;
  return (
    <section class="dw-open-tasks" aria-labelledby="dw-open-tasks">
      <h2 id="dw-open-tasks">Open tasks</h2>
      {data && (
        <>
          <ul class="dw-task-pages">
            {data.pages.map((p) => (
              <li key={p.id}>
                <Link href={pageRoute(p.id)} navigate={navigate}>
                  {p.title}
                </Link>{" "}
                <span class="dw-muted">
                  · {p.open} open
                  {p.changed && (
                    <>
                      {" "}
                      · changed <span class="dw-num">{p.changed}</span>
                    </>
                  )}
                </span>
                <ul>
                  {p.tasks.map((t, i) => (
                    <li key={i}>
                      <Link href={taskHref(p, t.heading)} navigate={navigate} class="dw-task-text">
                        {t.text || "(no text)"}
                      </Link>
                      {t.heading !== undefined && <span class="dw-muted"> {headingWords(p.headings[t.heading]!)}</span>}
                    </li>
                  ))}
                  {p.open > p.tasks.length && <li class="dw-task-more dw-muted">{p.open - p.tasks.length} more on the page</li>}
                </ul>
              </li>
            ))}
          </ul>
          <First shown={data.pages.length} total={data.total} busy={busy} onAll={() => ask({ ...args, limit: ALL })} />
          <Others n={data.others} one="Another page has open tasks" many="more pages have open tasks" onShow={() => ask({ ...args, all: true })} />
          {unread > 0 && (
            <p class="dw-muted" role="status">
              {unread === 1 ? "1 page hasn't" : `${unread} pages haven't`} been looked through yet.{" "}
              <button type="button" class="secondary" disabled={busy} onClick={further}>
                {looking ? "Looking…" : "Look further"}
              </button>
            </p>
          )}
        </>
      )}
      {Boolean(error) && <p class="dw-muted">Couldn't look for open tasks: {why(error)}</p>}
    </section>
  );
}
