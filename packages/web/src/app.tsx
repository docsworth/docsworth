import {
  appPath,
  appRepo,
  type AttachmentResponse,
  type Call,
  Breadcrumbs,
  type Capabilities,
  CaptureForm,
  type CurrentPage,
  DiscardAction,
  type DiscardResult,
  type DocsworthClient,
  DocsworthError,
  type DraftInput,
  type DraftResult,
  ErrorNotice,
  GRAPH_LIMIT,
  type Graph,
  hashFor,
  hashTarget,
  headingsIn,
  type HistoryChange,
  type HistoryEntry,
  Link,
  LinkGraph,
  Loaded,
  type Navigate,
  isMirror,
  MirrorRail,
  type MirrorReadResponse,
  type Overview,
  PageActions,
  PageMeta,
  type PageHeading,
  PageRail,
  type PagesFilter,
  type PagesIndex,
  PagesTable,
  type PageType,
  PageView,
  PrDone,
  Prose,
  type UiPrPage,
  type UiReadResponse,
  listVisiblePages,
  QuickOpen,
  type RepoInfo,
  SearchPage,
  Sidebar,
  StaleTable,
  TeamBars,
  ThemeToggle,
  Tiles,
  type UiSearchResponse,
  useCall,
  VerifyAction,
  type VerifyResult,
  type WaitingChange,
  type WriteResult,
} from "@docsworth/ui";
import type { ComponentChildren } from "preact";
import type { LinkTarget, PagePr, PagePrs } from "@docsworth/ui/edit";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { keepAlive, tabDrafts } from "@docsworth/ui/drafts";
import { highlightIn } from "@docsworth/ui/highlight";
import { type Claimed, type Mode, pastedInvite, pastedToken } from "./auth.js";
import { type PairView, WebConnector } from "./pair.js";
import { mayLeaveApp, type Route, type Scroll, setLeaveGuard, useRoute } from "./router.js";

// The web app. Every view asks the server only for what it shows (each answer taints this
// tab with exactly the restricted pages it names, so drafting stays possible after reading
// ordinary pages).

/**
 * Why a tab has no working token: none yet, the server refused it, the link serve opened couldn't
 * be used, or (team mode) Disconnect couldn't get the server to revoke it.
 */
export type NoTokenReason = "none" | "refused" | "expired" | "unrevoked";

const HEADLINE: Record<NoTokenReason, string> = {
  none: "Connect this browser to Docsworth.",
  refused: "This browser's token no longer works.",
  expired: "The link docsworth serve opened has expired, or was already used.",
  unrevoked: "Connect this browser to Docsworth.",
};

/** Why an invite didn't connect, in the person's words. */
const CLAIM_PROBLEM: Record<Extract<Claimed, { ok: false }>["why"], string> = {
  used: "This invite was already used, or has expired: an invite works once. Ask this server's admin for a new one.",
  limited: "Too many invite links that didn't work were tried on this server in the last minute. Try again in a minute.",
  failed: "The server didn't take the invite: it may not be reachable just now. Try again in a moment.",
};

/** The port an origin names (80 when it names none). */
const portOf = (origin: string) => new URL(origin).port || "80";

type NoTokenProps = {
  reason?: NoTokenReason;
  onToken?: (token: string) => void;
  onPaired?: (token: string) => void;
  /** Team mode: claims a pasted invite, and connects this tab with its token. */
  onInvite?: (code: string) => Promise<Claimed>;
  here?: Pick<Location, "origin">;
  /** Makes the Connect button's connector (tests give their own fetch). */
  connector?: (d: { onView: (v: PairView) => void; onToken: (token: string) => void }) => WebConnector;
  /** A team server's screen, known already (the tab's token was a person's). */
  team?: boolean;
  /** Asks the server's mode, when it isn't known: until it answers, "Connecting…". Without it, local. */
  mode?: () => Promise<Mode>;
};

/**
 * The connect screen: a team server's (invites only) or a local server's (Connect, or a pasted
 * link), as the server's mode says.
 */
export function NoToken(props: NoTokenProps) {
  const [mode, setMode] = useState<Mode | null>(props.team ? "team" : props.mode ? null : "local");
  useEffect(() => {
    if (mode === null) void props.mode!().then(setMode, () => setMode("local"));
  }, []);
  if (mode === null) return <Connecting />;
  return mode === "team" ? <TeamConnect {...props} /> : <LocalConnect {...props} />;
}

/**
 * A team server's connect screen: there's no pairing, only invites. An invite link opened in this
 * browser connects it (the invite screen); one pasted here connects this tab in place, a new
 * session. The field is plain text, unnamed and opted out of password managers, and it's
 * cleared once read.
 */
function TeamConnect({ reason = "none", onInvite, here = location }: NoTokenProps) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<"unreadable" | { origin: string } | Extract<Claimed, { ok: false }>["why"] | null>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    const pasted = pastedInvite(value, here);
    setValue("");
    if (!pasted) return setProblem("unreadable");
    if (pasted.kind === "elsewhere") return setProblem({ origin: pasted.origin });
    if (!onInvite) return;
    setProblem(null);
    setBusy(true);
    const r = await onInvite(pasted.code);
    setBusy(false);
    if (!r.ok) setProblem(r.why);
  };
  return (
    <main class="dw-main dw-connect">
      <h1>Docsworth</h1>
      <p class="dw-sub">{HEADLINE[reason === "expired" ? "none" : reason]}</p>
      {reason === "refused" && <p>It was revoked, or went unused too long. Ask this server's admin for a new invite, then open it in this browser.</p>}
      {reason === "unrevoked" && (
        <p class="dw-note" role="alert">
          This browser forgot its token, but the server didn't answer when told to revoke it, so it may still work wherever it was copied. This browser tries again at its next
          Disconnect; meanwhile, ask this server's admin to revoke it: <code>docsworth service people</code> lists it, and <code>docsworth service revoke</code> ends it.
        </p>
      )}
      <p>This server connects people by invite. Open the invite link its admin sent you in this browser, or paste it here.</p>
      <form class="dw-form" onSubmit={(e) => void submit(e)}>
        <label>
          <span>Invite link</span>
          <input
            type="text"
            value={value}
            onInput={(e) => setValue(e.currentTarget.value)}
            autocomplete="off"
            spellcheck={false}
            autocapitalize="off"
            data-1p-ignore=""
            data-lpignore="true"
            placeholder={`${here.origin}/#i=…`}
          />
        </label>
        <div>
          <button type="submit" disabled={busy || !value.trim()}>
            {busy ? "Connecting…" : "Connect"}
          </button>
        </div>
      </form>
      {problem === "unreadable" && (
        <p class="dw-note dw-error" role="alert">
          That isn't an invite link: one looks like <code>{here.origin}/#i=…</code>
        </p>
      )}
      {problem && typeof problem === "object" && (
        <p class="dw-note" role="alert">
          That invite is for {problem.origin}, not this server. Open the link itself in this browser.
        </p>
      )}
      {(problem === "used" || problem === "limited" || problem === "failed") && (
        <p class="dw-note dw-error" role="alert">
          {CLAIM_PROBLEM[problem]}
        </p>
      )}
      <p class="dw-muted">Once connected, this browser stays connected, in every tab and after a restart, until you disconnect it in Settings.</p>
    </main>
  );
}

/**
 * The invite screen (team mode): the invite's code is already out of the address bar, and is
 * claimed only on this Connect, never before. With a token the browser keeps, it can keep that one.
 */
export function Invite({ origin, onConnect, onKeep }: { origin: string; onConnect: () => Promise<Claimed>; onKeep?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Extract<Claimed, { ok: false }>["why"] | null>(null);
  const connect = async () => {
    setBusy(true);
    setProblem(null);
    const r = await onConnect();
    if (!r.ok) {
      setProblem(r.why);
      setBusy(false);
    }
  };
  return (
    <main class="dw-main dw-connect">
      <h1>Docsworth</h1>
      <p class="dw-sub">Connect this browser to {new URL(origin).host}.</p>
      <p>This invite is for you alone, and works once. Once connected, this browser stays connected, in every tab and after a restart, until you disconnect it in Settings.</p>
      <div>
        <button type="button" onClick={() => void connect()} disabled={busy}>
          {busy ? "Connecting…" : "Connect"}
        </button>
        {onKeep && (
          <>
            {" "}
            <button type="button" class="secondary" onClick={onKeep} disabled={busy}>
              Keep this browser's connection
            </button>
          </>
        )}
      </div>
      {problem && (
        <p class="dw-note dw-error" role="alert">
          {CLAIM_PROBLEM[problem]}
        </p>
      )}
    </main>
  );
}

/**
 * A local server's connect screen: Connect, and a field for the printed link, the line it's in, or
 * the token. A paste connects this tab in place (`onToken`, a new session); Connect's approval
 * (`onPaired`) keeps this tab's session when the token is the one it had. Neither navigates, so
 * no token enters the browser's history. The field is plain text, unnamed and opted out of
 * password managers, so no browser offers to save the token, and it's cleared once read.
 */
function LocalConnect({
  reason = "none",
  onToken,
  onPaired,
  here = location,
  connector = (d) => new WebConnector({ fetch: fetch.bind(globalThis), ...d }),
}: NoTokenProps) {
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
          The server was restarted with a new token (<code>--rotate-token</code>), or another repository's server is on this port now. Click Connect, or paste its current link below.
        </p>
      )}
      <ConnectHere make={(onView) => connector({ onView, onToken: (t) => (onPaired ?? onToken)?.(t) })} />
      <h2>Or paste a link</h2>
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
          With the login service installed, <code>docsworth open</code> opens this app in a new tab, already connected.
        </li>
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
      <p class="dw-muted">Once connected, this browser stays connected, in every tab and after a restart, until you disconnect it in Settings.</p>
    </main>
  );
}

/** Connect: this server shows a dialog, and the person clicks Allow in it. Only this server's own words are shown. */
function ConnectHere({ make }: { make: (onView: (v: PairView) => void) => WebConnector }) {
  const [view, setView] = useState<PairView>({ kind: "idle" });
  // Made with the component, so a click in its first frame works too. Leaving the page cancels
  // what's in flight but doesn't stop the connector: a page the browser keeps (back/forward
  // cache) comes back with this same one, and Connect must still work there.
  const [connector] = useState(() => make(setView));
  useEffect(() => {
    const leave = () => void connector.cancel();
    addEventListener("pagehide", leave);
    return () => {
      removeEventListener("pagehide", leave);
      connector.stop();
    };
  }, []);
  const connect = () => void connector.connect();
  if (view.kind === "waiting")
    return (
      <div class="dw-connect-now">
        <p class="dw-pair-waiting" role="status" data-pair-waiting>
          Click <strong>Allow</strong> in the Docsworth dialog. If you don't see it, it may be behind a full-screen window or on another desktop.
        </p>
        {/* Connect again closes that dialog and shows a new one. */}
        <button type="button" onClick={connect}>
          Connect again
        </button>{" "}
        <button type="button" class="secondary" onClick={() => void connector.cancel()}>
          Cancel
        </button>
      </div>
    );
  return (
    <div class="dw-connect-now">
      <p>Docsworth on this computer can let this browser in: click Connect, then click Allow in the dialog that opens.</p>
      <button type="button" onClick={connect} disabled={view.kind === "starting"}>
        {view.kind === "starting" ? "Connecting…" : "Connect"}
      </button>
      {view.kind === "error" && (
        <p class="dw-note dw-error" role="alert">
          {view.message}
        </p>
      )}
    </div>
  );
}

/**
 * The repos a server of several serves, for a URL that names none (in team mode, those the person
 * can access). Names are the server's, checked as names.
 */
function RepoHome({ repos, client, team, onDisconnect }: { repos: Call<RepoInfo[] | null>; client: DocsworthClient; team?: boolean; onDisconnect?: () => unknown }) {
  return (
    <div class="dw dw-app">
      <header class="dw-header">
        <span class="dw-brand">Docsworth</span>
        <span class="dw-who">
          <ThemeToggle />
        </span>
      </header>
      <main class="dw-main dw-home">
        <h1>Knowledge repositories</h1>
        <Loaded call={repos}>
          {(list) =>
            list?.length ? (
              <ul class="dw-repos">
                {list.map((r) => (
                  <li key={r.name}>
                    <a href={`/r/${r.name}/`}>{r.name}</a> <span class="dw-muted">{repoState(r)}</span>
                    {r.state === "unavailable" && r.reason && <p class="dw-note">{r.reason}</p>}
                  </li>
                ))}
              </ul>
            ) : (
              <p>{team ? "GitHub gives you access to none of the repositories this server serves." : "This server serves no repositories."}</p>
            )
          }
        </Loaded>
        <ThisBrowser client={client} team={team} onDisconnect={onDisconnect} />
      </main>
    </div>
  );
}

/** A repo's state: who it reads as; in team mode, what GitHub lets the person do there. */
const repoState = (r: RepoInfo) =>
  r.state === "ready" ? (r.access ? `you can ${r.access}` : r.mode === "github" ? `as @${r.login ?? "?"}` : "local") : r.state === "starting" ? "starting…" : "unavailable";

/** Choosing another repo loads its app, with the same token, once the current screen may be left. */
function RepoSwitch({ repos }: { repos: RepoInfo[] }) {
  const current = appRepo();
  return (
    <select
      class="dw-repo-switch"
      aria-label="Repository"
      value={current ?? ""}
      onChange={(e) => {
        const name = e.currentTarget.value;
        if (name === current) return;
        if (!mayLeaveApp()) {
          e.currentTarget.value = current ?? "";
          return;
        }
        location.assign(`/r/${name}/`);
      }}
    >
      {current === null && <option value="">Repository…</option>}
      {repos.map((r) => (
        <option key={r.name} value={r.name}>
          {r.state === "ready" ? r.name : `${r.name} (${r.state})`}
        </option>
      ))}
    </select>
  );
}

/** A tab the extension opened to ask for this browser's connection: it was handed over, and nothing else happens here. */
export function ConnectingExtension() {
  return (
    <main class="dw-main dw-connect">
      <h1>Docsworth</h1>
      <p class="dw-sub">This tab is connecting the Docsworth extension. You can close it.</p>
      <p>
        <a href="/">Open Docsworth</a>
      </p>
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

function Header({
  route,
  caps,
  repos,
  navigate,
  sidebar,
  onMenu,
  children,
}: {
  route: Route;
  caps?: Capabilities;
  repos?: RepoInfo[] | null;
  navigate: Navigate;
  sidebar: boolean | null;
  onMenu: () => void;
  children?: ComponentChildren;
}) {
  // The whole-repo graph left the header: it's linked from the overview and team pages, and a
  // page's neighbours from its rail.
  const items: [string, string, Route["name"]][] = [
    ["/", "Overview", "overview"],
    ["/pages", "All pages", "pages"],
    ["/search", "Search", "search"],
    ["/capture", "Capture", "capture"],
  ];
  // `local` is the org init gives a folder with no remote or --org: a label that says nothing here.
  const repoLabel = caps && (caps.repo || caps.org !== "local") ? (caps.repo ?? `${caps.org} (local)`) : null;
  const mode = caps?.mode === "github" ? `@${caps.login}` : "local mode";
  return (
    <header class="dw-header">
      {sidebar !== null && (
        <button type="button" class="dw-menu secondary" aria-controls="dw-sidebar" aria-expanded={sidebar} aria-label={sidebar ? "Hide the page tree" : "Show the page tree"} onClick={onMenu} />
      )}
      <Link href="/" navigate={navigate} class="dw-brand">
        Docsworth
      </Link>
      {repos && repos.length > 1 && <RepoSwitch repos={repos} />}
      <nav class="dw-nav" aria-label="Main">
        {items.map(([href, label, name]) => (
          <a
            key={href}
            href={appPath(href)}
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
      {children}
      <span class="dw-who">
        {caps && (
          <>
            {/* Titled, as a header short of room cuts them short. */}
            {repoLabel && (
              <span class="dw-repo" title={repoLabel}>
                {repoLabel}
              </span>
            )}
            <span class="dw-badge" title={mode}>
              {mode}
            </span>
          </>
        )}
        <ThemeToggle />
        {caps && (
          <Link href="/settings" navigate={navigate}>
            Settings
          </Link>
        )}
      </span>
    </header>
  );
}

/** How many of each overview list to ask for first: a big repo has hundreds of stale pages. */
const OVERVIEW_LIST_LIMIT = 20;

function OverviewView({ client, caps, navigate }: { client: DocsworthClient; caps?: Capabilities; navigate: Navigate }) {
  // The server names only the pages it returns, so only those count as read; "Show all"
  // asks again for every one.
  const [all, setAll] = useState(false);
  // Recently changed lists internal pages unless asked: they taint nothing, so this list doesn't
  // stop the tab from editing (the due-soon and stale lists can, as before).
  const [recentAll, setRecentAll] = useState(false);
  // The drafts the person's teams own, internal ones unless asked, for the same reason.
  const [draftsAll, setDraftsAll] = useState(false);
  const call = useCall(
    () =>
      client.call<Overview>("ui_overview", {
        ...(all ? {} : { list_limit: OVERVIEW_LIST_LIMIT }),
        ...(recentAll ? { recent_all: true } : {}),
        ...(draftsAll ? { drafts_all: true } : {}),
      }),
    `overview:${all}:${recentAll}:${draftsAll}`,
  );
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
          {/* What waits on the person: a merged draft is out of every answer until its team verifies it. */}
          {((o.drafts ?? []).length > 0 || (o.drafts_others ?? 0) > 0) && (
            <>
              <h2>Drafts waiting on your teams</h2>
              <p class="dw-muted">Agents don't cite a draft until someone on its team verifies it.</p>
              {(o.drafts ?? []).length > 0 && (
                <ul class="dw-drafts">
                  {o.drafts!.map((p) => (
                    <li key={p.id}>
                      <Link href={pageHref(p.id)} navigate={navigate}>
                        {p.title}
                      </Link>{" "}
                      <span class="dw-muted">
                        · {p.owner_team}
                        {p.changed && (
                          <>
                            {" "}
                            · changed <span class="dw-num">{p.changed}</span>
                          </>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {more((o.drafts ?? []).length, o.drafts_total)}
              {!draftsAll && (o.drafts_others ?? 0) > 0 && (
                <p class="dw-muted">
                  {o.drafts_others === 1 ? "Another draft waits on your teams: one for, or naming, a team's pages." : `${o.drafts_others} more drafts wait on your teams: ones for, or naming, a team's pages.`}{" "}
                  <button type="button" class="secondary" onClick={() => setDraftsAll(true)} title="Showing them counts as reading them, so drafting from this tab follows their audiences">
                    Show them
                  </button>
                </p>
              )}
            </>
          )}
          <h2>Recently changed</h2>
          {o.recent_why ? (
            <p class="dw-muted">No change dates: {o.recent_why}.</p>
          ) : (o.recent ?? []).length === 0 ? (
            <p class="dw-muted">{(o.recent_others ?? 0) > 0 ? "No internal page has changed recently." : "No page you can see has changed yet."}</p>
          ) : (
            <ul class="dw-recent">
              {o.recent!.map((p) => (
                <li key={p.id}>
                  <Link href={pageHref(p.id)} navigate={navigate}>
                    {p.title}
                  </Link>{" "}
                  <span class="dw-muted">
                    · {p.owner_team} · <span class="dw-num">{p.changed}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {!recentAll && (o.recent_others ?? 0) > 0 && (
            <p class="dw-muted">
              {o.recent_others === 1 ? "Another page changed recently too: one for, or naming, a team's pages." : `${o.recent_others} more pages changed recently: ones for, or naming, a team's pages.`}{" "}
              <button type="button" class="secondary" onClick={() => setRecentAll(true)} title="Showing them counts as reading them, so drafting from this tab follows their audiences">
                Show them
              </button>
            </p>
          )}
          <h2>By team</h2>
          <TeamBars teams={o.teams} navigate={navigate} />
          <p class="dw-muted">
            <Link href="/graph" navigate={navigate}>
              The link graph
            </Link>{" "}
            draws the most-linked pages and the links among them.
          </p>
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

type UiPage = (UiReadResponse | MirrorReadResponse) & { links: Record<string, string> };

const pageHref = (id: string) => `/p/${encodeURIComponent(id)}`;

/** The PR an edit just opened, shown once on the page the app returns to. */
let proposed: { id: string; result: WriteResult } | null = null;

// One history entry's change is its own chunk, loaded the first time someone opens one.
type DiffModule = typeof import("@docsworth/ui/diff");
let diffModule: Promise<DiffModule> | null = null;

function ChangePanel({ client, id, entry, onClose }: { client: DocsworthClient; id: string; entry: HistoryEntry; onClose: () => void }) {
  const { sha } = entry;
  const box = useRef<HTMLDivElement>(null);
  const [mod, setMod] = useState<DiffModule | "failed" | null>(null);
  useEffect(() => {
    (diffModule ??= import("@docsworth/ui/diff")).then(setMod, () => {
      diffModule = null;
      setMod("failed");
    });
  }, []);
  const call = useCall(() => client.call<HistoryChange>("ui_history", { id, commit: sha }), `change:${id}:${sha}`);
  // Opened from the rail, wherever the reader had scrolled: bring it into view.
  useLayoutEffect(() => box.current?.scrollIntoView?.({ block: "start" }), [sha, Boolean(mod), Boolean(call.data)]);
  if (mod === "failed") return <ErrorNotice error="The change couldn't load. Reload the page." />;
  return (
    <div ref={box} class="dw-change-box">
      <Loaded call={call}>{(change) => (mod ? <mod.ChangeView change={change} sha={sha} date={entry.date} author={entry.author} onClose={onClose} /> : <p class="dw-muted">Loading…</p>)}</Loaded>
    </div>
  );
}

/** Local mode: the change waiting on a page, its verified version against the file, as a history's change shows. */
function WaitingPanel({ waiting, onClose }: { waiting: WaitingChange; onClose: () => void }) {
  const [mod, setMod] = useState<DiffModule | "failed" | null>(null);
  useEffect(() => {
    (diffModule ??= import("@docsworth/ui/diff")).then(setMod, () => {
      diffModule = null;
      setMod("failed");
    });
  }, []);
  if (mod === "failed") return <ErrorNotice error="The change couldn't load. Reload the page." />;
  if (!mod) return <p class="dw-muted">Loading…</p>;
  return (
    <div class="dw-change-box">
      <mod.ChangeView change={waiting.change} title={`Changed since it was verified on ${waiting.last_verified}`} sourcesChanged={waiting.sources_changed} onClose={onClose} />
    </div>
  );
}

/** The heading the reader has scrolled to: the last whose top is above the line under the header. */
function useActiveHeading(headings: PageHeading[]): string | null {
  const [active, setActive] = useState<string | null>(null);
  useEffect(() => {
    if (!headings.length) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      let at: string | null = headings[0]!.id;
      // A heading counts once it's near where a jump to it lands: below the sticky header, by its
      // scroll margin, which grows with the header on a narrow screen. 96 px on a wide one.
      let reach: number | null = null;
      for (const h of headings) {
        const el = document.getElementById(`dw-h-${h.id}`);
        if (!el) continue;
        reach ??= (parseFloat(getComputedStyle(el).scrollMarginTop) || 76) + 20;
        if (el.getBoundingClientRect().top <= reach) at = h.id;
      }
      setActive(at);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    addEventListener("scroll", onScroll, { passive: true });
    return () => {
      removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [headings]);
  return active;
}

/** What a page route settled on: its repo page, or null (a mirrored page, or none). */
type Settled = { id: string; page: CurrentPage | null };

function PageRoute(props: { client: DocsworthClient; caps?: Capabilities; id: string; navigate: Navigate; scroll: Scroll; onSettled: (s: Settled) => void }) {
  const { client, caps, id, navigate, scroll } = props;
  const loaded = useCall(() => client.call<UiPage>("ui_page", { id }), id);
  // After a verify that changed the page in place: the page as it is now, asked again without the
  // loading screen, so More keeps the verify's result open. `n` remounts the rail, whose sections
  // (its sources' pins, its history) changed with it. (A route is keyed by its id.)
  const [fresh, setFresh] = useState<{ page: UiPage; n: number } | null>(null);
  const call: Call<UiPage> = fresh ? { data: fresh.page, loading: false } : loaded;
  const reload = async () => {
    const page = await client.call<UiPage>("ui_page", { id });
    setFresh((f) => ({ page, n: (f?.n ?? 0) + 1 }));
    return true;
  };
  // Once per answer, so a target set and settled doesn't render the page's markdown again.
  const pageIds = useMemo(() => new Map(Object.entries(call.data?.links ?? {})), [call.data]);
  const [opened] = useState(() => {
    const p = proposed?.id === id ? proposed.result : null;
    proposed = null;
    return p;
  });
  const [headings, setHeadings] = useState<PageHeading[]>([]);
  const active = useActiveHeading(headings);
  const [change, setChange] = useState<HistoryEntry | null>(null);
  // Local mode: the change waiting on the page, shown under its notice when asked for.
  const [waitingShown, setWaitingShown] = useState(false);
  // The change a Discard was asked for: its result stays in More once the page shows none waiting.
  const [discarded, setDiscarded] = useState<WaitingChange | null>(null);
  // The sidebar opens this page's folders, filtered to its audience, once the page has loaded,
  // or the root once it's settled that there's none to open (a mirrored page, an error). From the
  // first answer only: asked again after a verify, a page keeps its path and audience.
  useEffect(() => {
    const page = loaded.data;
    if (page) props.onSettled({ id, page: isMirror(page) ? null : { id: page.id, path: page.path, acl: page.acl } });
    else if (loaded.error) props.onSettled({ id, page: null });
  }, [loaded.data, loaded.error]);
  const knowledgeRoot = caps?.knowledge_root;
  // Where Verify goes, from the page as this route first loaded it: on a draft, under the notice
  // that agents won't cite it, not behind More (round 6's owner didn't find it there). It stays
  // there for the route, so a verify that makes the page canonical, and asks for it again, keeps
  // its result where it was.
  const draftAtLoad = Boolean(loaded.data && !isMirror(loaded.data) && loaded.data.status === "draft");
  // The page's images and attachments, each asked once for this answer (ui_attachment).
  const loadAttachment = useMemo(() => attachmentLoader(client, id), [client, id, call.data]);
  // The version shown: in local mode verify refuses another, so an agent's change saved since isn't made canonical unseen.
  const verifyAction = (page: UiReadResponse & { links: Record<string, string> }) => (
    <VerifyAction
      caps={caps ?? null}
      page={page}
      onVerify={() => client.call<VerifyResult>("verify", { id: page.id, ...(page.version ? { version: page.version } : {}) })}
      onVerified={reload}
    />
  );
  return (
    <Loaded call={call}>
      {(page) => (
        <div class="dw-page-layout">
          <div class="dw-reading">
            {change && !isMirror(page) && <ChangePanel key={change.sha} client={client} id={page.id} entry={change} onClose={() => setChange(null)} />}
        <PageView
          page={page}
          pageIds={pageIds}
          navigate={navigate}
          hashLinks
          target={scroll.target}
          onTargetSettled={scroll.settled}
          codeTools
          sectionEdit={(fragment) => {
            const hash = hashFor(fragment);
            return hash ? `${pageHref(page.id)}/edit${hash}` : null;
          }}
          onRendered={(root) => {
            setHeadings(headingsIn(root));
            void highlightIn(root);
          }}
          knowledgeRoot={knowledgeRoot}
          loadAttachment={loadAttachment}
          above={!isMirror(page) && knowledgeRoot ? <Breadcrumbs path={page.path} title={page.title} knowledgeRoot={knowledgeRoot} navigate={navigate} /> : undefined}
          changeShown={waitingShown}
          onToggleChange={() => setWaitingShown((v) => !v)}
          statusAction={
            draftAtLoad && !isMirror(page) ? (
              <>
                {page.status === "draft" && <>Someone on {page.owner_team} makes it citable by verifying it. </>}
                {verifyAction(page)}
              </>
            ) : undefined
          }
          // Edit beside the title; Verify and Retire, rarer, behind More (a draft's Verify is under
          // its notice). A mirrored page is a copy of the old wiki: it has none, as it can't be
          // edited here.
          tools={
            isMirror(page) ? undefined : (
              <PageActions editHref={`${pageHref(page.id)}/edit`} navigate={navigate}>
                {!draftAtLoad && verifyAction(page)}
                {/* Local mode, a change waiting: Discard takes back both versions shown, so neither changes unseen. */}
                {(page.verified ?? discarded) && page.version && (
                  <DiscardAction
                    caps={caps ?? null}
                    page={{ title: page.title, owner_team: page.owner_team, verified: (page.verified ?? discarded)! }}
                    onDiscard={async () => {
                      const waiting = page.verified!;
                      const done = await client.call<DiscardResult>("ui_discard", { id: page.id, version: page.version!, verified_version: waiting.version });
                      // Before the reload, which shows the page with none waiting.
                      setDiscarded(waiting);
                      return done;
                    }}
                    onDiscarded={reload}
                  />
                )}
                {/* Last, and set apart: it opens the edit screen with the status set, where the person still gives a reason and opens the PR. */}
                {page.status !== "deprecated" && (
                  <>
                    <hr />
                    <Link href={`${pageHref(page.id)}/edit?retire`} navigate={navigate} class="dw-retire">
                      Retire this page…
                    </Link>
                  </>
                )}
              </PageActions>
            )
          }
        >
          {/* A local save's note says the page is a draft now: shown only while it still is, so a verify takes it away. */}
          {opened && !(opened.applied && opened.status === "draft" && !isMirror(page) && page.status !== "draft") && (
            <PrDone result={opened} what="Proposed" team={page.owner_team ?? undefined} waiting={!isMirror(page) && Boolean(page.verified?.citable)} />
          )}
          {waitingShown && !isMirror(page) && page.verified && <WaitingPanel waiting={page.verified} onClose={() => setWaitingShown(false)} />}
        </PageView>
          </div>
          {isMirror(page) ? (
            <MirrorRail headings={headings} active={active} navigate={navigate} />
          ) : (
            <PageRail
              key={fresh?.n ?? 0}
              client={client}
              page={page}
              caps={caps ?? null}
              headings={headings}
              active={active}
              navigate={navigate}
              open={change?.sha ?? null}
              onOpenChange={setChange}
            />
          )}
        </div>
      )}
    </Loaded>
  );
}

/** The page with its text and fields as the caller's own PR has them; owner and audience stay the page's. */
function withPrVersion<P extends UiReadResponse & { links: Record<string, string> }>(page: P, pr: UiPrPage): P {
  const { pr: _pr, ...version } = pr;
  // Whether a field shows redacted is the version's to say: the default branch's flags go.
  const { title_redacted: _t, description_redacted: _d, ...rest } = page;
  return { ...rest, ...version } as P;
}

/**
 * Loads page `id`'s attachments by their destination as the page writes it, each once; null when
 * one can't be. With `prNumber`, as the caller's own PR has them (its head), not the checkout.
 */
function attachmentLoader(client: DocsworthClient, id: string, prNumber?: number) {
  const asked = new Map<string, Promise<AttachmentResponse | null>>();
  return (src: string) => {
    let answer = asked.get(src);
    if (!answer) asked.set(src, (answer = client.call<AttachmentResponse>("ui_attachment", { id, src, ...(prNumber === undefined ? {} : { pr_number: prNumber }) }).catch(() => null)));
    return answer;
  };
}

// The edit screen and the editor are their own chunks, loaded the first time someone edits.
type EditModule = typeof import("@docsworth/ui/edit");
let editModule: Promise<EditModule> | null = null;
const loadEditModule = () => (editModule ??= import("@docsworth/ui/edit"));

export const LEAVE_WITH_CHANGES = "Leave without opening a PR? Your changes to this page will be lost.";
/** Where the tab keeps drafts: the changes come back with Edit, until the tab closes. */
export const LEAVE_KEEPING_DRAFT = "Leave without opening a PR? Your changes stay in this tab: open Edit on this page again to get them back.";
export const LEAVE_WHILE_SAVING = "Your PR is still being opened. Leave anyway? It may still open (check the repository's pull requests on GitHub), but if it fails, these changes are lost.";
/** Where the tab keeps drafts: a PR that fails leaves the changes to come back with Edit. */
export const LEAVE_WHILE_SAVING_KEPT = "Your PR is still being opened. Leave anyway? It may still open (check the repository's pull requests on GitHub); if it doesn't, your changes stay in this tab.";
/** The same in local mode, where Save writes the folder with no PR. */
export const LOCAL_LEAVE_WITH_CHANGES = "Leave without saving? Your changes to this page will be lost.";
export const LOCAL_LEAVE_KEEPING_DRAFT = "Leave without saving? Your changes stay in this tab: open Edit on this page again to get them back.";
export const LOCAL_LEAVE_WHILE_SAVING = "Your change is still being saved. Leave anyway? It may still be saved (reload the page to see), but if it fails, these changes are lost.";
export const LOCAL_LEAVE_WHILE_SAVING_KEPT = "Your change is still being saved. Leave anyway? It may still be saved (reload the page to see); if it isn't, your changes stay in this tab.";

function EditRoute({ client, caps, id, retire, navigate }: { client: DocsworthClient; caps?: Capabilities; id: string; retire: boolean; navigate: Navigate }) {
  const [mod, setMod] = useState<EditModule | "failed" | null>(null);
  useEffect(() => {
    loadEditModule().then(setMod, () => {
      editModule = null;
      setMod("failed");
    });
  }, []);
  const call = useCall(() => client.call<UiPage>("ui_page", { id }), `edit:${id}`);
  // The open PRs on this page, asked once: the screen lists them, and the caller's own is the
  // version edited by default, its change going in as one more commit ("open a new PR instead"
  // leaves it for the page on the default branch).
  const [prsAsk] = useState(() => {
    const ask = client.call<PagePrs>("ui_page_prs", { id });
    // Handled at once: it can fail before the effects below attach to it, and its failure is
    // shown where it's used (the screen's note on open PRs), not left unhandled.
    ask.catch(() => undefined);
    return ask;
  });
  const [prs, setPrs] = useState<PagePrs | "failed" | null>(null);
  useEffect(() => {
    prsAsk.then(setPrs, () => setPrs("failed"));
  }, []);
  const [fresh, setFresh] = useState(false);
  const login = caps?.login?.toLowerCase();
  const mine = !fresh && prs && prs !== "failed" && prs.checked ? (prs.prs.find((p) => isYours(p, login)) ?? null) : null;
  const deciding = !fresh && (prs === null || caps === undefined);
  const prPage = useCall(() => (mine ? client.call<UiPrPage>("ui_pr_page", { id, pr_number: mine.number }) : Promise.resolve(null)), `pr-page:${id}:${mine?.number ?? ""}`);
  // A PR of theirs that can't take more (it moves the page, or changes other files): the page on
  // the default branch, saying why. Any other failure is shown, with the way to go on.
  const [cantAdd, setCantAdd] = useState<number | null>(null);
  useEffect(() => {
    if (mine && prPage.error instanceof DocsworthError && prPage.error.code === "not_found") {
      setCantAdd(mine.number);
      setFresh(true);
    }
  }, [prPage.error]);
  // The page's files as the version being edited has them: the caller's PR's from its head, each
  // version asked and kept apart.
  const editingPr = mine && prPage.data ? mine.number : undefined;
  const attachment = useMemo(() => attachmentLoader(client, id, editingPr), [client, id, editingPr]);
  // With unsaved changes, leaving the screen asks first: in the app, and for a reload or close.
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [drafts] = useState(tabDrafts);
  // While there are unsent changes, the session stays alive: the draft is restorable only in it.
  useEffect(() => (dirty ? keepAlive(() => client.ping()) : undefined), [dirty]);
  // `/p/<id>/edit#<heading id>` opens the editor at that section: a link from a heading's "edit this section".
  const [section] = useState(() => hashTarget(location.hash) || null);
  useEffect(() => {
    if (!dirty) return;
    const local = caps?.mode === "local";
    setLeaveGuard(() =>
      confirm(
        saving
          ? drafts
            ? local
              ? LOCAL_LEAVE_WHILE_SAVING_KEPT
              : LEAVE_WHILE_SAVING_KEPT
            : local
              ? LOCAL_LEAVE_WHILE_SAVING
              : LEAVE_WHILE_SAVING
          : drafts
            ? local
              ? LOCAL_LEAVE_KEEPING_DRAFT
              : LEAVE_KEEPING_DRAFT
            : local
              ? LOCAL_LEAVE_WITH_CHANGES
              : LEAVE_WITH_CHANGES,
      ),
    );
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
        ) : deciding || (mine && (prPage.loading || (prPage.error instanceof DocsworthError && prPage.error.code === "not_found"))) ? (
          <p class="dw-muted">Checking for your open pull request on this page…</p>
        ) : mine && !prPage.data ? (
          <div class="dw-note" role="alert">
            Your open PR #{mine.number} changes this page, but its version couldn't be loaded:{" "}
            {prPage.error instanceof Error ? prPage.error.message : "no answer"}.{" "}
            <button type="button" class="secondary" onClick={() => setFresh(true)}>
              Open a new PR instead
            </button>
          </div>
        ) : (
          <mod.EditPage
            key={mine ? `pr-${mine.number}` : "default"}
            page={mine && prPage.data ? withPrVersion(page, prPage.data) : page}
            pr={mine && prPage.data ? prPage.data.pr : null}
            onNewPr={() => {
              if (!dirty || confirm(`Leave your changes to PR #${mine?.number}'s version, and edit the page as it is on the default branch?`)) setFresh(true);
            }}
            attachment={attachment}
            notice={cantAdd ? `Your open PR #${cantAdd} can't take this change (it moves the page, or changes other files), so this opens a new PR.` : undefined}
            caps={caps ?? null}
            navigate={navigate}
            preset={retire ? { status: "deprecated" } : undefined}
            onSubmit={(proposal, reason) => client.call<WriteResult>("propose_edit", { id: page.id, ...proposal, reason })}
            linkTargets={() => client.call<LinkTargets>("ui_link_targets", { id: page.id })}
            pendingPrs={() => prsAsk}
            section={section}
            session={client.sessionId}
            onDirty={setDirty}
            onSaving={setSaving}
            drafts={drafts}
            // Whether it left: the person may choose to stay, and then the draft stays too.
            onCancel={() => {
              const before = location.pathname;
              navigate(pageHref(page.id));
              return location.pathname !== before;
            }}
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

/** A page and its neighbours: the visible pages it links to and that link to it. */
function NeighboursView({ client, id, navigate }: { client: DocsworthClient; id: string; navigate: Navigate }) {
  const call = useCall(() => client.call<Graph>("ui_graph", { around: id }), `around:${id}`);
  return (
    <Loaded call={call}>
      {(g) => {
        const centre = g.nodes.find((n) => n.id === id);
        const links = `${g.edges.length} ${g.edges.length === 1 ? "link" : "links"}`;
        return (
          <>
            <h1>Links of {centre?.title ?? id}</h1>
            <p class="dw-sub">
              <Link href={pageHref(id)} navigate={navigate}>
                Back to the page
              </Link>
              {` · ${g.nodes.length - 1} ${g.nodes.length === 2 ? "page links" : "pages link"} to it or from it, with the ${links} among them, of those you can see. Opening this view counts as reading the pages drawn in it.`}
            </p>
            <LinkGraph graph={g} navigate={navigate} width={900} height={g.nodes.length > 12 ? 620 : 460} centre={id} />
          </>
        );
      }}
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

/** How many rows the index asks for first: a big repo has thousands of pages. */
const PAGES_LIMIT = 200;
const TYPES: readonly string[] = ["runbook", "service", "guide", "policy", "adr"];
const SORTS: readonly string[] = ["title", "changed", "due"];
const STATUSES: readonly string[] = ["canonical", "draft", "deprecated", "overdue", "due_soon"];

function PagesView({ client, route, navigate }: { client: DocsworthClient; route: Extract<Route, { name: "pages" }>; navigate: Navigate }) {
  const [all, setAll] = useState(false);
  const filter: PagesFilter = {
    type: (TYPES.includes(route.type) ? route.type : "") as PageType | "",
    team: route.team,
    status: STATUSES.includes(route.status) ? route.status : "",
    sort: (SORTS.includes(route.sort) ? route.sort : "title") as PagesFilter["sort"],
    path: route.path,
  };
  const args = {
    ...(filter.type ? { type: filter.type } : {}),
    ...(filter.team ? { owner_team: filter.team } : {}),
    ...(filter.status ? { status: filter.status } : {}),
    ...(filter.sort !== "title" ? { sort: filter.sort } : {}),
    ...(filter.path ? { path: filter.path } : {}),
    ...(all ? {} : { limit: PAGES_LIMIT }),
  };
  const call = useCall(() => client.call<PagesIndex>("ui_pages", args), `pages:${JSON.stringify(args)}`);
  return (
    <>
      <h1>All pages</h1>
      <p class="dw-sub">Every page you can see. This list counts as reading the pages it shows, so drafting from this tab follows their audiences.</p>
      <Loaded call={call}>{(index) => <PagesTable index={index} filter={filter} navigate={navigate} onShowAll={() => setAll(true)} limited={!all} />}</Loaded>
    </>
  );
}

const NO_PAGES: ReadonlyMap<string, string> = new Map();
type LinkTargets = { root: string; pages: LinkTarget[] };

function CaptureView({ client, caps, navigate }: { client: DocsworthClient; caps?: Capabilities; navigate: Navigate }) {
  // The body is a textarea until the editor's chunk arrives (and stays one if it can't), as in
  // the edit screen: what's typed carries over.
  const [mod, setMod] = useState<EditModule | null>(null);
  useEffect(() => {
    loadEditModule().then(setMod, () => {
      editModule = null;
    });
  }, []);
  const [drafts] = useState(tabDrafts);
  const [written, setWritten] = useState(false);
  useEffect(() => (written ? keepAlive(() => client.ping()) : undefined), [written]);
  // `[[` offers internal pages only: a new page's audience can still change, and what this tab
  // is shown can't be taken back. Links are relative to where the page will land, which the
  // form's type and directory decide, as they stand when a link is written.
  const [targets, setTargets] = useState<LinkTargets | null>(null);
  const [linksOff, setLinksOff] = useState<string | null>(null);
  const targetIds = useMemo(() => (targets ? new Map(targets.pages.map((t) => [t.path, t.id])) : NO_PAGES), [targets]);
  const at = useRef<{ mod: EditModule | null; root: string | null; input: DraftInput | null }>({ mod: null, root: null, input: null });
  at.current.mod = mod;
  const landing = (root: string, input: DraftInput) => (at.current.mod ? at.current.mod.newPagePath(root, input.type, input.dir) : "");
  const [pageLinks] = useState(() => ({
    load: () =>
      client.call<LinkTargets>("ui_link_targets", {}).then(
        (r) => {
          at.current.root = r.root;
          setTargets(r);
          return r.pages;
        },
        (err: unknown) => {
          setLinksOff(err instanceof Error ? err.message : String(err));
          throw err;
        },
      ),
    from: () => (at.current.root && at.current.input ? landing(at.current.root, at.current.input) : ""),
  }));
  return (
    <>
      <h1>Capture a page</h1>
      <p class="dw-sub">Write it down while it's fresh. It opens as a draft PR for the owning team to review.</p>
      <CaptureForm
        caps={caps ?? null}
        teams={caps?.teams ?? []}
        onSubmit={(input: DraftInput) => client.call<DraftResult>("draft_page", { ...input })}
        drafts={drafts}
        // Known once a call has been answered: the capabilities' is the first.
        session={caps ? client.sessionId : null}
        onWritten={setWritten}
        onCancel={() => navigate("/")}
        bodyEditor={
          mod
            ? (body, setBody, input, replaced) => {
                at.current.input = input;
                return (
                  <div class="dw-edit">
                    <section aria-label="Markdown">
                      <mod.MarkdownEditor value={body} replace={{ text: body, seq: replaced }} onChange={setBody} label="Body of the new page" pageLinks={pageLinks} />
                      <p class="dw-hint">
                        {linksOff ? `Pages can't be suggested here: ${linksOff}` : "Type [[ to link to a page. Only internal pages are offered: this page's audience can still change."}
                      </p>
                    </section>
                    {/* Until `[[` has asked where pages live, a relative link previews as text. */}
                    <section aria-label="Preview" class="dw-edit-preview">
                      <Prose
                        markdown={body}
                        pagePath={targets ? landing(targets.root, input) : ""}
                        pageIds={targetIds}
                        navigate={navigate}
                      />
                    </section>
                  </div>
                );
              }
            : undefined
        }
      />
    </>
  );
}

/**
 * Disconnect this browser, wherever the app can be reached: in Settings, whether or not the
 * repository answers, and on a server's list of repositories. In team mode, with who it's
 * connected as, and a link to connect another browser or the extension.
 */
function ThisBrowser({ client, team, onDisconnect }: { client?: DocsworthClient; team?: boolean; onDisconnect?: () => unknown }) {
  if (!onDisconnect) return null;
  if (team && client) return <TeamBrowser client={client} onDisconnect={onDisconnect} />;
  return (
    <>
      <h2>This browser</h2>
      <p>
        This browser stays connected, in every tab and after a restart, until you disconnect it. Disconnecting forgets the token in this browser only, with this tab's unsent changes; to revoke
        it everywhere, give the server a new one (<code>docsworth service install --rotate-token</code>, or <code>docsworth serve --rotate-token</code>).
      </p>
      <button type="button" class="secondary" onClick={onDisconnect}>
        Disconnect this browser
      </button>
    </>
  );
}

const expiresAt = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * This browser on a team server: who it's connected as (`/me`), a link to connect another browser
 * or the extension (`/me/invite`, shown once: it's in this screen's state only), and Disconnect,
 * which revokes this browser's token on the server before forgetting it.
 */
function TeamBrowser({ client, onDisconnect }: { client: DocsworthClient; onDisconnect: () => unknown }) {
  const me = useCall(() => client.me(), "me");
  const [link, setLink] = useState<{ link: string; expires: string } | { error: unknown } | null>(null);
  const [making, setMaking] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const make = async () => {
    setMaking(true);
    try {
      setLink(await client.selfInvite());
    } catch (error) {
      setLink({ error });
    } finally {
      setMaking(false);
    }
  };
  const leave = async () => {
    setLeaving(true);
    await onDisconnect();
  };
  return (
    <>
      <h2>This browser</h2>
      <p>
        {me.data ? (
          <>
            Connected as <strong>@{me.data.login}</strong>.
          </>
        ) : me.error ? (
          <>Connected. The server didn't say as whom: {me.error instanceof Error ? me.error.message : String(me.error)}</>
        ) : (
          "Connected."
        )}
      </p>
      <h3>Connect another browser or the extension</h3>
      <p>
        A link for you alone, which works once, for ten minutes: open it in the other browser, or paste it into the Docsworth extension's Connection settings. Whoever opens it first connects
        as you, so send it to no one.
      </p>
      <button type="button" class="secondary" onClick={() => void make()} disabled={making}>
        {making ? "Making a link…" : "Make a link"}
      </button>
      {link && "link" in link && (
        <div class="dw-note" role="status">
          <input type="text" readOnly value={link.link} aria-label="The link" autocomplete="off" spellcheck={false} data-1p-ignore="" data-lpignore="true" onFocus={(e) => e.currentTarget.select()} />
          <p>It works once, until {expiresAt(link.expires)}, and isn't shown again.</p>
        </div>
      )}
      {link && "error" in link && <ErrorNotice error={link.error} />}
      <h3>Disconnect</h3>
      <p>Disconnecting revokes this browser's token on the server, then forgets it here, with this tab's unsent changes. To connect again, you'll need a new invite.</p>
      <button type="button" class="secondary" onClick={() => void leave()} disabled={leaving}>
        {leaving ? "Disconnecting…" : "Disconnect this browser"}
      </button>
    </>
  );
}

/** Settings: the repository's, once it answers (it may not: the browser's part shows anyway), and the browser's. */
function SettingsView({ caps, failed, client, team, onDisconnect }: { caps?: Capabilities; failed?: boolean; client: DocsworthClient; team?: boolean; onDisconnect?: () => unknown }) {
  return (
    <>
      <h1>Settings</h1>
      {caps ? <RepoSettings caps={caps} /> : failed ? null : <p class="dw-muted">Loading…</p>}
      <ThisBrowser client={client} team={team} onDisconnect={onDisconnect} />
    </>
  );
}

function RepoSettings({ caps }: { caps: Capabilities }) {
  return (
    <>
      <table class="dw-table">
        <tbody>
          <tr>
            <th scope="row">Mode</th>
            <td>{caps.mode === "github" ? `GitHub, as @${caps.login}` : `local, as ${caps.login ?? "the local person"}: internal pages and your local.yaml teams`}</td>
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

/**
 * Whether an open PR is the caller's own change to add to. The server says (`yours`): in team mode
 * its own account opens every PR, so the author is never the person, and only its ledger knows
 * whose each is. A server that doesn't say (one before `yours`) is read by the author, as before.
 */
function isYours(p: PagePr, login: string | undefined): boolean {
  if (p.kind !== "propose") return false;
  return p.yours ?? (login !== undefined && login !== "" && p.author?.toLowerCase() === login);
}

/** Where the page tree starts open: wide windows, unless the reader closed it. */
const SIDEBAR_KEY = "docsworth.sidebar";
const wide = () => globalThis.matchMedia?.("(min-width: 900px)").matches ?? true;
function sidebarStarts(): boolean {
  try {
    return wide() && localStorage.getItem(SIDEBAR_KEY) !== "closed";
  } catch {
    return wide();
  }
}

interface Connection {
  /** A pasted token: a new session. */
  onToken?: (token: string) => void;
  /** Connect's approval: the same token keeps this tab's session. */
  onPaired?: (token: string) => void;
  /** Team mode: a pasted invite, claimed; its token is a new session. */
  onInvite?: (code: string) => Promise<Claimed>;
  /** The server refused this tab's token. */
  onRefused?: () => void;
  /** Disconnect this browser, from Settings or the repo home: in team mode, a revoke first. */
  onDisconnect?: () => unknown;
  /** A team server's: this tab's token is a person's. */
  team?: boolean;
  /** The server's mode, asked by the connect screen when the tab has no token. */
  mode?: () => Promise<Mode>;
}

function Shell({ client, onToken, onPaired, onInvite, onRefused, onDisconnect, team }: { client: DocsworthClient } & Connection) {
  const [route, navigate, scroll, entry] = useRoute();
  const caps = useCall(() => client.call<Capabilities>("ui_capabilities"), "caps");
  const refused = caps.error instanceof DocsworthError && caps.error.code === "unauthorized";
  useEffect(() => {
    if (refused) onRefused?.();
  }, [refused]);
  // Best effort: the switcher, and the home of a server of several repos. Async, so even a
  // throw (a client without repos(), as some stand-ins are) ends as an error, never unhandled.
  const repos = useCall(async () => client.repos(), "repos");
  const [settled, setSettled] = useState<Settled | null>(null);
  const [sidebar, setSidebar] = useState(sidebarStarts);
  // Once opened, the tree stays mounted (hidden when closed), keeping the folders it loaded.
  const [treeMounted, setTreeMounted] = useState(sidebar);
  if (refused) return <NoToken reason="refused" team={team} onToken={onToken} onPaired={onPaired} onInvite={onInvite} />;
  if (caps.error instanceof DocsworthError && caps.error.code === "choose_repo") return <RepoHome repos={repos} client={client} team={team} onDisconnect={onDisconnect} />;
  if (caps.error instanceof DocsworthError && caps.error.code === "unknown_repo")
    return (
      <main class="dw-main dw-connect">
        <h1>Docsworth</h1>
        <p class="dw-sub">There's no repository named {appRepo() ?? "that"} on this server.</p>
        <p>
          <a href="/">See the repositories it serves</a>
        </p>
      </main>
    );
  const c = caps.data;
  // Not on the edit and capture screens: they're wide, and a tree there would taint the tab before it writes.
  const withTree = route.name !== "edit" && route.name !== "capture";
  const toggle = () => {
    const open = !sidebar;
    setSidebar(open);
    if (open) setTreeMounted(true);
    try {
      if (wide()) localStorage.setItem(SIDEBAR_KEY, open ? "open" : "closed");
    } catch {
      /* blocked storage: the choice lasts until a reload */
    }
  };
  // On a narrow window the tree is an overlay: following a link in it closes it.
  const treeNavigate: Navigate = (href) => {
    if (!wide()) setSidebar(false);
    navigate(href);
  };
  let view: ComponentChildren;
  switch (route.name) {
    case "overview":
      view = <OverviewView client={client} caps={c} navigate={navigate} />;
      break;
    case "search":
      // People's search (ui_search), remounted for each new history entry, not as it rewrites its own.
      view = (
        <SearchPage
          key={entry}
          params={route}
          teams={c?.teams ?? []}
          search={(args) => client.call<UiSearchResponse>("ui_search", args)}
          navigate={navigate}
          replace={(href) => navigate(href, { replace: true })}
        />
      );
      break;
    case "page":
      view = <PageRoute key={route.id} client={client} caps={c} id={route.id} navigate={navigate} scroll={scroll} onSettled={setSettled} />;
      break;
    case "page-graph":
      view = <NeighboursView key={route.id} client={client} id={route.id} navigate={navigate} />;
      break;
    case "pages":
      view = <PagesView key={`${route.type}|${route.team}|${route.status}|${route.sort}|${route.path}`} client={client} route={route} navigate={navigate} />;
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
      view = <SettingsView caps={c} failed={Boolean(caps.error)} client={client} team={team} onDisconnect={onDisconnect} />;
      break;
    default:
      view = <p>There's no such page in this app.</p>;
  }
  const here = route.name === "page" && settled?.id === route.id ? settled.page : null;
  // A page route the tree waits on: until its page has loaded, or it's settled there's none.
  const waiting = route.name === "page" && settled?.id !== route.id;
  return (
    <div class="dw dw-app">
      <Header route={route} caps={c} repos={repos.data} navigate={navigate} sidebar={withTree ? sidebar : null} onMenu={toggle}>
        <QuickOpen loadPages={() => listVisiblePages(client)} navigate={navigate} />
      </Header>
      <div class={`dw-body${withTree && sidebar ? " dw-tree-open" : ""}`}>
        {withTree && treeMounted && (
          <aside id="dw-sidebar" class="dw-sidebar" hidden={!sidebar}>
            <Sidebar client={client} navigate={treeNavigate} current={here} knowledgeRoot={c?.knowledge_root ?? null} waiting={waiting} />
          </aside>
        )}
        <main class={`dw-main${route.name === "page" ? " dw-main-page" : ""}`}>
          {caps.error ? <ErrorNotice error={caps.error} /> : null}
          {view}
        </main>
      </div>
    </div>
  );
}

/** The connection callbacks are the booter's (main.tsx); `reason` says why there's no client. */
export function App({ client, reason, ...connection }: { client: DocsworthClient | null; reason?: NoTokenReason } & Connection) {
  return client ? (
    <Shell client={client} {...connection} />
  ) : (
    <NoToken reason={reason} team={connection.team} mode={connection.mode} onToken={connection.onToken} onPaired={connection.onPaired} onInvite={connection.onInvite} />
  );
}
