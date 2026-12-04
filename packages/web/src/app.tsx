import {
  type Capabilities,
  CaptureForm,
  type DocsworthClient,
  DocsworthError,
  type DraftInput,
  type DraftResult,
  ErrorNotice,
  GRAPH_LIMIT,
  type Graph,
  Link,
  LinkGraph,
  Loaded,
  type Navigate,
  isMirror,
  type MirrorReadResponse,
  type Overview,
  PageMeta,
  PageDetails,
  PageView,
  PrDone,
  Prose,
  type UiReadResponse,
  ResultList,
  SearchBox,
  type SearchResponse,
  StaleTable,
  TeamBars,
  Tiles,
  useCall,
  VerifyAction,
  type WriteResult,
} from "@docsworth/ui";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { pastedToken } from "./auth.js";
import { type Route, type Scroll, setLeaveGuard, useRoute } from "./router.js";

// The web app. Every view asks the server only for what it shows (each answer taints this
// tab with exactly the restricted pages it names, so drafting stays possible after reading
// ordinary pages).

/** Why a tab has no working token: none yet, the server refused it, or the link serve opened couldn't be used. */
export type NoTokenReason = "none" | "refused" | "expired";

const HEADLINE: Record<NoTokenReason, string> = {
  none: "Connect this tab to docsworth serve.",
  refused: "This tab's token no longer works.",
  expired: "The link docsworth serve opened has expired, or was already used.",
};

/** The port an origin names (80 when it names none). */
const portOf = (origin: string) => new URL(origin).port || "80";

/**
 * The connect screen: what to do, and a field for the printed link, the line it's in, or the
 * token. A paste connects this tab in place (`onToken`); it never navigates, so no token
 * enters the browser's history. The field is plain text, unnamed and opted out of password
 * managers, so no browser offers to save the token, and it's cleared once read.
 */
export function NoToken({ reason = "none", onToken, here = location }: { reason?: NoTokenReason; onToken?: (token: string) => void; here?: Pick<Location, "origin"> }) {
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<"unreadable" | { server: string } | null>(null);
  const port = portOf(here.origin);
  const submit = (e: Event) => {
    e.preventDefault();
    const pasted = pastedToken(value, here);
    setValue("");
    if (!pasted) return setProblem("unreadable");
    if (pasted.kind === "elsewhere") return setProblem({ server: pasted.server });
    setProblem(null);
    onToken?.(pasted.token);
  };
  return (
    <main class="dw-main dw-connect">
      <h1>Docsworth</h1>
      <p class="dw-sub">{HEADLINE[reason]}</p>
      {reason === "refused" && (
        <p>
          The server was restarted with a new token (<code>--rotate-token</code>), or another repository's server is on this port now. Paste its current link below.
        </p>
      )}
      <form class="dw-form" onSubmit={submit}>
        <label>
          <span>Link or token</span>
          <input
            type="text"
            value={value}
            onInput={(e) => setValue(e.currentTarget.value)}
            autocomplete="off"
            spellcheck={false}
            autocapitalize="off"
            data-1p-ignore=""
            data-lpignore="true"
            placeholder={`http://127.0.0.1:${port}/#t=…`}
          />
        </label>
        <div>
          <button type="submit" disabled={!value.trim()}>
            Connect
          </button>
        </div>
      </form>
      {problem === "unreadable" && (
        <p class="dw-note dw-error" role="alert">
          That isn't a link <code>docsworth serve</code> printed, or a token from <code>--print-token</code>.
        </p>
      )}
      {problem && problem !== "unreadable" && (
        <p class="dw-note" role="alert">
          That link is for the server on port {portOf(problem.server)}, not this one. Open <a href={`${problem.server}/`}>{problem.server}/</a> and paste it there.
        </p>
      )}
      <h2>Where to find it</h2>
      <ol>
        <li>
          In the terminal running <code>docsworth serve</code>, the line ending <code>at http://127.0.0.1:{port}/#t=…</code>. Copy the link, or the whole line.
        </li>
        <li>
          Lost it? <code>docsworth serve &lt;dir&gt; --print-token</code> prints the token again, beside the running server.
        </li>
        <li>
          Not running? <code>docsworth serve &lt;dir&gt;</code> starts it (stop it first to restart). On a Mac, started in a terminal, it opens the app in a new tab, already connected.
        </li>
      </ol>
      <p class="dw-muted">The token is kept for this tab only, so a new tab asks again.</p>
    </main>
  );
}

/** While a tab trades the code in the link serve opened for its token. */
export function Connecting() {
  return (
    <main class="dw-main dw-connect">
      <h1>Docsworth</h1>
      <p class="dw-sub">Connecting…</p>
    </main>
  );
}

function Header({ route, caps, navigate }: { route: Route; caps?: Capabilities; navigate: Navigate }) {
  const items: [string, string, Route["name"]][] = [
    ["/", "Overview", "overview"],
    ["/search", "Search", "search"],
    ["/graph", "Graph", "graph"],
    ["/capture", "Capture", "capture"],
  ];
  return (
    <header class="dw-header">
      <Link href="/" navigate={navigate} class="dw-brand">
        Docsworth
      </Link>
      <nav class="dw-nav" aria-label="Main">
        {items.map(([href, label, name]) => (
          <a
            key={href}
            href={href}
            aria-current={route.name === name ? "page" : undefined}
            onClick={(e) => {
              e.preventDefault();
              navigate(href);
            }}
          >
            {label}
          </a>
        ))}
      </nav>
      {caps && (
        <span class="dw-who">
          <span>{caps.repo ?? `${caps.org} (local)`}</span>
          <span class="dw-badge">{caps.mode === "github" ? `@${caps.login}` : "local mode"}</span>
          <Link href="/settings" navigate={navigate}>
            Settings
          </Link>
        </span>
      )}
    </header>
  );
}

/** How many of each overview list to ask for first: a big repo has hundreds of stale pages. */
const OVERVIEW_LIST_LIMIT = 20;

function OverviewView({ client, caps, navigate }: { client: DocsworthClient; caps?: Capabilities; navigate: Navigate }) {
  // The server names only the pages it returns, so only those count as read; "Show all"
  // asks again for every one.
  const [all, setAll] = useState(false);
  const call = useCall(() => client.call<Overview>("ui_overview", all ? {} : { list_limit: OVERVIEW_LIST_LIMIT }), `overview:${all}`);
  const more = (shown: number, total: number | undefined) =>
    !all && (total ?? 0) > shown ? (
      <p class="dw-muted">
        The first {shown} of {total}.{" "}
        <button type="button" class="secondary" onClick={() => setAll(true)}>
          Show all {total}
        </button>
      </p>
    ) : null;
  return (
    <Loaded call={call}>
      {(o) => (
        <>
          <h1>Knowledge overview</h1>
          <p class="dw-sub">
            As of {o.as_of}: the {o.totals.pages} pages {caps?.mode === "github" ? `@${caps.login} can see` : "visible in local mode"}.
          </p>
          <Tiles
            items={[
              { value: o.totals.pages, label: "pages" },
              { value: o.totals.citable, label: "citable by agents" },
              { value: o.totals.overdue, label: "past review date" },
              { value: o.totals.due_soon, label: "due for review soon" },
            ]}
          />
          {(o.skipped_files ?? 0) > 0 && (
            <div class="dw-note">
              {o.skipped_files === 1
                ? "1 file under the knowledge root couldn't be read as a page, so nothing here shows it. "
                : `${o.skipped_files} files under the knowledge root couldn't be read as pages, so nothing here shows them. `}
              <code>docsworth lint</code> {o.skipped_files === 1 ? "lists it" : "lists them"} and says why.
            </div>
          )}
          <h2>By team</h2>
          <TeamBars teams={o.teams} navigate={navigate} />
          <h2>Due soon</h2>
          {o.due_soon.length === 0 ? (
            <p class="dw-muted">Nothing is due in the next two weeks.</p>
          ) : (
            <ul>
              {o.due_soon.map((p) => (
                <li key={p.id}>
                  <Link href={`/p/${encodeURIComponent(p.id)}`} navigate={navigate}>
                    {p.title}
                  </Link>{" "}
                  <span class="dw-muted">
                    · {p.owner_team} · due {p.due}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {more(o.due_soon.length, o.due_soon_total)}
          <h2>Stale or unowned</h2>
          <StaleTable entries={o.stale} navigate={navigate} />
          {more(o.stale.length, o.stale_total)}
          {caps && !caps.pro_commands?.length && (
            <div class="dw-note">
              Docsworth pro adds each team's review digest, an ownership dashboard, admin reports (audit, access review, usage), runbooks compiled into agent skills, and a read-only Confluence and Notion mirror.
            </div>
          )}
        </>
      )}
    </Loaded>
  );
}

function SearchView({ client, q, navigate }: { client: DocsworthClient; q: string; navigate: Navigate }) {
  return (
    <>
      <h1>Search</h1>
      <SearchBox key={q} initial={q} onSearch={(next) => navigate(`/search?q=${encodeURIComponent(next)}`)} />
      {q ? <SearchResults client={client} q={q} navigate={navigate} /> : <p class="dw-muted">Agents see the same results: citable pages, and what the gate left out.</p>}
    </>
  );
}

function SearchResults({ client, q, navigate }: { client: DocsworthClient; q: string; navigate: Navigate }) {
  const call = useCall(() => client.call<SearchResponse>("search", { query: q, limit: 15, snippets: "text" }), q);
  return <Loaded call={call}>{(r) => <ResultList response={r} navigate={navigate} />}</Loaded>;
}

type UiPage = (UiReadResponse | MirrorReadResponse) & { links: Record<string, string> };

const pageHref = (id: string) => `/p/${encodeURIComponent(id)}`;

/** The PR an edit just opened, shown once on the page the app returns to. */
let proposed: { id: string; result: WriteResult } | null = null;

function PageRoute({ client, caps, id, navigate, scroll }: { client: DocsworthClient; caps?: Capabilities; id: string; navigate: Navigate; scroll: Scroll }) {
  const call = useCall(() => client.call<UiPage>("ui_page", { id }), id);
  // Once per answer, so a target set and settled doesn't render the page's markdown again.
  const pageIds = useMemo(() => new Map(Object.entries(call.data?.links ?? {})), [call.data]);
  const [opened] = useState(() => {
    const p = proposed?.id === id ? proposed.result : null;
    proposed = null;
    return p;
  });
  return (
    <Loaded call={call}>
      {(page) => (
        <PageView page={page} pageIds={pageIds} navigate={navigate} hashLinks target={scroll.target} onTargetSettled={scroll.settled}>
          {opened && <PrDone result={opened} what="Proposed" />}
          {/* A mirrored page is a copy of the old wiki: it can't be edited here. */}
          {!isMirror(page) && (
            <>
              <PageDetails page={page} repo={caps?.repo ?? null} />
              <div class="dw-actions">
                <Link href={`${pageHref(page.id)}/edit`} navigate={navigate} class="dw-button">
                  Edit
                </Link>
                {/* Opens the edit screen with the status set: the person still gives a reason and opens the PR. */}
                {page.status !== "deprecated" && (
                  <Link href={`${pageHref(page.id)}/edit?retire`} navigate={navigate} class="dw-button secondary">
                    Retire this page
                  </Link>
                )}
                <VerifyAction caps={caps ?? null} page={page} onVerify={() => client.call<WriteResult>("verify", { id: page.id })} />
              </div>
            </>
          )}
        </PageView>
      )}
    </Loaded>
  );
}

// The edit screen and the editor are their own chunks, loaded the first time someone edits.
type EditModule = typeof import("@docsworth/ui/edit");
let editModule: Promise<EditModule> | null = null;
const loadEditModule = () => (editModule ??= import("@docsworth/ui/edit"));

export const LEAVE_WITH_CHANGES = "Leave without opening a PR? Your changes to this page will be lost.";
export const LEAVE_WHILE_SAVING = "Your PR is still being opened. Leave anyway? It may still open (check the repository's pull requests on GitHub), but if it fails, these changes are lost.";

function EditRoute({ client, caps, id, retire, navigate }: { client: DocsworthClient; caps?: Capabilities; id: string; retire: boolean; navigate: Navigate }) {
  const [mod, setMod] = useState<EditModule | "failed" | null>(null);
  useEffect(() => {
    loadEditModule().then(setMod, () => {
      editModule = null;
      setMod("failed");
    });
  }, []);
  const call = useCall(() => client.call<UiPage>("ui_page", { id }), `edit:${id}`);
  // With unsaved changes, leaving the screen asks first: in the app, and for a reload or close.
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!dirty) return;
    setLeaveGuard(() => confirm(saving ? LEAVE_WHILE_SAVING : LEAVE_WITH_CHANGES));
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    addEventListener("beforeunload", onUnload);
    return () => {
      setLeaveGuard(null);
      removeEventListener("beforeunload", onUnload);
    };
  }, [dirty, saving]);
  if (mod === "failed")
    return (
      <div class="dw-note dw-error" role="alert">
        The editor couldn't load. Reload the page.
      </div>
    );
  return (
    <Loaded call={call}>
      {(page) =>
        isMirror(page) ? (
          <div class="dw-note">Mirrored pages are copies of the old wiki and can't be edited here.</div>
        ) : !mod ? (
          <p class="dw-muted">Loading the editor…</p>
        ) : (
          <mod.EditPage
            page={page}
            caps={caps ?? null}
            navigate={navigate}
            preset={retire ? { status: "deprecated" } : undefined}
            onSubmit={(proposal, reason) => client.call<WriteResult>("propose_edit", { id: page.id, ...proposal, reason })}
            onDirty={setDirty}
            onSaving={setSaving}
            onCancel={() => navigate(pageHref(page.id))}
            onDone={(result) => {
              setLeaveGuard(null);
              proposed = { id: page.id, result };
              navigate(pageHref(page.id));
            }}
          />
        )
      }
    </Loaded>
  );
}

/** What a team should look at first: past review, then due soon, then unverified; retired pages last. */
const REVIEW_ORDER: Record<string, number> = { overdue: 0, due_soon: 1, unverified: 2, fresh: 3 };
const byReview = (a: Graph["nodes"][number], b: Graph["nodes"][number]) =>
  Number(a.status === "deprecated") - Number(b.status === "deprecated") ||
  (REVIEW_ORDER[a.sla_state] ?? 3) - (REVIEW_ORDER[b.sla_state] ?? 3) ||
  (a.due ?? "9999").localeCompare(b.due ?? "9999") ||
  a.title.localeCompare(b.title);

function TeamView({ client, team, navigate }: { client: DocsworthClient; team: string; navigate: Navigate }) {
  const call = useCall(() => client.call<Graph>("ui_graph", { owner_team: team }), team);
  return (
    <Loaded call={call}>
      {(g) => (
        <>
          <h1>{team}</h1>
          <p class="dw-sub">
            {g.nodes.length} pages owned by this team that you can see, what needs review first.{" "}
            <Link href={`/graph?team=${encodeURIComponent(team)}`} navigate={navigate}>
              Its link graph
            </Link>
          </p>
          <ul class="dw-results">
            {[...g.nodes].sort(byReview).map((p) => (
              <li class="dw-result" key={p.id}>
                <h3>
                  <Link href={`/p/${encodeURIComponent(p.id)}`} navigate={navigate}>
                    {p.title}
                  </Link>
                </h3>
                <PageMeta page={p} navigate={navigate} />
              </li>
            ))}
          </ul>
        </>
      )}
    </Loaded>
  );
}

function GraphView({ client, team, navigate }: { client: DocsworthClient; team: string | null; navigate: Navigate }) {
  // The server picks at most GRAPH_LIMIT pages (the most-linked), and names only those.
  const call = useCall(() => client.call<Graph>("ui_graph", { max_nodes: GRAPH_LIMIT, ...(team ? { owner_team: team } : {}) }), `graph:${team ?? ""}`);
  return (
    <Loaded call={call}>
      {(g) => {
        const total = g.total ?? g.nodes.length;
        const limited = total > g.nodes.length;
        const owned = team ? ` owned by ${team}` : "";
        const links = `${g.edges.length} ${g.edges.length === 1 ? "link" : "links"}`;
        return (
          <>
            <h1>{team ? `Link graph: ${team}` : "Link graph"}</h1>
            <p class="dw-sub">
              {limited
                ? `The ${g.nodes.length} most-linked of the ${total} pages${owned} you can see, and the ${links} among them.`
                : `${g.nodes.length} ${g.nodes.length === 1 ? "page" : "pages"}${owned} and ${links} you can see.`}{" "}
              Opening this view counts as reading the pages drawn in it, so drafting from this tab follows their audiences.
            </p>
            {(limited || team) && g.teams && (
              <p class="dw-teams">
                {team ? (
                  <Link href="/graph" navigate={navigate}>
                    All teams
                  </Link>
                ) : (
                  "One team's pages:"
                )}
                {g.teams.map((t) =>
                  t.team === team ? (
                    <strong key={t.team}>
                      {t.team} ({t.pages})
                    </strong>
                  ) : (
                    <Link key={t.team} href={`/graph?team=${encodeURIComponent(t.team)}`} navigate={navigate}>
                      {t.team} ({t.pages})
                    </Link>
                  ),
                )}
              </p>
            )}
            <LinkGraph graph={g} navigate={navigate} />
          </>
        );
      }}
    </Loaded>
  );
}

const NO_PAGES: ReadonlyMap<string, string> = new Map();

function CaptureView({ client, caps, navigate }: { client: DocsworthClient; caps?: Capabilities; navigate: Navigate }) {
  // The body is a textarea until the editor's chunk arrives (and stays one if it can't), as in
  // the edit screen: what's typed carries over.
  const [mod, setMod] = useState<EditModule | null>(null);
  useEffect(() => {
    loadEditModule().then(setMod, () => {
      editModule = null;
    });
  }, []);
  return (
    <>
      <h1>Capture a page</h1>
      <p class="dw-sub">Write it down while it's fresh. It opens as a draft PR for the owning team to review.</p>
      <CaptureForm
        caps={caps ?? null}
        teams={caps?.teams ?? []}
        onSubmit={(input: DraftInput) => client.call<DraftResult>("draft_page", { ...input })}
        bodyEditor={
          mod
            ? (body, setBody) => (
                <div class="dw-edit">
                  <section aria-label="Markdown">
                    <mod.MarkdownEditor value={body} onChange={setBody} label="Body of the new page" />
                  </section>
                  {/* A new page has no path yet, so its relative links preview as text. */}
                  <section aria-label="Preview" class="dw-edit-preview">
                    <Prose markdown={body} pagePath="" pageIds={NO_PAGES} navigate={navigate} />
                  </section>
                </div>
              )
            : undefined
        }
      />
    </>
  );
}

function SettingsView({ caps }: { caps?: Capabilities }) {
  if (!caps) return <p class="dw-muted">Loading…</p>;
  return (
    <>
      <h1>Settings</h1>
      <table class="dw-table">
        <tbody>
          <tr>
            <th scope="row">Mode</th>
            <td>{caps.mode === "github" ? `GitHub, as @${caps.login}` : "local: internal pages only, no writes"}</td>
          </tr>
          <tr>
            <th scope="row">Repository</th>
            <td>{caps.repo ?? "none (github.repo isn't set)"}</td>
          </tr>
          <tr>
            <th scope="row">Writes</th>
            <td>{caps.writes ? caps.write_tools.join(", ") : caps.writes_off}</td>
          </tr>
          <tr>
            <th scope="row">Docsworth pro</th>
            <td>{caps.pro_commands?.length ? `installed: ${caps.pro_commands.join(", ")}` : "not installed"}</td>
          </tr>
        </tbody>
      </table>
    </>
  );
}

function Shell({ client, onToken }: { client: DocsworthClient; onToken?: (token: string) => void }) {
  const [route, navigate, scroll] = useRoute();
  const caps = useCall(() => client.call<Capabilities>("ui_capabilities"), "caps");
  if (caps.error instanceof DocsworthError && caps.error.code === "unauthorized") return <NoToken reason="refused" onToken={onToken} />;
  const c = caps.data;
  let view: ComponentChildren;
  switch (route.name) {
    case "overview":
      view = <OverviewView client={client} caps={c} navigate={navigate} />;
      break;
    case "search":
      view = <SearchView client={client} q={route.q} navigate={navigate} />;
      break;
    case "page":
      view = <PageRoute key={route.id} client={client} caps={c} id={route.id} navigate={navigate} scroll={scroll} />;
      break;
    case "edit":
      view = <EditRoute key={`${route.id}${route.retire ? ":retire" : ""}`} client={client} caps={c} id={route.id} retire={route.retire} navigate={navigate} />;
      break;
    case "team":
      view = <TeamView client={client} team={route.team} navigate={navigate} />;
      break;
    case "graph":
      view = <GraphView client={client} team={route.team} navigate={navigate} />;
      break;
    case "capture":
      view = <CaptureView client={client} caps={c} navigate={navigate} />;
      break;
    case "settings":
      view = <SettingsView caps={c} />;
      break;
    default:
      view = <p>There's no such page in this app.</p>;
  }
  return (
    <div class="dw">
      <Header route={route} caps={c} navigate={navigate} />
      <main class="dw-main">
        {caps.error ? <ErrorNotice error={caps.error} /> : null}
        {view}
      </main>
    </div>
  );
}

/** `onToken` connects the tab with a pasted token (main.tsx's boot); `reason` says why there's no client. */
export function App({ client, reason, onToken }: { client: DocsworthClient | null; reason?: NoTokenReason; onToken?: (token: string) => void }) {
  return client ? <Shell client={client} onToken={onToken} /> : <NoToken reason={reason} onToken={onToken} />;
}
