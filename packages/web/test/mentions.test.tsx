import { DocsworthClient, DocsworthError, type ForYou, type ForYouItem, type PageComments, personalKey } from "@docsworth/ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answer, box, button, clientWith, container, leave, open, type Over, PAGE, section, send, servingAcme, thread, threads, TOKEN, type, waitFor, waitForButton } from "./comment-app.js";

// Naming someone in a comment, and the list of what's for the person (R16), in the web app on a page of a
// real `docsworth serve`. A folder has one person, so what other people wrote, and what's for this one, is
// given in its place, as a server on GitHub answers.

servingAcme();
afterEach(() => vi.unstubAllGlobals());

const HINT = "They'll see this if they can see the page.";
let caps: Record<string, unknown>;
beforeEach(async () => {
  caps ??= await clientWith().client.call<Record<string, unknown>>("ui_capabilities");
});
/** The app for @alice on GitHub, its page's comments and what's for her as given. */
const onGitHub = (over: Over = {}) => clientWith({ ui_capabilities: () => ({ ...caps, mode: "github", login: "alice", repo: "acme/knowledge" }), ui_comments: () => answer(), ui_for_you: () => ({ pages: [], others: [] }), ...over });
/** A browser that keeps what it has shown. */
const keeping = () => ({ personal: { storage: localStorage, token: TOKEN, connected: () => true } });
const seen = (): string[] => (JSON.parse(localStorage.getItem(personalKey(TOKEN, "")) ?? "{}") as { seen?: string[] }).seen ?? [];
const TALK = [thread(1, { by: "bob", replies: [thread(3, { by: "Sam-Lee" })] }), thread(2, { by: "sara", at: "2026-11-01T12:00:09.000Z" }), thread(4, { by: "alice", mine: true }), thread(5, { by: "Pat Smith" })];

describe("who a box suggests after an `@`", () => {
  const list = () => section().querySelector<HTMLElement>(".dw-mention-list");
  const names = () => [...(list()?.children ?? [])].map((li) => `${li.getAttribute("aria-selected") === "true" ? ">" : ""}${li.textContent}`);
  /** Types `text` with the caret `back` from its end. */
  const write = (text: string, back = 0) => {
    box().focus();
    box().value = text;
    box().setSelectionRange(text.length - back, text.length - back);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  };
  const caret = (at: number) => {
    box().setSelectionRange(at, at);
    document.dispatchEvent(new Event("selectionchange"));
  };
  /** Presses `key` in the box; whether it was taken. */
  const press = (key: string, over: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...over });
    box().dispatchEvent(e);
    return e.defaultPrevented;
  };
  /** As a browser types: over what's selected, the caret after it (happy-dom has no such command). What it was told. */
  const asABrowserTypes = () => {
    const told: string[] = [];
    document.execCommand = (command: string, _ui?: boolean, added = "") => {
      const el = document.activeElement as HTMLTextAreaElement;
      const end = el.selectionStart + added.length;
      told.push(`${command} ${added}`);
      el.value = el.value.slice(0, el.selectionStart) + added + el.value.slice(el.selectionEnd);
      el.setSelectionRange(end, end);
      return el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    return told;
  };
  afterEach(() => void Reflect.deleteProperty(document, "execCommand"));
  const opened = async (over: Over = {}, c = onGitHub({ ui_comments: () => answer({ threads: TALK }), ...over })) => {
    await open(c.client);
    await waitFor(() => expect(threads().length).toBeGreaterThan(0));
    await waitForButton("Comment");
    return c;
  };

  it("is whoever's comments the page is showing, the last to write first, asking no one", async () => {
    const c = await opened({ ui_comments: () => answer({ threads: TALK, others: 1 }) });
    const before = c.calls.length;
    write("cc @");
    // Not the person themself, nor a name that isn't a login, nor who's behind the click.
    await waitFor(() => expect(names()).toEqual([">sara", "Sam-Lee", "bob"]));
    write("cc @S");
    await waitFor(() => expect(names()).toEqual([">sara", "Sam-Lee"]));
    write("cc @zz");
    await waitFor(() => expect(names()).toEqual([]));
    for (const no of ["sam@", "a/@", "x@s", "@acme/s"]) {
      write(no);
      await new Promise((r) => setTimeout(r, 20));
      expect(names(), no).toEqual([]);
    }
    expect(c.calls.length).toBe(before);
  });

  it("is picked from by the keyboard, typed in with a space, and kept with what's typed", async () => {
    const c = await opened();
    const typed = asABrowserTypes();
    write("cc @s?", 1);
    await waitFor(() => expect(names()).toEqual([">sara", "Sam-Lee"]));
    expect(box().getAttribute("aria-activedescendant")).toBe(list()!.children[0]!.id);
    expect([press("ArrowDown"), press("a")]).toEqual([true, false]);
    await waitFor(() => expect(names()).toEqual(["sara", ">Sam-Lee"]));
    press("ArrowDown");
    await waitFor(() => expect(names()).toEqual([">sara", "Sam-Lee"])); // round again
    press("ArrowUp");
    await waitFor(() => expect(names()).toEqual(["sara", ">Sam-Lee"]));
    expect(press("Enter")).toBe(true);
    await waitFor(() => expect(box().value).toBe("cc @Sam-Lee?"));
    expect([box().selectionStart, typed]).toEqual(["cc @Sam-Lee".length, ["insertText @Sam-Lee"]]);
    Reflect.deleteProperty(document, "execCommand"); // and without it, below
    await waitFor(() => expect(list()).toBeNull());
    // Kept, as anything typed: there again on coming back, with no list until there's typing.
    leave();
    await opened({}, c);
    expect(box().value).toBe("cc @Sam-Lee?");
    write("@bo x", 2);
    await waitFor(() => expect(names()).toEqual([">bob"]));
    expect(press("Tab")).toBe(true);
    await waitFor(() => expect(box().value).toBe("@bob x"));
    write("so @sara, ok", 6); // in the middle of one: the rest of it is its own
    await waitFor(() => expect(names()).toEqual([">sara", "Sam-Lee"]));
    expect(press("Enter")).toBe(true);
    await waitFor(() => expect(box().value).toBe("so @sara, ok"));
    write("@bob x");
    leave();
    await opened({}, c);
    expect([box().value, list()]).toEqual(["@bob x", null]);
  });

  it("leaves what stood after the caret alone, whatever it is: a word there isn't the name's", async () => {
    await opened();
    asABrowserTypes();
    for (const [after, then] of [["check", " check"], ["x, ok", " x, ok"], ["-- ok", " -- ok"], ["été", " été"], ["OB.", "."], ["", " "], ["\nnext", "\nnext"], ["/x", " /x"], ["@sam", " @sam"], [".dev", " .dev"], [". So", ". So"]] as const) {
      write(`please @b${after}`, after.length);
      await waitFor(() => expect(names(), after).toEqual([">bob"]));
      expect(press("Enter")).toBe(true);
      await waitFor(() => expect(box().value).toBe(`please @bob${then}`));
      write(""); // the next one's another `@`
    }
    // Nor one that only begins it.
    write("ask @s question", "s question".length);
    await waitFor(() => expect(names()).toEqual([">sara", "Sam-Lee", "bob"]));
    press("Enter");
    await waitFor(() => expect(box().value).toBe("ask @sara s question"));
  });

  it("puts one typed whole first, however many begin with it, so Enter names no one else", async () => {
    const many = Array.from({ length: 8 }, (_, i) => thread(10 + i, { by: `sam-${i}`, at: `2026-11-01T13:00:0${i}.000Z` }));
    await opened({ ui_comments: () => answer({ threads: [thread(1, { by: "Sam" }), ...many] }) });
    write("cc @sam");
    await waitFor(() => expect(names()).toEqual([">Sam", "sam-7", "sam-6", "sam-5", "sam-4", "sam-3"]));
    expect(press("Enter")).toBe(true);
    await waitFor(() => expect(box().value).toBe("cc @Sam "));
  });

  it("forgets who the arrows chose once it closes: the next `@` is another's", async () => {
    await opened({ ui_comments: () => answer({ threads: [thread(1, { by: "sam" }), thread(2, { by: "Sam-Lee" })] }) });
    asABrowserTypes();
    write("@s");
    await waitFor(() => expect(names()).toHaveLength(2));
    press("ArrowDown");
    await waitFor(() => expect(names()[1]).toMatch(/^>/));
    write("@s x");
    await waitFor(() => expect(list()).toBeNull());
    write("@s x @s");
    await waitFor(() => expect(names()[0]).toMatch(/^>/));
  });

  it("closes on a pick that begins another's name", async () => {
    asABrowserTypes();
    await opened({ ui_comments: () => answer({ threads: [thread(1, { by: "sam" }), thread(2, { by: "Sam-Lee", at: "2026-11-01T11:00:00.000Z" })] }) });
    write("cc @sa?", 1);
    await waitFor(() => expect(names()).toEqual([">sam", "Sam-Lee"]));
    press("Enter");
    await waitFor(() => expect([box().value, box().selectionStart]).toEqual(["cc @sam?", 7]));
    await new Promise((r) => setTimeout(r, 30));
    expect(list()).toBeNull();
    write("cc @sam? and @s");
    await waitFor(() => expect(names()).toHaveLength(2)); // for that one alone
  });

  it("closes where the caret isn't after it, and once the name is whole", async () => {
    await opened();
    write("@sa then more", 10);
    await waitFor(() => expect(names()).toEqual([">sara", "Sam-Lee"]));
    caret(9);
    await waitFor(() => expect(list()).toBeNull());
    expect(press("Enter")).toBe(false);
    caret(2);
    await waitFor(() => expect(names()).toHaveLength(2));
    write("@SARA");
    await waitFor(() => expect(list()).toBeNull());
    expect(press("Enter")).toBe(false); // a new line
  });

  it("closes on Escape, for that `@` alone, and when the box is left; a click picks before it's left", async () => {
    await opened();
    write("@s");
    await waitFor(() => expect(list()).toBeTruthy());
    expect(press("Escape")).toBe(true);
    await waitFor(() => expect(list()).toBeNull());
    write("@sa");
    await new Promise((r) => setTimeout(r, 30));
    expect([list(), press("Escape")]).toEqual([null, false]);
    write("@sa and @b");
    await waitFor(() => expect(names()).toEqual([">bob"]));
    box().blur();
    await waitFor(() => expect(list()).toBeNull());
    write("@s");
    await waitFor(() => expect(names()).toHaveLength(2));
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    list()!.children[1]!.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true); // so the box keeps the focus
    await waitFor(() => expect(box().value).toBe("@Sam-Lee "));
    expect(document.activeElement).toBe(box());
  });

  it("keeps the choice on the same person as comments come and go", async () => {
    let now = TALK;
    const c = await opened({ ui_comments: () => answer({ threads: now }), ui_comment: () => ({ id: PAGE, action: "resolve", comment: "x", commit: "c" }) });
    write("@");
    await waitFor(() => expect(names()).toHaveLength(3));
    press("ArrowDown");
    await waitFor(() => expect(names()).toEqual(["sara", ">Sam-Lee", "bob"]));
    const answered = c.of("ui_comments").length;
    now = [thread(9, { by: "zoe", at: "2026-11-02T00:00:00.000Z" }), ...TALK];
    button("Resolve", threads()[0])!.click(); // the click a test gives moves no focus
    await waitFor(() => expect(c.of("ui_comments").length).toBeGreaterThan(answered));
    await waitFor(() => expect(names()).toEqual(["zoe", "sara", ">Sam-Lee", "bob"]));
    now = [TALK[1]!];
    button("Resolve", threads()[0])!.click();
    await waitFor(() => expect(names()).toEqual([">sara"]));
  });

  it("goes when it's sent, which Ctrl+Enter does with it open, and a refusal leaves the text and no list", async () => {
    let refuse!: (e: unknown) => void;
    const c = await opened({ ui_comment: () => new Promise((_, no) => (refuse = no)) });
    write("@s");
    await waitFor(() => expect(list()).toBeTruthy());
    expect(press("Enter", { ctrlKey: true })).toBe(true);
    await waitFor(() => expect(c.of("ui_comment")).toMatchObject([{ action: "add", text: "@s" }]));
    await waitFor(() => expect(box().readOnly).toBe(true));
    expect([list(), press("Enter"), box().value]).toEqual([null, false, "@s"]);
    refuse(new DocsworthError("unavailable", "GitHub said no"));
    await waitFor(() => expect(section().textContent).toContain("GitHub said no"));
    expect([box().value, list()]).toEqual(["@s", null]);
    // And once the session has ended: a pick still types.
    write("@sa");
    await waitFor(() => expect(names()).toHaveLength(2));
    press("Enter");
    await waitFor(() => expect(box().value).toBe("@sara "));
  });

  it("comes for the next comment's, wherever they closed it in the one just sent", async () => {
    const c = await opened({ ui_comment: () => ({ id: PAGE, action: "add", comment: "9".repeat(16), commit: "c" }) });
    write("@s");
    await waitFor(() => expect(list()).not.toBeNull());
    press("Escape");
    await waitFor(() => expect(list()).toBeNull());
    button("Comment")!.click();
    await waitFor(() => expect([c.of("ui_comment").length, box().value]).toEqual([1, ""]));
    await waitFor(() => expect(box().readOnly).toBe(false));
    write("@b");
    await waitFor(() => expect(names()).toEqual([">bob"]));
  });

  it("leaves an Enter that ends a composition alone, and one held with another key", async () => {
    await opened();
    write("@s");
    await waitFor(() => expect(list()).toBeTruthy());
    const ends = (what: object) => {
      const e = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      for (const [k, value] of Object.entries(what)) Object.defineProperty(e, k, { value });
      box().dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect([ends({ isComposing: true }), ends({ keyCode: 229 })]).toEqual([false, false]); // Safari's comes after it has ended
    expect([press("Enter", { shiftKey: true }), press("Tab", { shiftKey: true }), box().value]).toEqual([false, false, "@s"]);
  });

  it("suggests no one a full box has no room for", async () => {
    await opened();
    write(`${"x".repeat(3990)} @s`); // 3,993: "@sara " leaves it at 3,997, "@Sam-Lee " at 4,000
    await waitFor(() => expect(names()).toEqual([">sara", "Sam-Lee"]));
    write(`${"x".repeat(3991)} @s`);
    await waitFor(() => expect(names()).toEqual([">sara"]));
  });

  it("is in a reply's box and an edit's too, and never in a folder of one's own", async () => {
    await opened();
    (await waitForButton("Reply", () => threads()[0])).click();
    await waitFor(() => expect(box(threads()[0]!)).toBeTruthy());
    const reply = box(threads()[0]!);
    reply.value = "@b";
    reply.setSelectionRange(2, 2);
    reply.dispatchEvent(new Event("input", { bubbles: true }));
    await waitFor(() => expect(names()).toEqual([">bob"]));
    leave();
    sessionStorage.clear();
    await open(clientWith({ ui_comments: () => answer({ threads: TALK }) }).client); // local mode
    await waitForButton("Comment");
    write("@s cc @sara", 8);
    await new Promise((r) => setTimeout(r, 30));
    expect([list(), section().textContent!.includes(HINT)]).toEqual([null, false]);
  });
});

it("says the same whoever is named, and nothing where no one is", async () => {
  await open(onGitHub({ ui_comments: () => answer({ threads: TALK }) }).client);
  await waitForButton("Comment");
  const said = async (text: string) => {
    type(box(), text);
    await new Promise((r) => setTimeout(r, 30));
    return section().querySelector(".dw-comment-box")!.innerHTML.replaceAll(text, "");
  };
  const none = await said("nobody at all");
  expect(none).not.toContain(HINT);
  expect(await said("sam@example.com")).toBe(none);
  // Someone who commented, the person themself, and no one there is.
  const bob = await said("@bob is it right?");
  expect(bob).toContain(HINT);
  for (const text of ["@alice is it right?", "@no-such-person is it right?"]) expect(await said(text)).toBe(bob);
});

it("draws a mention apart in a comment, and nothing else of its text", async () => {
  await open(onGitHub({ ui_comments: () => answer({ threads: [thread(1, { text: "**@bob** and `@sam`, <b onclick=x>@sara</b> at sam@example.com" })] }) }).client);
  await waitFor(() => expect(threads()).toHaveLength(1));
  expect(threads()[0]!.querySelector(".dw-prose")!.innerHTML.trim()).toBe(
    '<p><strong><span class="dw-mention">@bob</span></strong> and <code>@sam</code>, <!-- raw HTML omitted --><span class="dw-mention">@sara</span><!-- raw HTML omitted --> at sam@example.com</p>',
  );
});

// ---- What's for the person ------------------------------------------------------------------------

const row = (id: string, title: string, ...items: ForYouItem[]): ForYou["pages"][number] => ({ id, title, path: `knowledge/${id}.md`, items }) as unknown as ForYou["pages"][number];
const item = (n: number, why: ForYouItem["why"], over: Partial<ForYouItem> = {}): ForYouItem => ({ id: `${n}`.padStart(16, "0"), mark: `${n}`.padStart(16, "a"), why, by: "bob", at: `2026-11-0${n}T12:00:00.000Z`, ...over });
const link = () => container.querySelector<HTMLAnchorElement>(".dw-for-you-link");
const list = () => container.querySelector<HTMLElement>(".dw-for-you");
const rows = () => [...(list()?.querySelectorAll("li") ?? [])].map((li) => li.textContent);
/** The app at `path`, in a browser that keeps what it has shown, with `mine` for the person. */
const showing = (mine: () => unknown, path = "/", over: Over = {}) => {
  const c = onGitHub({ ui_for_you: mine, ...over });
  return open(c.client, path, path === "/" ? "Knowledge overview" : "Comments", keeping()).then(() => c);
};
/** A browser that says what's on screen when a test does. */
const screens = () => {
  const watched = new Map<Element, (on: boolean) => void>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private readonly mine = new Set<Element>();
      constructor(private readonly tell: (es: unknown[]) => void) {}
      observe(el: Element) {
        this.mine.add(el);
        watched.set(el, (on) => this.tell([{ target: el, isIntersecting: on }]));
      }
      unobserve(el: Element) {
        this.mine.delete(el);
        watched.delete(el);
      }
      disconnect() {
        for (const el of this.mine) watched.delete(el);
      }
    },
  );
  const of = (n: number) => [...watched.keys()].find((el) => (el as HTMLElement).dataset.comment === `${n}`.padStart(16, "0"));
  return { watching: (n: number) => of(n) !== undefined, comes: (n: number, on = true) => watched.get(of(n)!)!(on) };
};

describe("For you", () => {
  it("is a count in the header, the rest behind the click in it, and a list that says who and why", async () => {
    const all = [row("rb-a", "Deploy", item(1, "team"), item(2, "replied"), item(3, "named", { by: "sam" }), item(4, "team")), row("rb-b", "Rollback", item(5, "replied", { resolved: true })), row("rb-c", "Canary", item(6, "named", { resolved: true }), item(5, "named"), item(4, "replied"))];
    const c = await showing(() => ({ pages: all, others: ["f".repeat(16), "e".repeat(16)] }));
    await waitFor(() => expect(link()?.textContent).toBe("For you 10"));
    expect(link()!.getAttribute("aria-label")).toBe("For you: 10 new comments");
    await waitFor(() => expect(rows()).toEqual(["Deploy · sam named you 2026-11-03 · and 3 more", "Rollback · bob replied in a thread you're in 2026-11-05 · since resolved", "Canary · bob named you 2026-11-05 · and 2 more"]));
    expect([...list()!.querySelectorAll("li a")].map((a) => a.getAttribute("href"))).toEqual(["/p/rb-a#comment-0000000000000003", "/p/rb-b#comment-0000000000000005", "/p/rb-c#comment-0000000000000005"]);
    expect(list()!.textContent).toContain("2 more comments are for you. Only some teams can see them, or pages they name.");
    expect(c.of("ui_for_you")).toEqual([{}]); // never the rest by itself
  });

  it("is nothing at all when nothing's new", async () => {
    const c = await showing(() => ({ pages: [], others: [] }));
    await waitFor(() => expect(c.of("ui_for_you")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect([link(), list(), localStorage.length]).toEqual([null, null, 0]); // and nothing to keep
  });

  it("asks for a team's by the click alone, for this visit to the overview", async () => {
    const rest = "f".repeat(16);
    const team = row("rb-keys", "Keys", item(4, "named", { mark: rest }));
    const c = onGitHub();
    const real = c.client.call.bind(c.client);
    c.client.call = (async (name: string, args?: Record<string, unknown>) => {
      if (name !== "ui_for_you") return real(name, args);
      await real(name, args);
      return args?.all ? { pages: [team], others: [] } : { pages: [], others: [rest] };
    }) as typeof c.client.call;
    await open(c.client, "/", "Knowledge overview", keeping());
    await waitFor(() => expect(list()?.textContent).toContain("Another comment is for you"));
    expect(rows()).toEqual([]);
    button("Show it", list()!)!.click();
    await waitFor(() => expect(rows()).toEqual(["Keys · bob named you 2026-11-04"]));
    expect(list()!.textContent).not.toContain("Another comment");
    expect(c.of("ui_for_you")).toEqual([{}, { all: true }]);
    expect(link()!.textContent).toBe("For you 1"); // still new
  });

  it("the header's link goes to the list, from another page and on the overview", async () => {
    await showing(() => ({ pages: [row("rb-a", "Deploy", item(1, "named"))], others: [] }), `/p/${PAGE}`);
    await waitFor(() => expect(link()).toBeTruthy());
    link()!.click();
    await waitFor(() => expect(document.activeElement?.id).toBe("for-you"));
    expect(location.hash).toBe("#for-you");
    (document.activeElement as HTMLElement).blur();
    link()!.click();
    await waitFor(() => expect(document.activeElement?.id).toBe("for-you"));
    // Shown in another tab meanwhile: what they went to stays, saying so.
    const key = personalKey(TOKEN, "");
    localStorage.setItem(key, JSON.stringify({ v: 1, seen: [item(1, "named").mark] }));
    dispatchEvent(new StorageEvent("storage", { key }));
    await waitFor(() => expect(list()!.textContent).toBe("For youNothing new for you."));
    expect(document.activeElement?.id).toBe("for-you");
  });

  it("never takes the focus from someone writing as it comes, though they came by its link", async () => {
    let come = () => {};
    const real = clientWith().client;
    const c = onGitHub({ ui_for_you: () => new Promise((r) => (come = () => r({ pages: [row("rb-a", "Deploy", item(1, "named"))], others: [] }))), ui_overview: async (args) => ({ ...(await real.call<Record<string, unknown>>("ui_overview", args)), open_comments_others: args.comments_all ? 0 : 1 }) });
    await open(c.client, "/#for-you", "Knowledge overview", keeping());
    expect(list()!.textContent).toBe("For youLoading…");
    await waitFor(() => expect(c.of("ui_for_you")).toHaveLength(1));
    const elsewhere = document.body.appendChild(document.createElement("input"));
    try {
      elsewhere.focus();
      come();
      await waitFor(() => expect(rows()).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 50));
      expect(document.activeElement).toBe(elsewhere);
      elsewhere.blur();
      // Nor later, as the overview is drawn again.
      [...container.querySelectorAll("button")].find((b) => /^Show (it|them)$/.test(b.textContent!))!.click();
      await waitFor(() => expect(c.of("ui_overview").length).toBeGreaterThan(1));
      await waitFor(() => expect(rows()).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 50));
      expect(document.activeElement?.id).toBe("");
    } finally {
      elsewhere.remove();
    }
  });

  it("asks for a team's again at each click, after one that failed", async () => {
    let up = false;
    const c = onGitHub();
    const real = c.client.call.bind(c.client);
    c.client.call = (async (name: string, args?: Record<string, unknown>) => {
      const answered = await real(name, args);
      if (name !== "ui_for_you") return answered;
      if (args?.all && !up) throw new DocsworthError("error", "fetch failed");
      return args?.all ? { pages: [row("rb-keys", "Keys", item(4, "named"))], others: [] } : { pages: [], others: ["f".repeat(16)] };
    }) as typeof c.client.call;
    await open(c.client, "/", "Knowledge overview", keeping());
    (await waitForButton("Show it", () => list() ?? undefined)).click();
    await waitFor(() => expect(list()!.textContent).toContain("Couldn't check: fetch failed"));
    up = true;
    button("Show it", list()!)!.click();
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(list()!.textContent).not.toContain("Couldn't check");
  });

  it("counts what's behind the click only till it has been shown, and nothing where a browser keeps nothing", async () => {
    const answers = { pages: [row("rb-a", "Deploy", item(1, "named"))], others: ["f".repeat(16), "e".repeat(16)] };
    localStorage.setItem(personalKey(TOKEN, ""), JSON.stringify({ v: 1, seen: ["f".repeat(16)] }));
    await showing(() => answers);
    await waitFor(() => expect(link()?.textContent).toBe("For you 2"));
    await waitFor(() => expect(list()?.textContent).toContain("Another comment is for you"));
    leave();
    await open(onGitHub({ ui_for_you: () => answers }).client, "/", "Knowledge overview"); // it would never go
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect([link(), button("Mark all as seen", list()!)]).toEqual([null, undefined]);
  });

  it("marks all it lists as seen, nothing behind the click, and leaves a keyboard in its place", async () => {
    const answers = { pages: [row("rb-a", "Deploy", item(1, "named"), item(2, "team")), ...Array.from({ length: 11 }, (_, i) => row(`p-${i}`, `P ${i}`, item(3, "team", { mark: `${i}`.padStart(16, "b") })))], others: ["f".repeat(16)] };
    await showing(() => answers);
    await waitFor(() => expect(rows()).toHaveLength(10));
    expect(list()!.textContent).toContain("The first 10 of 12 pages.");
    button("Show all 12", list()!)!.click();
    await waitFor(() => expect(rows()).toHaveLength(12));
    button("Mark all as seen", list()!)!.click();
    await waitFor(() => expect(rows()).toEqual([]));
    expect(document.activeElement?.id).toBe("for-you");
    expect([link()!.textContent, seen().length]).toEqual(["For you 1", 13]);
    // With none behind it, it says so in its place.
    answers.others = [];
    leave();
    await showing(() => answers);
    await new Promise((r) => setTimeout(r, 50));
    expect(list()).toBeNull();
    leave();
    localStorage.clear();
    await showing(() => answers);
    (await waitForButton("Mark all as seen", () => list() ?? undefined)).click();
    await waitFor(() => expect(list()!.textContent).toBe("For youNothing new for you."));
    expect([link(), document.activeElement?.id]).toEqual([null, "for-you"]);
  });

  it("keeps its place, and what was asked of it, as the overview asks for more of its own", async () => {
    const rest = "f".repeat(16);
    const real = clientWith().client;
    const c = await showing(() => ({ pages: [], others: [rest] }), "/", { ui_overview: async (args) => ({ ...(await real.call<Record<string, unknown>>("ui_overview", args)), open_comments_others: args.comments_all ? 0 : 1 }) });
    await waitFor(() => expect(list()?.textContent).toContain("Another comment is for you"));
    button("Show it", list()!)!.click();
    await waitFor(() => expect(c.of("ui_for_you")).toEqual([{}, { all: true }]));
    const more = [...container.querySelectorAll("button")].filter((b) => /^Show (it|them)$/.test(b.textContent!) && !list()!.contains(b));
    more[0]!.click();
    await waitFor(() => expect(c.of("ui_overview").length).toBeGreaterThan(1));
    await waitFor(() => expect(list()).toBeTruthy());
    await new Promise((r) => setTimeout(r, 50));
    expect(c.of("ui_for_you")).toEqual([{}, { all: true }]); // not asked again
  });

  it("is gone in every tab once one has shown it", async () => {
    await showing(() => ({ pages: [row("rb-a", "Deploy", item(1, "named")), row("rb-b", "Rollback", item(2, "team"))], others: [] }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    const key = personalKey(TOKEN, "");
    localStorage.setItem(key, JSON.stringify({ v: 1, seen: [item(1, "named").mark] }));
    dispatchEvent(new StorageEvent("storage", { key }));
    await waitFor(() => expect(rows()).toEqual(["Rollback · bob commented on your team's page 2026-11-02"]));
    expect(link()!.textContent).toBe("For you 1");
  });

  it("says what may be missing, and why it couldn't check; a refusal of the policy's or an old server's is nothing to say", async () => {
    const said = async (mine: () => unknown, over: Over = {}) => {
      const c = await showing(mine, "/", over);
      await waitFor(() => expect(c.of("ui_for_you").length).toBeGreaterThan(0));
      await new Promise((r) => setTimeout(r, 50));
      const text = list()?.textContent ?? null;
      expect(link()).toBeNull();
      leave();
      return text;
    };
    expect(await said(() => ({ pages: [], others: [], short: true }))).toBe("For youThere may be more: some pages' comments couldn't be read.");
    const real = clientWith().client;
    const short = async (args: Record<string, unknown>) => ({ ...(await real.call<Record<string, unknown>>("ui_overview", args)), open_comments_short: true });
    expect(await said(() => ({ pages: [], others: [], short: true }), { ui_overview: short })).toBeNull(); // the overview has said so
    expect(await said(() => Promise.reject(new DocsworthError("error", "fetch failed")))).toBe("For youCouldn't check: fetch failed");
    expect(await said(() => Promise.reject(new DocsworthError("forbidden", "the policy")))).toBeNull();
    const old = () => Promise.reject(new DocsworthError("error", "Tool ui_for_you not found"));
    expect(await said(old)).toBeNull();
    const c = onGitHub({ ui_for_you: old });
    await open(c.client, "/#for-you", "Knowledge overview", keeping()); // nor by its link
    await waitFor(() => expect(c.of("ui_for_you")).toHaveLength(1));
    await waitFor(() => expect(list()).toBeNull());
    leave();
    // Once all of it is marked, beside an overview that has said that some couldn't be read.
    await showing(() => ({ pages: [row("rb-a", "Deploy", item(1, "named"))], others: [], short: true }), "/", { ui_overview: short });
    (await waitForButton("Mark all as seen", () => list() ?? undefined)).click();
    await waitFor(() => expect(list()!.textContent).toBe("For youNothing new for you."));
  });

  it("never reloads what someone's writing, whatever it's refused", async () => {
    const reload = vi.spyOn(location, "reload").mockImplementation(() => {});
    const c = await showing(() => Promise.reject(new DocsworthError("session_expired", "gone")), `/p/${PAGE}`);
    await waitForButton("Comment");
    type(box(), "half a thought");
    await waitFor(() => expect(c.of("ui_for_you")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect([reload.mock.calls.length, box().value, link()]).toEqual([0, "half a thought", null]);
  });

  it("is asked for as they go from screen to screen, once a minute at most, and again while GitHub's being asked", async () => {
    let checking = true;
    const c = await showing(() => ({ pages: [], others: [], ...(checking ? { checking: true } : {}) }));
    await waitFor(() => expect(c.of("ui_for_you").length).toBeGreaterThan(0));
    checking = false;
    const n = c.of("ui_for_you").length + 1; // once more, 1.5 s on or later: each so far was told it's being asked
    await waitFor(() => expect(c.of("ui_for_you")).toHaveLength(n));
    const go = async (text: string, heading: string) => {
      [...container.querySelectorAll<HTMLAnchorElement>(".dw-nav a")].find((a) => a.textContent === text)!.click();
      await waitFor(() => expect(container.querySelector("h1")?.textContent).toBe(heading));
    };
    await go("All pages", "All pages");
    expect(c.of("ui_for_you")).toHaveLength(n);
    const real = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => real() + 61_000);
    await go("Overview", "Knowledge overview");
    await waitFor(() => expect(c.of("ui_for_you")).toHaveLength(n + 1));
  });

  it("keeps the last asked's answer, though an older one comes after it", async () => {
    const give: ((a: unknown) => void)[] = [];
    await showing(() => new Promise((r) => give.push(r)));
    await waitFor(() => expect(give).toHaveLength(1));
    const real = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => real() + 61_000);
    [...container.querySelectorAll<HTMLAnchorElement>(".dw-nav a")].find((a) => a.textContent === "All pages")!.click();
    await waitFor(() => expect(give).toHaveLength(2));
    give[1]!({ pages: [row("rb-a", "Deploy", item(1, "named"))], others: [] });
    await waitFor(() => expect(link()?.textContent).toBe("For you 1"));
    give[0]!({ pages: [], others: [] });
    await new Promise((r) => setTimeout(r, 50));
    expect(link()?.textContent).toBe("For you 1");
  });
});

describe("seen", () => {
  const TWO = [thread(1, { by: "bob" }), thread(2, { by: "sam", mine: false, open: false, resolved: { by: "sam", at: "2026-11-01T13:00:00.000Z" } }), thread(3, { by: "alice", mine: true })];
  const FOR = { pages: [row(PAGE, "Deploy", item(1, "named"), item(2, "replied", { resolved: true }))], others: [] };
  const marks = (...ns: number[]) => ns.map((n) => `${n}`.padStart(16, "a"));

  it("is what has been on screen, not the page opened: a folded one isn't, nor what's off it", async () => {
    const screen = screens();
    await showing(() => FOR, `/p/${PAGE}`, { ui_comments: () => answer({ threads: TWO }) });
    await waitFor(() => expect(screen.watching(1)).toBe(true));
    expect([screen.watching(2), screen.watching(3), seen(), link()!.textContent]).toEqual([false, false, [], "For you 2"]); // their own is never new
    screen.comes(1, false);
    expect(seen()).toEqual([]);
    screen.comes(1);
    await waitFor(() => expect(link()!.textContent).toBe("For you 1"));
    expect([seen(), screen.watching(1)]).toEqual([marks(1), false]);
    button("Show 1 resolved")!.click();
    await waitFor(() => expect(screen.watching(2)).toBe(true));
    screen.comes(2);
    await waitFor(() => expect(link()).toBeNull());
    expect(seen()).toEqual(marks(2, 1));
  });

  it("is kept though who's connected is known only once the comments are drawn", async () => {
    const screen = screens();
    let known = () => {};
    const who = new Promise<void>((r) => (known = r));
    const team = { ...caps, mode: "github", login: "alice", repo: "acme/knowledge", person: 7 };
    const c = onGitHub({ ui_capabilities: () => who.then(() => team), ui_for_you: () => FOR, ui_comments: () => answer({ threads: TWO }) });
    await open(c.client, `/p/${PAGE}`, "Comments", { team: true, ...keeping() });
    await waitFor(() => expect(threads().length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 50));
    if (screen.watching(1)) screen.comes(1); // on screen from the start
    known();
    await waitFor(() => expect(link()?.textContent).toBe("For you 2"));
    if (screen.watching(1)) screen.comes(1);
    await waitFor(() => expect(link()!.textContent).toBe("For you 1"));
  });

  it("is what's drawn, where the browser can't say what's on screen; and holds marks alone", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    await showing(() => FOR, `/p/${PAGE}`, { ui_comments: () => answer({ threads: TWO }) });
    await waitFor(() => expect(seen()).toEqual(marks(1)));
    const kept = JSON.parse(localStorage.getItem(personalKey(TOKEN, ""))!) as Record<string, unknown>;
    expect(kept).toEqual({ v: 1, recent: [PAGE], starred: [], watched: [], seen: marks(1) });
  });

  it("is new again once it's written again to name them: another mark", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    let now: ForYou = FOR;
    await showing(() => now, `/p/${PAGE}`, { ui_comments: () => answer({ threads: TWO }) });
    await waitFor(() => expect(link()?.textContent).toBe("For you 1"));
    leave();
    now = { pages: [row(PAGE, "Deploy", item(1, "named", { mark: "c".repeat(16) }))], others: [] };
    await showing(() => now);
    await waitFor(() => expect(rows()).toEqual(["Deploy · bob named you 2026-11-01"]));
  });
});

describe("a link to a comment", () => {
  const id = (n: number) => `${n}`.padStart(16, "0");
  const on = () => (document.activeElement as HTMLElement | null)?.dataset.comment ?? document.activeElement?.id;
  const at = (n: number, comments: () => PageComments) => showing(() => ({ pages: [], others: [] }), `/p/${PAGE}#comment-${id(n)}`, { ui_comments: comments });

  it("goes to it, a reply or a resolved one too, which it shows", async () => {
    const all = () => answer({ threads: [thread(1, { replies: [thread(2)] }), thread(3, { open: false, resolved: { by: "sam", at: "2026-11-01T13:00:00.000Z" } })] });
    await at(2, all);
    await waitFor(() => expect(on()).toBe(id(2)));
    expect(button("Show 1 resolved")).toBeTruthy();
    leave();
    await at(3, all);
    await waitFor(() => expect(on()).toBe(id(3)));
    expect(button("Hide 1 resolved")).toBeTruthy();
    // Once: folding them again is the person's.
    button("Hide 1 resolved")!.click();
    await waitFor(() => expect(threads()).toHaveLength(1));
  });

  it("goes to the comments where it isn't shown, and on to it as GitHub gives it, unless they've gone on", async () => {
    const moved = (y: number, top: number) => () => {
      vi.stubGlobal("scrollY", y);
      vi.spyOn(section(), "getBoundingClientRect").mockReturnValue({ top } as DOMRect);
    };
    // A picture above them came, and the browser held the page still or didn't; and they scrolled.
    for (const [stays, meanwhile] of [[true, () => {}], [true, moved(300, 0)], [true, moved(0, 300)], [false, moved(300, -300)], [false, async () => (await waitForButton("Reply")).focus()]] as const) {
      let late = true;
      const c = await at(4, () => answer({ checking: late, threads: late ? [thread(1)] : [thread(1), thread(4)] }));
      await waitFor(() => expect(on()).toBe("dw-comments"));
      await meanwhile();
      const was = document.activeElement;
      late = false;
      await waitFor(() => expect(threads()).toHaveLength(2));
      if (stays) await waitFor(() => expect(on()).toBe(id(4)));
      else {
        await new Promise((r) => setTimeout(r, 30));
        expect(document.activeElement).toBe(was);
        expect(c.of("ui_comments").length).toBeGreaterThan(1);
      }
      leave();
      vi.stubGlobal("scrollY", 0);
    }
    await at(5, () => answer({ threads: [thread(1)], others: 1 }));
    await waitFor(() => expect(on()).toBe("dw-comments"));
  });

  it("goes there once: not again as they comment themselves", async () => {
    const c = await showing(() => ({ pages: [], others: [] }), `/p/${PAGE}#comment-${id(1)}`, { ui_comments: () => answer({ threads: [thread(1)] }), ui_comment: () => ({ id: PAGE, action: "add", comment: id(9), commit: "c" }) });
    await waitFor(() => expect(on()).toBe(id(1)));
    const asked = c.of("ui_comments").length;
    (document.activeElement as HTMLElement).blur(); // in a browser, to the button, which goes with the text
    await send("one more thing");
    await waitFor(() => expect(c.of("ui_comments").length).toBeGreaterThan(asked));
    await waitFor(() => expect(on()).toBe("dw-comments"));
    const then = c.of("ui_comments").length;
    await send("and another"); // the comments change with the focus on them
    await waitFor(() => expect(c.of("ui_comments").length).toBeGreaterThan(then));
    await new Promise((r) => setTimeout(r, 50));
    expect(on()).toBe("dw-comments");
  });

  it("takes no one out of a box they've begun to write in", async () => {
    let give: ((a: PageComments) => void) | undefined;
    const c = onGitHub({ ui_comments: () => new Promise<PageComments>((r) => (give = r)) });
    await open(c.client, `/p/${PAGE}#comment-${id(1)}`, "Comments", keeping());
    await waitForButton("Comment");
    box().focus();
    type(box(), "half a thought");
    await waitFor(() => expect(give).toBeTruthy());
    give!(answer({ threads: [thread(1)] }));
    await waitFor(() => expect(threads()).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(document.activeElement).toBe(box());
  });
});

it("a comment written here is none of it: the person's own", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const c = clientWith();
  await open(c.client, `/p/${PAGE}`, "Comments", keeping());
  await send("note to @self");
  await waitFor(() => expect(threads()).toHaveLength(1));
  expect(seen()).toEqual([]);
  expect(await c.client.call("ui_for_you")).toEqual({ pages: [], others: [] });
  expect(c.client).toBeInstanceOf(DocsworthClient);
});
