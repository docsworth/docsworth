import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type CommentThread, DocsworthClient, type PageComments } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { copyAcme } from "../../../test/helpers.js";
import { App } from "../src/app.js";

// The web app on a page of a real `docsworth serve`, for the tests of its comments: what's there to press
// and type in, and a client whose answers a test can give.

export let origin = "";
export let TOKEN = "";
export let root = "";
export const PAGE = "rb-deploy-prod";
export const file = () => join(root, `.knowledge/comments/${PAGE}.json`);
export const stored = () => (existsSync(file()) ? (JSON.parse(readFileSync(file(), "utf8")) as { comments: { text: string; reply_to?: string }[] }).comments : []);

/** Puts the browser at `path` of the server: it may ask only its own origin. */
const at = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);

/** The server, before all of a file's tests, and nothing of one left for the next. */
export function servingAcme() {
  beforeAll(async () => {
    const acme = copyAcme();
    root = acme.root;
    const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "serve", acme.root, "--port", "0"], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? "", DOCSWORTH_NO_GH_CLI: "1" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const url = await new Promise<URL>((done, fail) => {
      let err = "";
      child.stderr!.on("data", (d: Buffer) => {
        err += d;
        const m = / at (http:\/\/127\.0\.0\.1:\d+\/#t=[A-Za-z0-9_-]{43})\n/.exec(err);
        if (m) done(new URL(m[1]!));
      });
      child.on("exit", (code) => fail(new Error(`serve exited ${code}: ${err}`)));
    });
    origin = url.origin;
    TOKEN = url.hash.slice(3);
    at("/");
    return async () => {
      await new Promise<void>((r) => {
        child.once("exit", () => r());
        child.kill("SIGTERM");
      });
      acme.cleanup();
    };
  }, 60_000);
  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    rmSync(file(), { force: true });
  });
}
export let container: HTMLElement;

export const waitFor = (check: () => unknown) => vi.waitFor(check, { timeout: 8000 });
export type Over = Record<string, (args: Record<string, unknown>) => unknown>;
export function clientWith(over: Over = {}) {
  const client = new DocsworthClient({ url: origin, token: TOKEN });
  const real = client.call.bind(client);
  const calls: [string, Record<string, unknown>][] = [];
  client.call = (async (name: string, args: Record<string, unknown> = {}) => {
    calls.push([name, args]);
    return (name in over ? over[name]!(args) : undefined) ?? real(name, args);
  }) as typeof client.call;
  return { client, calls, of: (name: string) => calls.filter(([n]) => n === name).map(([, a]) => a) };
}
export async function open(client = clientWith().client, path = `/p/${PAGE}`, text = "Comments", props: Omit<Parameters<typeof App>[0], "client"> = {}) {
  at(path);
  container = document.createElement("div");
  document.body.appendChild(container);
  render(<App client={client} {...props} />, container);
  await waitFor(() => expect(container.textContent).toContain(text));
  return container;
}
export const section = () => container.querySelector<HTMLElement>("#dw-comments")!;
export const threads = () => [...section().querySelectorAll<HTMLElement>(".dw-thread")];
export const button = (name: string, within: ParentNode = section()) => [...within.querySelectorAll("button")].find((b) => b.textContent === name);
export const box = (within: ParentNode = section()) => within.querySelector("textarea")!;
export const type = (el: HTMLTextAreaElement, text: string) => {
  el.value = text;
  el.dispatchEvent(new Event("input", { bubbles: true }));
};
export async function send(text: string, name = "Comment", within: () => ParentNode = section) {
  await waitFor(() => expect(box(within())).toBeTruthy());
  type(box(within()), text);
  await waitFor(() => expect(button(name, within())!.disabled).toBe(false));
  button(name, within())!.click();
}
/** The first button named `name` in the section, or in part of it, once it's there: a thread can be drawn before the app knows what the person may do. */
export const waitForButton = (name: string, within: () => ParentNode | undefined = section) => waitFor(() => button(name, within() ?? section()) ?? expect.fail(`no ${name}`)) as Promise<HTMLButtonElement>;
export const byline = () => container.querySelector(".dw-byline")!;

/** A thread as another person's server might answer it. */
export const thread = (n: number, over: Partial<CommentThread> = {}): CommentThread => ({ id: `${n}`.padStart(16, "0"), by: "sam", at: `2026-11-01T12:00:0${n}.000Z`, text: `words ${n}`, mine: false, mark: `${n}`.padStart(16, "a"), can_edit: false, can_delete: false, seen: "s", open: true, replies: [], ...over });
export const answer = (over: Partial<PageComments> = {}): PageComments => ({ id: PAGE, path: "knowledge/runbooks/deploy-production.md", threads: [], others: 0, links: {}, checking: false, fetched_at: "2026-11-01T12:00:00.000Z", failed: false, ...over });

/** The page's own text, as the page view draws it. */
export const prose = () => container.querySelector<HTMLElement>(".dw-reading .dw-prose")!;
export const selectedNow = () => document.getSelection();
/** Selects the page's text from the first `from` to the end of the first `to` after it, as a drag does. */
export function select(from: string, to = from) {
  const walk = document.createTreeWalker(prose(), NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let begun = false;
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    if (!begun && n.data.includes(from)) {
      range.setStart(n, n.data.indexOf(from));
      begun = true;
    }
    const at = begun ? n.data.indexOf(to, n === range.startContainer ? range.startOffset : 0) : -1;
    if (at < 0) continue;
    range.setEnd(n, at + to.length);
    selectedNow()!.removeAllRanges();
    selectedNow()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    return;
  }
  throw new Error(`the page has no "${from}" … "${to}"`);
}
/** The shortcut for comments on words, as this machine's browser has it (⌘⌥M on a Mac, else Ctrl+Alt+M), or that with `over`; whether the app took it. */
export function shortcut(over: Record<string, unknown> = {}): boolean {
  const e = new KeyboardEvent("keydown", { key: "m", code: "KeyM", [/Mac|iPhone|iPad/.test(navigator.platform) ? "metaKey" : "ctrlKey"]: true, altKey: true, bubbles: true, cancelable: true });
  // happy-dom says every modifier is on once Alt is.
  for (const [k, value] of Object.entries({ getModifierState: () => false, ...over })) Object.defineProperty(e, k, { value });
  document.dispatchEvent(e);
  return e.defaultPrevented;
}
/** As going to another page does. */
export function leave() {
  render(null, container);
  container.remove();
}

/** The CSS Custom Highlight API, which happy-dom hasn't. */
export function withHighlights() {
  const had = globalThis.CSS;
  beforeEach(() => {
    vi.stubGlobal("Highlight", class extends Set<Range> {
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    });
    vi.stubGlobal("CSS", Object.assign(Object.create(had ?? null), { highlights: new Map<string, Set<Range>>() }));
  });
  afterEach(() => vi.unstubAllGlobals());
}
/** The text marked `name` in the page now. */
export const marked = (name: string) => [...((CSS.highlights as unknown as Map<string, Set<Range>>).get(name) ?? [])].map((r) => r.toString());

/** `ui_page`'s answer with its text as `change` makes it, for as long as `on()` says. */
export const pageAs = (change: (content: string) => string, on = () => true) => async (args: Record<string, unknown>) => {
  const page = await clientWith().client.call<Record<string, unknown> & { content: string }>("ui_page", args);
  return on() ? { ...page, content: change(page.content) } : page;
};

/** The page asked for again where it is, as a verify does. */
export async function askAgain() {
  const press = async (name: string) => {
    const find = () => [...container.querySelectorAll("button")].find((b) => b.textContent === name && !b.disabled);
    await waitFor(() => expect(find()).toBeTruthy());
    find()!.click();
  };
  await press("Verify (still true)");
  await press("Verify it");
}
