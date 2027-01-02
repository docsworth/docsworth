import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { type DocsworthClient, DocsworthError } from "../client.js";
import { commentFragment, hashFor, OVERVIEW_TARGET, type Target } from "../headings.js";
import { pageRoute } from "../markdown.js";
import { type Mine, shown } from "../personal.js";
import type { ForYou, ForYouItem } from "../types.js";
import { isWriting, Link, type Navigate } from "./basics.js";
import { missing } from "./open-work.js";
import { Others } from "./personal.js";

// "For you": the comments that name someone, answer them, or are on their teams' pages, and that this
// browser hasn't shown them (ui_for_you, less what personal.ts keeps). A count in the header, and a list
// on the overview. What the app asks for by itself taints the tab with nothing; the rest are counted by
// their marks, and asked for by a click. Titles and names are text nodes, never HTML.

/** Asked again no sooner than this as the person goes from screen to screen. */
const EVERY = 60_000;
/** And after these, while the server is fetching the comments. */
const CHECK_AGAIN = [1500, 3000, 6000, 12_000];
/** Rows at first. */
const ROWS = 10;

export interface ForYouNow {
  data?: ForYou;
  /** The last ask's. The answer before it stays. */
  error?: unknown;
}

/**
 * What's for the person, asked for once `ready`, then as `place` (where they are in the app) changes. A
 * failure is only kept, and never reloads the page as a view's does: whatever they're writing is there.
 */
export function useForYou(client: DocsworthClient, ready: boolean, place: unknown, mine: Mine | null): ForYouNow {
  const [now, setNow] = useState<ForYouNow>({});
  const asked = useRef(-Infinity);
  const later = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const gone = useRef(false);
  const ask = (again = 0) => {
    clearTimeout(later.current);
    asked.current = Date.now();
    const mineNow = asked.current;
    const old = () => gone.current || asked.current !== mineNow;
    client.call<ForYou>("ui_for_you").then(
      (data) => {
        if (old()) return;
        setNow({ data });
        // Those still for them and shown are kept, however many others have been since.
        const all = [...data.pages.flatMap((p) => p.items.map((i) => i.mark)), ...data.others];
        mine?.change((p) => shown(all.filter((m) => p.seen.includes(m)))(p));
        if (data.checking && again < CHECK_AGAIN.length) later.current = setTimeout(() => ask(again + 1), CHECK_AGAIN[again]);
      },
      (error: unknown) => !old() && setNow(({ data }) => ({ data, error })),
    );
  };
  useEffect(() => {
    if (ready && Date.now() - asked.current >= EVERY) ask();
  }, [ready, place]);
  useLayoutEffect(
    () => () => {
      gone.current = true;
      clearTimeout(later.current);
    },
    [],
  );
  return now;
}

/** What of `data` this browser hasn't shown, by page, and how many more wait behind the click. */
function newIn(data: ForYou | undefined, mine: Mine | null): { pages: ForYou["pages"]; others: string[] } {
  const seen = new Set(mine?.seen);
  const pages = (data?.pages ?? []).map((p) => ({ ...p, items: p.items.filter((i) => !seen.has(i.mark)) })).filter((p) => p.items.length > 0);
  return { pages, others: (data?.others ?? []).filter((m) => !seen.has(m)) };
}

const HREF = `/${hashFor("for-you")}`;

/** The header's link, while something's new. Nothing where the browser can't keep what it has shown: it would never go. */
export function ForYouLink({ now, mine, navigate }: { now: ForYouNow; mine: Mine | null; navigate: Navigate }) {
  const { pages, others } = newIn(now.data, mine);
  const n = pages.reduce((sum, p) => sum + p.items.length, others.length);
  if (!mine || !n) return null;
  return (
    <Link href={HREF} navigate={navigate} class="dw-for-you-link" label={`For you: ${n} new ${n === 1 ? "comment" : "comments"}`}>
      <span class="dw-for-you-word">For you</span> <b class="dw-num">{n > 99 ? "99+" : n}</b>
    </Link>
  );
}

const RANK = { named: 0, replied: 2, team: 4 } as const;
/** How much one matters: why, then whether its thread is still open, and an open problem before a comment. */
const rank = (i: ForYouItem) => RANK[i.why] + (i.resolved ? 1 : i.problem ? -0.5 : 0);
const SAID = { named: "named you", replied: "replied in a thread you're in", team: "commented on your team's page" } as const;
/** The same of a problem reported, which a thread begins with. */
const REPORTED = { ...SAID, named: "reported a problem and named you", team: "reported a problem with your team's page" } as const;

/** One page's: the one that matters most, and how many more. */
function Row({ page, navigate }: { page: ForYou["pages"][number]; navigate: Navigate }) {
  const top = page.items.reduce((a, b) => (rank(b) < rank(a) ? b : a)); // they come newest first
  const more = page.items.length - 1;
  return (
    <li>
      <Link href={`${pageRoute(page.id)}${hashFor(commentFragment(top.id))}`} navigate={navigate}>
        {page.title}
      </Link>{" "}
      <span class="dw-muted">
        · {top.agent ? `an agent for ${top.by}` : top.by} {(top.problem ? REPORTED : SAID)[top.why]} <span class="dw-num">{top.at.slice(0, 10)}</span>
        {top.resolved && " · since resolved"}
        {more > 0 && ` · and ${more} more`}
      </span>
    </li>
  );
}

/** The refusals that mean there's no such list for this person here: an older server's, or the policy's. */
const none = (error: unknown) => missing(error) || (error instanceof DocsworthError && (error.code === "forbidden" || error.code === "session_expired"));

interface Listed extends ForYouNow {
  /** Asks for the rest too. */
  showAll: () => void;
  everyRow: boolean;
  showEveryRow: () => void;
  /** The section stays though nothing's new: they went to it, or marked all as seen, and the focus is there. */
  stays: boolean;
  stay: () => void;
}

/**
 * The overview's list, from what the app has asked already, and the rest once a click asks for it: for the
 * overview alone, until the person leaves it. Called above anything the overview draws again, as `useOpenWork`.
 */
export function useForYouList(client: DocsworthClient, now: ForYouNow): Listed {
  // How often they've asked for the rest: again after one that failed.
  const [asks, setAsks] = useState(0);
  const [rest, setRest] = useState<ForYouNow>({});
  const [everyRow, setEveryRow] = useState(false);
  const [stays, setStays] = useState(false);
  useEffect(() => {
    if (!asks) return;
    let live = true;
    client.call<ForYou>("ui_for_you", { all: true }).then(
      (data) => live && setRest({ data }),
      (error: unknown) => live && setRest((was) => ({ ...was, error })),
    );
    return () => {
      live = false;
    };
  }, [asks, now.data]);
  const got = rest.data ? rest : { data: now.data, error: rest.error ?? now.error };
  return { ...got, showAll: () => setAsks((n) => n + 1), everyRow, showEveryRow: () => setEveryRow(true), stays, stay: () => setStays(true) };
}

/** The list. Nothing at all when nothing's new. `said`: the overview says already that some pages' comments couldn't be read. */
export function ForYouList(props: { list: Listed; said: boolean; mine: Mine | null; navigate: Navigate; target?: Target | null; onTargetSettled?: (key: number) => void }) {
  const { list, mine, navigate } = props;
  const { data, error, everyRow } = list;
  const short = data?.short === true && !props.said;
  const { pages, others } = newIn(data, mine);
  const heading = useRef<HTMLHeadingElement>(null);
  const aimed = props.target?.page === OVERVIEW_TARGET && props.target.fragment === "for-you" ? props.target.key : null;
  const shownNow = data !== undefined;
  // Gone to by its link: once there's an answer, whether or not anything's in it still. Never from someone writing meanwhile.
  useLayoutEffect(() => {
    if (aimed === null || !shownNow) return;
    list.stay();
    if (!isWriting()) {
      heading.current?.scrollIntoView?.({ block: "start" });
      heading.current?.focus({ preventScroll: true });
    }
    props.onTargetSettled?.(aimed);
  }, [aimed, shownNow]);
  const failed = Boolean(error) && !none(error);
  if (!pages.length && !others.length && !short && !failed && !list.stays && (aimed === null || none(error))) return null;
  const rows = everyRow ? pages : pages.slice(0, ROWS);
  return (
    <section class="dw-for-you" aria-labelledby="for-you">
      <h2 id="for-you" ref={heading} tabIndex={-1}>
        For you
      </h2>
      {rows.length > 0 && (
        <ul class="dw-drafts">
          {rows.map((p) => (
            <Row key={p.id} page={p} navigate={navigate} />
          ))}
        </ul>
      )}
      {!data && !error && <p class="dw-muted">Loading…</p>}
      {!pages.length && !others.length && data && !short && <p class="dw-muted">{data.checking ? "Checking GitHub for comments…" : "Nothing new for you."}</p>}
      {rows.length < pages.length && (
        <p class="dw-muted">
          The first {rows.length} of {pages.length} pages.{" "}
          <button type="button" class="secondary" onClick={list.showEveryRow}>
            Show all {pages.length}
          </button>
        </p>
      )}
      <Others n={others.length} one="Another comment is for you" many="more comments are for you" onShow={list.showAll} />
      {mine && pages.length > 0 && (
        <p>
          <button
            type="button"
            class="dw-linklike"
            title="In this browser. They stay on their pages."
            onClick={() => {
              list.stay();
              mine.change(shown(pages.flatMap((p) => p.items.map((i: ForYouItem) => i.mark))));
              heading.current?.focus({ preventScroll: true });
            }}
          >
            Mark all as seen
          </button>
        </p>
      )}
      {short && <p class="dw-muted">{data?.checking ? "Checking GitHub for comments…" : "There may be more: some pages' comments couldn't be read."}</p>}
      {failed && <p class="dw-muted">Couldn't check: {error instanceof Error ? error.message : String(error)}</p>}
    </section>
  );
}
