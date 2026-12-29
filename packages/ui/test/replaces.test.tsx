import { type ComponentProps, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CaptureForm, type DraftInput } from "../src/components/forms.js";
import type { DraftStore } from "../src/drafts.js";
import type { Capabilities, DraftResult } from "../src/types.js";

// New page's "Replaces": what it offers, by keys and by a click, what's sent, and what isn't lost.

let root: HTMLElement;
const leave = () => void act(() => render(null, root));
afterEach(() => {
  leave();
  root.remove();
});

const CAPS = { mode: "github", login: "alice", repo: "acme/knowledge", writes: true, write_tools: ["draft_page"], teams: ["platform"] } as unknown as Capabilities;
const PR = { id: "rb-argo", pr_number: 7, pr_url: "https://github.com/acme/knowledge/pull/7", branch: "docsworth/draft/rb-argo", path: "runbooks/argo.md" } as unknown as DraftResult;
const PAGES = [
  { id: "rb-deploy-legacy", title: "Deploy with Jenkins (legacy)", path: "knowledge/runbooks/deploy-legacy.md" },
  { id: "rb-deploy-prod", title: "Deploy to production", path: "knowledge/runbooks/deploy-production.md" },
  { id: "rb-rollback", title: "Roll back a deploy", path: "knowledge/runbooks/rollback.md" },
];
const WRITTEN = { title: "Deploy with Argo", body: "Promote it.", reason: "It's new." };

function form(props: Partial<ComponentProps<typeof CaptureForm>> = {}) {
  const submit = vi.fn(async (_: DraftInput) => PR);
  root = document.createElement("div");
  document.body.appendChild(root);
  const load = vi.fn(async () => PAGES);
  act(() => render(<CaptureForm caps={CAPS} teams={["platform"]} initial={WRITTEN} onSubmit={submit} saveKey replaceable={load} {...props} />, root));
  return { submit, load };
}
const field = () => root.querySelector<HTMLInputElement>("#dw-replaces")!;
const options = () => [...root.querySelectorAll<HTMLElement>("#dw-replaces-list [role=option]")];
const picked = () => [...root.querySelectorAll(".dw-picked li > span")].map((x) => x.textContent);
const why = () => root.querySelector("#dw-capture-why")!.textContent;
const send = () => root.querySelector<HTMLButtonElement>("button[type=submit]")!;
const button = (text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text)!;
const type = (text: string) =>
  act(() => {
    field().value = text;
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const key = (k: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  act(() => void field().dispatchEvent(e));
  return e.defaultPrevented;
};

describe("New page's Replaces", () => {
  it("isn't there for a host that offers no pages (the extension's panel)", () => {
    form({ replaceable: undefined });
    expect(field()).toBeNull();
    expect(root.textContent).not.toContain("Replaces");
  });

  it("asks for the pages once it's used, finds one by title or id, and sends the ids of those picked", async () => {
    const { submit, load } = form();
    expect(load).not.toHaveBeenCalled();
    act(() => field().focus());
    await type("jenk");
    await vi.waitFor(() => expect(options().map((o) => o.id)).toEqual(["dw-replaces-0", "dw-replaces-1"]));
    expect(options()[0]!.textContent).toBe("Deploy with Jenkins (legacy)rb-deploy-legacy");
    expect([field().getAttribute("aria-expanded"), field().getAttribute("aria-activedescendant"), options()[0]!.getAttribute("aria-selected")]).toEqual(["true", "dw-replaces-0", "true"]);
    act(() => options()[0]!.click());
    expect([picked(), field().value, options().length, document.activeElement === field()]).toEqual([["Deploy with Jenkins (legacy) rb-deploy-legacy"], "", 0, true]);
    // By its id, with the keys; one picked already isn't offered again.
    await type("rb-deploy");
    await vi.waitFor(() => expect(options().map((o) => o.querySelector("code")!.textContent)).toEqual(["rb-deploy-prod", "rb-deploy"]));
    expect(key("Enter")).toBe(true);
    expect(picked()).toEqual(["Deploy with Jenkins (legacy) rb-deploy-legacy", "Deploy to production rb-deploy-prod"]);
    expect(load).toHaveBeenCalledOnce();
    expect(root.querySelector(".dw-preview")!.textContent).toContain("review_every: 90d\nsupersedes: [rb-deploy-legacy, rb-deploy-prod]\n");
    act(() => send().click());
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({ title: "Deploy with Argo", supersedes: ["rb-deploy-legacy", "rb-deploy-prod"] });
  });

  it("moves with the arrows, round the ends, and Escape clears what's typed", async () => {
    form();
    await type("deploy");
    await vi.waitFor(() => expect(options().length).toBe(4)); // three pages, and what's typed as an id
    const on = () => options().findIndex((o) => o.getAttribute("aria-selected") === "true");
    key("ArrowDown");
    expect(on()).toBe(1);
    key("ArrowUp");
    key("ArrowUp");
    expect(on()).toBe(3);
    key("ArrowDown");
    expect(on()).toBe(0);
    expect(key("Escape")).toBe(true);
    expect([field().value, options().length]).toEqual(["", 0]);
  });

  it("Enter in it never sends the page: with nothing to pick, and while an input method is composing", async () => {
    const { submit } = form();
    expect(key("Enter")).toBe(true);
    await type("no such page anywhere");
    await vi.waitFor(() => expect(root.querySelector("#dw-replaces-hint")!.textContent).toBe("No internal page has that title or id. For a team's page, type its whole id."));
    expect(key("Enter")).toBe(true);
    expect([picked(), submit.mock.calls.length]).toEqual([[], 0]);
    await type("jenk");
    await vi.waitFor(() => expect(options().length).toBeGreaterThan(0));
    expect(key("Enter", { isComposing: true })).toBe(false);
    expect(picked()).toEqual([]);
  });

  it("offers what's typed as an id only once the pages are here: Enter before then picks nothing", async () => {
    let arrive!: (pages: typeof PAGES) => void;
    form({ replaceable: () => new Promise((r) => (arrive = r)) });
    await type("jenk");
    expect(options()).toEqual([]);
    expect(key("Enter")).toBe(true);
    expect([picked(), field().value]).toEqual([[], "jenk"]);
    await act(async () => arrive(PAGES));
    expect(options().map((o) => o.querySelector("code")!.textContent)).toEqual(["rb-deploy-legacy", "jenk"]);
  });

  it("offers a team's page's id last, though an internal page's title has the same word", async () => {
    form({ replaceable: async () => [{ id: "gd-oncall-handbook", title: "Oncall handbook" }] });
    await type("oncall");
    await vi.waitFor(() => expect(options().map((o) => o.textContent)).toEqual(["Oncall handbookgd-oncall-handbook", "The page with the id oncall"]));
    key("ArrowUp");
    key("Enter");
    expect(picked()).toEqual(["oncall"]);
  });

  it("takes a page it doesn't offer by its whole id, shown as that alone", async () => {
    const { submit } = form();
    await type("pol-secrets");
    await vi.waitFor(() => expect(options().map((o) => o.textContent)).toEqual(["The page with the id pol-secrets"]));
    key("Enter");
    expect(picked()).toEqual(["pol-secrets"]);
    act(() => send().click());
    await vi.waitFor(() => expect(submit.mock.calls[0]?.[0].supersedes).toEqual(["pol-secrets"]));
  });

  it("doesn't send a page while something typed there isn't picked, and says so", async () => {
    const { submit } = form();
    expect(send().disabled).toBe(false);
    await type("Jenkins");
    expect([send().disabled, why()]).toEqual([true, "Pick the page it replaces from the list, or clear that field."]);
    key("Escape");
    expect([send().disabled, why()]).toEqual([false, "Ready to open the PR."]);
    expect(submit).not.toHaveBeenCalled();
  });

  it("takes one off, and with none left sends the page as it always was", async () => {
    const { submit } = form();
    await type("jenk");
    await vi.waitFor(() => expect(options().length).toBeGreaterThan(0));
    key("Enter");
    expect(button("Take off").getAttribute("aria-label")).toBe("Take off Deploy with Jenkins (legacy)");
    act(() => button("Take off").click());
    expect([picked(), document.activeElement === field()]).toEqual([[], true]);
    act(() => send().click());
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).not.toHaveProperty("supersedes");
  });

  it("says when the pages can't be loaded, still takes an id, and asks again at the next use", async () => {
    const load = vi.fn(async () => PAGES).mockRejectedValueOnce(new Error("offline"));
    form({ replaceable: load });
    await type("rb-x");
    await vi.waitFor(() => expect(root.querySelector("#dw-replaces-hint")!.textContent).toBe("Pages can't be suggested now: type a page's whole id."));
    expect(options().map((o) => o.textContent)).toEqual(["The page with the id rb-x"]);
    await type("jenk");
    await vi.waitFor(() => expect(options()[0]?.textContent).toContain("Deploy with Jenkins"));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("is kept with an unsent page by id alone, restored with its title, and emptied by Cancel", async () => {
    const kept = new Map<string, string>();
    const drafts = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } satisfies DraftStore;
    form({ initial: {}, drafts, session: "s1" });
    await type("jenk");
    await vi.waitFor(() => expect(options().length).toBeGreaterThan(0));
    key("Enter");
    leave();
    root.remove();
    expect([...kept.values()].join()).toContain('"supersedes":["rb-deploy-legacy"]');
    expect([...kept.values()].join()).not.toContain("Jenkins");
    const { load } = form({ initial: {}, drafts, session: "s1", onCancel: () => {} });
    expect(picked()).toEqual([]);
    act(() => button("Restore it").click());
    await vi.waitFor(() => expect(picked()).toEqual(["Deploy with Jenkins (legacy) rb-deploy-legacy"]));
    expect(load).toHaveBeenCalledOnce();
    await type("left over");
    act(() => button("Cancel").click());
    expect([picked(), field().value]).toEqual([[], ""]);
  });
});
