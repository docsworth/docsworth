import "@docsworth/ui/theme.css";
import { render } from "preact";
import { Connector } from "../connect.js";
import { prove } from "../prove.js";
import { loadSettings, PAIRED, saveSettings, serverOrigin } from "../settings.js";
import { indexedDbTokenStore } from "../token-store.js";
import { watchSession } from "../watch.js";
import { Options } from "./app.js";

async function main() {
  const tokens = indexedDbTokenStore();
  const { server } = await loadSettings(chrome.storage, tokens);
  // The address changed (a pasted link for another port): start over, for the new one. Only
  // for another address: Disconnect writes the same one, and must not reload.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && "server" in changes && serverOrigin(String(changes.server!.newValue ?? "")) !== server) location.reload();
  });
  const fetchImpl = fetch.bind(globalThis);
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
        save: (next, nextToken) => saveSettings(chrome.storage, tokens, next, nextToken),
        connector: (onView) => new Connector({ server, fetch: fetchImpl, session: chrome.storage.session, tokens, watch: watchSession }, onView),
      }}
    />,
    document.getElementById("app")!,
  );
}

void main();
