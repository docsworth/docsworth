import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answer, askAgain, box, button, clientWith, file, leave, marked, open, PAGE, pageAs, prose, section, select, selectedNow, servingAcme, shortcut, thread, threads, type, waitFor, waitForButton, withHighlights } from "./comment-app.js";

// Comments on words of a page in the web app (R14, R15): choosing them by mouse and by keyboard, and what
// a page shows of them, against a real `docsworth serve` in local mode. What can change under the box while
// words are chosen is test/comment-words-box.test.tsx's.

servingAcme();
withHighlights();

const on = () => (JSON.parse(readFileSync(file(), "utf8")) as { comments: { on?: Record<string, string> }[] }).comments.map((c) => c.on);
const float = () => section().querySelector<HTMLElement>(".dw-comment-float");
const field = () => section().querySelector<HTMLInputElement>(".dw-choose-words input");
const status = () => section().querySelector(".dw-choose-words [role=status]")!.textContent;
const quoted = (within: ParentNode = section().querySelector(".dw-comment-box")!) => within.querySelector(".dw-comment-quote")?.textContent;
const say = async (text: string) => {
  type(box(), text);
  await waitFor(() => expect(button("Comment", section().querySelector(".dw-comment-box")!)!.disabled).toBe(false));
  button("Comment", section().querySelector(".dw-comment-box")!)!.click();
};

describe("choosing words", () => {
  it("by selecting them: a button there, the words above the box, and the comment on them", async () => {
    await open();
    await waitForButton("Comment on words in the page…");
    select("sends 5% of", "10 minutes");
    await waitFor(() => expect(float()?.textContent).toBe("Comment"));
    // Pressing it leaves the selection as it is.
    const press = new Event("pointerdown", { bubbles: true, cancelable: true });
    float()!.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
    float()!.querySelector("button")!.click();
    await waitFor(() => expect(quoted()).toBe("sends 5% of traffic for 10 minutes"));
    expect(float()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(box()));
    expect(box().getAttribute("aria-label")).toBe("Comment on these words…");
    expect(marked("dw-chosen")).toEqual(["sends 5% of traffic for 10 minutes"]);
    await say("Still?");
    await waitFor(() => expect(threads()).toHaveLength(1));
    expect(on()).toEqual([{ version: expect.stringMatching(/^[0-9a-f]{40}$/), exact: "sends 5% of traffic for 10 minutes", before: expect.stringMatching(/ Watch the canary: Shipyard $/), after: ", then 25%, then 100%. Post the Shipyard".slice(0, 32) }]);
    // It's quoted over the thread and marked in the page; the box is for the page again.
    expect(quoted(threads()[0])).toBe("sends 5% of traffic for 10 minutes");
    await waitFor(() => expect(marked("dw-commented")).toEqual(["sends 5% of traffic for 10 minutes"]));
    expect(marked("dw-chosen")).toEqual([]);
    expect(quoted()).toBeUndefined();
    expect(box().getAttribute("aria-label")).toBe("Comment on this page…");
    expect(sessionStorage.length).toBe(0);
  });

  it("by keyboard alone: typed, stepped through, used, and sent", async () => {
    await open();
    const opener = await waitForButton("Comment on words in the page…");
    opener.focus();
    opener.click(); // as Enter does
    await waitFor(() => expect(document.activeElement).toBe(field()));
    expect(status()).toBe("Type or paste them as the page has them: whole words, with its capitals and punctuation.");
    const put = (text: string) => {
      field()!.value = text;
      field()!.dispatchEvent(new Event("input", { bubbles: true }));
    };
    put("Canary");
    await waitFor(() => expect(status()).toBe("The page doesn't have those words, as you've typed them."));
    expect(button("Use these words")!.disabled).toBe(true);
    put("canary");
    await waitFor(() => expect(status()).toMatch(/^1 of 3: ….*Argo Rollouts canary \(ADR-0002\)/));
    button("Next")!.click();
    await waitFor(() => expect(status()).toMatch(/^2 of 3: ….*Watch the canary: Shipyard/));
    button("Previous")!.click();
    button("Previous")!.click();
    await waitFor(() => expect(status()).toMatch(/^3 of 3: ….*during each canary step/));
    field()!.closest("form")!.requestSubmit();
    await waitFor(() => expect(quoted()).toBe("canary"));
    expect(field()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(box()));
    type(box(), "Which step?");
    await waitFor(() => expect(button("Comment")!.disabled).toBe(false));
    box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    await waitFor(() => expect(threads()).toHaveLength(1));
    expect(on()).toMatchObject([{ exact: "canary", before: expect.stringMatching(/during each $/), after: expect.stringMatching(/^ step/) }]);
    // Escape puts the field away, and the keyboard where it was.
    (await waitForButton("Comment on words in the page…")).click();
    await waitFor(() => expect(field()).toBeTruthy());
    field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Comment on words in the page…"));
    expect(field()).toBeNull();
  });

  it("by the shortcut: the words selected, or the field to type them in", async () => {
    await open();
    await waitForButton("Comment on words in the page…");
    shortcut({ getModifierState: () => true }); // AltGr, typing a letter
    shortcut({ shiftKey: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(field()).toBeNull();
    select("Shipyard run link");
    expect(shortcut()).toBe(true);
    await waitFor(() => expect(quoted()).toBe("Shipyard run link"));
    expect(field()).toBeNull();
    selectedNow()!.removeAllRanges();
    shortcut();
    await waitFor(() => expect(document.activeElement).toBe(field()));
    // Open already, and left for the box: back to it.
    box().focus();
    shortcut();
    await waitFor(() => expect(document.activeElement).toBe(field()));
  });

  it.each([
    ["too many of them", { from: "Confirm the", to: "10% of the" }, "That's too much to comment on: choose at most 300 characters."],
    ["a link they can't see among them", { from: "ask", to: "first" }, "Part of that is a link you can't see: choose the words beside it."],
    ["a part of one", { from: "restricted" }, "Part of that is a link you can't see: choose the words beside it."],
    ["an image that has none", { from: "Beside", to: "graph" }, "Part of that is an image with no words: choose the words beside it."],
    ["the same again, with the same around them", { from: "exactly" }, "The page has those words again, with the same text around them: choose more of it."],
  ])("says why not, there, of %s", async (_what, { from, to }: { from: string; to?: string }, why) => {
    const twice = "The very same long sentence, written out exactly as it was before it.\n\n".repeat(3);
    const { client } = clientWith({ ui_page: pageAs((text) => `${text}\nThen ask [restricted page] first.\n\nBeside ![](i.png) it, a graph.\n\n${twice}`) });
    await open(client);
    await waitForButton("Comment on words in the page…");
    select(from, to);
    await waitFor(() => expect(float()?.textContent).toBe(why));
    expect(float()!.querySelector("button")).toBeNull();
    // By the shortcut neither: it asks for others.
    shortcut();
    await waitFor(() => expect(field()).toBeTruthy());
    expect(quoted()).toBeUndefined();
  });

  it("by a selection made before the page could say who may comment", async () => {
    const caps = await clientWith().client.call("ui_capabilities");
    let known = () => {};
    const { client } = clientWith({ ui_capabilities: () => new Promise((r) => (known = () => r(caps))) });
    await open(client);
    select("Shipyard run link");
    await new Promise((r) => setTimeout(r, 200)); // long past the selection's own event
    expect(float()).toBeNull();
    known();
    await waitFor(() => expect(float()?.textContent).toBe("Comment"));
  });

  it("leaves no button or selection once they're chosen, where the browser keeps a selection as focus moves", async () => {
    await open();
    await waitForButton("Comment on words in the page…");
    select("Shipyard run link");
    await waitFor(() => expect(float()).toBeTruthy());
    const press = float()!.querySelector("button")!;
    for (const type of ["pointerdown", "pointerup", "click"]) press.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
    await waitFor(() => expect(quoted()).toBe("Shipyard run link"));
    await new Promise((r) => setTimeout(r, 200)); // past the wait after a press
    expect([float(), selectedNow()!.isCollapsed]).toEqual([null, true]);
  });

  it("not outside the page's text, while the pointer is down, or once nothing's selected", async () => {
    await open();
    await waitForButton("Comment on words in the page…");
    const settle = () => new Promise((r) => setTimeout(r, 200));
    selectedNow()!.selectAllChildren(section().querySelector("h2")!);
    document.dispatchEvent(new Event("selectionchange"));
    await settle();
    expect(float()).toBeNull();
    document.dispatchEvent(new Event("pointerdown"));
    select("Shipyard run link");
    await settle();
    expect(float()).toBeNull();
    document.dispatchEvent(new Event("pointerup"));
    await waitFor(() => expect(float()).toBeTruthy());
    selectedNow()!.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await waitFor(() => expect(float()).toBeNull());
  });

  it("not where the person can't comment: no button, field or shortcut", async () => {
    const caps = await clientWith().client.call<{ write_tools: string[] }>("ui_capabilities");
    const reader = clientWith({ ui_capabilities: () => ({ ...caps, write_tools: caps.write_tools.filter((t) => t !== "ui_comment") }), ui_comments: () => answer({ threads: [thread(1, { on: { words: "canary step", before: "", after: "" } })] }) });
    await open(reader.client);
    await waitFor(() => expect(threads()).toHaveLength(1));
    select("Shipyard run link");
    expect(shortcut()).toBe(false); // the browser's, not the page's
    await new Promise((r) => setTimeout(r, 200));
    expect(sessionStorage.length).toBe(0);
    expect([float(), field(), button("Comment on words in the page…")]).toEqual([null, null, undefined]);
    // Others' words they do see.
    expect(marked("dw-commented")).toEqual(["canary step"]);
  });
});

describe("the words comments are on", () => {
  const ON = (words: string, before = "", after = "") => ({ words, before, after });
  let scrolled: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    scrolled = vi.fn();
    vi.stubGlobal("scrollBy", scrolled);
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("are marked for the open ones alone, quoted for all, and gone from the page with it", async () => {
    const { client } = clientWith({
      ui_comments: () =>
        answer({ threads: [thread(1, { on: ON("Shipyard run link") }), thread(2, { open: false, resolved: { by: "sam", at: "2026-11-01T12:00:00.000Z" }, on: ON("5% of traffic") }), thread(3), thread(4, { on: ON("canary", "nothing there", "nor there") }), thread(5, { on: { gone: true } }), thread(6, { on: { gone: true, at: "ab".repeat(20) } })] }),
    });
    await open(client);
    await waitFor(() => expect(threads()).toHaveLength(5));
    await waitFor(() => expect(marked("dw-commented")).toEqual(["Shipyard run link"]));
    (await waitForButton("Show 1 resolved")).click();
    await waitFor(() => expect(threads()).toHaveLength(6));
    const by = (n: number) => threads().find((t) => t.textContent!.includes(`words ${n}`))!;
    expect([1, 2, 3].map((n) => by(n).querySelector("button.dw-comment-quote")?.textContent)).toEqual(["Shipyard run link", "5% of traffic", undefined]);
    // Words this page has more than once, with nothing to tell by, are quoted, with nowhere to go.
    expect(by(4).querySelector("blockquote")!.textContent).toBe("canary");
    expect(by(5).querySelector(".dw-comment-gone")!.textContent).toBe("On text that isn't on the page now");
    expect(by(6).querySelector(".dw-comment-gone")!.textContent).toBe("On text that isn't on the page now · the page as it was");
    expect(by(6).querySelector(".dw-comment-gone a")!.getAttribute("href")).toBe(`/p/${PAGE}/version/${"ab".repeat(20)}`);
    expect(marked("dw-commented")).toEqual(["Shipyard run link"]);
    leave();
    await waitFor(() => expect(marked("dw-commented")).toEqual([]));
  });

  it("are gone to from the quote, opening what they're folded in", async () => {
    const { client } = clientWith({ ui_page: pageAs((text) => `${text}\n<details>\n<summary>More</summary>\n\nHidden till opened.\n\n</details>\n`), ui_comments: () => answer({ threads: [thread(1, { on: ON("till opened") })] }) });
    await open(client);
    const quote = () => threads()[0]?.querySelector<HTMLButtonElement>("button.dw-comment-quote");
    await waitFor(() => expect(quote()).toBeTruthy());
    const fold = prose().querySelector("details")!;
    expect(fold.open).toBe(false);
    quote()!.click();
    expect(fold.open).toBe(true);
    expect(scrolled).toHaveBeenCalled();
    expect(document.activeElement!.textContent).toBe("Hidden till opened.");
    expect(marked("dw-shown")).toEqual(["till opened"]);
  });

  it("a click on them goes to the comment, unless it ends a selection or is on a link", async () => {
    const { client } = clientWith({ ui_comments: () => answer({ threads: [thread(1, { on: ON("Shipyard run link") }), thread(2, { on: ON("ADR-0002") })] }) });
    await open(client);
    await waitFor(() => expect(marked("dw-commented")).toEqual(["Shipyard run link", "ADR-0002"]));
    // As laid out: the first at (10, 10) to (90, 30), the second under it.
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
      const top = this.toString() === "ADR-0002" ? 100 : 10;
      return [{ left: 10, right: 90, top, bottom: top + 20 }] as never;
    });
    const click = (el: Element, x: number, y: number) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    const at = () => (document.activeElement as HTMLElement).dataset.comment;
    const p = prose().querySelector("p")!;
    click(p, 200, 15);
    expect(at()).toBeUndefined();
    select("canary: Shipyard");
    click(p, 20, 15);
    expect(at()).toBeUndefined();
    selectedNow()!.removeAllRanges();
    const link = prose().querySelector("a")!;
    link.addEventListener("click", (e) => e.stopImmediatePropagation(), { once: true });
    click(p.querySelector("a")!.parentElement!, 20, 15);
    expect(at()).toBe(thread(1).id);
    (document.activeElement as HTMLElement).blur();
    const inLink = new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 20, clientY: 105, metaKey: true });
    link.dispatchEvent(inLink);
    expect(at()).toBeUndefined();
  });

  it("are asked for again when a link they're in becomes one the reader can't see, though the page is the same version", async () => {
    let hidden = false;
    const { client, of } = clientWith({
      verify: () => ({ id: "rb-deploy-prod", applied: true, path: "knowledge/runbooks/deploy-production.md" }),
      ui_page: pageAs((t) => `${t}\n\nThen see ${hidden ? "[restricted page]" : "the Zebra plan"} for more.\n`, () => true),
      ui_comments: () => answer({ threads: [thread(1, { on: hidden ? { gone: true } : ON("the Zebra plan") })] }),
    });
    await open(client);
    await waitFor(() => expect(quoted(threads()[0])).toBe("the Zebra plan"));
    hidden = true;
    await askAgain();
    await waitFor(() => expect(threads()[0]!.textContent).toContain("On text that isn't on the page now"));
    expect(threads()[0]!.textContent).not.toContain("Zebra");
    expect(of("ui_comments")).toHaveLength(2);
  });

  it("are asked for again when the page is, though its text is the same: its title says which line of it is the title", async () => {
    let renamed = false;
    const { client, of } = clientWith({
      verify: () => ({ id: "rb-deploy-prod", applied: true, path: "knowledge/runbooks/deploy-production.md" }),
      ui_page: async (args) => ({ ...(await clientWith().client.call<object>("ui_page", args)), ...(renamed ? { title: "Rollout", version: "b".repeat(40) } : {}) }),
      ui_comments: () => answer({ threads: [thread(1, { on: renamed ? { gone: true } : ON("Shipyard run link") })] }),
    });
    await open(client);
    await waitFor(() => expect(quoted(threads()[0])).toBe("Shipyard run link"));
    renamed = true;
    await askAgain();
    await waitFor(() => expect(threads()[0]!.textContent).toContain("On text that isn't on the page now"));
    expect(of("ui_comments")).toHaveLength(2);
  });

  it.each([["", "gone"], ["gone", "back"]])("are asked for again when the page changes where it is (%s → %s)", async (was, is) => {
    let now = was;
    const { client, of } = clientWith({
      verify: () => ({ id: "rb-deploy-prod", applied: true, path: "knowledge/runbooks/deploy-production.md" }),
      ui_page: async (args) => ({ ...((await pageAs((t) => (now === "gone" ? t.replace("Shipyard run link", "link") : t))(args)) as object), version: `${now}`.padEnd(40, "0") }),
      ui_comments: () => answer({ threads: [thread(1, { on: now === "gone" ? { gone: true } : ON("Shipyard run link") })] }),
    });
    await open(client);
    const shown = () => [quoted(threads()[0]), threads()[0]?.textContent?.includes("On text that isn't on the page now")];
    const as = (now: string) => (now === "gone" ? [undefined, true] : ["Shipyard run link", false]);
    await waitFor(() => expect(shown()).toEqual(as(was)));
    now = is;
    await askAgain();
    await waitFor(() => expect(shown()).toEqual(as(is)));
    expect(of("ui_comments")).toHaveLength(2);
  });

  it("are found again when the page's nodes change under them", async () => {
    const { client } = clientWith({ ui_comments: () => answer({ threads: [thread(1, { on: ON("Shipyard run link") })] }) });
    await open(client);
    await waitFor(() => expect(marked("dw-commented")).toEqual(["Shipyard run link"]));
    const li = [...prose().querySelectorAll("li")].find((l) => l.textContent!.includes("run link"))!;
    li.innerHTML = "Post the <span>Ship</span><span>yard run</span> link in <code>#deploys</code>.";
    await waitFor(() => expect(marked("dw-commented")).toEqual(["Shipyard run link"]));
    li.textContent = "Post it.";
    await waitFor(() => expect(marked("dw-commented")).toEqual([]));
    // Quoted still, with nowhere to go: once the page has been read again.
    await waitFor(() => expect(threads()[0]!.querySelector("blockquote")?.textContent).toBe("Shipyard run link"));
  });

  it("are quoted where the browser can't mark them", async () => {
    vi.stubGlobal("Highlight", undefined);
    const { client } = clientWith({ ui_comments: () => answer({ threads: [thread(1, { on: ON("Shipyard run link") })] }) });
    await open(client);
    await waitFor(() => expect(threads()[0]?.querySelector("button.dw-comment-quote")).toBeTruthy());
    expect(marked("dw-commented")).toEqual([]);
  });
});
