import { useEffect, useRef, useState } from "preact/hooks";
import type { DocsworthClient } from "../client.js";
import { foldersOf } from "../folders.js";
import { type Mine, opened, star, watch } from "../personal.js";
import type { TitledPage, Titles, UiReadResponse } from "../types.js";
import { Link, type Navigate } from "./basics.js";

// The pages this browser remembers, as lists and as the page's star and Watch (personal.ts keeps
// their ids). A list asks for its titles as it's drawn, filtered as the tree is, so drawing it
// taints the tab with nothing its page didn't; "Show N more" asks for the rest. A kept page the
// reader can't see, or that's gone, isn't there, and nothing says so. Titles are text nodes.

const pageHref = (id: string) => `/p/${encodeURIComponent(id)}`;
const COUNTS_AS_READ = "Pages for another team's audience, or naming one's pages: showing them counts as reading them";

/** What a list the app draws by itself is filtered to, as `ui_tree`: internal pages and `acl`'s, and the page being read. */
export interface Scope {
  acl: string;
  current?: string;
}

/**
 * The titles of `ids` (every page's without it) within `scope`; nothing is asked for null, for no ids,
 * or while `scope` is null (not known yet). The last answer stays on screen while a new one is out.
 * `showAll` asks this same question unfiltered, until the question changes or ends: asked again after
 * that, it's filtered again.
 */
export function useTitles(client: DocsworthClient, ask: { ids?: readonly string[]; scope: Scope | null; changes?: boolean } | null) {
  const { ids, scope, changes } = ask ?? {};
  const what = { ...(ids ? { ids: [...ids].sort() } : {}), ...(changes ? { changes } : {}) };
  // The page being read matters only where it's among those asked for.
  const current = scope?.current !== undefined && (!ids || ids.includes(scope.current)) ? { current: scope.current } : {};
  const filter = { with_acl: scope?.acl, ...current };
  const key = scope && ids?.length !== 0 ? JSON.stringify([what, filter]) : null;
  const [, redraw] = useState(0);
  const question = useRef({ key, all: false });
  if (question.current.key !== key && ask?.scope !== null) question.current = { key, all: false };
  const { all } = question.current;
  const [got, setGot] = useState<{ data?: Titles; error?: string }>({});
  useEffect(() => {
    if (key === null) return;
    let live = true;
    client.call<Titles>("ui_titles", all ? what : { ...what, ...filter }).then(
      (data) => live && setGot({ data }),
      (e: unknown) => live && setGot({ error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
  }, [key, all]);
  return { ...(ids?.length === 0 ? {} : got), showAll: () => ((question.current.all = true), redraw((n) => n + 1)) };
}

/** `titles`' pages in `ids`' order, less any no longer among them. */
const inOrder = (ids: readonly string[], titles: Titles | undefined): TitledPage[] => {
  const byId = new Map(titles?.pages.map((p) => [p.id, p]));
  return ids.flatMap((id) => byId.get(id) ?? []);
};

/** A group in the sidebar (Starred, Recently viewed): in `ids`' order, or by title. Nothing at all when no page is there to show. */
export function SideGroup(props: { label: string; client: DocsworthClient; ids: readonly string[]; scope: Scope | null; byTitle?: boolean; navigate: Navigate }) {
  const { label, client, ids, scope, navigate } = props;
  const { data, error, showAll } = useTitles(client, { ids, scope });
  const pages = inOrder(ids, data);
  if (props.byTitle) pages.sort((a, b) => a.title.localeCompare(b.title));
  const others = data?.others ?? 0;
  if (!pages.length && !others && !error) return null;
  return (
    <details class="dw-side-group" open>
      <summary>{label}</summary>
      {error && <p class="dw-muted dw-tree-note">{error}</p>}
      <ul class="dw-tree">
        {pages.map((p) => (
          <li key={p.id}>
            <Link href={pageHref(p.id)} navigate={navigate}>
              {p.title}
            </Link>
          </li>
        ))}
        {others > 0 && (
          <li>
            <button type="button" class="dw-tree-more" onClick={showAll} title={COUNTS_AS_READ}>
              Show {others} more
            </button>
          </li>
        )}
      </ul>
    </details>
  );
}

const INTERNAL: Scope = { acl: "internal" };
const PICK_UP = 8;

/** What a list on the overview left out by itself, `one` or `many` with no full stop, why, and the click that shows it. */
export function Others({ n, one, many, onShow }: { n: number; one: string; many: string; onShow: () => void }) {
  if (!n) return null;
  return (
    <p class="dw-muted">
      {n === 1 ? `${one}. Only some teams can see it, or a page it names.` : `${n} ${many}. Only some teams can see them, or pages they name.`}{" "}
      <button type="button" class="secondary" onClick={onShow} title="Showing them counts as reading them, so drafting from this tab follows their audiences">
        Show {n === 1 ? "it" : "them"}
      </button>
    </p>
  );
}

/** The overview's "Pick up where you left off": the pages this browser opened last. */
export function PickUp({ client, mine, knowledgeRoot, navigate }: { client: DocsworthClient; mine: Mine; knowledgeRoot: string | null; navigate: Navigate }) {
  const ids = mine.recent.slice(0, PICK_UP);
  const { data, showAll } = useTitles(client, { ids, scope: INTERNAL });
  const pages = inOrder(ids, data);
  const others = data?.others ?? 0;
  if (!pages.length && !others) return null;
  return (
    <section class="dw-pick-up" aria-labelledby="dw-pick-up">
      <h2 id="dw-pick-up">Pick up where you left off</h2>
      {pages.length > 0 && (
        <ul>
          {pages.map((p) => {
            const folder = knowledgeRoot ? foldersOf(p.path, knowledgeRoot).at(-1)! : ".";
            return (
              <li key={p.id}>
                <Link href={pageHref(p.id)} navigate={navigate}>
                  {p.title}
                </Link>
                {folder !== "." && <span class="dw-muted">{folder}</span>}
              </li>
            );
          })}
        </ul>
      )}
      <Others n={others} one="Another page you opened isn't listed" many="more pages you opened aren't listed" onShow={showAll} />
    </section>
  );
}

/** The overview's watched pages that aren't the version last opened here, the latest change first. */
export function WatchedChanges({ client, mine, navigate }: { client: DocsworthClient; mine: Mine; navigate: Navigate }) {
  const { data, showAll } = useTitles(client, { ids: [...mine.watched.keys()], scope: INTERNAL, changes: true });
  const pages = inOrder([...mine.watched.keys()], data);
  const others = data?.others ?? 0;
  if (!pages.length && !others) return null;
  const changed = pages.filter((p) => p.version !== undefined && p.version !== mine.watched.get(p.id)).sort((a, b) => (b.changed ?? "").localeCompare(a.changed ?? ""));
  return (
    <section class="dw-watched" aria-labelledby="dw-watched">
      <h2 id="dw-watched">Changed since you last opened them</h2>
      {changed.length > 0 ? (
        <ul class="dw-recent">
          {changed.map((p) => (
            <li key={p.id}>
              <Link href={pageHref(p.id)} navigate={navigate}>
                {p.title}
              </Link>
              {p.changed && (
                <span class="dw-muted">
                  {" "}
                  · <span class="dw-num">{p.changed}</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        pages.length > 0 && <p class="dw-muted">{others ? "None of the internal pages you watch has changed." : "None of the pages you watch has changed."}</p>
      )}
      <Others n={others} one="Another page you watch isn't listed" many="more pages you watch aren't listed" onShow={showAll} />
    </section>
  );
}

/** A page's star and Watch, beside Edit. Showing them is having opened the page: it's the most recent now, at this version. */
export function PageMarks({ mine, page }: { mine: Mine; page: Pick<UiReadResponse, "id" | "version"> }) {
  const { id, version } = page;
  useEffect(() => mine.change(opened(id, version)), [id, version]);
  const starred = mine.starred.includes(id);
  const watched = mine.watched.has(id);
  return (
    <>
      <button type="button" class="secondary dw-star" aria-pressed={starred} aria-label="Star this page" title={starred ? "Starred: in your sidebar, in this browser" : "Star: keep it in your sidebar, in this browser"} onClick={() => mine.change(star(id, !starred))}>
        {starred ? "\u2605" : "\u2606"}
      </button>
      <button
        type="button"
        class="secondary dw-watch"
        title={watched ? "Stop listing it on the overview when it changes" : "The overview lists it when it has changed since you last opened it, in this browser. Nothing is sent."}
        onClick={() => mine.change(watch(id, !watched, version))}
      >
        {watched ? "Watching" : "Watch"}
      </button>
    </>
  );
}
