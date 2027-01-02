import type { ComponentChildren } from "preact";
import { useEffect, useMemo } from "preact/hooks";
import type { LoadAttachment } from "../attachments.js";
import type { DocsworthClient } from "../client.js";
import { folderHref } from "../folders.js";
import { folderTarget, type Target, titleLine } from "../headings.js";
import { pageRoute } from "../markdown.js";
import type { FolderPage, PageSummary, UiReadResponse } from "../types.js";
import { Description, ErrorNotice, Link, type Navigate, PageMeta } from "./basics.js";
import { Loaded, useCall, useKept } from "./call.js";
import type { CollectionPages } from "./collection.js";
import { pagesHref } from "./listing.js";
import { Crumbs } from "./nav.js";
import { Prose } from "./pages.js";
import { Others } from "./personal.js";

// A folder's page: its index page's text, its folders, and its other pages with their descriptions
// (`ui_folder`). The index's text is that page's own, from `ui_page`, drawn as every page's is
// (Prose). Titles, folder names and descriptions are text nodes.

const last = (path: string) => path.split("/").at(-1)!;
/** The most pages `ui_folder` gives. */
const ALL = 1000;

interface Scrolls {
  target: Target | null;
  onTargetSettled: (key: number) => void;
}

/** The index page's text, with a way to the page itself, where it's edited and discussed. */
function IndexText({ client, index, knowledgeRoot, navigate, attachments, ...scrolls }: { client: DocsworthClient; index: PageSummary; knowledgeRoot: string | null; navigate: Navigate; attachments: (id: string) => LoadAttachment } & Scrolls) {
  const call = useCall(() => client.call<UiReadResponse & { links: Record<string, string> }>("ui_page", { id: index.id }), `folder-index:${index.id}`);
  const pageIds = useMemo(() => new Map(Object.entries(call.data?.links ?? {})), [call.data]);
  const loadAttachment = useMemo(() => attachments(index.id), [client, index.id]);
  return (
    <Loaded call={call}>
      {(page) => {
        const line = titleLine(page.content, page.title);
        return (
          <>
            {page.acl !== "internal" && <div class="dw-note">Docsworth shows this page only to the {page.acl} team.</div>}
            <Prose
              markdown={line === null ? page.content : page.content.slice(line.length)}
              before={line ?? undefined}
              pagePath={page.path}
              pageIds={pageIds}
              navigate={navigate}
              hashLinks
              codeTools
              knowledgeRoot={knowledgeRoot}
              loadAttachment={loadAttachment}
              {...scrolls}
            />
          </>
        );
      }}
    </Loaded>
  );
}

/** How a collection is to be shown, as the address has it (page-fields.ts); any other fragment is a heading's, of the folder's index page. */
const isView = (fragment: string) => fragment.startsWith("view--");

/** Folder `path`'s page. `view`: what the address has after its `#`. `collection` draws the folder's pages where it's one: its code is a chunk of the host's. `attachments` loads an index page's own images and files, by its id; `tools` is what else can be done with the folder. */
export function FolderView(props: { tools?: ComponentChildren; client: DocsworthClient; path: string; view?: string; collection: (shown: Parameters<typeof CollectionPages>[0]) => ComponentChildren; knowledgeRoot: string | null; navigate: Navigate; attachments: (id: string) => LoadAttachment } & Scrolls) {
  const { client, path, navigate, target } = props;
  // Kept while "Show them" asks again, so the index page's text stays as it is.
  const view = isView(props.view ?? "") ? props.view : undefined;
  const list = useKept<FolderPage>(client, "ui_folder", { path, view });
  // The address has another view, by Back or a link: asked for unless it has been. From its start: how many were asked for was of the one before.
  useEffect(() => {
    if (list.args.view !== view) list.ask({ ...list.args, view, limit: undefined });
  }, [view]);
  const parts = path === "." ? [] : path.split("/").filter(Boolean);
  const name = parts.at(-1) ?? "The root folder";
  const crumbs = <Crumbs folders={parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"))} title={name} newIn={parts.join("/") || "."} navigate={navigate} />;
  const f = list.data;
  if (!f)
    return (
      <>
        {crumbs}
        {list.error ? <ErrorNotice error={list.error} /> : <p class="dw-muted">Loading…</p>}
      </>
    );
  return (
    <article class="dw-page dw-folder">
      {crumbs}
      <h1>{f.index?.title ?? name}</h1>
      {props.tools && <div class="dw-folder-tools">{props.tools}</div>}
      {f.index && (
        <>
          <PageMeta page={f.index} navigate={navigate} />
          <p class="dw-muted">
            This folder's index page:{" "}
            <Link href={pageRoute(f.index.id)} navigate={navigate}>
              open it
            </Link>{" "}
            to edit it or see its history.
          </p>
          <IndexText client={client} index={f.index} knowledgeRoot={props.knowledgeRoot} navigate={navigate} attachments={props.attachments} target={target?.page === folderTarget(path) ? target : null} onTargetSettled={props.onTargetSettled} />
        </>
      )}
      {f.collection && (
        <section aria-labelledby="dw-folder-pages">
          <h2 id="dw-folder-pages">Pages</h2>
          {props.collection({
            list,
            path,
            navigate,
            more: (
              <p class="dw-muted">
                <Link href={pagesHref({ path: parts.join("/") })} navigate={navigate}>
                  Every page here
                </Link>
                , by type, state and review date.
              </p>
            ),
          })}
        </section>
      )}
      {f.dirs.length > 0 && (
        <section aria-labelledby="dw-folder-dirs">
          <h2 id="dw-folder-dirs">Folders</h2>
          <ul class="dw-folder-dirs">
            {f.dirs.map((d) => (
              <li key={d}>
                <Link href={folderHref(d)} navigate={navigate}>
                  {last(d)}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!f.collection && (
        <section aria-labelledby="dw-folder-pages">
          <h2 id="dw-folder-pages">Pages</h2>
          {f.pages.length === 0 && <p class="dw-muted">No {f.index ? "other " : ""}page here{f.others ? " is for everyone" : ""}.</p>}
          <ul class="dw-folder-pages">
            {f.pages.map((p) => (
              <li key={p.id}>
                <Link href={pageRoute(p.id)} navigate={navigate}>
                  {p.title}
                </Link>
                {p.status !== "canonical" && <span class="dw-muted"> · {p.status === "deprecated" ? "retired" : p.status}</span>}
                {p.description && <Description text={p.description} />}
              </li>
            ))}
          </ul>
          {f.total > f.pages.length && (
            <p class="dw-muted">
              The first {f.pages.length} of {f.total}.{" "}
              {f.pages.length < ALL && (
                <button type="button" class="secondary" disabled={list.busy} onClick={() => list.ask({ ...list.args, limit: ALL })}>
                  Show all {f.total}
                </button>
              )}
            </p>
          )}
          <Others n={f.others} one="Another page or folder is here" many="more pages and folders are here" onShow={() => list.ask({ ...list.args, all: true })} />
          {Boolean(list.error) && <ErrorNotice error={list.error} />}
          <p class="dw-muted">
            <Link href={pagesHref({ path: parts.join("/") })} navigate={navigate}>
              As a table
            </Link>
            , with every page in the folders below, to filter and sort.
          </p>
        </section>
      )}
    </article>
  );
}
