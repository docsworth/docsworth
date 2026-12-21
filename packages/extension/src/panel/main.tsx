import "@docsworth/ui/theme.css";
import { DocsworthClient, DocsworthError, type RepoInfo } from "@docsworth/ui";
import { render } from "preact";
import { extract, pendingFrom } from "../capture.js";
import { PENDING_PREFIX } from "../contract.js";
import { Connector } from "../connect.js";
import { tokenFromBrowser } from "../from-browser.js";
import { donePending, takePending } from "../pending.js";
import { prove, provingStoredToken } from "../prove.js";
import { chooseRepo, isTeamServer, loadSettings, PAIRED, pickRepo, REPO, sessionKey } from "../settings.js";
import { TEAM, teamToken } from "../team.js";
import { indexedDbTokenStore } from "../token-store.js";
import { watchSession } from "../watch.js";
import { Panel } from "./app.js";

// The side panel's wiring to Chrome. One panel document per window; its MCP session is kept
// under the window (and the repo, on a server of several), so reopening the panel resumes it
// rather than opening another.

async function main() {
  const windowId = (await chrome.windows.getCurrent()).id!;
  const tokens = indexedDbTokenStore();
  const { server, token, repo: chosen } = await loadSettings(chrome.storage, tokens);
  const fetchImpl = fetch.bind(globalThis);
  // A team's server (https) is proven by its certificate; Docsworth on this computer must prove
  // it holds the kept token before every request, so a program that took the port while serve
  // was stopped never sees it: the list of repos too.
  const team = isTeamServer(server);
  const proving = team ? teamToken(server, () => tokens.get()) : provingStoredToken(server, tokens, fetchImpl);
  // On a server of several repos (the login service), the panel shows one: the one chosen, while
  // it's listed. With one, or a local server that lists none, it's /mcp, as before; a team server
  // answers only a named repo's route, so there it's always one listed, or nothing.
  let unlisted: unknown = null;
  const listed: RepoInfo[] | null = token ? await new DocsworthClient({ url: server, token: proving, fetch: fetchImpl }).repos().catch((err: unknown) => ((unlisted = err), null)) : null;
  const repo = pickRepo(listed, chosen, team ? "team" : "local");
  const host = new URL(server).host;
  const notice =
    team && token && !repo
      ? unlisted instanceof DocsworthError && unlisted.code === "unauthorized"
        ? TEAM.refused(host)
        : listed
          ? `GitHub gives you access to none of the repositories at ${host}. Ask your team's Docsworth admin.`
          : TEAM.unreachable(host)
      : undefined;
  const key = sessionKey(windowId, repo);
  const kept = (await chrome.storage.session.get(key))[key];
  const client = token && (repo || !team)
    ? new DocsworthClient({
        url: server,
        path: repo ? `/r/${repo}/mcp` : "/mcp",
        token: proving,
        name: "docsworth-extension",
        session: typeof kept === "string" ? kept : null,
        onSession: (id) => void chrome.storage.session.set({ [key]: id }),
        // The session ended after it answered: the reload that follows starts a new one.
        onSessionLost: () => void chrome.storage.session.remove(key),
      })
    : null;

  const seen = new Set<string>();
  const captures: Parameters<typeof Panel>[0]["env"]["captures"] = (cb, gone) => {
    // A pull that failed gave nothing: the next change, or the next open, gives them.
    const pull = () => void takePending(chrome.storage.session, windowId, Date.now(), seen).then((batch) => batch.length && cb(batch), () => undefined);
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== "session") return;
      const mine = Object.entries(changes).filter(([k]) => k.startsWith(PENDING_PREFIX));
      const removed = mine.filter(([, c]) => c.newValue === undefined).map(([k]) => k);
      if (removed.length) gone(removed);
      if (mine.some(([, c]) => c.newValue !== undefined)) pull();
    };
    chrome.storage.onChanged.addListener(onChanged);
    pull();
    return () => chrome.storage.onChanged.removeListener(onChanged);
  };

  // Connected again, here or from the options page (another token or server): start over.
  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area === "session" && PAIRED in changes) || (area === "local" && ("server" in changes || REPO in changes))) location.reload();
  });

  render(
    <Panel
      env={{
        client,
        captures,
        // A remove that failed leaves the capture to its alarm; until then a reload shows it again.
        done: (k) => void donePending(chrome.storage.session, k).catch(() => undefined),
        openOptions: () => void chrome.runtime.openOptionsPage(),
        newSession: () => {
          void (async () => {
            await client?.close();
            await chrome.storage.session.remove(key);
            location.reload();
          })();
        },
        // This window's active tab, read where the toolbar click (or a menu click) gave the
        // extension activeTab; anywhere else Chrome refuses, and the panel says how to allow it.
        capture: async (mode) => {
          const [tab] = await chrome.tabs.query({ active: true, windowId });
          if (tab?.id === undefined) throw new Error("there's no tab to read in this window");
          return pendingFrom(await extract(chrome, { tabId: tab.id, frameId: 0 }, mode), { window: windowId, source: mode, at: Date.now() });
        },
        extensionId: chrome.runtime.id,
        server,
        repos: repo && listed && listed.length > 1 ? { list: listed, current: repo, choose: (name) => void chooseRepo(chrome.storage, name) } : undefined,
        team,
        notice,
        // A team's server has no pairing (Connect opens the options page, for an invite) and no proof.
        connector: team
          ? undefined
          : (onView) =>
              new Connector(
                {
                  server,
                  fetch: fetchImpl,
                  session: chrome.storage.session,
                  tokens,
                  watch: watchSession,
                  fromBrowser: (signal) => tokenFromBrowser({ server, fetch: fetchImpl, tabs: chrome.tabs, external: chrome.runtime.onMessageExternal, page: window, windowId }, signal),
                },
                onView,
              ),
        reprove: team
          ? undefined
          : async () => {
              const kept = await tokens.get();
              return kept ? prove(server, kept, fetchImpl) : "unrecognised";
            },
      }}
    />,
    document.getElementById("app")!,
  );
}

void main();
