import {
  AlsoSaid,
  appPath,
  appRepo,
  type AttachmentResponse,
  type Call,
  Breadcrumbs,
  canReportProblem,
  Byline,
  canCopy,
  type Capabilities,
  CaptureForm,
  commentIn,
  copyOf,
  type CurrentPage,
  DeadLinks,
  DiscardAction,
  type DiscardResult,
  type DocsworthClient,
  DocsworthError,
  type DraftInput,
  type DraftResult,
  ErrorNotice,
  type Filters,
  FoldedContents,
  FolderView,
  GoThrough,
  ForYouLink,
  ForYouList,
  type ForYouNow,
  GRAPH_LIMIT,
  type Graph,
  hashFor,
  hashTarget,
  headingsIn,
  type HistoryChange,
  type Followed,
  type HistoryEntry,
  Link,
  LinkGraph,
  type LinkedPage,
  LinkPreview,
  Loaded,
  LongPages,
  type Mine,
  type Navigate,
  type NewPagePlace,
  isMirror,
  MirrorRail,
  type MirrorReadResponse,
  OpenTasks,
  Others,
  OutageBar,
  type Overview,
  PageActions,
  PageMarks,
  PageMenu,
  PageMeta,
  type PageHeading,
  PageLength,
  PageRail,
  type PageSources,
  type PagesFilter,
  type PagesIndex,
  PagesTable,
  type PageTemplate,
  type PageType,
  PageView,
  type PersonalPlace,
  PickUp,
  PileBar,
  type PileNow,
  PileSaid,
  PopularLabels,
  PrDone,
  type SourceChange,
  SourceLine,
  TruthLine,
  type UiPrPage,
  type UiReadResponse,
  inFull,
  listVisiblePages,
  matches,
  QuickOpen,
  type RepoInfo,
  SearchPage,
  shown,
  ShortcutList,
  SinceVerified,
  ShortcutSheet,
  SMALL_TOUCH,
  Sidebar,
  StaleTable,
  StartAgain,
  stripBase,
  TeamBars,
  ThemeToggle,
  Tiles,
  SourcesChanged,
  ToReview,
  type UiSearchResponse,
  useCall,
  useForYou,
  useForYouList,
  useFilters,
  useOpenWork,
  useMedia,
  usePersonal,
  usePile,
  useSteps,
  VerifyAction,
  type VerifyResult,
  type WaitingChange,
  WatchedChanges,
  whoMade,
  wordsIn,
  Guest,
  personLabel,
  useGuest,
  writeBlocked,
  WorkThrough,
  type WriteResult,
  Waited,
  YourChanges,
} from "@docsworth/ui";
import { type ComponentChildren, Fragment } from "preact";
import type { Problems } from "@docsworth/ui/comments";
import type { EditedPage, LinkCheckAnswer, LinkTarget, PagePr, PagePrs } from "@docsworth/ui/edit";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { keepAlive, tabDrafts } from "@docsworth/ui/drafts";
import { highlightIn } from "@docsworth/ui/highlight";
import { type Claimed, type Mode, onHomeScreen, pastedInvite, pastedToken, runningIn } from "./auth.js";
import { CopyLink, CouldntLoad, isReloading, LinkField, ReloadApp, ReloadButton, staysConnected, thisOne, ToHomeScreen, useFreshSession, WhereToPaste } from "./home-screen.js";
import { usePageTitle } from "./page-state.js";
import { type PairView, WebConnector } from "./pair.js";
import { mayLeaveApp, type Route, type RouteNavigate, type Scroll, setLeaveGuard, useRoute } from "./router.js";

// The web app. Every view asks the server only for what it shows (each answer taints this
// tab with exactly the restricted pages it names, so drafting stays possible after reading
// ordinary pages).

/** Why a tab has no working token: none yet, the server refused it, or the link serve opened couldn't be used. */
export type NoTokenReason = "none" | "refused" | "expired";

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function headline(reason: NoTokenReason): string {
  if (reason === "refused") return `${capital(thisOne())}'s token no longer works.`;
  if (reason === "expired") return "The link docsworth serve opened has expired, or was already used.";
  return `Connect ${thisOne()} to Docsworth.`;
}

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
  /** Team mode: this browser holds a token it no longer uses that the server hasn't revoked. */
  unrevoked?: boolean;
  /** Asks the server to revoke those: true once none is left. */
  onRevoke?: () => Promise<boolean>;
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
  if (props.team || mode === "team") return <TeamConnect {...props} />;
  return mode === null ? <Connecting /> : <LocalConnect {...props} />;
}

/** A token of this browser's may still work, and the way to end it: told to the server again, or by its admin. */
function Unrevoked({ onRevoke }: { onRevoke?: () => Promise<boolean> }) {
  const [state, setState] = useState<"asking" | "failed" | null>(null);
  const again = async () => {
    setState("asking");
    setState((await onRevoke!()) ? null : "failed");
  };
  return (
    <div class="dw-note" role="alert">
      <p>
        A token {thisOne()} no longer uses may still work wherever it was copied: the server hasn't revoked it.{" "}
        {onRevoke && (
          <button type="button" class="secondary" onClick={() => void again()} disabled={state === "asking"}>
            {state === "asking" ? "Trying…" : "Try again"}
          </button>
        )}
      </p>
      {state === "failed" && <p>The server didn't revoke it. Try again in a moment.</p>}
      <p>
        This server's admin can also end it: <code>docsworth service people</code> lists it, and <code>docsworth service revoke</code> revokes it.
      </p>
    </div>
  );
}

/**
 * A team server's connect screen: there's no pairing, only invites. An invite link opened in this
 * browser connects it (the invite screen); one pasted here connects this tab in place, a new
 * session. The field is plain text, unnamed and opted out of password managers, and it's
 * cleared once read.
 */
function TeamConnect({ reason = "none", onInvite, here = location, unrevoked, onRevoke }: NoTokenProps) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<"unreadable" | { origin: string } | Extract<Claimed, { ok: false }>["why"] | null>(null);
  const at = runningIn();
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
      <h1 class="dw-logo">Docsworth</h1>
      <p class="dw-sub">{headline(reason === "expired" ? "none" : reason)}</p>
      {reason === "refused" && <p>It was revoked, or went unused too long. Ask this server's admin for a new invite{at.system === "ios" ? "" : ", then open it in this browser"}.</p>}
      {unrevoked && <Unrevoked onRevoke={onRevoke} />}
      <WhereToPaste />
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
          That invite is for {problem.origin}, not this server. Open the link itself in {onHomeScreen(at) ? "the browser" : "this browser"}.
        </p>
      )}
      {(problem === "used" || problem === "limited" || problem === "failed") && (
        <p class="dw-note dw-error" role="alert">
          {CLAIM_PROBLEM[problem]}
        </p>
      )}
      <p class="dw-muted">Once connected, {staysConnected(true)}</p>
    </main>
  );
}

/**
 * The invite screen (team mode): the invite's code is already out of the address bar, and is
 * claimed only on this Connect, never before. With a token the browser keeps, it can keep that one.
 * In an iPhone's browser it can go to the home screen's app instead, whose storage is apart.
 */
export function Invite({ origin, code, onConnect, onKeep }: { origin: string; code: string; onConnect: () => Promise<Claimed>; onKeep?: () => void }) {
  const at = runningIn();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Extract<Claimed, { ok: false }>["why"] | null>(null);
  const [spent, setSpent] = useState<string | null>(null);
  const twoWays = at.system === "ios" && !at.installed && spent !== code; // no use there either
  const connect = async () => {
    setBusy(true);
    setProblem(null);
    const r = await onConnect();
    if (!r.ok) {
      if (r.why === "used") setSpent(code);
      setProblem(r.why);
      setBusy(false);
    }
  };
  return (
    <main class="dw-main dw-connect">
      <h1 class="dw-logo">Docsworth</h1>
      <p class="dw-sub">
        Connect {twoWays ? "" : `${thisOne()} `}to {new URL(origin).host}.
      </p>
      {twoWays ? (
        <>
          <p>This invite is for you alone, and works once, so choose where you'll use Docsworth.</p>
          <ToHomeScreen origin={origin} code={code} />
          <h2>In this browser</h2>
          <p>Once connected, {staysConnected(true)}</p>
        </>
      ) : (
        <p>This invite is for you alone, and works once. Once connected, {staysConnected(true)}</p>
      )}
      <div>
        <button type="button" class={twoWays ? "secondary" : undefined} onClick={() => void connect()} disabled={busy}>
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
      <h1 class="dw-logo">Docsworth</h1>
      <p class="dw-sub">{headline(reason)}</p>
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
      <p class="dw-muted">Once connected, {staysConnected(false)}</p>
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
        <ReloadApp />
      </main>
    </div>
  );
}

/** A repo's state: who it reads as; in team mode, what GitHub lets the person do there. */
const repoState = (r: RepoInfo) =>
  r.state === "ready" ? (r.access ? `you can ${r.access}` : r.mode === "github" ? `as @${r.login ?? "?"}${r.github === "unreachable" ? "; GitHub can't be reached" : ""}` : "local") : r.state === "starting" ? "starting…" : "unavailable";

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
      <h1 class="dw-logo">Docsworth</h1>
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
      <h1 class="dw-logo">Docsworth</h1>
      <p class="dw-sub">Connecting…</p>
    </main>
  );
}

/** The app's screens. The whole-repo graph isn't one: it's linked from the overview and team pages, and a page's neighbours from its rail. */
const SCREENS: [string, string, Route["name"]][] = [
  ["/", "Overview", "overview"],
  ["/pages", "All pages", "pages"],
  ["/search", "Search", "search"],
  ["/capture", "Capture", "capture"],
];

function MainLinks({ route, navigate, settings }: { route: Route; navigate: Navigate; /** Settings too. */ settings?: boolean }) {
  const guest = useGuest();
  return (
    <nav class="dw-nav" aria-label="Main">
      {[...SCREENS.filter(([, , name]) => name !== "capture" || guest === false), ...(settings ? [["/settings", "Settings", "settings"] as const] : [])].map(([href, label, name]) => (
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
  );
}

/** The repository these pages are in. `local` is the org init gives a folder with no remote or --org: a label that says nothing here. */
const repoLabel = (caps?: Capabilities): string | null => (caps && (caps.repo || caps.org !== "local") ? (caps.repo ?? `${caps.org} (local)`) : null);

/** On a phone the header has one row: the menu, which holds the rest (MainLinks, the theme), the repository, Find and what's new. */
function SmallHeader({ caps, repos, navigate, menu, onMenu, children }: { caps?: Capabilities; repos?: RepoInfo[] | null; navigate: Navigate; menu: boolean; onMenu: () => void; children: ComponentChildren }) {
  return (
    <header class="dw-header dw-header-small">
      <button type="button" class="dw-menu secondary" aria-controls="dw-sidebar" aria-expanded={menu} aria-label={menu ? "Close the menu" : "Menu"} onClick={onMenu} />
      {repos && repos.length > 1 ? (
        <RepoSwitch repos={repos} />
      ) : (
        <Link href="/" navigate={navigate} class="dw-brand">
          <span>{repoLabel(caps) ?? "Docsworth"}</span>
        </Link>
      )}
      {children}
    </header>
  );
}

function Header({
  route,
  caps,
  repos,
  navigate,
  sidebar,
  onMenu,
  forYou,
  children,
}: {
  route: Route;
  caps?: Capabilities;
  repos?: RepoInfo[] | null;
  navigate: Navigate;
  sidebar: boolean | null;
  onMenu: () => void;
  /** What's new for the person: after Find, so its coming moves nothing they may be about to press. */
  forYou?: ComponentChildren;
  children?: ComponentChildren;
}) {
  const repo = repoLabel(caps);
  const mode = caps ? personLabel(caps) : "";
  return (
    <header class="dw-header">
      {sidebar !== null && (
        <button type="button" class="dw-menu secondary" aria-controls="dw-sidebar" aria-expanded={sidebar} aria-label={sidebar ? "Hide the page tree" : "Show the page tree"} onClick={onMenu} />
      )}
      <Link href="/" navigate={navigate} class="dw-brand">
        Docsworth
      </Link>
      {repos && repos.length > 1 && <RepoSwitch repos={repos} />}
      <MainLinks route={route} navigate={navigate} />
      {children}
      {forYou}
      <span class="dw-who">
        {caps && (
          <>
            {/* Titled, as a header short of room cuts them short. */}
            {repo && (
              <span class="dw-repo" title={repo}>
                {repo}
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

/** The overview's pages with an open comment. Asked again while the server fetches a branch it has never had: until then "none" can't be told from "not read yet". */
function OpenComments(props: { o: Overview; ask: () => Promise<Overview>; more: (shown: number, total: number | undefined) => ComponentChildren; onAll?: () => void; navigate: Navigate }) {
  const [o, setO] = useState(props.o);
  useEffect(() => setO(props.o), [props.o]);
  useEffect(() => {
    if (!o.open_comments_checking) return;
    const again = setTimeout(() => void props.ask().then(setO, () => setO({ ...o, open_comments_checking: undefined })), 3000);
    return () => clearTimeout(again);
  }, [o]);
  const pages = o.open_comments ?? [];
  const others = o.open_comments_others ?? 0;
  if (!pages.length && !others && !o.open_comments_short) return null;
  return (
    <>
      <h2>Open comments</h2>
      {pages.length > 0 && (
        <ul class="dw-drafts">
          {pages.map((p) => (
            <li key={p.id}>
              <Link href={pageHref(p.id)} navigate={props.navigate}>
                {p.title}
              </Link>{" "}
              <span class="dw-muted">
                {p.problems ? (
                  <>
                    · {p.problems} {p.problems === 1 ? "problem" : "problems"} reported
                    {p.problems_waiting && (
                      <>
                        , <Waited waiting={p.problems_waiting} />
                      </>
                    )}{" "}
                  </>
                ) : null}
                · {p.open} open · {p.last.by} <span class="dw-num">{p.last.at.slice(0, 10)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {props.more(pages.length, o.open_comments_total)}
      {props.onAll && others > 0 && <Others n={others} one="Another comment is open" many="more comments are open" onShow={props.onAll} />}
      {o.open_comments_short && (
        <p class="dw-muted">{o.open_comments_checking ? "Checking GitHub for comments…" : "There may be open ones that aren't here: some pages' comments couldn't be read."}</p>
      )}
    </>
  );
}

function OverviewView({ client, caps, mine, forYou, pile, navigate, scroll }: { client: DocsworthClient; caps?: Capabilities; mine: Mine | null; forYou: ForYouNow; pile: PileNow; navigate: Navigate; scroll: Scroll }) {
  // The server names only the pages it returns, so only those count as read; "Show all"
  // asks again for every one.
  const [all, setAll] = useState(false);
  // Each list holds internal pages unless asked: they taint nothing, so opening the overview never
  // stops this tab from saving. A list's "Show them" asks for the rest of that one alone.
  const [recentAll, setRecentAll] = useState(false);
  const [draftsAll, setDraftsAll] = useState(false);
  const [dueAll, setDueAll] = useState(false);
  const [staleAll, setStaleAll] = useState(false);
  const [commentsAll, setCommentsAll] = useState(false);
  const [changedAll, setChangedAll] = useState(false);
  const [longAll, setLongAll] = useState(false);
  const ask = () =>
    client.call<Overview>("ui_overview", {
      ...(all ? {} : { list_limit: OVERVIEW_LIST_LIMIT }),
      ...(dueAll ? { due_all: true } : {}),
      ...(staleAll ? { stale_all: true } : {}),
      ...(recentAll ? { recent_all: true } : {}),
      ...(draftsAll ? { drafts_all: true } : {}),
      ...(commentsAll ? { comments_all: true } : {}),
      ...(changedAll ? { changed_all: true } : {}),
      ...(longAll ? { long_all: true } : {}),
    });
  const call = useCall(
    ask,
    `overview:${all}:${dueAll}:${staleAll}:${recentAll}:${draftsAll}:${commentsAll}:${changedAll}:${longAll}`,
  );
  const guest = useGuest();
  // Changes to pages, and what's in them to put right: not a guest's to do, nor to be told.
  const work = useOpenWork(client, call.data !== undefined && guest === false);
  const forYouList = useForYouList(client, forYou);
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
            As of {o.as_of}: the {o.totals.pages} pages {caps?.mode === "github" ? `${personLabel(caps)} can see` : "visible in local mode"}.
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
          {mine && (
            <>
              <PickUp client={client} mine={mine} knowledgeRoot={caps?.knowledge_root ?? null} navigate={navigate} />
              <WatchedChanges client={client} mine={mine} navigate={navigate} />
            </>
          )}
          {/* What waits on the person: a merged draft is out of every answer until its team verifies it. */}
          {((o.drafts ?? []).length > 0 || (o.drafts_others ?? 0) > 0) && (
            <>
              <h2>Drafts waiting on your teams</h2>
              <p class="dw-muted">Agents don't cite a draft until someone on its team verifies it.</p>
              <GoThrough ids={(o.drafts ?? []).map((p) => p.id)} start={pile.start} />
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
              {!draftsAll && (o.drafts_others ?? 0) > 0 && <Others n={o.drafts_others!} one="Another draft waits on your teams" many="more drafts wait on your teams" onShow={() => setDraftsAll(true)} />}
            </>
          )}
          {guest === false && (
            <>
              <ToReview list={work.changes} navigate={navigate} />
              <YourChanges list={work.changes} navigate={navigate} />
            </>
          )}
          <ForYouList list={forYouList} said={o.open_comments_short === true} mine={mine} navigate={navigate} target={scroll.target} onTargetSettled={scroll.settled} />
          <OpenComments o={o} ask={ask} more={more} onAll={commentsAll ? undefined : () => setCommentsAll(true)} navigate={navigate} />
          {guest === false && <SourcesChanged list={work.sources} navigate={navigate} />}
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
          {!recentAll && (o.recent_others ?? 0) > 0 && <Others n={o.recent_others!} one="Another page changed recently too" many="more pages changed recently" onShow={() => setRecentAll(true)} />}
          {guest === false && (
            <>
              <OpenTasks list={work.tasks} navigate={navigate} />
              <DeadLinks list={work.links} navigate={navigate} through={(ids) => <GoThrough ids={ids} start={pile.start} />} />
            </>
          )}
          <LongPages pages={o.long ?? []} others={longAll ? 0 : (o.long_others ?? 0)} onAll={() => setLongAll(true)} navigate={navigate} through={(ids) => <GoThrough ids={ids} start={pile.start} />} />
          <PopularLabels client={client} navigate={navigate} />
          <h2>By team</h2>
          <TeamBars teams={o.teams} navigate={navigate} />
          <p class="dw-muted">
            <Link href="/graph" navigate={navigate}>
              The link graph
            </Link>{" "}
            draws the most-linked pages and the links among them.
          </p>
          <h2>Due soon</h2>
          <GoThrough ids={o.due_soon.map((p) => p.id)} start={pile.start} />
          {o.due_soon.length === 0 ? (
            <p class="dw-muted">{(o.due_soon_others ?? 0) > 0 ? "No internal page is due in the next two weeks." : "Nothing is due in the next two weeks."}</p>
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
          {!dueAll && <Others n={o.due_soon_others ?? 0} one="Another page is due for review soon" many="more pages are due for review soon" onShow={() => setDueAll(true)} />}
          <h2>Stale, unowned or changed</h2>
          <GoThrough ids={o.stale.map((p) => p.id)} start={pile.start} />
          <StaleTable entries={o.stale} others={(o.stale_others ?? 0) + (o.changed_others ?? 0) > 0} navigate={navigate} />
          {more(o.stale.length, o.stale_total)}
          {!staleAll && <Others n={o.stale_others ?? 0} one="Another page is past its review date, or has no owner" many="more pages are past their review date, or have no owner" onShow={() => setStaleAll(true)} />}
          {!changedAll && (o.changed_others ?? 0) > 0 && <Others n={o.changed_others!} one="Another page changed since it was verified" many="more pages changed since they were verified" onShow={() => setChangedAll(true)} />}
          {caps && !caps.guest && !caps.pro_commands?.length && (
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

// A page's history (a change, an old version, two compared) is its own chunk, loaded the first
// time someone opens some of it.
type DiffModule = typeof import("@docsworth/ui/diff");
let diffModule: Promise<DiffModule> | null = null;

/** The history chunk once it's here; "failed" where it can't be, asked for again by the next view. */
function useDiffModule(): DiffModule | "failed" | null {
  const [mod, setMod] = useState<DiffModule | "failed" | null>(null);
  useEffect(() => {
    (diffModule ??= import("@docsworth/ui/diff")).then(setMod, () => {
      diffModule = null;
      setMod("failed");
    });
  }, []);
  return mod;
}

// A page's comments are their own chunk too, with what's said above it of the problems they report: asked for once a
// page that has them is `shown`.
type CommentsModule = typeof import("@docsworth/ui/comments");
let commentsLoading: Promise<CommentsModule> | null = null;

function useCommentsModule(shown: boolean): CommentsModule | "failed" | null {
  const [mod, setMod] = useState<CommentsModule | "failed" | null>(null);
  useEffect(() => {
    if (!shown) return;
    (commentsLoading ??= import("@docsworth/ui/comments")).then(setMod, () => {
      commentsLoading = null;
      setMod("failed");
    });
  }, [shown]);
  return mod;
}

// What a folder's page has of its own is a chunk: moving it, loaded when someone asks to, and a collection's table and board.
type FolderModule = typeof import("@docsworth/ui/move-folder");
let folderModule: Promise<FolderModule> | null = null;

function CollectionPages(props: Parameters<FolderModule["CollectionPages"]>[0]) {
  const [mod, setMod] = useState<FolderModule | "failed" | null>(null);
  useEffect(() => {
    (folderModule ??= import("@docsworth/ui/move-folder")).then(setMod, () => {
      folderModule = null; // asked for again the next time
      setMod("failed");
    });
  }, []);
  if (mod === "failed") return <CouldntLoad what="This folder's table" />;
  return mod ? <mod.CollectionPages {...props} /> : <p class="dw-muted">Loading…</p>;
}

/** "Move folder…" on a folder's page, and the form it opens. */
function MoveFolder(props: { client: DocsworthClient; caps: Capabilities | null; path: string; navigate: Navigate; onMoved: () => void }) {
  const [mod, setMod] = useState<FolderModule | "failed" | "loading" | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  // Closed, the keyboard goes back to the button that opened it.
  const closed = useRef(false);
  useEffect(() => {
    if (!mod && closed.current) button.current?.focus();
  }, [mod]);
  if (!props.caps) return null;
  if (mod && typeof mod === "object")
    return (
      <mod.MoveFolderForm
        {...props}
        onClose={() => {
          closed.current = true;
          setMod(null);
        }}
      />
    );
  const open = () => {
    setMod("loading");
    (folderModule ??= import("@docsworth/ui/move-folder")).then(setMod, () => {
      folderModule = null;
      setMod("failed");
    });
  };
  return (
    <div>
      <button ref={button} type="button" class="secondary dw-small" disabled={mod === "loading"} onClick={open}>
        Move folder…
      </button>
      {mod === "failed" && <CouldntLoad what="It" />}
    </div>
  );
}

/** What a guest finds at an address that changes a page, or makes one; nothing until it's known that they're one. */
function NotForGuests({ guest, id, navigate }: { guest: boolean | null; id?: string; navigate: Navigate }) {
  if (guest === null) return <p class="dw-muted">Loading…</p>;
  return (
    <>
      <h1>Guests don't change pages</h1>
      <p>
        You can read pages here, comment on them, and report what's wrong, and the team that looks after the page will see it.{" "}
        <Link href={id === undefined ? "/" : pageHref(id)} navigate={navigate}>
          {id === undefined ? "To the overview" : "Back to the page"}
        </Link>
      </p>
    </>
  );
}

/** To the comments, from the count by the title. */
const showComments = () => {
  const section = document.getElementById("dw-comments");
  section?.scrollIntoView({ block: "start" });
  section?.focus({ preventScroll: true });
};

/** An old version of a page, or two compared, by the URL. */
function VersionRoute({ client, caps, route, navigate, scroll, onSettled }: { client: DocsworthClient; caps: Capabilities | null; route: Extract<Route, { name: "version" | "compare" }>; navigate: RouteNavigate; scroll: Scroll; onSettled: (s: Settled) => void }) {
  const mod = useDiffModule();
  const { id } = route;
  const [title, setTitle] = useState<string | null>(null);
  usePageTitle(title);
  // With no view here to say there's no page, the page tree would wait for one.
  useEffect(() => {
    if (mod === "failed") onSettled({ id, page: null });
  }, [mod, id]);
  if (mod === "failed") return <CouldntLoad what="The page's history" />;
  if (!mod) return <p class="dw-muted">Loading…</p>;
  const shared = { client, id, navigate, onSettled: (page: CurrentPage | null, title: string | null) => (setTitle(title), onSettled({ id, page })) };
  return route.name === "version" ? <mod.VersionView {...shared} caps={caps} sha={route.sha} target={scroll.target} onTargetSettled={scroll.settled} /> : <mod.CompareView {...shared} from={route.from} to={route.to} replace={(href) => navigate(href, { replace: true })} />;
}

function ChangePanel({ client, id, entry, onClose }: { client: DocsworthClient; id: string; entry: HistoryEntry; onClose: () => void }) {
  const { sha } = entry;
  const box = useRef<HTMLDivElement>(null);
  const mod = useDiffModule();
  const call = useCall(() => client.call<HistoryChange>("ui_history", { id, commit: sha }), `change:${id}:${sha}`);
  // Opened from the rail, wherever the reader had scrolled: bring it into view.
  useLayoutEffect(() => box.current?.scrollIntoView?.({ block: "start" }), [sha, Boolean(mod), Boolean(call.data)]);
  if (mod === "failed") return <CouldntLoad what="The change" />;
  return (
    <div ref={box} class="dw-change-box">
      <Loaded call={call}>{(change) => (mod ? <mod.ChangeView change={change} sha={sha} date={entry.date} author={whoMade(entry)} onClose={onClose} /> : <p class="dw-muted">Loading…</p>)}</Loaded>
    </div>
  );
}

/** A changed source's lines, by its place in the list the rail shows. */
function SourcePanel({ client, id, source, onClose }: { client: DocsworthClient; id: string; source: number; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const mod = useDiffModule();
  const call = useCall(() => client.call<SourceChange>("ui_source_change", { id, source }), `source:${id}:${source}`);
  // As a history's change: brought into view from the rail.
  useLayoutEffect(() => box.current?.scrollIntoView?.({ block: "start" }), [Boolean(mod), Boolean(call.data)]);
  if (mod === "failed") return <CouldntLoad what="The change" />;
  return (
    <div ref={box} class="dw-change-box">
      <Loaded call={call}>{(change) => (mod ? <mod.SourceChangeView change={change} onClose={onClose} /> : <p class="dw-muted">Loading…</p>)}</Loaded>
    </div>
  );
}

/** Local mode: the change waiting on a page, its verified version against the file, as a history's change shows. */
function WaitingPanel({ waiting, onClose }: { waiting: WaitingChange; onClose: () => void }) {
  const mod = useDiffModule();
  if (mod === "failed") return <CouldntLoad what="The change" />;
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

function PageRoute(props: { client: DocsworthClient; caps?: Capabilities; mine: Mine | null; pile: PileNow; id: string; navigate: Navigate; scroll: Scroll; onSettled: (s: Settled) => void }) {
  const { client, caps, id, pile, navigate, scroll } = props;
  // A guest changes no page, and isn't answered of any other file: until it's known that this isn't one, neither is asked for.
  const mayChange = useGuest() === false;
  const loaded = useCall(() => client.call<UiPage>("ui_page", { id }), id);
  // After a verify that changed the page in place: the page as it is now, asked again without the
  // loading screen, so More keeps the verify's result open. `n` remounts the rail, whose sections
  // (its sources' pins, its history) changed with it. (A route is keyed by its id.)
  const [fresh, setFresh] = useState<{ page: UiPage; n: number } | null>(null);
  const call: Call<UiPage> = fresh ? { data: fresh.page, loading: false } : loaded;
  // The files it names: the line under its date and the rail say of one answer. Asked for once the page says it names any, and again with it (after a verify).
  const names = call.data && !isMirror(call.data) && Boolean(call.data.source_count || call.data.sources_problem);
  const sources = useCall(() => (names && mayChange ? client.call<PageSources>("ui_sources", { id }) : Promise.resolve(null)), `sources:${id}:${names && mayChange}:${fresh?.n ?? 0}`);
  // Files it names that aren't there now, where that's said beside Verify: the rail's list leaves them out.
  const [told, setTold] = useState<ReadonlySet<string>>(new Set());
  const reload = async () => {
    const page = await client.call<UiPage>("ui_page", { id });
    setFresh((f) => ({ page, n: (f?.n ?? 0) + 1 }));
    return true;
  };
  usePageTitle(call.data?.title);
  // Once per answer, so a target set and settled doesn't render the page's markdown again.
  const pageIds = useMemo(() => new Map(Object.entries(call.data?.links ?? {})), [call.data]);
  const [opened] = useState(() => {
    const p = proposed?.id === id ? proposed.result : null;
    proposed = null;
    return p;
  });
  const [headings, setHeadings] = useState<PageHeading[]>([]);
  // Counted from the page as it's drawn: what a reader has to read, not its Markdown.
  const [words, setWords] = useState<number | null>(null);
  const active = useActiveHeading(headings);
  const small = useMedia(SMALL_TOUCH);
  const [openComments, setOpenComments] = useState(0);
  // A link to a comment names it where one to a heading names that. The page's view settles it, having no
  // such heading, long before the comments have come.
  const toComment = useRef<{ comment: string; key: number } | null>(null);
  const aimed = scroll.target?.page === id ? commentIn(scroll.target.fragment) : null;
  if (scroll.target && aimed !== null) toComment.current = { comment: aimed, key: scroll.target.key };
  // The page as it's drawn, for the comments on its words: a new object each time.
  const [drawn, setDrawn] = useState<{ root: HTMLElement } | null>(null);
  const commentsModule = useCommentsModule(call.data !== undefined && !isMirror(call.data));
  const comments = commentsModule === "failed" ? null : commentsModule;
  // The open problems its comments report, as they say once they've been read: nothing more is asked for them.
  const [problems, setProblems] = useState<Problems | null>(null);
  const [report, setReport] = useState<{ step: Element | null; key: number } | null>(null);
  const reportOn = (step: Element | null) => setReport({ step, key: Math.random() });
  // Who followed it, as its comments' answer has it; and, once the person says that they did, as that answers.
  const [followed, setFollowed] = useState<Followed | null>(null);
  // Asked beside the steps, once they've said from More that they followed it, or ticked the last.
  const [askWorked, setAskWorked] = useState(false);
  const [said, setSaid] = useState(0);
  const sayWorked = async (version: string | undefined, undo: boolean) => {
    const r = await client.call<{ followed: Followed | null }>("ui_followed", { id, version, ...(undo ? { undo: true } : {}) });
    setFollowed(r.followed);
    setAskWorked(false);
    setSaid((n) => n + 1);
  };
  // A server that knows of no such report doesn't list the tool.
  const canReport = commentsModule !== "failed" && canReportProblem(caps ?? null);
  const canSay = commentsModule !== "failed" && writeBlocked(caps ?? null, "ui_followed") === null;
  const steps = useSteps(drawn, call.data && !isMirror(call.data) ? call.data : null, props.mine, canReport ? reportOn : undefined);
  // The pages its links may preview: the rail's list, which it asks for anyway. (Never another page's: a route is keyed by its id.)
  const [linked, setLinked] = useState<LinkedPage[] | null>(null);
  // One at a time: a change from the page's history, or what changed in one of its sources.
  const [beside, setBeside] = useState<{ change: HistoryEntry } | { source: number } | null>(null);
  const change = beside && "change" in beside ? beside.change : null;
  const source = beside && "source" in beside ? beside.source : null;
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
  // that agents won't cite it, not behind More (round 6's owner didn't find it there); and for whoever
  // can verify it, on a page past its review date or changed since, and on each page of the list they're
  // going through. It stays there for the route, so a verify that makes the page canonical, and asks for it
  // again, or a list stopped, keeps its result where it was.
  const sight = useRef<boolean | null>(null);
  // Verified from here, so what changed until then is behind it. Not told by its date, which stays as it was where that's today.
  const [verified, setVerified] = useState(false);
  const asks = (page: UiReadResponse) => page.status === "draft" || (page.can_verify === true && (page.sla_state === "overdue" || page.sla_state === "unverified" || page.changed_since_verified === true || pile.place(id) !== null));
  if (loaded.data) sight.current ??= !isMirror(loaded.data) && asks(loaded.data);
  const verifyInSight = sight.current === true;
  // Whether this page is still on screen when its verify answers, and whether that moved on to the next of the list.
  const here = useRef(true);
  useLayoutEffect(
    () => () => {
      here.current = false;
    },
    [],
  );
  // The bar's Verify leads to the one above the text, and asks what a press there does: it never verifies by itself.
  const mayVerify = verifyInSight && loaded.data !== undefined && !isMirror(loaded.data) && loaded.data.can_verify === true;
  useEffect(() => {
    if (!mayVerify) return;
    pile.offer(() => {
      const box = document.querySelector<HTMLElement>(".dw-status-action");
      box?.scrollIntoView({ block: "center" });
      box?.querySelector<HTMLButtonElement>(".dw-verify")?.click();
      requestAnimationFrame(() => box?.querySelector<HTMLElement>(".dw-confirm button")?.focus({ preventScroll: true }));
    });
    return () => pile.offer(null);
  }, [mayVerify]);
  const movedOn = useRef(false);
  const verify = async (page: UiReadResponse) => {
    const going = pile.place(id) !== null;
    const release = pile.hold(id);
    try {
      const result = await client.call<VerifyResult>("verify", { id: page.id, ...(page.version ? { version: page.version } : {}) });
      setVerified(true);
      movedOn.current = going && here.current && pile.verified({ id: page.id, title: page.title, result });
      return result;
    } finally {
      release();
    }
  };
  // The page's images and attachments, each asked once for this answer (ui_attachment).
  const loadAttachment = useMemo(() => attachmentLoader(client, id), [client, id, call.data]);
  // The version shown: verify refuses another, so a change saved or merged since isn't vouched for unseen.
  const verifyAction = (page: UiReadResponse & { links: Record<string, string> }) => (
    <>
      <VerifyAction
        caps={caps ?? null}
        page={page}
        onVerify={() => verify(page)}
        onVerified={() => (movedOn.current ? Promise.resolve(true) : reload())}
        first={verifyInSight ? undefined : <SinceVerified client={client} id={page.id} onTold={setTold} />}
      />
      {verifyInSight && page.status === "canonical" && !verified && <SinceVerified client={client} id={page.id} onTold={setTold} />}
      {followed && comments && <comments.FollowedLine followed={followed} />}
      {problems && comments && <comments.StillOpen problems={problems} go={verifyInSight ? { id: page.id, navigate } : undefined} />}
    </>
  );
  return (
    <Loaded call={call}>
      {(page) => (
        <div class="dw-page-layout">
          <div class="dw-reading">
            {change && !isMirror(page) && <ChangePanel key={change.sha} client={client} id={page.id} entry={change} onClose={() => setBeside(null)} />}
            {source !== null && !isMirror(page) && <SourcePanel key={source} client={client} id={page.id} source={source} onClose={() => setBeside(null)} />}
        <PageView
          page={page}
          pageIds={pageIds}
          navigate={navigate}
          hashLinks
          target={scroll.target}
          onTargetSettled={scroll.settled}
          codeTools
          sectionEdit={(fragment) => {
            const hash = mayChange ? hashFor(fragment) : null;
            return hash ? `${pageHref(page.id)}/edit${hash}` : null;
          }}
          onRendered={(root) => {
            setHeadings(headingsIn(root));
            setWords(wordsIn(root.textContent ?? ""));
            setDrawn({ root });
            void highlightIn(root);
          }}
          knowledgeRoot={knowledgeRoot}
          loadAttachment={loadAttachment}
          above={!isMirror(page) && knowledgeRoot ? <Breadcrumbs path={page.path} title={page.title} knowledgeRoot={knowledgeRoot} navigate={navigate} /> : undefined}
          byline={
            <>
              {isMirror(page) ? <PageLength words={words} /> : <Byline key={fresh?.n ?? 0} client={client} id={page.id} words={words} comments={openComments} onComments={showComments} />}
              {!isMirror(page) && (
                <>
                  <TruthLine page={page} sources={sources.data} sayHref={page.status !== "deprecated" && writeBlocked(caps ?? null, "propose_edit") === null ? `${pageHref(page.id)}/edit?truth` : null} navigate={navigate} />
                  <SourceLine sources={sources.data} />
                  {followed && comments && <comments.FollowedLine followed={followed} />}
                </>
              )}
              {small && <FoldedContents headings={headings} active={active} navigate={navigate} />}
            </>
          }
          changeShown={waitingShown}
          onToggleChange={() => setWaitingShown((v) => !v)}
          allReplacements={() => client.call<UiReadResponse>("ui_page", { id, all: true }).then((p) => p.replaced_by)}
          statusAction={
            verifyInSight && !isMirror(page) ? (
              <>
                {page.status === "draft" && <>Someone on {page.owner_team} makes it citable by verifying it. </>}
                {mayChange && verifyAction(page)}
              </>
            ) : undefined
          }
          // Edit beside the title; Verify, the page's menu and Retire, rarer, behind More (where Verify
          // is asked for, it's under the notice). A mirrored page is a copy of the old wiki: it has none, as it can't be
          // edited here.
          tools={
            isMirror(page) ? undefined : (
              <PageActions editHref={mayChange ? `${pageHref(page.id)}/edit` : null} navigate={navigate} marks={props.mine && <PageMarks mine={props.mine} page={page} />}>
                {!verifyInSight && mayChange && verifyAction(page)}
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
                <PageMenu page={page} navigate={navigate} steps={page.type === "runbook" || steps?.on || steps?.done ? null : steps} onReport={canReport ? () => reportOn(null) : undefined} onWorked={canSay && followed?.now?.mine === undefined ? () => setAskWorked(true) : undefined} />
                {/* Last, and set apart: it opens the edit screen with the status set, where the person still gives a reason and opens the PR. */}
                {mayChange && page.status !== "deprecated" && (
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
          {opened && <AlsoSaid said={opened} navigate={navigate} />}
          {waitingShown && !isMirror(page) && page.verified && <WaitingPanel waiting={page.verified} onClose={() => setWaitingShown(false)} />}
          {problems && comments && !verifyInSight && <comments.ProblemBanner problems={problems} id={page.id} navigate={navigate} />}
          {!isMirror(page) && <WorkThrough steps={steps} offered={page.type === "runbook"} />}
          {!isMirror(page) && comments && canSay && (askWorked || followed?.now?.mine !== undefined || (steps?.on && steps.done === steps.of)) && (
            <comments.ItWorked repo={caps?.mode === "github" ? (caps.repo ?? "the repository") : undefined} guests={caps?.takes_guests} mine={followed?.now?.mine} say={(undo) => sayWorked(page.version, undo)} onFailed={canReport ? () => reportOn(null) : undefined} />
          )}
        </PageView>
            <LinkPreview drawn={drawn} pages={linked} />
            {commentsModule === "failed" && <CouldntLoad what="The comments" />}
            {!isMirror(page) && comments && (
              <comments.Comments
                client={client}
                caps={caps ?? null}
                id={page.id}
                navigate={navigate}
                onOpen={setOpenComments}
                page={page}
                drawn={drawn}
                to={toComment.current}
                onSeen={props.mine ? (marks) => props.mine!.change(shown(marks)) : undefined}
                report={report}
                onProblems={setProblems}
                onFollowed={setFollowed}
                again={said}
              />
            )}
          </div>
          {isMirror(page) ? (
            !small && <MirrorRail headings={headings} active={active} navigate={navigate} />
          ) : (
            <PageRail
              key={fresh?.n ?? 0}
              client={client}
              page={page}
              caps={caps ?? null}
              headings={small ? [] : headings}
              active={active}
              navigate={navigate}
              loadAttachment={loadAttachment}
              onLinked={setLinked}
              open={change?.sha ?? null}
              onOpenChange={(entry) => setBeside({ change: entry })}
              sources={sources}
              told={told}
              openSource={source}
              onOpenSource={(at) => setBeside({ source: at })}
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
  // What the version leaves out, it hasn't: whether a field shows redacted, and its collection's fields, are its own to say, never the default branch's.
  const { title_redacted: _t, description_redacted: _d, truth_redacted: _s, collection: _c, fields: _f, invalid_fields: _i, redacted_fields: _r, ...rest } = page;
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

function EditRoute({ client, caps, id, retire, move, naming, telling, navigate }: { client: DocsworthClient; caps?: Capabilities; id: string; retire: boolean; move: boolean; naming: boolean; telling: boolean; navigate: Navigate }) {
  const [mod, setMod] = useState<EditModule | "failed" | null>(null);
  useEffect(() => {
    loadEditModule().then(setMod, () => {
      editModule = null;
      setMod("failed");
    });
  }, []);
  const call = useCall(() => client.call<UiPage>("ui_page", { id }), `edit:${id}`);
  usePageTitle(call.data?.title);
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
  // A PR's version can't be moved, nor files named on it, so each is always a new change.
  const [fresh, setFresh] = useState(move || naming);
  const login = caps?.login?.toLowerCase();
  const mine = !fresh && prs && prs !== "failed" && prs.checked ? (prs.prs.find((p) => isYours(p, login)) ?? null) : null;
  // The capabilities say where pages live, which the screen reads once, as it opens.
  const deciding = caps === undefined || (!fresh && prs === null);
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
  const [looks, setLooks] = useState(0);
  const attachment = useMemo(() => attachmentLoader(client, id, editingPr), [client, id, editingPr, looks]);
  // What's being edited, as it is now, for a save that no longer fits it: someone changed it meanwhile.
  const now = async (): Promise<EditedPage> => {
    const page = await client.call<UiPage>("ui_page", { id });
    if (isMirror(page)) throw new DocsworthError("not_found", "a mirrored page can't be edited");
    const version = editingPr === undefined ? null : await client.call<UiPrPage>("ui_pr_page", { id, pr_number: editingPr });
    setLooks((n) => n + 1);
    return version ? withPrVersion(page, version) : page;
  };
  // With unsaved changes, leaving the screen asks first: in the app, and for a reload or close.
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [drafts] = useState(tabDrafts);
  // While there are unsent changes, the session stays alive: the draft is restorable only in it.
  useEffect(() => (dirty ? keepAlive(() => client.ping()) : undefined), [dirty]);
  // `/p/<id>/edit#<heading id>` opens the editor at that section: a link from a heading's "edit this section".
  const [section] = useState(() => hashTarget(location.hash) || null);
  // At once, as the editor tells it: in a frame's time Reload or a link could leave unasked.
  useLayoutEffect(() => {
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
      if (isReloading()) return; // asked already
      e.preventDefault();
      e.returnValue = "";
    };
    addEventListener("beforeunload", onUnload);
    return () => {
      setLeaveGuard(null);
      removeEventListener("beforeunload", onUnload);
    };
  }, [dirty, saving]);
  if (mod === "failed") return <CouldntLoad what="The editor" />;
  return (
    <Loaded call={call}>
      {(page) =>
        isMirror(page) ? (
          <div class="dw-note">Mirrored pages are copies of the old wiki and can't be edited here.</div>
        ) : !mod ? (
          <p class="dw-muted">Loading the editor…</p>
        ) : deciding || (mine && (prPage.loading || (prPage.error instanceof DocsworthError && prPage.error.code === "not_found"))) ? (
          <p class="dw-muted">{caps && caps.mode !== "local" ? "Checking for your open pull request on this page…" : "Loading the page…"}</p>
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
            now={now}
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
            checkLinks={(paths, acl) => client.call<LinkCheckAnswer>("ui_link_check", { paths, with_acl: acl })}
            pendingPrs={() => prsAsk}
            section={section}
            move={move}
            naming={naming}
            telling={telling}
            sources={() => client.call<PageSources>("ui_sources", { id: page.id })}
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

/**
 * The index or the search page, with what its filters offer. Each is remounted as the URL changes; what's
 * offered isn't asked for again, nor is what was shown on a click put away.
 */
function Filtered({ client, children }: { client: DocsworthClient; children: (offered: Filters) => ComponentChildren }) {
  return <>{children(useFilters(client))}</>;
}

function PagesView({ client, route, offered, pile, navigate }: { client: DocsworthClient; route: Extract<Route, { name: "pages" }>; offered: Filters; pile: PileNow; navigate: Navigate }) {
  const [all, setAll] = useState(false);
  const filter: PagesFilter = {
    type: (TYPES.includes(route.type) ? route.type : "") as PageType | "",
    team: route.team,
    label: route.label,
    status: STATUSES.includes(route.status) ? route.status : "",
    sort: (SORTS.includes(route.sort) ? route.sort : "title") as PagesFilter["sort"],
    path: route.path,
  };
  // Unfiltered it's the whole wiki, which nobody goes through page by page.
  const filtered = Boolean(filter.type || filter.team || filter.label || filter.status || filter.path);
  const args = {
    ...(filter.type ? { type: filter.type } : {}),
    ...(filter.team ? { owner_team: filter.team } : {}),
    ...(filter.label ? { applies_to: filter.label } : {}),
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
      <Loaded call={call}>{(index) => <PagesTable index={index} filter={filter} offered={offered} navigate={navigate} onShowAll={() => setAll(true)} limited={!all} above={filtered && <GoThrough ids={index.pages.map((p) => p.id)} start={pile.start} />} />}</Loaded>
    </>
  );
}

const NO_PAGES: ReadonlyMap<string, string> = new Map();
type LinkTargets = { root: string; pages: LinkTarget[] };

type RepoPage = UiReadResponse & { links: Record<string, string> };

/**
 * Capture, filled in from a page: a new page to change and send. The page is read here, in this
 * tab's session, wherever the address came from, so the server's taint check knows what the text
 * is from, and refuses it for any other audience.
 */
function CopyView({ client, caps, from, navigate }: { client: DocsworthClient; caps?: Capabilities; from: string; navigate: Navigate }) {
  const call = useCall(() => client.call<UiPage>("ui_page", { id: from }), `copy:${from}`);
  if (call.data && !caps) return <p class="dw-muted">Loading…</p>;
  return (
    <Loaded call={call}>
      {(page) =>
        isMirror(page) || !canCopy(page.type) ? (
          <div class="dw-note">{isMirror(page) ? "Mirrored pages are copies of the old wiki" : "ADRs are written by hand"}, so this page can't be copied here.</div>
        ) : (
          <CaptureView client={client} caps={caps} source={page} navigate={navigate} />
        )
      }
    </Loaded>
  );
}

/**
 * `place`: where a "New page here" starts it, or what a search found no page called, shown in the form's own fields for the person to change.
 * Read once: Capture opened again from this screen keeps the form, and what's being written in it.
 * `source`: the page this starts as a copy of. The text's links stay written from its folder while
 * the person edits, so the preview, the `[[` links and its images all read as they do there, and
 * are written for the new page's own folder as it's sent.
 */
function CaptureView({ client, caps, place, source, navigate }: { client: DocsworthClient; caps?: Capabilities; place?: NewPagePlace; source?: RepoPage; navigate: Navigate }) {
  const [initial] = useState(() => (source ? copyOf(source, caps?.knowledge_root ?? "") : { ...(place?.dir ? { dir: inFull(caps?.knowledge_root ?? "", place.dir) } : {}), ...(place?.type ? { type: place.type } : {}), ...(place?.title ? { title: place.title } : {}) }));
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
  // The repository's own templates; a server that gives none, or fails to, leaves the form as it is.
  const [templates, setTemplates] = useState<PageTemplate[]>();
  const targetIds = useMemo(() => (targets || source || templates ? new Map([...(targets?.pages ?? []).map((t) => [t.path, t.id] as const), ...[...(templates ?? []), ...(source ? [source] : [])].flatMap((x) => Object.entries(x.links))]) : NO_PAGES), [targets, source, templates]);
  const loadAttachment = useMemo(() => (source ? attachmentLoader(client, source.id) : undefined), [client, source]);
  useEffect(() => {
    if (!source) client.call<{ templates: PageTemplate[] }>("ui_templates", {}).then((r) => setTemplates(r.templates), () => undefined);
  }, []);
  const at = useRef<{ mod: EditModule | null; root: string | null; input: DraftInput | null }>({ mod: null, root: null, input: null });
  at.current.mod = mod;
  const root = caps?.knowledge_root?.replace(/\/+$/, "");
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
    from: () => at.current.input?.links_from ?? (at.current.root && at.current.input ? landing(at.current.root, at.current.input) : ""),
  }));
  return (
    <>
      {source ? (
        <>
          <h1>Make a copy of “{source.title}”</h1>
          <p class="dw-sub">
            This is a new page: change what differs, then send it as a draft. What the page applies to, its sources, where its truth lives, its collection's fields, its review cadence and the pages it replaces aren't copied. Its
            images and files stay beside it, and the copy shows them from there.
          </p>
        </>
      ) : (
        <>
          <h1>Capture a page</h1>
          <p class="dw-sub">Write it down while it's fresh. It opens as a draft PR for the owning team to review.</p>
        </>
      )}
      <CaptureForm
        caps={caps ?? null}
        // A copy starts with its page's owner, whose folder it's in, whether or not the person is on that team.
        teams={[...new Set([...(caps?.teams ?? []), ...(source ? [source.owner_team] : [])])]}
        initial={initial}
        templates={templates}
        replaceable={pageLinks.load}
        navigate={navigate}
        describes
        teamCollections={(acl) => client.call<Capabilities>("ui_capabilities", { with_acl: acl }).then((c) => c.collections ?? [])}
        onSubmit={async ({ links_from, ...input }: DraftInput) => {
          const { type, dir, body } = input;
          const placed = links_from ? await client.call<{ body: string }>("ui_copy_links", { path: links_from, type, ...(dir ? { dir } : {}), body }) : {};
          return client.call<DraftResult>("draft_page", { ...input, ...placed });
        }}
        drafts={drafts}
        draftName={source && `copy:${source.id}`}
        // Known once a call has been answered: the capabilities' is the first.
        session={caps ? client.sessionId : null}
        onWritten={setWritten}
        saveKey
        onCancel={() => navigate(source ? pageHref(source.id) : "/")}
        bodyEditor={
          mod
            ? (body, setBody, input, replaced) => {
                at.current.input = input;
                return (
                  <div class="dw-edit">
                    <section aria-label="Markdown">
                      <mod.MarkdownEditor value={body} replace={{ text: body, seq: replaced }} onChange={setBody} label="Body of the new page" pageLinks={pageLinks} />
                      {/* Asked as for everyone's page, whatever audience the form has now: it can change, and what the tab is told can't be taken back. */}
                      {root !== undefined && (
                        <mod.LinkCheck
                          text={body}
                          from={input.links_from ?? landing(root, input)}
                          root={root}
                          check={(paths) => client.call<LinkCheckAnswer>("ui_link_check", { paths })}
                        />
                      )}
                      <p class="dw-hint">
                        {linksOff ? `Pages can't be suggested here: ${linksOff}` : "Type [[ to link to a page. Only internal pages are offered: this page's audience can still change."}
                      </p>
                    </section>
                    {/* Until `[[` has asked where pages live, a relative link previews as text, but for a copy's or a template's own. */}
                    <mod.Preview
                      markdown={body}
                      pagePath={input.links_from ?? (targets ? landing(targets.root, input) : "")}
                      pageIds={targetIds}
                      navigate={navigate}
                      knowledgeRoot={source && caps?.knowledge_root}
                      loadAttachment={loadAttachment}
                    />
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
        {capital(staysConnected(false, "you disconnect it"))} Disconnecting forgets the token in this browser only, with this tab's unsent changes and the pages this browser remembers (recent, starred, watched); to revoke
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
  const [copied, setCopied] = useState<boolean | null>(null);
  const it = thisOne();
  const [leaving, setLeaving] = useState(false);
  const make = async () => {
    setMaking(true);
    try {
      setLink(await client.selfInvite());
      setCopied(null);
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
      <h2>{capital(it)}</h2>
      <p>
        {me.data ? (
          <>
            Connected as <strong>{me.data.guest === undefined ? `@${me.data.login}` : me.data.guest}</strong>
            {me.data.guest !== undefined && <>, a guest{me.data.until && ` until ${me.data.until.slice(0, 10)}. Ask whoever invited you to renew it`}</>}.
          </>
        ) : me.error ? (
          <>Connected. The server didn't say as whom: {me.error instanceof Error ? me.error.message : String(me.error)}</>
        ) : (
          "Connected."
        )}{" "}
        {capital(staysConnected(true, "you disconnect it"))}
      </p>
      <h3>Connect another browser{me.data?.guest === undefined && " or the extension"}</h3>
      <p>
        A link for you alone, which works once, for ten minutes: open it in the other browser, or paste it into {me.data?.guest === undefined && "the Docsworth extension's Connection settings, or into "}Docsworth opened from an iPhone's
        home screen. Whoever uses it first connects as you, so send it to no one. Disconnecting {it} disconnects what you connected with it too.
      </p>
      <button type="button" class="secondary" onClick={() => void make()} disabled={making}>
        {making ? "Making a link…" : "Make a link"}
      </button>
      {link && "link" in link && (
        <div class="dw-note" role="status">
          <LinkField link={link.link} label="The link" />{" "}
          <CopyLink link={link.link} onCopied={setCopied} secondary>
            Copy
          </CopyLink>
          <p>
            {copied === true ? "Copied. " : copied === false ? "The browser didn't let it be copied: select it above. " : ""}It works once, until {expiresAt(link.expires)}, and isn't shown again.
          </p>
        </div>
      )}
      {link && "error" in link && <ErrorNotice error={link.error} />}
      <h3>Disconnect</h3>
      <p>
        Disconnecting revokes {it}'s token on the server, and those of whatever you connected with a link made here. Then {it} forgets its own, with this tab's unsent changes and the pages it remembers (recent, starred,
        watched). To connect again, you'll need a new invite.
      </p>
      <button type="button" class="secondary" onClick={() => void leave()} disabled={leaving}>
        {leaving ? "Disconnecting…" : `Disconnect ${it}`}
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
      <h2>Keyboard shortcuts</h2>
      <ShortcutList />
      <ThisBrowser client={client} team={team} onDisconnect={onDisconnect} />
      <ReloadApp />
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
            <td>{caps.guest ? `a guest, as ${caps.guest}: the pages everyone here may read` : caps.mode === "github" ? `GitHub, as @${caps.login}` : `local, as ${caps.login ?? "the local person"}: internal pages and your local.yaml teams`}</td>
          </tr>
          <tr>
            <th scope="row">Repository</th>
            <td>{caps.repo ?? "none (github.repo isn't set)"}</td>
          </tr>
          <tr>
            <th scope="row">Writes</th>
            <td>{caps.guest ? "comments" : caps.writes ? caps.write_tools.join(", ") : caps.writes_off}</td>
          </tr>
          {!caps.guest && (
            <tr>
              <th scope="row">Docsworth pro</th>
              <td>{caps.pro_commands?.length ? `installed: ${caps.pro_commands.join(", ")}` : "not installed"}</td>
            </tr>
          )}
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
const wide = () => (globalThis.matchMedia?.("(min-width: 900px)").matches ?? true) && !matches(SMALL_TOUCH);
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
  /** Team mode, on the connect screen: a token is still to revoke, and Try again. */
  unrevoked?: boolean;
  onRevoke?: () => Promise<boolean>;
  /** Where this browser keeps the person's recent, starred and watched pages; without it, there are none. */
  personal?: PersonalPlace;
}

function Shell({ client, onToken, onPaired, onInvite, onRefused, onDisconnect, team, personal }: { client: DocsworthClient } & Connection) {
  const [route, navigate, scroll, entry] = useRoute();
  useFreshSession(client);
  const caps = useCall(() => client.call<Capabilities>("ui_capabilities"), "caps");
  const refused = caps.error instanceof DocsworthError && caps.error.code === "unauthorized";
  useEffect(() => {
    if (refused) onRefused?.();
  }, [refused]);
  // Best effort: the switcher, and the home of a server of several repos. Async, so even a
  // throw (a client without repos(), as some stand-ins are) ends as an error, never unhandled.
  const repos = useCall(async () => client.repos(), "repos");
  // A team server answers several people: whose lists these are is known once it says who this is.
  const mine = usePersonal(personal, team ? (caps.data?.person ?? null) : "");
  // Once it's known who this is, and which tools they have; then as they go from screen to screen.
  const forYou = useForYou(client, caps.data !== undefined, entry, mine);
  const [settled, setSettled] = useState<Settled | null>(null);
  const [sidebar, setSidebar] = useState(sidebarStarts);
  // Once opened, the tree stays mounted (hidden when closed), keeping the folders it loaded.
  const [treeMounted, setTreeMounted] = useState(sidebar);
  const small = useMedia(SMALL_TOUCH);
  // Back, with a phone's menu open, goes back a screen: the menu isn't left over it. Nor is it left as an open
  // tree once the window is a larger one's.
  useEffect(() => {
    if (!small) return;
    setSidebar(false);
    return () => setSidebar(false);
  }, [entry, small]);
  // The list being gone through a page at a time, and where: by the address, since Back and a reload keep the place too.
  const pile = usePile(`${stripBase(location.pathname)}${location.search}`, navigate);
  // Folders moved in place: each draws the tree anew, or it would still offer the old one.
  const [moves, setMoves] = useState(0);
  // Who this is, asked again once GitHub is back: without it, the app would go on offering no edits. Put
  // in place whole, never through "loading", which an open editor wouldn't outlive.
  const [back, setBack] = useState<Capabilities | null>(null);
  const [reads, setReads] = useState(0);
  // Where the server won't say who this is with the rest (a policy can refuse someone that), it does by their token.
  const unsaid = Boolean(team && !back && caps.error && !refused);
  const person = useCall(() => (unsaid ? client.me() : Promise.resolve(null)), `who:${unsaid}`);
  if (refused) return <NoToken reason="refused" team={team} onToken={onToken} onPaired={onPaired} onInvite={onInvite} />;
  if (caps.error instanceof DocsworthError && caps.error.code === "choose_repo") return <RepoHome repos={repos} client={client} team={team} onDisconnect={onDisconnect} />;
  if (caps.error instanceof DocsworthError && caps.error.code === "unknown_repo")
    return (
      <main class="dw-main dw-connect">
        <h1 class="dw-logo">Docsworth</h1>
        <p class="dw-sub">There's no repository named {appRepo() ?? "that"} on this server.</p>
        <p>
          <a href="/">See the repositories it serves</a>
        </p>
      </main>
    );
  const c = back ?? caps.data;
  // Only a team server has guests, and until it has said who this is, it may be one. Where it won't say at all, they're taken for
  // someone who isn't: what a guest isn't answered says so itself.
  const guest = !team ? false : c ? c.guest !== undefined : person.data ? person.data.guest !== undefined : unsaid && person.error ? false : null;
  // Not on the edit and capture screens: they're wide, and a tree there would taint the tab before it writes.
  const typesHere = route.name === "edit" || route.name === "capture";
  const withTree = !typesHere;
  const toggle = () => {
    const open = !sidebar;
    setSidebar(open);
    // A phone's menu opens on the edit and capture screens too, without the tree: nobody has asked for it yet,
    // so the next screen doesn't draw it.
    if (open && withTree) setTreeMounted(true);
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
      view = <OverviewView client={client} caps={c} mine={mine} forYou={forYou} pile={pile} navigate={navigate} scroll={scroll} />;
      break;
    case "search":
      // People's search (ui_search), remounted for each new history entry, not as it rewrites its own.
      view = (
        <Filtered client={client}>
          {(offered) => (
            <SearchPage
              key={entry}
              params={route}
              teams={c?.teams ?? []}
              offered={offered}
              search={(args) => client.call<UiSearchResponse>("ui_search", args)}
              navigate={navigate}
              replace={(href) => navigate(href, { replace: true })}
              mayStart={c !== undefined && !writeBlocked(c, "draft_page")}
            />
          )}
        </Filtered>
      );
      break;
    case "page":
      view = <PageRoute key={route.id} client={client} caps={c} mine={mine} pile={pile} id={route.id} navigate={navigate} scroll={scroll} onSettled={setSettled} />;
      break;
    case "version":
    case "compare":
      view = <VersionRoute key={`${route.name}:${route.id}`} client={client} caps={c ?? null} route={route} navigate={navigate} scroll={scroll} onSettled={setSettled} />;
      break;
    case "page-graph":
      view = <NeighboursView key={route.id} client={client} id={route.id} navigate={navigate} />;
      break;
    case "pages":
      view = <Filtered client={client}>{(offered) => <PagesView key={JSON.stringify(route)} client={client} route={route} offered={offered} pile={pile} navigate={navigate} />}</Filtered>;
      break;
    case "folder":
      view = <FolderView key={route.path} tools={route.path !== "." && guest === false && <MoveFolder client={client} caps={c ?? null} path={route.path} navigate={navigate} onMoved={() => setMoves((n) => n + 1)} />} client={client} path={route.path} view={hashTarget(location.hash) ?? ""} collection={(shown) => <CollectionPages {...shown} />} knowledgeRoot={c?.knowledge_root ?? null} navigate={navigate} attachments={(id) => attachmentLoader(client, id)} target={scroll.target} onTargetSettled={scroll.settled} />;
      break;
    case "edit":
      view = guest !== false ? <NotForGuests guest={guest} navigate={navigate} id={route.id} /> : <EditRoute key={`${route.id}${route.retire ? ":retire" : ""}`} client={client} caps={c} id={route.id} retire={route.retire} move={route.move} naming={route.sources} telling={route.truth} navigate={navigate} />;
      break;
    case "team":
      view = <TeamView client={client} team={route.team} navigate={navigate} />;
      break;
    case "graph":
      view = <GraphView client={client} team={route.team} navigate={navigate} />;
      break;
    case "capture":
      view = guest !== false ? <NotForGuests guest={guest} navigate={navigate} /> : route.from ? <CopyView key={route.from} client={client} caps={c} from={route.from} navigate={navigate} /> : <CaptureView client={client} caps={c} place={route} navigate={navigate} />;
      break;
    case "settings":
      view = <SettingsView caps={c} failed={Boolean(caps.error)} client={client} team={team} onDisconnect={onDisconnect} />;
      break;
    default:
      view = <p>There's no such page in this app.</p>;
  }
  // The page a route is of, whichever version of it: until it has loaded, or it's settled there's
  // none, the tree waits.
  const of = route.name === "page" || route.name === "version" || route.name === "compare" ? route.id : null;
  const here = of !== null && settled?.id === of ? settled.page : null;
  const waiting = of !== null && settled?.id !== of;
  const find = <QuickOpen loadPages={() => listVisiblePages(client)} navigate={navigate} />;
  const waits = <ForYouLink now={forYou} mine={mine} navigate={navigate} />;
  return (
    <Guest.Provider value={guest}>
    <div class="dw dw-app">
      {small ? (
        <SmallHeader caps={c} repos={repos.data} navigate={navigate} menu={sidebar} onMenu={toggle}>
          {find}
          {waits}
        </SmallHeader>
      ) : (
        <Header route={route} caps={c} repos={repos.data} navigate={navigate} sidebar={withTree ? sidebar : null} onMenu={toggle} forYou={waits}>
          {find}
        </Header>
      )}
      <ShortcutSheet />
      <div class={`dw-body${withTree && sidebar ? " dw-tree-open" : ""}`}>
        {(small || (withTree && treeMounted)) && (
          <aside id="dw-sidebar" class="dw-sidebar" hidden={!sidebar}>
            {small && (
              <div class="dw-menu-links">
                <MainLinks route={route} navigate={treeNavigate} settings />
                <ThemeToggle />
                <ReloadButton />
              </div>
            )}
            {withTree && treeMounted && <Sidebar key={moves} client={client} navigate={treeNavigate} current={here} knowledgeRoot={c?.knowledge_root ?? null} waiting={waiting} at={route.name === "folder" ? route.path : null} mine={mine} />}
          </aside>
        )}
        <main class={`dw-main${route.name === "page" ? " dw-main-page" : ""}`}>
          {caps.error ? <ErrorNotice error={caps.error} /> : null}
          <OutageBar
            client={client}
            screen={entry}
            onBack={() => void client.call<Capabilities>("ui_capabilities").then(setBack, () => {})}
            onAgain={
              typesHere
                ? undefined
                : () => {
                    setReads((n) => n + 1);
                    setMoves((n) => n + 1);
                  }
            }
          />
          <PileSaid pile={pile} navigate={navigate} />
          <Fragment key={reads}>{view}</Fragment>
          {route.name === "page" && <PileBar pile={pile} id={route.id} />}
        </main>
      </div>
    </div>
    </Guest.Provider>
  );
}

/** The connection callbacks are the booter's (main.tsx); `reason` says why there's no client. */
export function App({ client, reason, ...connection }: { client: DocsworthClient | null; reason?: NoTokenReason } & Connection) {
  return client ? (
    <StartAgain.Provider value={() => void client.startAgain().then(() => location.reload())}>
      <Shell client={client} {...connection} />
    </StartAgain.Provider>
  ) : (
    <NoToken reason={reason} {...connection} />
  );
}
