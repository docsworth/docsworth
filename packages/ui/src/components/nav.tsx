import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { DocsworthClient } from "../client.js";
import { folderHref, foldersOf, foldersTo, newPageHref } from "../folders.js";
import { matchTitles } from "../fuzzy.js";
import { useGuest } from "../guest.js";
import type { Mine } from "../personal.js";
import type { PageSummary, TreeFolder } from "../types.js";
import { Link, type Navigate } from "./basics.js";
import { type Scope, SideGroup, useTitles } from "./personal.js";
import { Highlighted } from "./search.js";

// The app's navigation: the sidebar (a filter by title, the starred and the recent pages, and the
// tree of the visible pages, by folder), and a page's breadcrumbs. Page titles are text nodes here,
// never HTML.
//
// The tree loads one folder at a time (`ui_tree`). A folder the app opens by itself (the root,
// the current page's folders) asks only for internal pages and the current page's audience,
// which taint nothing a reader of that page isn't tainted by already, so the tab can still edit
// it. A folder the reader opens, or "Show N more", asks for every visible page.

const pageHref = (id: string) => `/p/${encodeURIComponent(id)}`;

/** The page being read, where the tree should open and mark it. */
export interface CurrentPage {
  id: string;
  path: string;
  acl: string;
}

/**
 * A folder as loaded: by the audience it was filtered to, or unfiltered (null), and the page it
 * kept whatever the filter. While a new ask is out, the last answer stays on screen (`shown`).
 */
type Loaded = { filter: string | null; pin?: string } & ({ data: TreeFolder } | { error: string } | { loading: true; shown?: TreeFolder });

const last = (path: string) => path.split("/").at(-1)!;

/** How many matches the filter lists: past it, a page of rows on each letter is slow and no use. */
const MATCHES = 100;

/**
 * The filter above the tree. While it holds text, the pages whose titles match stand in for
 * `children` (the lists and the tree), under their folders. They're asked for at the first letter,
 * within `scope` as the tree is. Enter opens the best match, marked as such; the arrows move among
 * the matches, and Escape clears the box.
 */
function TreeFilter(props: { client: DocsworthClient; navigate: Navigate; current: CurrentPage | null; knowledgeRoot: string | null; scope: Scope | null; children: ComponentChildren }) {
  const { client, navigate, current, knowledgeRoot, scope } = props;
  const [q, setQ] = useState("");
  const on = q.trim() !== "";
  const { data, error, showAll } = useTitles(client, on ? { scope } : null);
  const found = useMemo(() => (on && data ? matchTitles(q, data.pages) : []), [q, data]);
  const matches = found.slice(0, MATCHES);
  const folders = new Map<string, typeof matches>();
  for (const m of matches) {
    const folder = foldersOf(m.page.path, knowledgeRoot ?? "").at(-1)!;
    folders.set(folder, [...(folders.get(folder) ?? []), m]);
  }
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const onKeyDown = (e: KeyboardEvent) => {
    // An input method's own keys (quick-open.tsx says why 229).
    if (!on || e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setQ("");
      input.current?.focus();
    } else if (e.key === "Enter" && e.target === input.current) {
      e.preventDefault();
      if (matches[0]) navigate(pageHref(matches[0].page.id));
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const stops = [input.current!, ...box.current!.querySelectorAll<HTMLElement>("a.dw-tree-page")];
      const at = stops.indexOf(e.target as HTMLElement);
      if (at === -1) return;
      e.preventDefault();
      stops[(at + (e.key === "ArrowDown" ? 1 : stops.length - 1)) % stops.length]!.focus();
    }
  };
  return (
    <div ref={box} onKeyDown={onKeyDown}>
      <input ref={input} class="dw-tree-filter" aria-label="Filter the tree by title" placeholder="Filter by title" autocomplete="off" spellcheck={false} value={q} onInput={(e) => setQ(e.currentTarget.value)} />
      {!on && props.children}
      {on && (
        <>
          <p class="dw-muted dw-tree-note" role="status">
            {error ?? (!data ? "Loading…" : found.length > MATCHES ? `The best ${MATCHES} of ${found.length} pages` : found.length ? `${found.length} ${found.length === 1 ? "page" : "pages"}` : "No title matches")}
          </p>
          {[...folders]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([folder, ms]) => (
              <section key={folder} aria-label={folder === "." ? "The root folder" : folder}>
                {folder !== "." && <p class="dw-tree-where">{folder.split("/").join(" / ")}</p>}
                <ul class="dw-tree">
                  {ms
                    .sort((a, b) => a.page.title.localeCompare(b.page.title))
                    .map(({ page, marks }) => (
                      <li key={page.id}>
                        <Link href={pageHref(page.id)} navigate={navigate} class={`dw-tree-page${page === matches[0]!.page ? " dw-tree-best" : ""}`} current={current?.id === page.id}>
                          <Highlighted text={page.title} marks={marks} />
                        </Link>
                      </li>
                    ))}
                </ul>
              </section>
            ))}
          {data && data.others > 0 && (
            <button type="button" class="dw-tree-more" onClick={showAll} title="Pages for another team's audience, or naming one's pages: showing them counts as reading them">
              Look through {data.others} more
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** How many of the last opened pages the sidebar lists. */
const RECENT = 5;

/**
 * `waiting`: a page route whose page hasn't loaded yet; the tree and the lists stay as they are until
 * it has. `at`: the folder whose page is on screen, on a folder's route. `mine`: the pages this browser
 * keeps, where it keeps any.
 */
export function Sidebar(props: { client: DocsworthClient; navigate: Navigate; current: CurrentPage | null; knowledgeRoot: string | null; waiting?: boolean; at?: string | null; mine?: Mine | null }) {
  const mayStart = useGuest() === false;
  const { client, navigate, current, knowledgeRoot, waiting = false, at = null, mine } = props;
  const scope = waiting ? null : { acl: current?.acl ?? "internal", current: current?.id };
  const folders = useRef(new Map<string, Loaded>()).current;
  const [, redraw] = useState(0);
  // Folders the reader closed: the app doesn't open them again by itself. A ref, so the
  // auto-open below, which runs after paint, sees a close clicked meanwhile.
  const closed = useRef(new Set<string>()).current;
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set(["."]));

  /** `pin`: the page being read, kept in its folder whatever the filter. */
  const load = (path: string, filter: string | null, pin?: string) => {
    const had = folders.get(path);
    // Already there, or on its way, unfiltered, or with this filter and this page kept: nothing to ask.
    if (had && !("error" in had) && (had.filter === null || (had.filter === filter && had.pin === pin))) return;
    const asking: Loaded = { filter, pin, loading: true, shown: had && "data" in had ? had.data : had && "loading" in had ? had.shown : undefined };
    folders.set(path, asking);
    redraw((n) => n + 1);
    // Only the latest ask for a folder lands: an unfiltered one isn't overwritten by an older filtered one.
    const land = (v: Loaded) => {
      if (folders.get(path) !== asking) return;
      folders.set(path, v);
      redraw((n) => n + 1);
    };
    client.call<TreeFolder>("ui_tree", { ...(path === "." ? {} : { path }), ...(filter === null ? {} : { with_acl: filter }), ...(filter !== null && pin ? { current: pin } : {}) }).then(
      (data) => land({ filter, pin, data }),
      (e: unknown) => land({ filter, pin, error: e instanceof Error ? e.message : String(e) }),
    );
  };

  // The current page's folders open by themselves, filtered to its audience; with no page, the root and the folders down
  // to the one on screen, to internal pages: going to a folder marks the tab with nothing its page doesn't.
  useEffect(() => {
    if (!knowledgeRoot || waiting) return;
    const filter = current?.acl ?? "internal";
    const auto = current ? foldersOf(current.path, knowledgeRoot).filter((f) => !closed.has(f)) : foldersTo(at ?? ".").filter((f) => f === "." || !closed.has(f));
    setOpened((o) => new Set([...o, ...auto.filter((f) => !closed.has(f))]));
    for (const f of auto) load(f, filter, current?.id);
  }, [current?.id, current?.path, current?.acl, at, knowledgeRoot, waiting]);

  const toggle = (path: string) => {
    if (opened.has(path)) {
      closed.add(path);
      setOpened((o) => new Set([...o].filter((p) => p !== path)));
    } else {
      closed.delete(path);
      setOpened((o) => new Set([...o, path]));
      // One of the current page's folders asks as the auto-open would (nothing, if it matches);
      // another loaded before shows as it was; only "Show N more" widens a folder.
      if (current && knowledgeRoot && foldersOf(current.path, knowledgeRoot).includes(path)) load(path, current.acl, current.id);
      else if (!folders.has(path)) load(path, null);
    }
  };

  const item = (p: PageSummary) => (
    <li key={p.id}>
      <Link href={pageHref(p.id)} navigate={navigate} class="dw-tree-page" current={current?.id === p.id}>
        {p.title}
      </Link>
    </li>
  );

  const folder = (path: string, depth: number) => {
    const f = folders.get(path);
    const data = f && "data" in f ? f.data : f && "loading" in f ? f.shown : undefined;
    if (f && "error" in f) return <p class="dw-muted dw-tree-note">{f.error}</p>;
    if (!data) return <p class="dw-muted dw-tree-note">Loading…</p>;
    const { index, pages, dirs, others } = data;
    return (
      <ul class="dw-tree">
        {index && item(index)}
        {pages.map(item)}
        {dirs.map((d) => {
          const open = opened.has(d);
          const newHere = newPageHref(d);
          return (
            <li key={d}>
              <div class="dw-tree-row">
                <button type="button" class="dw-tree-toggle" aria-expanded={open} aria-label={`Pages in ${d}`} onClick={() => toggle(d)} title={folders.has(d) ? undefined : "Opening it counts as reading the pages it lists"} />
                <Link href={folderHref(d)} navigate={navigate} class="dw-tree-folder" current={at === d}>
                  {last(d)}
                </Link>
                {newHere && mayStart && (
                  <Link href={newHere} navigate={navigate} class="dw-tree-new" label={`New page in ${d}`}>
                    +
                  </Link>
                )}
              </div>
              {open && folder(d, depth + 1)}
            </li>
          );
        })}
        {others > 0 && (
          <li>
            <button type="button" class="dw-tree-more" onClick={() => load(path, null)} title="Pages and folders for another team's audience, or naming one's pages: showing them counts as reading them">
              Show {others} more
            </button>
          </li>
        )}
      </ul>
    );
  };

  return (
    <nav class="dw-sidebar-tree" aria-label="Pages">
      <TreeFilter client={client} navigate={navigate} current={current} knowledgeRoot={knowledgeRoot} scope={scope}>
        {mine && (
          <>
            <SideGroup label="Starred" client={client} ids={mine.starred} scope={scope} byTitle navigate={navigate} />
            <SideGroup label="Recently viewed" client={client} ids={mine.recent.filter((id) => id !== current?.id).slice(0, RECENT)} scope={scope} navigate={navigate} />
          </>
        )}
        <Link href="/pages" navigate={navigate} class="dw-tree-all">
          All pages
        </Link>
        {knowledgeRoot ? folder(".", 0) : <p class="dw-muted dw-tree-note">Loading…</p>}
      </TreeFilter>
    </nav>
  );
}

/** Where a page sits: its folders under the knowledge root, each to its page, then its title. Beside them, a new page in its folder. */
export function Breadcrumbs({ path, title, knowledgeRoot, navigate }: { path: string; title: string; knowledgeRoot: string; navigate: Navigate }) {
  const folders = foldersOf(path, knowledgeRoot).slice(1);
  // A folder's own first page says nothing of the pages under it, which a search may have led past.
  const opens = /\/(?:index|readme)\.md$/i.test(path) ? folders.at(-1) : undefined;
  return <Crumbs folders={folders} title={title} newIn={folders.at(-1) ?? "."} opens={opens} navigate={navigate} />;
}

/** Breadcrumbs through `folders`, by their paths, to `title`, and "New page here" for folder `newIn`. `opens`: the folder this is the first page of. */
export function Crumbs({ folders, title, newIn, opens, navigate }: { folders: readonly string[]; title: string; newIn: string; opens?: string; navigate: Navigate }) {
  const newHere = useGuest() === false ? newPageHref(newIn) : null;
  return (
    <div class="dw-crumbs-row">
      <nav class="dw-crumbs" aria-label="Breadcrumb">
        <ol>
          <li>
            <Link href="/pages" navigate={navigate}>
              Pages
            </Link>
          </li>
          {folders.map((f) => (
            <li key={f}>
              <Link href={folderHref(f)} navigate={navigate}>
                {last(f)}
              </Link>
            </li>
          ))}
          <li aria-current="page">{title}</li>
        </ol>
      </nav>
      {(opens || newHere) && (
        <span class="dw-crumbs-tools">
          {opens && (
            <Link href={folderHref(opens)} navigate={navigate}>
              Pages in this folder
            </Link>
          )}
          {newHere && (
            <Link href={newHere} navigate={navigate} class="dw-new-here">
              New page here
            </Link>
          )}
        </span>
      )}
    </div>
  );
}
