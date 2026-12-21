import "@docsworth/ui/theme.css";
import { applyTheme, savedTheme } from "@docsworth/ui";
import { render } from "preact";
import { reloadOnNewToken, sendToExtension } from "./auth.js";
import { booter, followBrowser, storageOr } from "./boot.js";

// The reader's theme before anything draws (savedTheme reads blocked storage as "system").
applyTheme(savedTheme());
const root = document.getElementById("app")!;
const tab = booter({
  tab: storageOr(() => sessionStorage),
  browser: storageOr(() => localStorage),
  location,
  history,
  show: (view) => render(view, root),
  toExtension: (token) => sendToExtension(token),
});
// Whatever goes wrong starting, the tab ends on the connect screen, never on "Connecting…".
tab.start().catch((err: unknown) => {
  console.error("docsworth: this tab couldn't start", err);
  tab.boot(null);
});
followBrowser(window, tab);
reloadOnNewToken(window);
