import { DocsworthClient, forgetPersonal, repoFromPath, setAppBase } from "@docsworth/ui";
import { isPersonalToken } from "@docsworth/ui/link";
import type { ComponentChild } from "preact";
import { App, Connecting, ConnectingExtension, Invite, type NoTokenReason } from "./app.js";
import {
  adopt,
  askToKeep,
  browserLabel,
  browserToken,
  type Claimed,
  claimCode,
  claimInvite,
  disconnect,
  displace,
  displaced,
  forgetRevoked,
  forgetSession,
  forgetTab,
  keepSession,
  keptSession,
  type Mode,
  publish,
  readMode,
  REASON_KEYS,
  revokeToken,
  runningIn,
  takeCode,
  takeExtensionAsk,
  takeInvite,
  takeToken,
  TOKEN_KEY,
  undisplace,
  unmark,
  wasDisconnected,
} from "./auth.js";
import type { PageState } from "./page-state.js";

// How a tab starts, and how it follows the browser: with the code in the link serve opened, the
// token in the printed link, or the token the browser keeps; else the connect screen. In team
// mode, an invite in the address bar shows the invite screen, whose Connect claims it. Under
// /r/<name>/ (the login service) it's that repo's app: its links keep the prefix, and it talks to
// /r/<name>/mcp. A tab the extension opened at `#extension` only hands it the browser's token.
// main.tsx wires it to the page; tests give it their own storages, location, history and screen.

export interface BootDeps {
  /** This tab's storage (session storage): its sessions, drafts, and the token as a marker. */
  tab: Storage;
  /** The browser's storage (local storage): the token, for every tab. */
  browser: Storage;
  location: Pick<Location, "hash" | "origin" | "pathname" | "search">;
  history: Pick<History, "replaceState">;
  /** Puts a view on the page. */
  show: (view: ComponentChild) => void;
  claim?: (code: string) => Promise<string | null>;
  /** Claims an invite for this browser (team mode). */
  claimInvite?: (code: string) => Promise<Claimed>;
  /** Revokes a person's token on its server: true once the server no longer takes it. */
  revoke?: (token: string) => Promise<boolean>;
  /** The server's mode, for the connect screen: asked once, only if that screen is shown. */
  mode?: () => Promise<Mode>;
  /**
   * Runs `fn` alone among this browser's tabs: navigator.locks (the team origin is https), else at
   * once. Replacing the token after a claim, and Disconnect's revokes, read and write the browser's
   * token and its list of displaced ones; another tab's in between would lose one.
   */
  exclusive?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Asks for the browser's storage to be kept (askToKeep): once, when the tab first has a token. */
  keep?: () => void;
  /** Hands the extension this browser's token, or null (sendToExtension). */
  toExtension?: (token: string | null) => void;
  /** Says whether this tab is connected, or why not, before the screen that shows it (sayState). */
  say?: (state: PageState) => void;
}

/** navigator.locks where the page has it (a secure context), else `fn` at once. */
const browserLock = <T,>(fn: () => Promise<T>): Promise<T> => (globalThis.navigator?.locks ? globalThis.navigator.locks.request("docsworth-token", fn) : fn());

export function booter(d: BootDeps) {
  const claim = d.claim ?? claimCode;
  const claimFor = d.claimInvite ?? ((code: string) => claimInvite(code, browserLabel(globalThis.navigator?.userAgent ?? "", runningIn())));
  const revoke = d.revoke ?? revokeToken;
  const exclusive = d.exclusive ?? browserLock;
  let asked: Promise<Mode> | null = null;
  const mode = () => (asked ??= (d.mode ?? readMode)().catch((): Mode => "local"));
  const repo = repoFromPath(d.location.pathname);
  setAppBase(repo ? `/r/${repo}` : "");
  let mounts = 0;
  let askedToKeep = false;
  /** The token of the mounted client, or null on the connect screen. */
  let current: string | null = null;
  /** While the link's code is being traded: the tab isn't on any screen to follow from yet. */
  let claiming = false;
  /** The mount showing an invite: another tab connecting doesn't replace it, or its code would be lost. */
  let inviteMount = 0;
  /** A tab the extension opened: it handed over the browser's token and shows nothing else. */
  let forExtension = false;
  /** Says and draws the connect screen on show again, once what the browser keeps has changed. */
  let redraw = () => {};
  const toRevoke = () => displaced(d.browser).length > 0;
  /** Why a tab with no token shows its screen: what the browser keeps comes before what this tab met. */
  const why = (reason?: NoTokenReason): PageState => (toRevoke() ? "unrevoked" : wasDisconnected(d.browser) ? "disconnected" : (reason ?? "none"));

  /**
   * Shows the app with a token, or the connect screen. Each mount remounts the whole app (a new
   * key), so nothing shown under an earlier token stays. Its client's session callbacks are its
   * own: once another mount replaces it, an answer still on its way can't touch the session this
   * tab keeps now. So are its screen's callbacks: a Connect approved, a paste, a refusal or a
   * Disconnect from a screen already replaced does nothing. The previous client isn't closed: its session stays on the server, so a tab
   * that gets the same token back resumes it, with the drafts bound to it. Only Disconnect
   * closes a session.
   */
  function mount(token: string | null, reason?: NoTokenReason): void {
    const mine = ++mounts;
    const live = () => mine === mounts;
    current = token;
    if (token && !askedToKeep) {
      askedToKeep = true;
      (d.keep ?? askToKeep)();
    }
    // Disconnect was clicked here: a call still out comes back refused once the revoke lands, and
    // that's the Disconnect, which forgets this tab, not a refused token to show, by either path.
    let leaving = false;
    const client = token
      ? new DocsworthClient({
          url: d.location.origin,
          path: repo ? `/r/${repo}/mcp` : "/mcp",
          token,
          name: "docsworth-web",
          session: keptSession(d.tab, repo),
          onSession: (id) => live() && keepSession(d.tab, id, repo),
          // The session ended after it answered: the reload that follows starts a new one.
          onSessionLost: () => live() && forgetSession(d.tab, repo),
          // Refused on any call, not only the first: a person revoked with this tab open sees the
          // screen for a refused token at their next click (or this tab adopts the browser's newer one).
          onUnauthorized: () => live() && !leaving && refused(token),
        })
      : null;
    // A token still to revoke is a person's, so this is a team server, even when it can't be asked.
    const draw = () => {
      d.say?.(token ? "connected" : why(reason));
      d.show(
        <App
          key={mine}
          client={client}
          reason={reason}
          unrevoked={token === null && toRevoke()}
          onRevoke={revokeLeft}
          team={token !== null ? isPersonalToken(token) : toRevoke()}
          mode={mode}
          personal={token ? { storage: d.browser, token, connected: () => browserToken(d.browser) !== null } : undefined}
          onToken={(t) => live() && pasted(t)}
          onPaired={(t) => live() && paired(t)}
          onInvite={(code) => (live() ? invited(code) : Promise.resolve(STALE))}
          // The app's own refusal (its first call's 401) too: Settings offers Disconnect before that call answers.
          onRefused={() => live() && !leaving && refused(token)}
          onDisconnect={() => live() && ((leaving = true), disconnectHere(client, token, live))}
        />,
      );
    };
    redraw = draw;
    draw();
  }

  /**
   * The invite screen: "Connect this browser to <origin>", whose Connect claims the invite. Nothing
   * is claimed before that click, so a link scanner that runs the page's script doesn't use it up.
   * With a token the browser keeps already, it can keep that one instead.
   */
  function showInvite(code: string): void {
    const mine = ++mounts;
    const live = () => mine === mounts;
    current = null;
    inviteMount = mine;
    // Keep takes the connection the browser holds at the click: another tab may have changed it, or
    // disconnected, while this screen showed. With none left, the screen stays, without Keep.
    const keep = () => {
      if (!live()) return;
      const now = browserToken(d.browser);
      if (now) adopted(now);
      else showInvite(code);
    };
    // It names no reason of its own: the browser may keep a connection, or have none. Only that is
    // said again as it changes; the screen stays as it is, with its invite.
    redraw = () => d.say?.(browserToken(d.browser) !== null ? "connected" : why());
    redraw();
    d.show(<Invite key={mine} origin={d.location.origin} code={code} onConnect={() => (live() ? invited(code) : Promise.resolve(STALE))} onKeep={browserToken(d.browser) ? keep : undefined} />);
  }

  /**
   * Claims an invite, from the invite screen or one pasted into the connect screen. Its token is
   * published even if this tab's screen was replaced while the claim was on its way: the invite is
   * used up by then, and the person asked for it here.
   */
  async function invited(code: string): Promise<Claimed> {
    const r = await claimFor(code).catch((): Claimed => ({ ok: false, why: "failed" }));
    if (r.ok)
      await exclusive(async () => {
        // A person's token this replaces is kept for Disconnect to revoke, not left working unseen;
        // tabs on it keep their sessions until they reload, as connect-once's follow rule has it.
        for (const old of [browserToken(d.browser), current]) if (old !== null && old !== r.token) displace(d.browser, old);
        forgetSession(d.tab, repo); // a new token: a new session, as a pasted one starts
        published(r.token);
      });
    return r;
  }

  /** A token this tab got itself (a link, a claim, Connect): kept in the browser for every tab. */
  function published(token: string): void {
    publish(d.tab, d.browser, token);
    mount(token);
  }

  /** A token read from the browser: this tab uses it, and never writes it back. */
  function adopted(token: string): void {
    adopt(d.tab, token);
    mount(token);
  }

  /** A token pasted into the connect screen: a new session, as it always was. */
  function pasted(token: string): void {
    forgetSession(d.tab, repo);
    published(token);
  }

  /** Connect's pairing approved: with the same token this tab resumes its session and drafts. */
  function paired(token: string): void {
    published(token);
  }

  /**
   * The server refused this mount's token. Nothing is removed from the browser: the next Connect
   * replaces it, and removing nothing races no other tab. Another token there, which another
   * tab kept since, is tried; otherwise this tab shows Connect, and is followed as not connected.
   * The tab's marker and drafts stay, for when the same token works again.
   */
  function refused(token: string | null): void {
    const other = browserToken(d.browser);
    if (other && other !== token) return adopted(other);
    mount(null, "refused");
  }

  /**
   * Disconnect this browser: this tab's session closes, and the token, sessions and drafts go. A
   * person's token (team mode) is revoked on the server first, with the one the browser keeps if
   * another tab has connected since, so no token this browser held still works; the server closes
   * their sessions.
   */
  function disconnectHere(client: DocsworthClient | null, token: string | null, live: () => boolean): void | Promise<void> {
    if (token !== null && isPersonalToken(token)) return revokeHere(token, live);
    void client?.close();
    disconnect(d.tab, d.browser);
    forgetPersonal(d.browser);
    forgetTab(d.tab);
    mount(null);
  }

  async function revokeHere(token: string, live: () => boolean): Promise<void> {
    await exclusive(async () => {
      // This tab's, the browser's, and every one an invite replaced here: none this browser held stays working.
      const tokens = [...new Set([token, browserToken(d.browser), ...displaced(d.browser)])].filter((t): t is string => t !== null && isPersonalToken(t));
      const answers = await Promise.all(tokens.map((t) => revoke(t).catch(() => false)));
      // One the server couldn't be told about is listed, for Try again or the next Disconnect. Before
      // the token goes, or another tab would find it gone and nothing left to revoke.
      const revoked = tokens.filter((_, i) => answers[i]);
      for (const t of tokens) if (!revoked.includes(t)) displace(d.browser, t);
      undisplace(d.browser, revoked);
      forgetRevoked(d.browser, tokens);
    });
    // After the revoke, in one step with the screen's change: a page opened meanwhile goes too.
    forgetPersonal(d.browser);
    // A tab whose screen was replaced meanwhile (another tab disconnected, say) keeps it, and its
    // session: only why it isn't connected may have changed.
    if (!live()) return refresh();
    unmark(d.tab);
    forgetTab(d.tab);
    mount(null);
  }

  /** Try again, on a connect screen: revokes the tokens the server hasn't been told to. True once none is left. */
  async function revokeLeft(): Promise<boolean> {
    await exclusive(async () => {
      const left = displaced(d.browser);
      const answers = await Promise.all(left.map((t) => revoke(t).catch(() => false)));
      undisplace(d.browser, left.filter((_, i) => answers[i]));
    });
    refresh();
    return !toRevoke();
  }

  /** What the browser keeps changed, but not its token: a connect screen says why it shows again. */
  function refresh(): void {
    if (current === null && !claiming && !forExtension) redraw();
  }

  /**
   * Another tab changed the browser's token. What the browser holds now decides, never the
   * event's values, which may be late: a tab not connected adopts a token there; a tab connected
   * goes to the connect screen when there's none (another tab's Disconnect), keeping its
   * session, marker and drafts. A different token leaves a connected tab alone: its sessions
   * are its token's, and its next reload starts with the new one.
   */
  function follow(): void {
    if (claiming || forExtension) return;
    if (inviteMount === mounts) return refresh();
    const stored = browserToken(d.browser);
    if (current === null) {
      if (stored) adopted(stored);
      else refresh();
    } else if (stored === null) mount(null);
  }

  async function start(): Promise<void> {
    // The extension's Connect opened this tab to ask for the browser's connection: hand it the
    // token this browser keeps, or null, once. The tab mounts no client, so it opens no session.
    if (takeExtensionAsk(d.location, d.history)) {
      forExtension = true;
      d.toExtension?.(browserToken(d.browser));
      d.show(<ConnectingExtension />);
      return;
    }
    // An invite (team mode): its code leaves the address bar and the tab's history before
    // anything else, and is claimed only when the person clicks Connect.
    const invite = takeInvite(d.location, d.history);
    if (invite) return showInvite(invite);
    // The link serve opened: its single-use code leaves the address bar first, then is traded
    // for the token. If that fails, a token the browser already keeps still works; only without
    // one is the link reported as expired.
    const code = takeCode(d.location, d.history);
    if (code) {
      claiming = true;
      d.say?.("connecting");
      d.show(<Connecting />);
      let token: string | null;
      try {
        token = await claim(code).catch(() => null);
      } finally {
        claiming = false;
      }
      if (token) return published(token);
      const kept = browserToken(d.browser);
      return kept ? adopted(kept) : mount(null, "expired");
    }
    const linked = takeToken(d.location, d.history);
    if (linked) return published(linked);
    const kept = browserToken(d.browser);
    return kept ? adopted(kept) : mount(null);
  }

  return { start, boot: mount, pasted, paired, follow, refresh };
}

/** What a claim from a screen already replaced answers: nothing was claimed. */
const STALE: Claimed = { ok: false, why: "failed" };

/** Follows the browser's token, and why there's none, as other tabs change them (`storage` fires in every other tab). */
export function followBrowser(target: Pick<Window, "addEventListener">, tab: { follow: () => void; refresh: () => void }): void {
  target.addEventListener("storage", (e) => {
    if (e.key === TOKEN_KEY || e.key === null) tab.follow(); // null: the storage was cleared
    else if (REASON_KEYS.includes(e.key)) tab.refresh();
  });
}

/** Storage held in memory, for a browser that blocks a storage: it works until it's reloaded. */
export function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

/**
 * The storage `get` gives (session or local storage), or memory where the browser blocks it:
 * with site data blocked, even reading `sessionStorage` or `localStorage` throws.
 */
export function storageOr(get: () => Storage): Storage {
  try {
    const s = get();
    s.getItem(TOKEN_KEY);
    return s;
  } catch {
    return memoryStorage();
  }
}
