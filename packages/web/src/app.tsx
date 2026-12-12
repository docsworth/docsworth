import {
  type AttachmentResponse,
  Breadcrumbs,
  type Capabilities,
  CaptureForm,
  type CurrentPage,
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
  PageMeta,
  PageDetails,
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
  SearchPage,
  Sidebar,
  StaleTable,
  TeamBars,
  ThemeToggle,
  Tiles,
  type UiSearchResponse,
  useCall,
  VerifyAction,
  type WriteResult,
} from "@docsworth/ui";
import type { ComponentChildren } from "preact";
import type { LinkTarget, PagePrs } from "@docsworth/ui/edit";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { keepAlive, tabDrafts } from "@docsworth/ui/drafts";
import { highlightIn } from "@docsworth/ui/highlight";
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

function Header({
  route,
  caps,
  navigate,
  sidebar,
  onMenu,
  children,
}: {
  route: Route;
  caps?: Capabilities;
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
  return (
    <header class="dw-header">
      {sidebar !== null && (
        <button type="button" class="dw-menu secondary" aria-controls="dw-sidebar" aria-expanded={sidebar} aria-label={sidebar ? "Hide the page tree" : "Show the page tree"} onClick={onMenu} />
      )}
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
      {children}
      <span class="dw-who">
        {caps && (
          <>
            <span>{caps.repo ?? `${caps.org} (local)`}</span>
            <span class="dw-badge">{caps.mode === "github" ? `@${caps.login}` : "local mode"}</span>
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
  const call = useCall(
    () => client.call<Overview>("ui_overview", { ...(all ? {} : { list_limit: OVERVIEW_LIST_LIMIT }), ...(recentAll ? { recent_all: true } : {}) }),
    `overview:${all}:${recentAll}`,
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

/** The heading the reader has scrolled to: the last whose top is above the line under the header. */
function useActiveHeading(headings: PageHeading[]): string | null {
  const [active, setActive] = useState<string | null>(null);
  useEffect(() => {
    if (!headings.length) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      let at: string | null = headings[0]!.id;
      for (const h of headings) {
        const el = document.getElementById(`dw-h-${h.id}`);
        if (el && el.getBoundingClientRect().top <= 96) at = h.id;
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
  const call = useCall(() => client.call<UiPage>("ui_page", { id }), id);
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
  // The sidebar opens this page's folders, filtered to its audience, once the page has loaded,
  // or the root once it's settled that there's none to open (a mirrored page, an error).
  useEffect(() => {
    const page = call.data;
    if (page) props.onSettled({ id, page: isMirror(page) ? null : { id: page.id, path: page.path, acl: page.acl } });
    else if (call.error) props.onSettled({ id, page: null });
  }, [call.data, call.error]);
  const knowledgeRoot = caps?.knowledge_root;
  // The page's images and attachments, each asked once for this answer (ui_attachment).
  const loadAttachment = useMemo(() => attachmentLoader(client, id), [client, id, call.data]);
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
        >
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
          </div>
          {isMirror(page) ? (
            <MirrorRail headings={headings} active={active} navigate={navigate} />
          ) : (
            <PageRail client={client} page={page} caps={caps ?? null} headings={headings} active={active} navigate={navigate} open={change?.sha ?? null} onOpenChange={setChange} />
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
  const mine = !fresh && prs && prs !== "failed" && prs.checked && login ? (prs.prs.find((p) => p.kind === "propose" && p.author?.toLowerCase() === login) ?? null) : null;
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
    setLeaveGuard(() => confirm(saving ? (drafts ? LEAVE_WHILE_SAVING_KEPT : LEAVE_WHILE_SAVING) : drafts ? LEAVE_KEEPING_DRAFT : LEAVE_WITH_CHANGES));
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

function Shell({ client, onToken }: { client: DocsworthClient; onToken?: (token: string) => void }) {
  const [route, navigate, scroll, entry] = useRoute();
  const caps = useCall(() => client.call<Capabilities>("ui_capabilities"), "caps");
  const [settled, setSettled] = useState<Settled | null>(null);
  const [sidebar, setSidebar] = useState(sidebarStarts);
  // Once opened, the tree stays mounted (hidden when closed), keeping the folders it loaded.
  const [treeMounted, setTreeMounted] = useState(sidebar);
  if (caps.error instanceof DocsworthError && caps.error.code === "unauthorized") return <NoToken reason="refused" onToken={onToken} />;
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
      view = <SettingsView caps={c} />;
      break;
    default:
      view = <p>There's no such page in this app.</p>;
  }
  const here = route.name === "page" && settled?.id === route.id ? settled.page : null;
  // A page route the tree waits on: until its page has loaded, or it's settled there's none.
  const waiting = route.name === "page" && settled?.id !== route.id;
  return (
    <div class="dw dw-app">
      <Header route={route} caps={c} navigate={navigate} sidebar={withTree ? sidebar : null} onMenu={toggle}>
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

/** `onToken` connects the tab with a pasted token (main.tsx's boot); `reason` says why there's no client. */
export function App({ client, reason, onToken }: { client: DocsworthClient | null; reason?: NoTokenReason; onToken?: (token: string) => void }) {
  return client ? <Shell client={client} onToken={onToken} /> : <NoToken reason={reason} onToken={onToken} />;
}
