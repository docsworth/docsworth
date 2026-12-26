import "@docsworth/ui/theme.css";
import { applyTheme, savedTheme } from "@docsworth/ui";
import { render } from "preact";
import { overHomeBar, reloadOnNewToken, runningIn, sendToExtension } from "./auth.js";
import { booter, followBrowser, storageOr } from "./boot.js";
import { sayState } from "./page-state.js";

// The reader's theme before anything draws (savedTheme reads blocked storage as "system").
applyTheme(savedTheme());
// What a phone lays over the foot of the page without telling it (theme.css). Chrome's search is Android's, but
// there Chrome can call itself a computer's, as a tablet's may.
document.documentElement.classList.toggle("dw-home-bar", overHomeBar(runningIn()));
document.documentElement.classList.toggle("dw-search-over", runningIn().system !== "ios");
const root = document.getElementById("app")!;
const tab = booter({
  tab: storageOr(() => sessionStorage),
  browser: storageOr(() => localStorage),
  location,
  history,
  show: (view) => render(view, root),
  toExtension: (token) => sendToExtension(token),
  say: sayState,
});
// Whatever goes wrong starting, the tab ends on the connect screen, never on "Connecting…".
tab.start().catch((err: unknown) => {
  console.error("docsworth: this tab couldn't start", err);
  tab.boot(null);
});
followBrowser(window, tab);
reloadOnNewToken(window);
