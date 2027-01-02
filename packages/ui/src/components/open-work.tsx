import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { type DocsworthClient, DocsworthError } from "../client.js";
import { explicitId, hashFor } from "../headings.js";
import { pageRoute } from "../markdown.js";
import { RESTRICTED_PLACEHOLDER } from "../page-copy.js";
import { headingIdFor } from "../search.js";
import type { DeadLinkList, MyChanges, OpenChange, OpenTaskList, Overview, SourceChanges, Waiting } from "../types.js";
import { saidWords } from "../../../../src/core/words.js";
import { Link, type Navigate } from "./basics.js";
import { type Kept, useKept } from "./call.js";
import { Others } from "./personal.js";

// The overview's work to finish: the person's changes that aren't in yet and what waits for their review
// (`ui_my_changes`, which reads GitHub once for both), the open tasks on the pages they can see
// (`ui_tasks`), the links on their teams' pages that lead to no page they can see (`ui_dead_links`), and those of
// them whose files changed (`ui_source_changes`). All are
// asked for once the overview has come, since two ask GitHub and the others read page text, and each only for
// what taints nothing until the person asks for more. Titles, tasks and words are text nodes, never HTML.

/** Pages with open tasks, or such links, to ask for first: with their tasks, a screenful. */
const TASK_PAGES = 10;
const SOURCE_PAGES = 20;
/** The most either list gives. */
const ALL = 1000;

export interface OpenWork {
  changes: Kept<MyChanges>;
  tasks: Looked<OpenTaskList>;
  links: Looked<DeadLinkList>;
  sources: Kept<SourceChanges>;
}
/** A list read out of the pages' text, and the button that looks through the pages left. */
interface Looked<T> extends Kept<T> {
  looking: boolean;
  further: () => void;
}

/** The lists, asked for once `ready`. Called above anything the overview draws again, so asking it for more of its own asks none again. */
export function useOpenWork(client: DocsworthClient, ready: boolean): OpenWork {
  return { changes: useKept(client, "ui_my_changes", { reviews: true }, ready), tasks: useLooked(client, "ui_tasks", ready), links: useLooked(client, "ui_dead_links", ready), sources: useKept(client, "ui_source_changes", { limit: SOURCE_PAGES }, ready) };
}

/**
 * What `tool` finds in the pages' text. "Look further" asks until every page is looked through, each call as much as the
 * server reads at once: `left` is how many were left at the last one, so it stops where a call got no
 * further (the server's pages changed, and it began again). Kept here, above what's drawn again, so
 * that doesn't stop it.
 */
function useLooked<T extends { unread: number }>(client: DocsworthClient, tool: string, ready: boolean): Looked<T> {
  const kept = useKept<T>(client, tool, { limit: TASK_PAGES }, ready);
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

/** "waiting 58 days", its day on a mouse over it: how long nobody has answered. */
export function Waited({ waiting: w }: { waiting: Waiting | null }) {
  if (!w) return <>since when, GitHub doesn't say</>;
  if (w.days === 0) return <>since today{w.before && " or earlier"}</>;
  return (
    <span title={`since ${w.since}${w.before ? " or earlier" : ""}`}>
      waiting <span class="dw-num">{w.days}</span> {w.days === 1 ? "day" : "days"}
      {w.before && " or more"}
    </span>
  );
}

/**
 * The person's teams' pages whose files changed since the version each page names, the longest waiting first. The page says which file,
 * and what changed. Nothing at all when there are none.
 */
export function SourcesChanged({ list, navigate }: { list: Kept<SourceChanges>; navigate: Navigate }) {
  const { data, error, busy, args, ask } = list;
  // A folder whose files can't be read names none, and one with no token has said so above.
  if (missing(error) || (!data && !error) || (data && !data.checked)) return null;
  if (data?.checked && !data.pages.length && !data.others && !data.unchecked && !error) return null;
  return (
    <section class="dw-sources-changed" aria-labelledby="dw-sources-changed">
      <h2 id="dw-sources-changed">Pages whose files changed</h2>
      {data?.checked && (
        <>
          {data.pages.length > 0 && (
            <>
              <p class="dw-muted">Pages your teams own, where a file the page describes changed since the version it names. The page says which. Verifying it clears this.</p>
              <ul class="dw-drafts">
                {data.pages.map((p) => (
                  <li key={p.id}>
                    <Link href={pageRoute(p.id)} navigate={navigate}>
                      {p.title}
                    </Link>{" "}
                    <span class="dw-muted">
                      · {p.owner_team} · {p.changed === 1 ? "1 file changed" : `${p.changed} files changed`}
                      {p.waiting !== undefined && (
                        <>
                          , <Waited waiting={p.waiting} />
                        </>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <First shown={data.pages.length} total={data.total} busy={busy} onAll={() => ask({ ...args, limit: ALL })} />
          <Others n={data.others} one="Another of your teams' pages has a file that changed" many="more of your teams' pages have files that changed" onShow={() => ask({ ...args, all: true })} />
          {data.unchecked > 0 && <p class="dw-muted">{data.unchecked === 1 ? "1 file wasn't" : `${data.unchecked} files weren't`} checked, so {data.unchecked === 1 ? "it" : "they"} may have changed. The page says why.</p>}
        </>
      )}
      {Boolean(error) && <p class="dw-muted">Couldn't check: {why(error)}</p>}
    </section>
  );
}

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

/** An open pull request by its page, its kind, number and date, and who opened it where that's `by`. */
function ChangeRow({ change: c, by, navigate }: { change: OpenChange; by?: string | null; navigate: Navigate }) {
  return (
    <li>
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
        {by && ` by ${by}`}
        {c.draft && " · draft"}
      </span>
    </li>
  );
}

/**
 * The open pull requests others made on pages the person's teams own. Nothing at all when there are none,
 * and in a folder, where the drafts waiting on their teams are this. Where GitHub couldn't be asked at all,
 * YourChanges says so for both.
 */
export function ToReview({ list, navigate }: { list: Kept<MyChanges>; navigate: Navigate }) {
  const { data, busy, args, ask } = list;
  if (!data?.checked || "folder" in data || !data.reviews) return null;
  const { reviews, truncated } = data;
  if (reviews.checked && !reviews.changes.length && !reviews.others && !truncated) return null;
  return (
    <section class="dw-to-review" aria-labelledby="dw-to-review">
      <h2 id="dw-to-review">Waiting for your review</h2>
      {!reviews.checked ? (
        <p class="dw-muted">Not checked: {reviews.why}.</p>
      ) : (
        <>
          {reviews.changes.length > 0 && (
            <>
              <p class="dw-muted">Open pull requests on pages your teams own. You approve one on GitHub.</p>
              <ul class="dw-drafts">
                {reviews.changes.map((c) => (
                  <ChangeRow key={c.number} change={c} by={c.by} navigate={navigate} />
                ))}
              </ul>
            </>
          )}
          <First shown={reviews.changes.length} total={reviews.total} busy={busy} onAll={() => ask({ ...args, reviews_limit: ALL })} />
          <Others n={reviews.others} one="Another waits, about a page not shown here" many="more wait, about pages not shown here" onShow={() => ask({ ...args, reviews_all: true })} />
          {truncated && <p class="dw-muted">{reviews.changes.length || reviews.others ? "Only" : "None for your teams is among"} the newest 100 open pull requests{reviews.changes.length || reviews.others ? " were checked" : ", the ones checked"}.</p>}
        </>
      )}
    </section>
  );
}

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
            <ChangeRow key={c.number} change={c} navigate={navigate} />
          ))}
        </ul>
      )}
      <First shown={changes.length} total={total} busy={busy} onAll={() => ask({ ...args, limit: ALL })} />
      <Others n={others} one="Another is open, about a page not shown here" many="more are open, about pages not shown here" onShow={() => ask({ ...args, all: true })} />
      {truncated && <p class="dw-muted">{changes.length || others ? "Only" : "None of yours is among"} the newest 100 open pull requests{changes.length || others ? " were checked" : ", the ones checked"}.</p>}
    </>,
  );
}

/** Where a task or a link goes: its page, at the heading it's under when it has one the app can name. */
function taskHref(page: { id: string; headings: string[] }, heading: number | undefined): string {
  const id = heading === undefined ? null : headingIdFor(page.headings.slice(0, heading + 1));
  return pageRoute(page.id) + ((id !== null && hashFor(id)) || "");
}
/** A heading's words, without an id written after them (`## Setup {#setup}`). */
const headingWords = (text: string) => text.slice(0, explicitId(text)?.index ?? text.length);

/** How many pages of `list` aren't looked through yet, and the button that goes on. */
function LookFurther({ list: { data, busy, looking, further } }: { list: Looked<{ unread: number }> }) {
  if (!data?.unread) return null;
  return (
    <p class="dw-muted" role="status">
      {data.unread === 1 ? "1 page hasn't" : `${data.unread} pages haven't`} been looked through yet.{" "}
      <button type="button" class="secondary" disabled={busy} onClick={further}>
        {looking ? "Looking…" : "Look further"}
      </button>
    </p>
  );
}

/**
 * The person's teams' pages whose text reads `[restricted page]` where a link was, each with the words around the first
 * few. It can't say which are for another team and which lead nowhere, only that this person can't tell. `through`: goes
 * through the pages listed, by their ids. Nothing at all when there are none.
 */
export function DeadLinks({ list, navigate, through }: { list: Looked<DeadLinkList>; navigate: Navigate; through?: (ids: string[]) => ComponentChildren }) {
  const { data, error, busy, args, ask } = list;
  if (missing(error) || (!data && !error) || (data && !data.total && !data.others && !data.unread && !error)) return null;
  return (
    <section class="dw-dead-links" aria-labelledby="dw-dead-links">
      <h2 id="dw-dead-links">Links that lead to no page you can see</h2>
      {data && (
        <>
          {data.pages.length > 0 && (
            <p class="dw-muted">
              On pages your teams own. Each reads {RESTRICTED_PLACEHOLDER}: it goes to a page for another team, or to none. <code>docsworth lint</code> names those that go to none.
            </p>
          )}
          {through?.(data.pages.map((p) => p.id))}
          <ul class="dw-task-pages">
            {data.pages.map((p) => (
              <li key={p.id}>
                <Link href={pageRoute(p.id)} navigate={navigate}>
                  {p.title}
                </Link>{" "}
                <span class="dw-muted">
                  · {p.owner_team} · {p.links === 1 ? "1 link" : `${p.links} links`}
                </span>
                <ul>
                  {p.places.map((t, i) => (
                    <li key={i}>
                      <Link href={taskHref(p, t.heading)} navigate={navigate} class="dw-task-text">
                        {t.text}
                      </Link>
                    </li>
                  ))}
                  {p.links > p.places.length && <li class="dw-task-more dw-muted">{p.links - p.places.length} more on the page</li>}
                </ul>
              </li>
            ))}
          </ul>
          <First shown={data.pages.length} total={data.total} busy={busy} onAll={() => ask({ ...args, limit: ALL })} />
          <Others n={data.others} one="Another of your teams' pages has such a link" many="more of your teams' pages have such links" onShow={() => ask({ ...args, all: true })} />
          <LookFurther list={list} />
        </>
      )}
      {Boolean(error) && <p class="dw-muted">Couldn't look for links: {why(error)}</p>}
    </section>
  );
}

/** The pages with open tasks, each with its first few. Nothing at all when there are none. */
export function OpenTasks({ list, navigate }: { list: Looked<OpenTaskList>; navigate: Navigate }) {
  const { data, error, busy, args, ask } = list;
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
                      {t.late && <span class="dw-badge bad">late</span>}{" "}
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
          <LookFurther list={list} />
        </>
      )}
      {Boolean(error) && <p class="dw-muted">Couldn't look for open tasks: {why(error)}</p>}
    </section>
  );
}

/** What a person gives their agent to have page `id` shortened. The id alone: a title is page text, which mustn't stand where instructions do. */
export const shortenRequest = (id: string): string =>
  `Shorten the Docsworth page \`${id}\`. First \`read\` all of it, with \`include_stale\`. Open with what the page is for. Keep every step, command, number, limit and warning that someone needs to act on. Take out what it says twice, what the code or another page already says (link that instead), and what nobody would act on. Before you propose the edit, tell me what you would take out.`;

/**
 * The longest pages the person's teams own, which the overview's own answer brings, each with a request to copy for an agent. `through`:
 * goes through the pages listed, by their ids. Nothing at all when there are none.
 */
export function LongPages({ pages, others, onAll, navigate, through }: { pages: NonNullable<Overview["long"]>; others: number; onAll: () => void; navigate: Navigate; through?: (ids: string[]) => ComponentChildren }) {
  const [said, setSaid] = useState<{ id: string; refused: boolean } | null>(null);
  if (!pages.length && !others) return null;
  const copy = (id: string) =>
    // Refused by the browser, or not there at all.
    void (navigator.clipboard?.writeText(shortenRequest(id)) ?? Promise.reject(new Error("no clipboard"))).then(
      () => setSaid({ id, refused: false }),
      () => setSaid({ id, refused: true }),
    );
  return (
    <>
      <h2>Your teams' longest pages</h2>
      <p class="dw-muted">People skip long pages. An agent can propose a shorter one: copy the request, and paste it to yours.</p>
      {through?.(pages.map((p) => p.id))}
      {pages.length > 0 && (
        <ul class="dw-drafts dw-long">
          {pages.map((p) => (
            <li key={p.id}>
              <Link href={pageRoute(p.id)} navigate={navigate}>
                {p.title}
              </Link>{" "}
              <span class="dw-muted">
                · {p.owner_team} · <span class="dw-num">{saidWords(p.words)}</span>
              </span>{" "}
              <button type="button" class="secondary" aria-label={`Copy a request to shorten ${p.title}`} onClick={() => copy(p.id)}>
                Copy request
              </button>
              {said?.id === p.id && (
                <span class="dw-muted" role="status">
                  {" "}
                  {said.refused ? (
                    <>
                      The browser didn't let it be copied. Here it is:
                      <input type="text" readOnly value={shortenRequest(p.id)} aria-label="The request" onFocus={(e) => e.currentTarget.select()} />
                    </>
                  ) : (
                    "Copied: paste it to your agent."
                  )}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      <Others n={others} one="Your teams own another long page" many="more long pages belong to your teams" onShow={onAll} />
    </>
  );
}
