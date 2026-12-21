import { type Ask, macDialog, str } from "./dialog.js";

// `docsworth serve` opening the web app itself, connected. The link carries a single-use code
// (connect.ts), not the token, and goes to the default browser through osascript's
// `open location`, the script on stdin: never in a command line, which another account can
// read. macOS only, as pairing is; elsewhere serve prints the link, as it always has.

/** Serve's own connect link, at the app's root or a repo's (`/r/<name>/`), and nothing else, is ever opened. */
const CONNECT_LINK = /^http:\/\/127\.0\.0\.1:\d{1,5}\/(?:r\/[a-z0-9][a-z0-9-]{0,39}\/)?#c=[A-Za-z0-9_-]{22}$/;
export const OPEN_TIMEOUT_MS = 15_000;

export interface OpenConditions {
  /** False with --no-open. */
  open: boolean;
  /** Whether serve's stderr is a terminal: a person started it. */
  isTTY: boolean;
  platform: NodeJS.Platform;
  /** Whether the web app is built (dist/web); from source there is none to open. */
  hasApp: boolean;
  env: NodeJS.ProcessEnv;
}

const set = (v: string | undefined) => v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";

/**
 * Whether serve opens the browser: asked to, by a person at a terminal on macOS, with the app
 * built. Not over SSH (the tab would open on the Mac's own screen, for whoever is at it), in
 * CI, or with BROWSER=none.
 */
export function shouldOpen(c: OpenConditions): boolean {
  return c.open && c.isTTY && c.platform === "darwin" && c.hasApp && !c.env.SSH_CONNECTION && !c.env.SSH_TTY && !set(c.env.CI) && c.env.BROWSER !== "none";
}

/** The AppleScript that opens `link` in the default browser. */
export function openScript(link: string): string {
  if (!CONNECT_LINK.test(link)) throw new Error("serve opens only its own connect link");
  return `open location ${str(link)}`;
}

export type Opened = "opened" | "timeout" | { failed: string };

/**
 * Opens `link`. `done` says how it went, with the code cut from any reason given; it never
 * rejects. The timeout kills osascript (a browser that never answers), as `kill()` does.
 */
export function openInBrowser(link: string, run: Ask = macDialog(), timeoutMs = OPEN_TIMEOUT_MS): { done: Promise<Opened>; kill(): void } {
  const code = link.slice(link.indexOf("#c=") + 3);
  const failed = (why: string): Opened => ({ failed: (why.trim().split("\n")[0] || "no reason given").split(code).join("…") });
  let shown: ReturnType<Ask>;
  try {
    shown = run(openScript(link));
  } catch (err) {
    return { done: Promise.resolve(failed((err as Error).message)), kill() {} };
  }
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<Opened>((resolve) => {
    timer = setTimeout(() => {
      shown.kill();
      resolve("timeout");
    }, timeoutMs);
    timer.unref();
  });
  const finished = shown.done.then(
    (r): Opened => (r.exitCode === 0 ? "opened" : failed(r.stderr || `osascript exited ${r.exitCode ?? "on a signal"}`)),
    (err: Error) => failed(err.message),
  );
  const done = Promise.race([finished, timedOut]).finally(() => clearTimeout(timer));
  return { done, kill: () => shown.kill() };
}

export interface MaybeOpen extends OpenConditions {
  /** Makes the link to open: called once, and only when serve opens it. */
  link: () => string;
  log: (msg: string) => void;
  run?: Ask;
  timeoutMs?: number;
}

/**
 * Serve's whole decision and its messages. It returns at once, without waiting for the
 * browser, with a way to stop the opener, or null when it doesn't open.
 */
export function maybeOpen(o: MaybeOpen): { kill(): void } | null {
  if (!shouldOpen(o)) return null;
  o.log("opening it in your browser (--no-open skips this)");
  const opening = openInBrowser(o.link(), o.run, o.timeoutMs);
  void opening.done.then((r) => {
    if (r === "timeout") o.log("didn't hear back from the browser; if no tab opened, open the link above");
    else if (r !== "opened") o.log(`couldn't open a browser (${r.failed}); open the link above`);
  });
  return { kill: opening.kill };
}
