import "@docsworth/ui/theme.css";
import { render } from "preact";
import { Connector } from "../connect.js";
import { tokenFromBrowser } from "../from-browser.js";
import { prove } from "../prove.js";
import { isTeamServer, loadSettings, localSave, onServerChange, PAIRED, saveSettings } from "../settings.js";
import { checkTeam, disconnectHeld, dismissUnrevoked, heldReload, hostPattern, joinTeam, type KeptDeps, noteUnrevoked, replaceKept, unrevokedOrigins } from "../team.js";
import { indexedDbTokenStore } from "../token-store.js";
import { watchSession } from "../watch.js";
import { Options } from "./app.js";

async function main() {
  const tokens = indexedDbTokenStore();
  const { server } = await loadSettings(chrome.storage, tokens);
  // The server changed: start over, for the new one, once a join of this page's own has kept or
  // let go of its token.
  const reload = heldReload(() => location.reload());
  chrome.storage.onChanged.addListener(onServerChange(chrome.storage, tokens, server, () => reload.request()));
  const fetchImpl = fetch.bind(globalThis);
  // Replacing or forgetting the kept token is one step among all the extension's pages.
  const kept: KeptDeps = {
    tokens,
    fetch: fetchImpl,
    save: (next, nextToken) => saveSettings(chrome.storage, tokens, next, nextToken),
    exclusive: (fn) => navigator.locks.request("docsworth-token", fn),
    giveBack: async (origin) => void (await chrome.permissions.remove({ origins: [hostPattern(origin)] })),
    // Said on this page after the reload a switch makes, every one, until dismissed.
    unrevoked: (origin) => noteUnrevoked(chrome.storage.session, origin),
  };
  const leftBehind = await unrevokedOrigins(chrome.storage.session);
  render(
    <Options
      env={{
        extensionId: chrome.runtime.id,
        server,
        // The kept token as it is now: the panel may have stored another since this page opened.
        check: async () => {
          const kept = await tokens.get();
          return kept ? prove(server, kept, fetchImpl) : "none";
        },
        onPaired: (cb) => watchSession(PAIRED, cb),
        // Advanced's paste and the local Disconnect: kept only over what the store held at the click.
        saving: () => localSave(chrome.storage, tokens),
        connector: (onView) =>
          new Connector(
            {
              server,
              fetch: fetchImpl,
              session: chrome.storage.session,
              tokens,
              watch: watchSession,
              // The browser's connection is local mode's: never asked of a team's server.
              fromBrowser: isTeamServer(server)
                ? undefined
                : (signal) => tokenFromBrowser({ server, fetch: fetchImpl, tabs: chrome.tabs, external: chrome.runtime.onMessageExternal, page: window }, signal),
            },
            onView,
          ),
        // In the submit's gesture: joinTeam asks Chrome for the origin before anything else.
        join: (invite) =>
          reload.during(() =>
            joinTeam(invite, {
            request: (origins) => chrome.permissions.request({ origins }),
            fetch: fetchImpl,
            label: "Chrome extension",
            // In place of what's kept, which is let go of first, as Disconnect would.
            keep: (origin, token) => replaceKept(kept, origin, token),
            }),
          ),
        unrevoked: leftBehind.length ? { hosts: leftBehind.map((o) => new URL(o).host), dismiss: () => dismissUnrevoked(chrome.storage.session) } : undefined,
        team: isTeamServer(server)
          ? {
              check: async () => checkTeam(server, await tokens.get(), fetchImpl),
              disconnect: disconnectHeld(kept, server, reload),
            }
          : undefined,
      }}
    />,
    document.getElementById("app")!,
  );
}

void main();
