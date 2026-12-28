import { hasDrafts } from "@docsworth/ui/drafts";
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useState } from "preact/hooks";
import { forgetsUnused, onHomeScreen, runningIn } from "./auth.js";
import { asksToLeave } from "./router.js";

// The app on a phone's home screen: how someone gets it there still holding their invite, what it says
// where its storage is apart from the browser's, and the reload button it doesn't have.

/** What a connection is kept in: on an iPhone's home screen, not a browser. */
export const thisOne = () => (onHomeScreen(runningIn()) ? "this app" : "this browser");

/**
 * "this browser stays connected, …": how long for. A team server ends a connection left unused (90 days,
 * unless its admin chose otherwise), and some browsers forget one themselves, sooner.
 */
export function staysConnected(team: boolean, disconnect = "you disconnect it in Settings"): string {
  const at = runningIn();
  const soon = forgetsUnused(at);
  const everywhere = onHomeScreen(at) ? "" : ", in every tab and after a restart,";
  const unused = team || soon ? ` or it goes unused too long${soon ? ", which in this browser is about a week" : ""}` : "";
  const longer = at.system === "ios" && !at.installed ? " On the home screen, Docsworth stays connected for longer." : "";
  return `${thisOne()} stays connected${everywhere} until ${disconnect}${unused}.${longer}`;
}

const ADD = "in the browser's Share menu, choose Add to Home Screen (it may be under View More)";

/** A link to pass on, read-only: focused, it's all selected, to be copied by hand. */
export function LinkField({ link, label }: { link: string; label: string }) {
  return <input type="text" readOnly value={link} aria-label={label} autocomplete="off" spellcheck={false} data-1p-ignore="" data-lpignore="true" onFocus={(e) => e.currentTarget.select()} />;
}

/** Copies `link`, then says whether the browser let it (`onCopied`). */
export function CopyLink({ link, children, onCopied, secondary }: { link: string; children: ComponentChildren; onCopied: (copied: boolean) => void; secondary?: boolean }) {
  const copy = () => {
    const asked = navigator.clipboard?.writeText(link) ?? Promise.reject(new Error("no clipboard"));
    void asked.then(
      () => onCopied(true),
      () => onCopied(false),
    );
  };
  return (
    <button type="button" class={secondary ? "secondary" : undefined} onClick={copy}>
      {children}
    </button>
  );
}

/**
 * An invite opened in an iPhone's browser, on its way to the home screen. That app's storage is its own, so an
 * invite used in the browser connects only the browser: this copies it, unused, to be pasted there.
 */
export function ToHomeScreen({ origin, code }: { origin: string; code: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  const link = `${origin}/#i=${code}`;
  return (
    <>
      <h2>On the home screen</h2>
      <p>Docsworth opens there as an app of its own, and stays connected for longer than it does in a browser.</p>
      <CopyLink link={link} onCopied={setCopied}>
        Copy the invite
      </CopyLink>
      {copied !== null && (
        <div class="dw-note" role="status">
          {copied ? (
            <p>Copied. Copying it doesn't use it. Now:</p>
          ) : (
            <>
              <p>The browser didn't let the invite be copied. Copy it from here:</p>
              <LinkField link={link} label="The invite" />
              <p>Then:</p>
            </>
          )}
          <ol>
            <li>Add this page to the home screen: {ADD}.</li>
            <li>Open Docsworth from the home screen.</li>
            <li>Paste the invite there, and press Connect.</li>
          </ol>
          <p class="dw-muted">
            No Add to Home Screen in that menu? Open <code>{origin}</code> in Safari, and add it from there.
          </p>
        </div>
      )}
    </>
  );
}

/** Where to use an invite, on a team server's connect screen: one way in the home screen's app, two in an iPhone's browser. */
export function WhereToPaste() {
  const at = runningIn();
  if (onHomeScreen(at))
    return (
      <>
        <p>This server connects people by invite. Copy the invite link its admin sent you, without opening it, and paste it here.</p>
        <p class="dw-muted">Connected in the browser already? Its Settings can make you a link to paste here.</p>
      </>
    );
  if (at.system === "ios")
    return (
      <>
        <p>
          This server connects people by invite. To stay connected, use Docsworth from the home screen: {ADD}, open Docsworth from there, and paste the invite link its admin sent you.
        </p>
        <p>To use this browser instead, paste it here.</p>
      </>
    );
  return <p>This server connects people by invite. Open the invite link its admin sent you in this browser, or paste it here.</p>;
}

/** A phone or a tablet's installed app: no bar of a browser's, so no reload but ours. */
const needsReload = () => {
  const at = runningIn();
  return at.installed && at.system !== "computer";
};

/** Says the reload under way was asked about here, so the browser needn't ask again. */
let reloading = false;
export const isReloading = () => reloading;

const UNSENT = "You have a change you haven't sent. It's usually back after a reload, but not if the server has restarted since you began. To be safe, copy it first. Reload now?";

/** When a question counts as unanswered, and how long to wait before each next one: about a minute in all. */
const ASKING = { giveUp: 5000, again: [1000, 2000, 4000, 8000, 16_000] };

const wait = (ms: number) => new Promise<undefined>((r) => setTimeout(r, ms));

/**
 * Coming back to the app, on a phone after hours, may find its session gone (the server restarted, or a
 * day has passed). The page still shows, but nothing written on it can be sent. So the app asks as it's
 * come back to, and reloads there and then, before anything is written; never over what already is.
 * A phone often wakes before its network does, so where the server can't be asked, it asks again.
 */
export function useFreshSession(client: { sessionLives(): Promise<boolean | undefined> }, reload = () => location.reload(), { giveUp, again }: typeof ASKING = ASKING): void {
  // A layout effect, so that it stops as the app goes, not a frame later.
  useLayoutEffect(() => {
    let done = false;
    let returns = 0;
    const typedIn = new Set<HTMLInputElement | HTMLTextAreaElement>();
    const onInput = ({ target: at }: Event) => {
      if (at instanceof HTMLTextAreaElement || (at instanceof HTMLInputElement && !at.matches("[type=checkbox], [type=radio]"))) typedIn.add(at);
      for (const field of typedIn) if (!field.isConnected) typedIn.delete(field);
    };
    /** What a reload would lose: a draft, a screen that would ask, or words in any field typed in. */
    const unsent = () => hasDrafts() || asksToLeave() || [...typedIn].some((field) => field.isConnected && field.value.trim());
    /** One sent as the network went may never be answered: that's no answer too. */
    const ask = () => Promise.race([client.sessionLives(), wait(giveUp)]);
    // Each return asks, even while an earlier one still waits.
    const back = async () => {
      if (document.visibilityState !== "visible") return;
      const mine = ++returns;
      let lives = await ask();
      for (const ms of again) {
        if (lives !== undefined) break;
        await wait(ms);
        if (done || mine !== returns || document.visibilityState !== "visible") return; // the next return asks for itself
        lives = await ask();
      }
      if (lives !== false || done || unsent()) return;
      done = true; // once
      // The page may show for seconds yet, and would lose what's typed on it, or in a dialog, which the page's own doesn't reach.
      for (const el of [document.body, ...document.querySelectorAll<HTMLElement>("dialog[open]")]) el.inert = true;
      reload();
    };
    const onChange = () => void back();
    document.addEventListener("input", onInput, true);
    document.addEventListener("visibilitychange", onChange);
    return () => {
      done = true;
      document.removeEventListener("input", onInput, true);
      document.removeEventListener("visibilitychange", onChange);
    };
  }, [client]);
}

/** Reload, where the app has no other: it asks first while there's an unsent change. */
export function ReloadButton({ reload = () => location.reload() }: { reload?: () => void }) {
  if (!needsReload()) return null;
  const go = () => {
    if ((hasDrafts() || asksToLeave()) && !confirm(UNSENT)) return;
    reloading = true;
    reload();
  };
  return (
    <button type="button" class="secondary dw-reload" onClick={go}>
      Reload
    </button>
  );
}

/** Settings' own part for it. */
export function ReloadApp() {
  if (!needsReload()) return null;
  return (
    <>
      <h2>Reload</h2>
      <p>This app keeps running the version it started with. Reload it after the server is updated, or if something looks out of date.</p>
      <ReloadButton />
    </>
  );
}

/** A part of the app that didn't load: the server was updated since this tab opened, or can't be reached. */
export function CouldntLoad({ what }: { what: string }) {
  return (
    <div class="dw-note dw-error" role="alert">
      {what} couldn't load. Reload the page.
      <ReloadButton />
    </div>
  );
}
