import { useEffect, useRef, useState } from "preact/hooks";
import type { DocsworthClient } from "../client.js";
import type { PageSummary, TreeFolder } from "../types.js";
import { Link, type Navigate } from "./basics.js";

// The app's navigation: the sidebar's tree of the visible pages, by folder, and a page's
// breadcrumbs. Page titles are text nodes here, never HTML.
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

/** The folders from the root down to `path`'s own (under the knowledge root): `.`, `a`, `a/b`. */
export function foldersOf(path: string, knowledgeRoot: string): string[] {
  const root = knowledgeRoot.replace(/\/+$/, "");
  if (!path.startsWith(`${root}/`)) return ["."];
  const parts = path.slice(root.length + 1).split("/").slice(0, -1);
  return [".", ...parts.map((_, i) => parts.slice(0, i + 1).join("/"))];
}

const last = (path: string) => path.split("/").at(-1)!;

/** `waiting`: a page route whose page hasn't loaded yet; the tree stays as it is until it has. */
export function Sidebar(props: { client: DocsworthClient; navigate: Navigate; current: CurrentPage | null; knowledgeRoot: string | null; waiting?: boolean }) {
  const { client, navigate, current, knowledgeRoot, waiting = false } = props;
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

  // The current page's folders open by themselves, filtered to its audience; with no page, the root, to internal pages.
  useEffect(() => {
    if (!knowledgeRoot || waiting) return;
    const filter = current?.acl ?? "internal";
    const auto = current ? foldersOf(current.path, knowledgeRoot).filter((f) => !closed.has(f)) : ["."];
    setOpened((o) => new Set([...o, ...auto.filter((f) => !closed.has(f))]));
    for (const f of auto) load(f, filter, current?.id);
  }, [current?.id, current?.path, current?.acl, knowledgeRoot, waiting]);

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
          return (
            <li key={d}>
              <button type="button" class="dw-tree-folder" aria-expanded={open} onClick={() => toggle(d)} title={folders.has(d) ? undefined : "Opening it counts as reading the pages it lists"}>
                {last(d)}
              </button>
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
      <Link href="/pages" navigate={navigate} class="dw-tree-all">
        All pages
      </Link>
      {knowledgeRoot ? folder(".", 0) : <p class="dw-muted dw-tree-note">Loading…</p>}
    </nav>
  );
}

/** Where a page sits: its folders under the knowledge root, each to the index filtered to it, then its title. */
export function Breadcrumbs({ path, title, knowledgeRoot, navigate }: { path: string; title: string; knowledgeRoot: string; navigate: Navigate }) {
  const folders = foldersOf(path, knowledgeRoot).slice(1);
  return (
    <nav class="dw-crumbs" aria-label="Breadcrumb">
      <ol>
        <li>
          <Link href="/pages" navigate={navigate}>
            Pages
          </Link>
        </li>
        {folders.map((f) => (
          <li key={f}>
            <Link href={`/pages?path=${encodeURIComponent(f)}`} navigate={navigate}>
              {last(f)}
            </Link>
          </li>
        ))}
        <li aria-current="page">{title}</li>
      </ol>
    </nav>
  );
}
