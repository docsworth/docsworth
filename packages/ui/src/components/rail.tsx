import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { type DocsworthClient, DocsworthError } from "../client.js";
import { hashFor } from "../headings.js";
import type { Backlinks, Capabilities, GoneFiles, HistoryList, PagePrs, PageSources, SourceState, UiReadResponse } from "../types.js";
import { Link, type Navigate, SlaBadge } from "./basics.js";
import { useCall } from "./call.js";
import type { PageHeading } from "./pages.js";

// A page's right rail in the web app: its contents, details, sources, the files it names that are
// gone, what links to it, its history, and its pending changes. Each section asks the server for
// its own part and fails on its own, so a slow GitHub doesn't hold the contents. Everything here
// is text nodes: no page text reaches HTML.

const pageHref = (id: string) => `/p/${encodeURIComponent(id)}`;

function Section({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    <section class="dw-rail-section" aria-label={label}>
      <h2>{label}</h2>
      {children}
    </section>
  );
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The contents: the page's h2 and h3, the one the reader is at marked. */
export function Contents({ headings, active, navigate }: { headings: PageHeading[]; active: string | null; navigate: Navigate }) {
  const items = headings.flatMap((h) => {
    const href = hashFor(h.id);
    return href ? [{ ...h, href }] : [];
  });
  if (!items.length) return null;
  return (
    <Section label="Contents">
      <ul class="dw-toc">
        {items.map((h) => (
          <li key={h.id} class={`dw-toc-${h.level}${h.id === active ? " dw-active" : ""}`}>
            <Link href={h.href} navigate={navigate} current={h.id === active ? "location" : false}>
              {h.text}
            </Link>
          </li>
        ))}
      </ul>
    </Section>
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
        <dd class="dw-num">{page.last_verified}</dd>
        <dt>Review</dt>
        <dd>
          every {page.review_every}
          {page.due ? `, due ${page.due}` : ""} <SlaBadge state={page.sla_state} due={page.due} />
        </dd>
        {page.applies_to.length > 0 && (
          <>
            <dt>Applies to</dt>
            <dd>
              {page.applies_to.map((a) => (
                <code key={a}>{a}</code>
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

const SOURCE_STATE: Record<SourceState["state"], string> = { unchanged: "unchanged", changed: "changed since its pin", unchecked: "not checked" };

function Sources({ client, page }: { client: DocsworthClient; page: UiReadResponse }) {
  const call = useCall(() => client.call<PageSources>("ui_sources", { id: page.id }), `sources:${page.id}`);
  const r = call.data;
  return (
    <Section label="Sources">
      {call.error ? (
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
                  <code>{s.path}</code> <span class="dw-muted">in {s.repo}</span>
                </>
              ) : (
                <span class="dw-muted">A source</span>
              )}{" "}
              <span class={`dw-badge ${s.state === "unchanged" ? "ok" : s.state === "changed" ? "warn" : ""}`}>{SOURCE_STATE[s.state]}</span>
              {s.state === "changed" && /^https:\/\//.test(s.compare_url) && (
                <>
                  {" "}
                  <a href={s.compare_url} target="_blank" rel="noopener noreferrer">
                    the change
                  </a>
                </>
              )}
              {s.state === "unchecked" && <div class="dw-muted">{s.reason}</div>}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function Gone({ client, id }: { client: DocsworthClient; id: string }) {
  const call = useCall(() => client.call<GoneFiles>("ui_gone", { id }), `gone:${id}`);
  const r = call.data;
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
          {r.pages.length === 0 && r.others === 0 ? (
            <p class="dw-muted">No page you can see links here.</p>
          ) : (
            <ul class="dw-rail-list">
              {r.pages.map((p) => (
                <li key={p.id}>
                  <Link href={pageHref(p.id)} navigate={navigate}>
                    {p.title}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {r.others > 0 && (
            <button type="button" class="secondary dw-small" onClick={() => setAll(true)} title="Pages for another team's audience, or naming one's pages: showing them counts as reading them">
              Show {r.others} more
            </button>
          )}
        </>
      )}
    </Section>
  );
}

/** A history entry, as the rail lists it. */
export type HistoryEntry = HistoryList["commits"][number];

function History({ client, id, onOpen, open }: { client: DocsworthClient; id: string; onOpen: (entry: HistoryEntry) => void; open: string | null }) {
  const [all, setAll] = useState(false);
  const call = useCall(() => client.call<HistoryList>("ui_history", { id, limit: all ? 100 : 5 }), `history:${id}:${all}`);
  const r = call.data;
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
                  <span class="dw-num">{c.date}</span> · {c.author} · <code>{c.sha.slice(0, 7)}</code>
                </button>
              </li>
            ))}
          </ul>}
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
}) {
  const { client, page, caps, navigate } = props;
  const github = caps?.mode === "github";
  return (
    <aside class="dw-rail" aria-label="About this page">
      <Contents headings={props.headings} active={props.active} navigate={navigate} />
      <Details page={page} repo={caps?.repo ?? null} navigate={navigate} />
      {((page.source_count ?? 0) > 0 || page.sources_problem) && <Sources client={client} page={page} />}
      <Gone client={client} id={page.id} />
      <LinkedFrom client={client} id={page.id} navigate={navigate} />
      <History client={client} id={page.id} onOpen={props.onOpenChange} open={props.open} />
      {github ? (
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
