import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuickOpen, type QuickPage } from "../src/components/quick-open.js";
import type { DocsworthClient } from "../src/client.js";
import { type Filters, PopularLabels } from "../src/components/filters.js";
import { pagesHref } from "../src/components/listing.js";
import { CHANGED_WITHIN, Highlighted, SearchPage, type SearchParams, searchHref, searchParams } from "../src/components/search.js";
import { fuzzyMatch, rangesOf, rankPages } from "../src/fuzzy.js";
import { usableMarks } from "../src/search.js";
import { PAGE_TYPES } from "../src/components/search.js";
import { PAGE_TYPES as CORE_PAGE_TYPES } from "../../../src/core/schema.js";
import { CHANGED_WITHIN as CORE_CHANGED_WITHIN } from "../../../src/core/tool-registry.js";
import type { UiSearchResponse, UiSearchResult } from "../src/types.js";

let root: HTMLElement | null = null;
afterEach(() => {
  if (root) {
    render(null, root);
    root.remove();
    root = null;
  }
  document.body.innerHTML = "";
});
function mount(node: preact.ComponentChildren) {
  root = document.createElement("div");
  document.body.appendChild(root);
  render(node, root);
  return root;
}
const type = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
/** What `get` finds, once it finds it: vi.waitFor only retries a callback that throws. */
const found = <T,>(get: () => T | null | undefined): Promise<T> =>
  vi.waitFor(() => {
    const v = get();
    if (v === null || v === undefined) throw new Error("not there yet");
    return v;
  });
const key = (target: EventTarget, init: KeyboardEventInit) => {
  const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
};

describe("Highlighted", () => {
  it("marks the ranges given, around text nodes", () => {
    const el = mount(<Highlighted text="Roll back a deploy" marks={[[0, 4], [5, 9]]} />);
    expect([...el.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["Roll", "back"]);
    expect(el.textContent).toBe("Roll back a deploy");
  });

  it("shows page text as text, markup and entities included", () => {
    const text = `<script>alert(1)</script> & <b>bold</b> &amp;`;
    const el = mount(<Highlighted text={text} marks={[[0, 8]]} />);
    expect(el.textContent).toBe(text);
    expect(el.querySelector("script, b")).toBeNull();
    expect(el.querySelector("mark")!.textContent).toBe("<script>");
  });

  it("shows plain text for ranges it can't cut at", () => {
    const bad: unknown[] = [
      [[4, 2]],
      [[0, 4], [3, 6]],
      [[0, 99]],
      [[0.5, 3]],
      [[-1, 2]],
      "0,4",
      [[0, 1]], // splits the surrogate pair of U+1F680
      [["0", "4"]],
    ];
    for (const marks of bad) {
      const el = mount(<Highlighted text={"\u{1F680} launch"} marks={marks} />);
      expect(el.querySelector("mark"), JSON.stringify(marks)).toBeNull();
      expect(el.textContent).toBe("\u{1F680} launch");
      render(null, el);
    }
    expect(usableMarks("\u{1F680} launch", [[3, 9]])).toEqual([[3, 9]]);
    expect(usableMarks("\u{1F680} launch", [[0, 2]])).toEqual([[0, 2]]);
  });
});

describe("fuzzy matching", () => {
  it("matches in order, case aside, and says where", () => {
    expect(fuzzyMatch("rbdep", "rb-deploy-prod")!.positions).toEqual([0, 1, 3, 4, 5]);
    expect(fuzzyMatch("DEPLOY", "Roll back a deploy")!.positions).toEqual([12, 13, 14, 15, 16, 17]);
    expect(fuzzyMatch("xyz", "Roll back a deploy")).toBeNull();
    expect(fuzzyMatch("deployx", "deploy")).toBeNull();
    // A word's start later on is preferred only while the rest can still match after it.
    expect(fuzzyMatch("ewk", "Network error")!.positions).toEqual([1, 3, 6]);
    expect(fuzzyMatch("ner", "Network error")).not.toBeNull();
    // An astral letter is both its UTF-16 units, so its mark doesn't split it.
    expect(rangesOf(fuzzyMatch("\u{1D400}b", "x\u{1D400}yb")!.positions)).toEqual([
      [1, 3],
      [4, 5],
    ]);
  });

  it("ranks a match at the start above one later, and runs above scattered letters", () => {
    const pages: QuickPage[] = [
      { id: "rb-rollback-deploy", title: "Roll back a deploy" },
      { id: "rb-deploy-prod", title: "Deploy to production" },
      { id: "adr-0002", title: "Use Argo Rollouts for progressive delivery" },
    ];
    expect(rankPages("deploy", pages).map((r) => r.page.id)).toEqual(["rb-deploy-prod", "rb-rollback-deploy"]);
    expect(rankPages("argo", pages)[0]!.page.id).toBe("adr-0002");
    // An id matches too, and says it was the id.
    expect(rankPages("adr-0002", pages)[0]).toMatchObject({ page: { id: "adr-0002" }, field: "id" });
    // Nothing typed: every page, by title.
    expect(rankPages("", pages).map((r) => r.page.title)).toEqual(["Deploy to production", "Roll back a deploy", "Use Argo Rollouts for progressive delivery"]);
  });
});

describe("quick open", () => {
  const PAGES: QuickPage[] = [
    { id: "rb-deploy-prod", title: "Deploy to production" },
    { id: "rb-rollback-deploy", title: "Roll back a deploy" },
    { id: "glossary", title: "Glossary" },
  ];

  const setup = (isMac: boolean) => {
    const navigate = vi.fn();
    const loadPages = vi.fn(async () => PAGES);
    const el = mount(
      <div>
        <button type="button" id="before">
          before
        </button>
        <QuickOpen loadPages={loadPages} navigate={navigate} isMac={isMac} />
        <div class="cm-editor">
          <div contentEditable id="editor" />
        </div>
      </div>,
    );
    return { el, navigate, loadPages };
  };
  const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
  const input = () => document.querySelector<HTMLInputElement>("[role=dialog] input")!;
  const options = () => [...document.querySelectorAll<HTMLElement>("[role=option]")];

  it("opens with Cmd-K on a Mac and Ctrl-K elsewhere, and takes the key from the browser", async () => {
    const mac = setup(true);
    expect(key(document.body, { key: "k", ctrlKey: true }).defaultPrevented).toBe(false);
    expect(dialog()).toBeNull();
    const e = key(document.body, { key: "k", metaKey: true });
    expect(e.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(document.activeElement).toBe(input());
    expect(mac.loadPages).toHaveBeenCalledTimes(1);
    render(null, root!);
    root!.remove();
    root = null;

    setup(false);
    expect(key(document.body, { key: "k", metaKey: true }).defaultPrevented).toBe(false);
    expect(key(document.body, { key: "k", ctrlKey: true }).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
  });

  it("takes a K on a layout that types another letter there, ignores a held key and a key with no name", async () => {
    setup(false);
    // A key event with no key (Chrome's autofill sends one) must not throw.
    expect(() => key(document.body, { ctrlKey: true })).not.toThrow();
    // Held: the repeats don't toggle it.
    expect(key(document.body, { key: "k", ctrlKey: true, repeat: true }).defaultPrevented).toBe(false);
    // A Russian layout's K key types "\u043b".
    expect(key(document.body, { key: "\u043b", code: "KeyK", ctrlKey: true }).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    key(input(), { key: "Escape" });
    await vi.waitFor(() => expect(dialog()).toBeNull());
    // But a Latin layout's own letter there is that letter's: Dvorak's K key types "t".
    expect(key(document.body, { key: "t", code: "KeyK", ctrlKey: true }).defaultPrevented).toBe(false);
  });

  it("filters by every page type core has", () => {
    expect([...PAGE_TYPES].sort()).toEqual([...CORE_PAGE_TYPES].sort());
  });

  it("doesn't load the list until it first opens", async () => {
    const { loadPages } = setup(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(loadPages).not.toHaveBeenCalled();
  });

  it("leaves the key alone during composition, inside the editor, and once something else took it", async () => {
    setup(false);
    const taken = document.createElement("div");
    document.body.appendChild(taken);
    taken.addEventListener("keydown", (e) => e.preventDefault());
    key(taken, { key: "k", ctrlKey: true });
    expect(key(document.body, { key: "k", ctrlKey: true, isComposing: true }).defaultPrevented).toBe(false);
    expect(key(document.getElementById("editor")!, { key: "k", ctrlKey: true, composed: true }).defaultPrevented).toBe(false);
    // As the app mounts it: inside an open shadow root, where the target out here is the host.
    const host = document.createElement("div");
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = '<div class="cm-editor"><div class="cm-content" contenteditable="true"></div></div>';
    expect(key(shadow.querySelector(".cm-content")!, { key: "k", ctrlKey: true, composed: true }).defaultPrevented).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(dialog()).toBeNull();
  });

  it("filters as you type, moves with the arrows, opens with Enter", async () => {
    const { navigate } = setup(false);
    key(document.body, { key: "k", ctrlKey: true });
    await vi.waitFor(() => expect(options().length).toBe(3));
    type(input(), "deploy");
    await vi.waitFor(() => expect(options().map((o) => o.textContent)).toEqual([expect.stringContaining("Deploy to production"), expect.stringContaining("Roll back a deploy"), expect.stringContaining("deploy")]));
    // The matched letters are marked, as text.
    expect(options()[0]!.querySelector("mark")!.textContent).toBe("Deploy");
    expect(options()[0]!.getAttribute("aria-selected")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0]!.id);
    key(input(), { key: "ArrowDown" });
    await vi.waitFor(() => expect(options()[1]!.getAttribute("aria-selected")).toBe("true"));
    key(input(), { key: "ArrowUp" });
    key(input(), { key: "ArrowUp" });
    // Up from the first wraps to the last: the full-text search.
    await vi.waitFor(() => expect(options()[2]!.getAttribute("aria-selected")).toBe("true"));
    key(input(), { key: "ArrowDown" });
    await vi.waitFor(() => expect(options()[0]!.getAttribute("aria-selected")).toBe("true"));
    key(input(), { key: "Enter" });
    expect(navigate).toHaveBeenCalledWith("/p/rb-deploy-prod");
    await vi.waitFor(() => expect(dialog()).toBeNull());
  });

  it("ends with a full-text search for what's typed", async () => {
    const { navigate } = setup(false);
    key(document.body, { key: "k", ctrlKey: true });
    await vi.waitFor(() => expect(options().length).toBe(3));
    type(input(), "zzz & more");
    await vi.waitFor(() => expect(options().length).toBe(1));
    expect(options()[0]!.textContent).toContain("zzz & more");
    key(input(), { key: "Enter" });
    expect(navigate).toHaveBeenCalledWith("/search?q=zzz+%26+more");
  });

  it("leaves Enter, the arrows and Escape to an input method while it composes", async () => {
    const { navigate } = setup(false);
    key(document.body, { key: "k", ctrlKey: true });
    await vi.waitFor(() => expect(options().length).toBe(3));
    for (const k of ["Enter", "ArrowDown", "Escape"]) expect(key(input(), { key: k, isComposing: true }).defaultPrevented, k).toBe(false);
    // Safari's Enter that confirms a conversion comes after compositionend, as key code 229.
    const safari = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(safari, "keyCode", { value: 229 });
    input().dispatchEvent(safari);
    expect(safari.defaultPrevented).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
    expect(options()[0]!.getAttribute("aria-selected")).toBe("true");
  });

  it("closes with Escape, and gives focus back", async () => {
    setup(false);
    document.getElementById("before")!.focus();
    key(document.body, { key: "k", ctrlKey: true });
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    key(input(), { key: "Escape" });
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(document.activeElement).toBe(document.getElementById("before"));
  });

  it("says that opening it counts as reading the titles it lists", async () => {
    setup(false);
    key(document.body, { key: "k", ctrlKey: true });
    await vi.waitFor(() => expect(dialog()!.textContent).toMatch(/counts as reading/));
  });
});

describe("the search page", () => {
  const hit = (id: string, over: Partial<UiSearchResult> = {}): UiSearchResult => ({
    id,
    title: `Page ${id}`,
    path: `knowledge/${id}.md`,
    type: "runbook",
    status: "canonical",
    owner_team: "platform",
    last_verified: "2026-10-01",
    due: "2027-01-01",
    sla_state: "fresh",
    citable: true,
    snippet: `About ${id}`,
    marks: { title: [], snippet: [] },
    ...over,
  });
  const answer = (ids: string[], over: Partial<UiSearchResponse> = {}): UiSearchResponse => ({ results: ids.map((id) => hit(id)), excluded: [], total: ids.length, ...over });
  const deferred = () => {
    let resolve!: (r: UiSearchResponse) => void;
    const promise = new Promise<UiSearchResponse>((r) => (resolve = r));
    return { promise, resolve };
  };
  const EMPTY: SearchParams = { q: "", type: "", team: "", label: "", folder: "", changed: "", stale: false };
  /** A repo with no labels, folders or dates to filter by. */
  const NONE: Filters = { labels: [], folders: [], others: { labels: 0, folders: 0 }, dated: false, all: false, showAll: () => {} };

  it("searches as you type, after a pause, and shows only the newest query's answer", async () => {
    const calls: { args: Record<string, unknown>; d: ReturnType<typeof deferred> }[] = [];
    const search = vi.fn((args: Record<string, unknown>) => {
      const d = deferred();
      calls.push({ args, d });
      return d.promise;
    });
    const replace = vi.fn();
    const el = mount(<SearchPage params={EMPTY} teams={["platform"]} offered={NONE} search={search} navigate={vi.fn()} replace={replace} debounceMs={5} />);
    const box = el.querySelector<HTMLInputElement>("input[type=search]")!;
    box.focus();
    type(box, "ro");
    await vi.waitFor(() => expect(calls.length).toBe(1));
    type(box, "rol");
    await vi.waitFor(() => expect(calls.length).toBe(2));
    expect(calls.map((c) => c.args.query)).toEqual(["ro", "rol"]);
    expect(replace).toHaveBeenLastCalledWith("/search?q=rol");
    // The newer answer first, then the older one: the older is dropped.
    calls[1]!.d.resolve(answer(["newer"]));
    await vi.waitFor(() => expect(el.textContent).toContain("Page newer"));
    calls[0]!.d.resolve(answer(["older"]));
    await new Promise((r) => setTimeout(r, 10));
    expect(el.textContent).not.toContain("Page older");
    // What was typed stays, and so does focus.
    expect(box.value).toBe("rol");
    expect(document.activeElement).toBe(box);
  });

  it("where nothing matched, offers what the search left out, each a press away", async () => {
    const search = vi.fn(async (args: Record<string, unknown>) => (args.include_stale || !args.type ? answer(["found"]) : { ...answer([]), total: 0, left_out: { stale: 3, filters: 12 } }));
    const open = () => mount(<SearchPage params={{ ...EMPTY, q: "x", type: "guide", folder: "ops", team: "sre", label: "db", changed: "week" }} teams={[]} offered={NONE} search={search as never} navigate={vi.fn()} replace={vi.fn()} debounceMs={5} />);
    for (const [name, args] of [
      ["Include them", { query: "x", type: "guide", owner_team: "sre", applies_to: "db", folder: "ops", changed_within: "week", include_stale: true, limit: 25, offset: 0 }],
      ["Clear the filters", { query: "x", limit: 25, offset: 0 }],
    ] as const) {
      const el = open();
      await vi.waitFor(() => expect([...el.querySelectorAll(".dw-instead li")].map((li) => li.textContent)).toEqual(["3 drafts or pages past review match. Include them", "12 pages match without the filters. Clear the filters"]));
      [...el.querySelectorAll("button")].find((b) => b.textContent === name)!.click();
      await vi.waitFor(() => expect(el.textContent).toContain("Page found"));
      expect(search).toHaveBeenLastCalledWith(args);
      expect(el.querySelector(".dw-instead")).toBeNull();
    }
    const el = mount(<SearchPage params={{ ...EMPTY, q: "x", type: "guide" }} teams={[]} offered={NONE} search={vi.fn(async (a: Record<string, unknown>) => (a.include_stale ? answer(["found"]) : { ...answer([]), total: 0, left_out: { both: 2 } })) as never} navigate={vi.fn()} replace={vi.fn()} debounceMs={5} />);
    await vi.waitFor(() => expect(el.querySelector(".dw-instead")?.textContent).toBe("2 pages match without the filters, drafts and pages past review included. Look through them all"));
  });

  it("offers a page of that name to whoever can start one, in the folder and of the type searched", async () => {
    const none = vi.fn(async () => ({ ...answer([]), total: 0 }));
    const navigate = vi.fn();
    const open = (params: Partial<SearchParams>, mayStart = true) => mount(<SearchPage params={{ ...EMPTY, ...params }} teams={[]} offered={NONE} search={none as never} navigate={navigate} replace={vi.fn()} mayStart={mayStart} debounceMs={5} />);
    const el = open({ q: ' "rotate the  keys" <b>', folder: "runbooks/db", type: "" });
    await vi.waitFor(() => expect(el.querySelector(".dw-instead a")?.textContent).toBe("Start a page called \u201crotate the keys <b>\u201d"));
    el.querySelector<HTMLElement>(".dw-instead a")!.click();
    expect(navigate).toHaveBeenCalledWith("/capture?dir=runbooks%2Fdb&type=runbook&title=rotate+the+keys+%3Cb%3E");
    const other = open({ q: "x" }, false);
    await vi.waitFor(() => expect(other.textContent).toContain("No page matched."));
    expect(other.querySelector(".dw-instead")).toBeNull();
  });

  it("asks for more from the next offset, appends without repeats, and drops a More a newer query overtook", async () => {
    const calls: { args: Record<string, unknown>; d: ReturnType<typeof deferred> }[] = [];
    const search = vi.fn((args: Record<string, unknown>) => {
      const d = deferred();
      calls.push({ args, d });
      return d.promise;
    });
    const el = mount(<SearchPage params={{ ...EMPTY, q: "deploy" }} teams={[]} offered={NONE} search={search} navigate={vi.fn()} replace={vi.fn()} debounceMs={5} pageSize={2} />);
    await vi.waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]!.args).toEqual({ query: "deploy", limit: 2, offset: 0 });
    calls[0]!.d.resolve(answer(["a", "b"], { total: 5, next_offset: 2 }));
    const more = await found(() => el.querySelector<HTMLButtonElement>("button.dw-more"));
    expect(el.textContent).toMatch(/2 of 5/);
    more.click();
    await vi.waitFor(() => expect(calls.length).toBe(2));
    expect(calls[1]!.args).toEqual({ query: "deploy", limit: 2, offset: 2 });
    calls[1]!.d.resolve(answer(["b", "c"], { total: 5, next_offset: 4 }));
    await vi.waitFor(() => expect([...el.querySelectorAll(".dw-result h3")].map((h) => h.textContent)).toEqual(["Page a", "Page b", "Page c"]));
    // A More in flight when the query changes is dropped.
    (await found(() => el.querySelector<HTMLButtonElement>("button.dw-more:not([disabled])"))).click();
    await vi.waitFor(() => expect(calls.length).toBe(3));
    type(el.querySelector<HTMLInputElement>("input[type=search]")!, "rollback");
    await vi.waitFor(() => expect(calls.length).toBe(4));
    calls[3]!.d.resolve(answer(["r"]));
    await vi.waitFor(() => expect(el.textContent).toContain("Page r"));
    calls[2]!.d.resolve(answer(["late"], { total: 5 }));
    await new Promise((r) => setTimeout(r, 10));
    expect(el.textContent).not.toContain("Page late");
  });

  it("sends the filters, holds them in the URL, and disables include-drafts when the policy denies it", async () => {
    const search = vi.fn(async () => answer(["a"], { stale_denied: true }));
    const replace = vi.fn();
    const el = mount(<SearchPage params={{ ...EMPTY, q: "x", type: "runbook", team: "platform", stale: true }} teams={["platform", "sre"]} offered={NONE} search={search} navigate={vi.fn()} replace={replace} debounceMs={5} />);
    await vi.waitFor(() => expect(search).toHaveBeenCalledWith({ query: "x", type: "runbook", owner_team: "platform", include_stale: true, limit: 25, offset: 0 }));
    await vi.waitFor(() => expect(el.querySelector<HTMLInputElement>("input[type=checkbox]")!.disabled).toBe(true));
    const team = el.querySelector<HTMLSelectElement>("select[aria-label=Team]")!;
    team.value = "sre";
    team.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(replace).toHaveBeenLastCalledWith("/search?q=x&type=runbook&team=sre&stale=1"));
    expect(searchHref({ q: "a b&c" })).toBe("/search?q=a+b%26c");
  });

  const OFFERED: Filters = { ...NONE, labels: [{ label: "service:web", pages: 2 }], folders: ["runbooks", "runbooks/db"], others: { labels: 1, folders: 1 }, dated: true };
  const names = (el: HTMLElement) => [...el.querySelectorAll("select")].map((s) => s.getAttribute("aria-label"));
  const choose = (el: HTMLElement, name: string, value: string) => {
    const select = el.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`)!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  };

  it("filters by label, folder and when a page changed, each in the URL and the call", async () => {
    const search = vi.fn(async (_: Record<string, unknown>) => answer(["a"]));
    const replace = vi.fn();
    const showAll = vi.fn();
    const el = mount(<SearchPage params={{ ...EMPTY, q: "x" }} teams={[]} offered={{ ...OFFERED, showAll }} search={search} navigate={vi.fn()} replace={replace} debounceMs={5} />);
    expect(names(el)).toEqual(["Type", "Team", "Label", "Folder", "Changed"]);
    choose(el, "Label", "service:web");
    choose(el, "Folder", "runbooks/db");
    choose(el, "Changed", "quarter");
    await vi.waitFor(() => expect(search).toHaveBeenLastCalledWith({ query: "x", applies_to: "service:web", folder: "runbooks/db", changed_within: "quarter", limit: 25, offset: 0 }));
    expect(replace).toHaveBeenLastCalledWith("/search?q=x&label=service%3Aweb&folder=runbooks%2Fdb&changed=quarter");
    choose(el, "Label", "");
    await vi.waitFor(() => expect(replace).toHaveBeenLastCalledWith("/search?q=x&folder=runbooks%2Fdb&changed=quarter"));
    // What only a team's pages have waits for a click.
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Show 2 more labels and folders")!.click();
    expect(showAll).toHaveBeenCalledOnce();
  });

  it("offers no filter there's nothing to choose in, but keeps one a link asks for, to be cleared", () => {
    const page = (params: Partial<SearchParams>) => mount(<SearchPage params={{ ...EMPTY, ...params }} teams={[]} offered={NONE} search={vi.fn(async () => answer([]))} navigate={vi.fn()} replace={vi.fn()} debounceMs={5} />);
    expect(names(page({}))).toEqual(["Type", "Team"]);
    const el = page({ label: "gone:label", folder: "gone", changed: "week" });
    expect(names(el)).toEqual(["Type", "Team", "Label", "Folder", "Changed"]);
    expect([...el.querySelectorAll("select")].map((s) => s.value)).toEqual(["", "", "gone:label", "gone", "week"]);
  });

  it("puts any label or folder through the URL and back, and reads no window but its own", () => {
    for (const text of ["service:web", 'a&b=c#d "\u00e9" + /?q=x%2F', "<img src=x>", "javascript:alert(1)"]) {
      const p: SearchParams = { ...EMPTY, q: text, label: text, folder: text, changed: "month" };
      const href = searchHref(p);
      expect(href).toMatch(/^\/search\?[\w=&%+.*-]+$/);
      expect(searchParams(new URL(href, "http://x").search)).toEqual(p);
      expect(new URL(pagesHref({ label: text }), "http://x").searchParams.get("label")).toBe(text);
      expect(pagesHref({ label: text })).toMatch(/^\/pages\?label=[\w%+.*-]+$/);
    }
    expect(searchParams("?q=x&changed=decade&type=book")).toEqual({ ...EMPTY, q: "x" });
    // The same windows as the server's.
    expect(CHANGED_WITHIN.map(([v]) => v)).toEqual(Object.keys(CORE_CHANGED_WITHIN));
  });

  it("links a result to the heading it matched under, and marks its words", async () => {
    const r = hit("rb", { title: "Release runbook", heading: ["Release runbook", "Steps", "Rollback", "Steps"], section: ["Rollback", "Steps"], snippet: "Revert the canary", marks: { title: [[0, 7]], snippet: [[11, 17]] } });
    const search = vi.fn(async () => ({ results: [r], excluded: [], total: 1 }));
    const navigate = vi.fn();
    const el = mount(<SearchPage params={{ ...EMPTY, q: "canary" }} teams={[]} offered={NONE} search={search} navigate={navigate} replace={vi.fn()} debounceMs={5} />);
    const link = await found(() => el.querySelector<HTMLAnchorElement>(".dw-result h3 a"));
    // The second "Steps" on the page: the page view's id for it is steps-1.
    expect(link.getAttribute("href")).toBe("/p/rb#steps-1");
    expect(el.querySelector(".dw-result")!.textContent).toContain("Rollback \u203a Steps");
    expect([...el.querySelectorAll(".dw-result mark")].map((m) => m.textContent)).toEqual(["Release", "canary"]);
  });
});

describe("PopularLabels, and what the filters offer", () => {
  it("keeps what's offered while more is asked for, and when that fails, to be asked for again", async () => {
    const labels = Array.from({ length: 13 }, (_, i) => ({ label: `tag:${String(i).padStart(2, "0")}`, pages: 1 }));
    const asked: { args: unknown; resolve: (r: unknown) => void; reject: (e: Error) => void }[] = [];
    const call = (_: string, args: unknown) => new Promise((resolve, reject) => asked.push({ args, resolve, reject }));
    const el = mount(<PopularLabels client={{ call } as unknown as DocsworthClient} navigate={vi.fn()} />);
    const chips = () => [...el.querySelectorAll(".dw-labels a")].map((a) => a.getAttribute("aria-label"));
    const more = () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Show 1 more label");
    await vi.waitFor(() => expect(asked.length).toBe(1));
    asked[0]!.resolve({ labels, folders: [], others: { labels: 1, folders: 0 } });
    await vi.waitFor(() => expect(chips()).toHaveLength(12));
    expect(chips()[0]).toBe("tag:00: 1 internal page");
    expect(el.textContent).toContain("All pages filters by the rest too.");

    more()!.click();
    await vi.waitFor(() => expect(asked.length).toBe(2));
    expect(chips()).toHaveLength(12);
    asked[1]!.reject(new Error("the server went away"));
    await new Promise((r) => setTimeout(r, 10));
    expect(chips()[0]).toBe("tag:00: 1 internal page");

    more()!.click();
    await vi.waitFor(() => expect(asked.length).toBe(3));
    expect(asked.map((a) => a.args)).toEqual([{}, { all: true }, { all: true }]);
    asked[2]!.resolve({ labels: [...labels, { label: "team:only", pages: 3 }], folders: [], others: { labels: 0, folders: 0 } });
    await vi.waitFor(() => expect(chips()[0]).toBe("team:only: 3 pages"));
    expect(more()).toBeUndefined();
  });
});
