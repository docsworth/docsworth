import "@docsworth/ui/theme.css";
import { applyTheme, savedTheme } from "@docsworth/ui";
import { render } from "preact";
import { reloadOnNewToken } from "./auth.js";
import { booter, tabStorage } from "./boot.js";

// The reader's theme before anything draws (savedTheme reads blocked storage as "system").
applyTheme(savedTheme());
const root = document.getElementById("app")!;
const tab = booter({ storage: tabStorage(() => sessionStorage), location, history, show: (view) => render(view, root) });
// Whatever goes wrong starting, the tab ends on the connect screen, never on "Connecting…".
tab.start().catch((err: unknown) => {
  console.error("docsworth: this tab couldn't start", err);
  tab.boot(null);
});
reloadOnNewToken(window);
