import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { downloadAttachment, type LoadAttachment } from "../attachments.js";
import { type DocsworthClient, DocsworthError } from "../client.js";
import { hashFor } from "../headings.js";
import type { Backlinks, Capabilities, GoneFiles, HistoryEntry, HistoryList, LinkedPage, LinksOut, PagePrs, PageSources, PageSummary, RelatedPages, SourceState, UiReadResponse } from "../types.js";
import { Link, type Navigate, SlaBadge } from "./basics.js";
import { whoMade } from "./byline.js";
import { type Call, useCall } from "./call.js";
import { useGuest } from "../guest.js";
import { writeBlocked } from "./forms.js";
import { pathShown } from "../source-files.js";
import { pagesHref } from "./listing.js";
import type { PageHeading } from "./pages.js";

// A page's right rail in the web app: its contents, details, sources, the files it names that are
// gone, what it links to and what links to it, the pages related to it, its history, and its
// pending changes. Each section asks the server for
// its own part and fails on its own, so a slow GitHub doesn't hold the contents. Everything here
// is text nodes: no page text reaches HTML.

export const pageHref = (id: string) => `/p/${encodeURIComponent(id)}`;
/** A page as commit `sha` left it, and two of its versions compared: URLs that survive a reload. */
export const versionHref = (id: string, sha: string) => `${pageHref(id)}/version/${sha}`;
export const compareHref = (id: string, from: string, to: string) => `${pageHref(id)}/compare/${from}/${to}`;

function Section({ label, title, children }: { label: string; title?: string; children: ComponentChildren }) {
  return (
    <section class="dw-rail-section" aria-label={label}>
      <h2 title={title}>{label}</h2>
      {children}
    </section>
  );
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface ContentsOf {
  headings: PageHeading[];
  active: string | null;
  navigate: Navigate;
}

/** The page's h2 and h3, the one the reader is at marked; null with none. */
function toc({ headings, active, navigate }: ContentsOf) {
  const items = headings.flatMap((h) => {
    const href = hashFor(h.id);
    return href ? [{ ...h, href }] : [];
  });
  if (!items.length) return null;
  return (
    <ul class="dw-toc">
      {items.map((h) => (
        <li key={h.id} class={`dw-toc-${h.level}${h.id === active ? " dw-active" : ""}`}>
          <Link href={h.href} navigate={navigate} current={h.id === active ? "location" : false}>
            {h.text}
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function Contents(props: ContentsOf) {
  const list = toc(props);
  return list && <Section label="Contents">{list}</Section>;
}

/** The contents under a page's title, closed: on a phone the rail comes after the whole page. */
export function FoldedContents(props: ContentsOf) {
  const list = toc(props);
  return (
    list && (
      <details class="dw-contents">
        <summary>Contents</summary>
        {list}
      </details>
    )
  );
}

/** The page's file on GitHub, at the default branch's head, each part of its path encoded. */
const githubFile = (repo: string, path: string) => {
  const encode = (p: string) => p.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${encode(repo)}/blob/HEAD/${encode(path)}`;
};

function Details({ page, repo, navigate }: { page: UiReadResponse; repo: string | null; navigate: Navigate }) {
  return (
    <Section label="Details">
      <dl class="dw-facts">
        <dt>Owner</dt>
        <dd>
          <Link href={`/t/${encodeURIComponent(page.owner_team)}`} navigate={navigate}>
            {page.owner_team}
          </Link>
        </dd>
        <dt>Status</dt>
        <dd>
          {page.status} · {page.type}
        </dd>
        <dt>Verified</dt>
        <dd class="dw-num">
          {page.last_verified}
          {page.changed_since_verified && ", changed since"}
        </dd>
        <dt>Review</dt>
        <dd>
          every {page.review_every}
          {page.due ? `, due ${page.due}` : ""} <SlaBadge state={page.sla_state} due={page.due} />
        </dd>
        {page.applies_to.length > 0 && (
          <>
            <dt>Applies to</dt>
            <dd>
              {[...new Set(page.applies_to)].map((a) => (
                <Link key={a} href={pagesHref({ label: a })} navigate={navigate} label={`Pages that apply to ${a}`}>
                  <code>{a}</code>
                </Link>
              ))}
            </dd>
          </>
        )}
        {page.supersedes.length > 0 && (
          <>
            <dt>Replaces</dt>
            <dd>
              {[...new Set(page.supersedes)].map((id) => (
                <Link key={id} href={pageHref(id)} navigate={navigate}>
                  <code>{id}</code>
                </Link>
              ))}
            </dd>
          </>
        )}
        {page.acl !== "internal" && (
          <>
            <dt>Audience</dt>
            <dd>the {page.acl} team</dd>
          </>
        )}
        <dt>File</dt>
        <dd>
          <code>{page.path}</code>
          {repo && (
            <a href={githubFile(repo, page.path)} target="_blank" rel="noopener noreferrer">
              on GitHub
            </a>
          )}
        </dd>
      </dl>
    </Section>
  );
}

const SOURCE_STATE: Record<SourceState["state"], string> = { unchanged: "unchanged", changed: "changed since", unchecked: "couldn't be read" };

function Sources({ call, page, edit, navigate, onOpen, open }: { call: Call<PageSources | null>; page: UiReadResponse; edit: boolean; navigate: Navigate; onOpen: (source: number) => void; open: number | null }) {
  const r = call.data;
  return (
    <Section label="Files it describes">
      {!page.source_count && !page.sources_problem ? (
        <p class="dw-muted">
          Names no file.
          {edit && (
            <>
              {" "}
              <Link href={`${pageHref(page.id)}/edit?sources`} navigate={navigate}>
                Name one
              </Link>
            </>
          )}
        </p>
      ) : call.error ? (
        <p class="dw-muted">{message(call.error)}</p>
      ) : !r ? (
        <p class="dw-muted">Checking…</p>
      ) : !r.checked ? (
        <p class="dw-muted">
          {r.count} {r.count === 1 ? "source" : "sources"}: {r.why}.
        </p>
      ) : r.problem ? (
        <p class="dw-muted">
          Its <code>sources</code> isn't valid: <code>docsworth lint</code> says why.
        </p>
      ) : (
        <ul class="dw-rail-list">
          {r.sources.map((s, i) => (
            <li key={i}>
              {s.repo && s.path ? (
                <>
                  <code>{pathShown({ path: s.path, folder: s.folder })}</code> <span class="dw-muted">in {s.repo}</span>
                </>
              ) : (
                <span class="dw-muted">A source</span>
              )}{" "}
              <span class={`dw-badge ${s.state === "unchanged" ? "ok" : s.state === "changed" ? "warn" : ""}`}>{SOURCE_STATE[s.state]}</span>
              {s.state === "changed" && s.change !== "modified" && <div class="dw-muted">{s.change === "removed" ? "It's gone from the default branch." : "It isn't a regular file there now."}</div>}
              {s.state === "changed" && (
                <div>
                  {s.change === "modified" && !s.folder && (
                    <button type="button" class="dw-linklike" aria-pressed={open === i} aria-label={`Show what changed in ${s.path}`} onClick={() => onOpen(i)}>
                      Show what changed
                    </button>
                  )}
                  {/^https:\/\//.test(s.compare_url) && (
                    <>
                      {s.change === "modified" && !s.folder && <span class="dw-muted"> · </span>}
                      <a href={s.compare_url} target="_blank" rel="noopener noreferrer" title="Every file that changed in that repository since">
                        compare on GitHub
                      </a>
                    </>
                  )}
                </div>
              )}
              {s.state === "unchecked" && <div class="dw-muted">{s.reason}</div>}
              {s.checked === true && <div class="dw-muted">Checked against it{s.day ? ` as it was on ${s.day}` : ""}</div>}
              {s.checked === false && <div class="dw-muted">Not checked against it yet</div>}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** The files of `repo`, this repository, that `Sources` says are gone, by path: said there, and not again among the files gone. */
const goneSources = (r: PageSources | null | undefined, repo: string | null): string[] =>
  r?.checked ? r.sources.flatMap((s) => (s.state === "changed" && s.change === "removed" && s.repo.toLowerCase() === repo?.toLowerCase() ? [s.path] : [])) : [];

function Gone({ client, id, told }: { client: DocsworthClient; id: string; told?: ReadonlySet<string> }) {
  const call = useCall(() => client.call<GoneFiles>("ui_gone", { id }), `gone:${id}`);
  const r = call.data?.checked ? { ...call.data, files: call.data.files.filter((f) => !told?.has(f.path)) } : call.data;
  // Nothing gone is nothing to say, unless a reference was checked only in part; a page that
  // couldn't be checked says why.
  if (r?.checked && r.files.length === 0 && !r.undated) return null;
  return (
    <Section label="Files it names that are gone">
      {call.error ? (
        <p class="dw-muted">{message(call.error)}</p>
      ) : !r ? (
        <p class="dw-muted">Checking…</p>
      ) : !r.checked ? (
        <p class="dw-muted">Not checked: {r.why}.</p>
      ) : (
        <>
          {r.files.length > 0 && (
            <ul class="dw-rail-list">
              {r.files.map((f) => (
                <li key={f.path}>
                  <code>{f.path}</code>
                  <div class="dw-muted">{f.removed ? `removed ${f.removed} in ${f.commit}` : "removed"}</div>
                </li>
              ))}
            </ul>
          )}
          {r.undated && <p class="dw-muted">Some references were checked at its newest change only: git couldn't date the lines that name them.</p>}
        </>
      )}
    </Section>
  );
}

/** What the button that shows another audience's pages says of a click on it. */
const COUNTS_AS_READING = "Pages for another team's audience, or naming one's pages: showing them counts as reading them";

/** `others` more that another audience's pages would add: counted, and shown on a click. */
function ShowOthers({ others, onShow }: { others: number; onShow: () => void }) {
  if (others === 0) return null;
  return (
    <button type="button" class="secondary dw-small" onClick={onShow} title={COUNTS_AS_READING}>
      Show {others} more
    </button>
  );
}

function PageList<P extends PageSummary>({ pages, navigate, why }: { pages: readonly P[]; navigate: Navigate; why?: (page: P) => string }) {
  if (!pages.length) return null;
  return (
    <ul class="dw-rail-list">
      {pages.map((p) => (
        <li key={p.id}>
          <Link href={pageHref(p.id)} navigate={navigate}>
            {p.title}
          </Link>
          {why && <div class="dw-muted">{why(p)}</div>}
        </li>
      ))}
    </ul>
  );
}

const sizeOf = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** One attachment: a click saves it, as one on its link in the text does. */
function Attachment({ file, load }: { file: LinksOut["attachments"][number]; load: LoadAttachment }) {
  const [failed, setFailed] = useState(false);
  return (
    <li>
      <button type="button" class="dw-linklike" title="Save this file" onClick={() => void downloadAttachment(file.src, load).then((ok) => setFailed(!ok))}>
        {file.name}
      </button>{" "}
      <span class="dw-muted">{failed ? "couldn't be loaded" : sizeOf(file.size)}</span>
    </li>
  );
}

/** How many other sites the rail names before it only counts them. */
const SITES_SHOWN = 8;

/**
 * What the page's own text links to: pages, other sites (by host, as text: the links are in the
 * page), and its attachments, in two sections. One with nothing in it isn't drawn. `onLinked` is given
 * the pages that add nothing to what the tab has read: never those "Show them" asks for.
 */
function LinksTo({ client, id, navigate, load, onLinked }: { client: DocsworthClient; id: string; navigate: Navigate; load: LoadAttachment; onLinked?: (pages: LinkedPage[]) => void }) {
  const [all, setAll] = useState(false);
  const call = useCall(() => client.call<LinksOut>("ui_links_out", { id, ...(all ? { all: true } : {}) }), `links-out:${id}:${all}`);
  const r = call.data;
  useEffect(() => {
    if (r && !all) onLinked?.(r.pages);
  }, [r]);
  if (!r) return <Failed label="Links to" call={call} />;
  const sites = r.web.length - SITES_SHOWN;
  return (
    <>
      {(r.pages.length > 0 || r.web.length > 0 || r.others > 0) && (
        <Section label="Links to">
          <PageList pages={r.pages} navigate={navigate} />
          {r.web.length > 0 && (
            <ul class="dw-rail-list">
              {r.web.slice(0, SITES_SHOWN).map((w) => (
                <li key={w.host}>
                  <code>{w.host}</code>
                  {w.links > 1 && <span class="dw-muted"> {w.links} links</span>}
                </li>
              ))}
              {sites > 0 && (
                <li class="dw-muted">
                  and {sites} more {sites === 1 ? "site" : "sites"}
                </li>
              )}
            </ul>
          )}
          <ShowOthers others={r.others} onShow={() => setAll(true)} />
        </Section>
      )}
      {r.attachments.length > 0 && (
        <Section label="Attachments">
          <ul class="dw-rail-list">
            {r.attachments.map((f) => (
              <Attachment key={f.src} file={f} load={load} />
            ))}
          </ul>
          {r.attachments_cut && <p class="dw-muted">It names more files than are listed here.</p>}
        </Section>
      )}
    </>
  );
}

/** A section whose answer isn't here: nothing while it's on its way, and why when it failed. */
function Failed({ label, call }: { label: string; call: Call<unknown> }) {
  if (!call.error) return null;
  return (
    <Section label={label}>
      <p class="dw-muted">{message(call.error)}</p>
    </Section>
  );
}

/** `shares payments, 2 links in common`. */
function relation(p: RelatedPages["pages"][number]): string {
  const links = p.links > 0 ? `${p.links} ${p.links === 1 ? "link" : "links"} in common` : "";
  return [p.labels.length ? `shares ${p.labels.join(", ")}` : "", links].filter(Boolean).join(", ");
}

function Related({ client, id, navigate }: { client: DocsworthClient; id: string; navigate: Navigate }) {
  const [all, setAll] = useState(false);
  const call = useCall(() => client.call<RelatedPages>("ui_related", { id, ...(all ? { all: true } : {}) }), `related:${id}:${all}`);
  const r = call.data;
  if (!r) return <Failed label="Related" call={call} />;
  if (r.pages.length === 0 && r.others === 0) return null;
  return (
    <Section label="Related" title={'Pages that share an "applies to" label, or that link to, or are linked from, the same pages'}>
      <PageList pages={r.pages} navigate={navigate} why={relation} />
      <ShowOthers others={r.others} onShow={() => setAll(true)} />
    </Section>
  );
}

function LinkedFrom({ client, id, navigate }: { client: DocsworthClient; id: string; navigate: Navigate }) {
  const [all, setAll] = useState(false);
  const call = useCall(() => client.call<Backlinks>("ui_backlinks", { id, ...(all ? { all: true } : {}) }), `backlinks:${id}:${all}`);
  const r = call.data;
  return (
    <Section label="Linked from">
      {call.error ? (
        <p class="dw-muted">{message(call.error)}</p>
      ) : !r ? (
        <p class="dw-muted">Loading…</p>
      ) : (
        <>
          {r.pages.length === 0 && r.others === 0 && <p class="dw-muted">No page you can see links here.</p>}
          <PageList pages={r.pages} navigate={navigate} />
          <ShowOthers others={r.others} onShow={() => setAll(true)} />
        </>
      )}
    </Section>
  );
}

function History({ client, id, navigate, onOpen, open }: { client: DocsworthClient; id: string; navigate: Navigate; onOpen: (entry: HistoryEntry) => void; open: string | null }) {
  const [all, setAll] = useState(false);
  const call = useCall(() => client.call<HistoryList>("ui_history", { id, limit: all ? 100 : 5 }), `history:${id}:${all}`);
  const r = call.data;
  const [newest, before] = r?.commits ?? [];
  return (
    <Section label="History">
      {call.error ? (
        <p class="dw-muted">{message(call.error)}</p>
      ) : !r ? (
        <p class="dw-muted">Loading…</p>
      ) : !r.checked ? (
        <p class="dw-muted">{r.why}.</p>
      ) : (
        <>
          {r.commits.length === 0 && <p class="dw-muted">No committed change of this page to show.</p>}
          {r.commits.length > 0 && <ul class="dw-rail-list dw-history">
            {r.commits.map((c) => (
              <li key={c.sha}>
                <button type="button" class="dw-linklike" aria-pressed={open === c.sha} onClick={() => onOpen(c)}>
                  <span class="dw-num">{c.date}</span> · {whoMade(c) && `${whoMade(c)} · `}
                  <code>{c.sha.slice(0, 7)}</code>
                </button>{" "}
                <Link href={versionHref(id, c.sha)} navigate={navigate} class="dw-read" label={`Read this version, ${c.date} ${c.sha.slice(0, 7)}`}>
                  Read this version
                </Link>
              </li>
            ))}
          </ul>}
          {newest && before && (
            <p>
              <Link href={compareHref(id, before.sha, newest.sha)} navigate={navigate}>
                Compare versions
              </Link>
            </p>
          )}
          {r.more && !all && (
            <button type="button" class="secondary dw-small" onClick={() => setAll(true)}>
              All changes
            </button>
          )}
          {r.note ? <p class="dw-muted">{r.note}</p> : null}
          {r.left_out?.length ? (
            <p class="dw-muted">
              Not kept in this history, being over 5 MiB: {r.left_out.join(", ")}.
            </p>
          ) : null}
        </>
      )}
    </Section>
  );
}

/** Open PRs that change the page, from the editor's `ui_page_prs`: off on a server without it. */
function Pending({ client, id }: { client: DocsworthClient; id: string }) {
  const call = useCall(() => client.call<PagePrs>("ui_page_prs", { id }), `prs:${id}`);
  // The SDK's answer for a tool this server hasn't: any other error the tool gives is shown.
  const missing = call.error instanceof DocsworthError && /^Tool ui_page_prs not found$/i.test(call.error.message.trim());
  if (missing) return null;
  const r = call.data;
  return (
    <Section label="Pending changes">
      {call.error ? (
        <p class="dw-muted">{message(call.error)}</p>
      ) : !r ? (
        <p class="dw-muted">Checking…</p>
      ) : !r.checked ? (
        <p class="dw-muted">{r.why}.</p>
      ) : r.prs.length === 0 ? (
        <p class="dw-muted">No open pull request changes this page.</p>
      ) : (
        <ul class="dw-rail-list">
          {r.prs.map((pr) => (
            <li key={pr.number}>
              {pr.url && /^https:\/\//.test(pr.url) ? (
                <a href={pr.url} target="_blank" rel="noopener noreferrer">
                  #{pr.number}
                </a>
              ) : (
                `#${pr.number}`
              )}{" "}
              <span class="dw-muted">
                {pr.kind}
                {pr.draft ? ", draft" : ""}
                {/* In team mode, the person a PR is for, rather than the server's account that opened it. */}
                {pr.for ? ` for @${pr.for}` : pr.author ? ` by ${pr.author}` : ""}
                {pr.opened ? `, ${pr.opened.slice(0, 10)}` : ""}
              </span>
              {pr.outdated && (
                <>
                  {" "}
                  <span class="dw-badge warn">outdated</span>
                  <div class="dw-muted">The page changed since it opened, or the PR did: merging it would make citable text nobody verified. Close it, then verify again.</div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {r?.checked && r.truncated && <p class="dw-muted">Only the newest open pull requests were checked.</p>}
    </Section>
  );
}

/**
 * The rail beside a repo page. `onOpenChange` shows one history entry's change in the page;
 * `open` is the one shown. GitHub's parts (sources' state, pending PRs) need GitHub mode.
 */
export function PageRail(props: {
  client: DocsworthClient;
  page: UiReadResponse;
  caps: Capabilities | null;
  headings: PageHeading[];
  active: string | null;
  navigate: Navigate;
  onOpenChange: (entry: HistoryEntry) => void;
  open: string | null;
  /** A changed source, by its place in the list, to show what changed in it. */
  onOpenSource: (source: number) => void;
  openSource: number | null;
  /** The files it names, as `ui_sources` answers: asked for by the page, whose line under its date says it too. */
  sources: Call<PageSources | null>;
  /** Files that aren't there now which the page says beside Verify (`SinceVerified`): not said again here. */
  told?: ReadonlySet<string>;
  /** The page's attachments, as its text's are loaded. */
  loadAttachment: LoadAttachment;
  /** Given the pages this one links to that a link may preview. */
  onLinked?: (pages: LinkedPage[]) => void;
}) {
  const { client, page, caps, navigate } = props;
  const github = caps?.mode === "github";
  // What's read of the repository's other files, and of its pull requests, isn't a guest's to ask for.
  const all = useGuest() === false;
  return (
    <aside class="dw-rail" aria-label="About this page">
      <Contents headings={props.headings} active={props.active} navigate={navigate} />
      <Details page={page} repo={all ? (caps?.repo ?? null) : null} navigate={navigate} />
      {/* In a folder with no GitHub repository, one is named by hand: said only of a page that does already. */}
      {all && (github || (page.source_count ?? 0) > 0 || page.sources_problem) && (
        <Sources call={props.sources} page={page} edit={github && writeBlocked(caps, "propose_edit") === null} navigate={navigate} onOpen={props.onOpenSource} open={props.openSource} />
      )}
      {all && <Gone client={client} id={page.id} told={new Set([...(props.told ?? []), ...goneSources(props.sources.data, caps?.repo ?? null)])} />}
      <LinksTo client={client} id={page.id} navigate={navigate} load={props.loadAttachment} onLinked={props.onLinked} />
      <LinkedFrom client={client} id={page.id} navigate={navigate} />
      <Related client={client} id={page.id} navigate={navigate} />
      <History client={client} id={page.id} navigate={navigate} onOpen={props.onOpenChange} open={props.open} />
      {!all ? null : github ? (
        <Pending client={client} id={page.id} />
      ) : (
        caps && (
          <Section label="Pending changes">
            <p class="dw-muted">Open pull requests show in GitHub mode.</p>
          </Section>
        )
      )}
      <Section label="Links">
        <span title="Opening it counts as reading the pages drawn in it">
          <Link href={`${pageHref(page.id)}/graph`} navigate={navigate}>
            Its links as a graph
          </Link>
        </span>
      </Section>
    </aside>
  );
}

/** The rail beside a mirrored page: its contents only, as it has no repo file. */
export function MirrorRail({ headings, active, navigate }: { headings: PageHeading[]; active: string | null; navigate: Navigate }) {
  return (
    <aside class="dw-rail" aria-label="About this page">
      <Contents headings={headings} active={active} navigate={navigate} />
    </aside>
  );
}
