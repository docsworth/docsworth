import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { newPagePlace, startPageHref } from "../folders.js";
import { hashFor } from "../headings.js";
import { pageRoute } from "../markdown.js";
import { headingIdFor, usableMarks } from "../search.js";
import type { PageType, UiSearchResponse, UiSearchResult } from "../types.js";
import { ErrorNotice, Link, type Navigate, PageMeta } from "./basics.js";
import { Choice, type Filters, MoreChoices, plain } from "./filters.js";

// The web app's search page: people's search (`ui_search`) as the person types, with filters held
// in the URL, matched words marked, each result linked to the heading it matched under, and more
// than one page of results. Page text reaches the screen only as text nodes.

/**
 * `text` with the ranges in `marks` wrapped in `<mark>`, every piece a text node. Ranges the text
 * can't be cut at (usableMarks) mark nothing: the text shows plain.
 */
export function Highlighted({ text, marks }: { text: string; marks?: unknown }) {
  const ranges = usableMarks(text, marks);
  if (ranges.length === 0) return <>{text}</>;
  const out: ComponentChildren[] = [];
  let at = 0;
  ranges.forEach(([start, end], i) => {
    if (start > at) out.push(text.slice(at, start));
    out.push(<mark key={i}>{text.slice(start, end)}</mark>);
    at = end;
  });
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

export type ChangedWithin = "week" | "month" | "quarter" | "year";
/** `ui_search`'s `changed_within` values, and what each is called. */
export const CHANGED_WITHIN: readonly (readonly [ChangedWithin, string])[] = [
  ["week", "Past week"],
  ["month", "Past month"],
  ["quarter", "Past 3 months"],
  ["year", "Past year"],
];

/** What the search page is asked for: in its URL, `/search?q=…&type=…&team=…&label=…&folder=…&changed=…&stale=1`. */
export interface SearchParams {
  q: string;
  type: PageType | "";
  team: string;
  /** An `applies_to` value, exactly. */
  label: string;
  /** A folder under the knowledge root, with all below it. */
  folder: string;
  changed: ChangedWithin | "";
  stale: boolean;
}

export const PAGE_TYPES: readonly PageType[] = ["runbook", "guide", "service", "policy", "adr"];

/** The search page's address for `p`, only what's set. */
export function searchHref(p: Partial<SearchParams>): string {
  const u = new URLSearchParams();
  if (p.q) u.set("q", p.q);
  if (p.type) u.set("type", p.type);
  if (p.team) u.set("team", p.team);
  if (p.label) u.set("label", p.label);
  if (p.folder) u.set("folder", p.folder);
  if (p.changed) u.set("changed", p.changed);
  if (p.stale) u.set("stale", "1");
  const s = u.toString();
  return s ? `/search?${s}` : "/search";
}

/** A search page's parameters from its URL's query string. */
export function searchParams(search: string): SearchParams {
  const u = new URLSearchParams(search);
  const text = (name: string) => u.get(name) ?? "";
  return {
    q: text("q"),
    type: PAGE_TYPES.find((t) => t === text("type")) ?? "",
    team: text("team"),
    label: text("label"),
    folder: text("folder"),
    changed: CHANGED_WITHIN.find(([v]) => v === text("changed"))?.[0] ?? "",
    stale: text("stale") === "1",
  };
}

/** Where a result goes: its page, at the heading it matched under when it has one the app can name. */
export function resultHref(r: Pick<UiSearchResult, "id" | "heading">): string {
  const id = r.heading ? headingIdFor(r.heading) : null;
  return pageRoute(r.id) + ((id !== null && hashFor(id)) || "");
}

/** `asked`: what was searched for, for what's offered where nothing matched: more may have been typed since. */
type Shown = { gen: number; asked: SearchParams; results: UiSearchResult[]; excluded: UiSearchResponse["excluded"]; total: number; next?: number; staleDenied: boolean; leftOut: NonNullable<UiSearchResponse["left_out"]> };

/**
 * The search page. `params` are read once, when it mounts (the app remounts it for Back, Forward
 * and a new search); after that what's typed and chosen is its own, written to the URL with
 * `replace`, so an answer never rewrites what's being typed. Each request carries a generation;
 * an answer, or a "More", from an older one is dropped.
 */
export function SearchPage(props: {
  params: SearchParams;
  teams: readonly string[];
  offered: Filters;
  search: (args: Record<string, unknown>) => Promise<UiSearchResponse>;
  navigate: Navigate;
  replace: (href: string) => void;
  /** Whether this person can start a page here (draft_page): offered where nothing matched. */
  mayStart?: boolean;
  pageSize?: number;
  debounceMs?: number;
}) {
  const pageSize = props.pageSize ?? 25;
  const [p, setP] = useState<SearchParams>(props.params);
  const [shown, setShown] = useState<Shown | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const gen = useRef(0);
  const first = useRef(true);
  const replace = useRef(props.replace);
  replace.current = props.replace;

  const argsFor = (offset: number) => ({
    query: p.q,
    ...(p.type ? { type: p.type } : {}),
    ...(p.team ? { owner_team: p.team } : {}),
    ...(p.label ? { applies_to: p.label } : {}),
    ...(p.folder ? { folder: p.folder } : {}),
    ...(p.changed ? { changed_within: p.changed } : {}),
    ...(p.stale ? { include_stale: true } : {}),
    limit: pageSize,
    offset,
  });

  useEffect(() => {
    const mine = ++gen.current;
    // The first search, from the URL, runs at once; each change after it waits for a pause.
    const wait = first.current ? 0 : (props.debounceMs ?? 250);
    first.current = false;
    const timer = setTimeout(() => {
      if (mine !== gen.current) return;
      replace.current(searchHref(p));
      setError(null);
      if (!p.q.trim()) {
        setShown(null);
        setLoading(false);
        return;
      }
      setLoading(true);
      props.search(argsFor(0)).then(
        (r) => {
          if (mine !== gen.current) return;
          setShown({ gen: mine, asked: p, leftOut: r.left_out ?? {}, results: r.results, excluded: r.excluded, total: r.total, next: r.next_offset, staleDenied: Boolean(r.stale_denied) });
          setLoading(false);
        },
        (e: unknown) => {
          if (mine !== gen.current) return;
          setError(e);
          setLoading(false);
        },
      );
    }, wait);
    return () => clearTimeout(timer);
  }, [searchHref(p)]);

  const more = () => {
    // Nothing to add to once a newer search is on its way.
    if (!shown || shown.next === undefined || shown.gen !== gen.current) return;
    const mine = shown.gen;
    setLoading(true);
    props.search(argsFor(shown.next)).then(
      (r) => {
        if (mine !== gen.current) return;
        setShown((s) => {
          if (!s || s.gen !== mine) return s;
          const have = new Set(s.results.map((x) => x.id));
          return { ...s, results: [...s.results, ...r.results.filter((x) => !have.has(x.id))], total: r.total, next: r.next_offset };
        });
        setLoading(false);
      },
      (e: unknown) => {
        if (mine !== gen.current) return;
        setError(e);
        setLoading(false);
      },
    );
  };

  const set = <K extends keyof SearchParams>(k: K, v: SearchParams[K]) => setP((was) => ({ ...was, [k]: v }));
  const staleDenied = shown?.staleDenied ?? false;
  const { labels, folders, others, dated, showAll } = props.offered;
  return (
    <>
      <h1>Search</h1>
      <form class="dw-search dw-search-live" role="search" onSubmit={(e) => e.preventDefault()}>
        <input type="search" value={p.q} placeholder="Search the knowledge base" aria-label="Search" autoFocus onInput={(e) => set("q", e.currentTarget.value)} />
        <div class="dw-filters">
          <Choice name="Type" any="All types" value={p.type} options={plain(PAGE_TYPES)} onChange={(v) => set("type", v)} />
          <Choice name="Team" any="All teams" value={p.team} options={plain(props.teams)} onChange={(v) => set("team", v)} />
          {(labels.length > 0 || p.label) && <Choice name="Label" any="Any label" value={p.label} options={plain(labels.map((l) => l.label))} onChange={(v) => set("label", v)} />}
          {(folders.length > 0 || p.folder) && <Choice name="Folder" any="Any folder" value={p.folder} options={plain(folders)} onChange={(v) => set("folder", v)} />}
          {/* Not offered where git can't date the pages; a link that asks for it anyway can be cleared. */}
          {(dated || p.changed) && <Choice name="Changed" any="Changed any time" value={p.changed} options={CHANGED_WITHIN} onChange={(v) => set("changed", v)} />}
          <label title={staleDenied ? "The policy keeps drafts and pages past review out of search" : undefined}>
            <input type="checkbox" checked={p.stale && !staleDenied} disabled={staleDenied} onChange={(e) => set("stale", e.currentTarget.checked)} /> Include drafts and pages past
            review
          </label>
          <MoreChoices count={others.labels + others.folders} one="label or folder" many="labels and folders" onShow={showAll} />
        </div>
      </form>
      {error ? <ErrorNotice error={error} /> : null}
      {!p.q.trim() ? (
        <p class="dw-muted">
          Results come as you type: the last word is completed, one typo in a longer word is forgiven, and "quoted words" must stand together. Agents search the same pages
          without these.
        </p>
      ) : shown ? (
        <Results shown={shown} navigate={props.navigate} loading={loading} onMore={more} onSearch={(to) => setP((was) => ({ ...was, ...to }))} mayStart={props.mayStart === true} />
      ) : (
        <p class="dw-muted">Searching…</p>
      )}
    </>
  );
}

const NO_FILTERS = { type: "", team: "", label: "", folder: "", changed: "" } as const;

/** Where nothing matched: what was left out of the search, where there's any to find, each a press away; and a page of that name to start. */
function Instead({ shown: { asked, leftOut }, onSearch, mayStart, navigate }: { shown: Shown; onSearch: (to: Partial<SearchParams>) => void; mayStart: boolean; navigate: Navigate }) {
  const { stale = 0, filters = 0, both = 0 } = leftOut;
  const start = mayStart ? startPageHref(asked.q, asked) : null;
  const matches = (n: number) => (n === 1 ? "1 page matches" : `${n} pages match`);
  const offers: [string, string, Partial<SearchParams>][] = [
    ...(stale ? [[`${stale === 1 ? "1 draft or page past review matches" : `${stale} drafts or pages past review match`}.`, stale === 1 ? "Include it" : "Include them", { stale: true }] as [string, string, Partial<SearchParams>]] : []),
    ...(filters ? [[`${matches(filters)} without the filters.`, "Clear the filters", NO_FILTERS] as [string, string, Partial<SearchParams>]] : []),
    ...(both ? [[`${matches(both)} without the filters, drafts and pages past review included.`, "Look through them all", { ...NO_FILTERS, stale: true }] as [string, string, Partial<SearchParams>]] : []),
  ];
  if (!offers.length && !start) return null;
  return (
    <ul class="dw-instead">
      {offers.map(([says, does, to]) => (
        <li key={does}>
          {says}{" "}
          <button type="button" class="secondary" onClick={() => onSearch(to)}>
            {does}
          </button>
        </li>
      ))}
      {start && (
        <li>
          <Link href={start} navigate={navigate}>
            Start a page called “{newPagePlace(start.split("?")[1]!).title}”
          </Link>
        </li>
      )}
    </ul>
  );
}

function Results({ shown, navigate, loading, onMore, onSearch, mayStart }: { shown: Shown; navigate: Navigate; loading: boolean; onMore: () => void; onSearch: (to: Partial<SearchParams>) => void; mayStart: boolean }) {
  const { results, excluded, total } = shown;
  return (
    <div aria-busy={loading}>
      <p class="dw-muted" aria-live="polite">
        {total === 0 ? "No page matched." : total === 1 ? "1 page matched." : results.length < total ? `${results.length} of ${total} pages.` : `${total} pages matched.`}
      </p>
      {total === 0 && <Instead shown={shown} onSearch={onSearch} mayStart={mayStart} navigate={navigate} />}
      {results.length > 0 && (
        <ul class="dw-results">
          {results.map((r) => (
            <li class="dw-result" key={r.id}>
              <h3>
                <Link href={resultHref(r)} navigate={navigate}>
                  <Highlighted text={r.title} marks={r.marks?.title} />
                </Link>
              </h3>
              <PageMeta page={r} navigate={navigate} />
              {r.section && r.section.length > 0 && <div class="dw-section">In {r.section.map((h) => h.replace(/\s+/g, " ")).join(" \u203a ")}</div>}
              {r.gate && <div class="dw-section">Agents won't cite this page: {r.gate}.</div>}
              <p>
                <Highlighted text={r.snippet} marks={r.marks?.snippet} />
              </p>
            </li>
          ))}
        </ul>
      )}
      {shown.next !== undefined && (
        <button type="button" class="secondary dw-more" disabled={loading} onClick={onMore}>
          More results
        </button>
      )}
      {excluded.length > 0 && (
        <section aria-label="Excluded">
          <h2>Matched, but not citable</h2>
          {excluded.map((x) => (
            <div class="dw-excluded" key={x.id}>
              <Link href={pageRoute(x.id)} navigate={navigate}>
                <Highlighted text={x.title} marks={x.marks?.title} />
              </Link>{" "}
              <span class="dw-muted">· {x.reason}</span>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
