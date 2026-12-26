import { readFileSync } from "node:fs";
import { DocsworthError } from "@docsworth/ui";
import { describe, expect, it, vi } from "vitest";
import { answer, askAgain, box, button, clientWith, container, file, leave, marked, open, pageAs, section, select, servingAcme, stored, thread, threads, type, waitFor, waitForButton, withHighlights } from "./comment-app.js";

// The box while it's on words of the page, and each thing that can change under it: the page, the
// comments, the session, the words themselves. What's typed is never lost, and words never turn into a
// comment on the whole page unless the person says so.

servingAcme();
withHighlights();

const WORDS = "5% of traffic";
const NOT_NOW = "The page doesn't have these words now, or has them more than once with nothing to tell which. Choose others, or comment on the page.";
const form = () => section().querySelector<HTMLElement>(".dw-comment-box")!;
const quoted = () => form().querySelector(".dw-comment-quote")?.textContent;
const note = () => form().querySelector(".dw-comment-on .dw-note")?.textContent;
const post = () => form().querySelector<HTMLButtonElement>("[type=submit]")!;
const on = () => (JSON.parse(readFileSync(file(), "utf8")) as { comments: { on?: { exact: string; version: string } }[] }).comments.map((c) => c.on?.exact);
async function choose(words: string, text?: string) {
  await waitForButton("Comment on words in the page…");
  select(words);
  await waitFor(() => expect(section().querySelector(".dw-comment-float button")).toBeTruthy());
  section().querySelector<HTMLButtonElement>(".dw-comment-float button")!.click();
  await waitFor(() => expect(quoted()).toBe(words));
  if (text !== undefined) {
    type(box(), text);
    await waitFor(() => expect(post().disabled).toBe(false));
  }
}
const verified = { verify: () => ({ id: "rb-deploy-prod", applied: true, path: "knowledge/runbooks/deploy-production.md" }) };

describe("the page changes while words are chosen", () => {
  it("and still has them: they're sent as of the page as it is now", async () => {
    let changed = false;
    // The words moved, and the version is another: the server is sent the one shown.
    const { client, of } = clientWith({ ...verified, ui_comment: () => ({ id: "rb-deploy-prod", action: "add", comment: "0".repeat(16), applied: true, path: "x" }), ui_page: async (args) => ({ ...((await pageAs((t) => `Moved down.\n\n${t}`, () => changed)(args)) as object), ...(changed ? { version: "b".repeat(40) } : {}) }) });
    await open(client);
    await choose(WORDS, "Still?");
    changed = true;
    await askAgain();
    await waitFor(() => expect(container.textContent).toContain("Moved down."));
    await waitFor(() => expect(marked("dw-chosen")).toEqual([WORDS]));
    expect([quoted(), box().value, note()]).toEqual([WORDS, "Still?", undefined]);
    await waitFor(() => expect(post().disabled).toBe(false));
    post().click();
    await waitFor(() => expect(of("ui_comment")).toMatchObject([{ action: "add", text: "Still?", on: { exact: WORDS, version: "b".repeat(40) } }]));
  });

  it("and doesn't have them: it says so, sends nothing, and goes on the page only when told to", async () => {
    let changed = false;
    const { client, of } = clientWith({ ...verified, ui_page: pageAs((t) => t.replace(WORDS, "a tenth of it"), () => changed) });
    await open(client);
    await choose(WORDS, "Still?");
    changed = true;
    await askAgain();
    await waitFor(() => expect(note()).toBe(NOT_NOW));
    expect([quoted(), box().value, post().disabled]).toEqual([WORDS, "Still?", true]);
    expect(form().querySelector("button.dw-comment-quote")).toBeNull(); // nowhere to go
    form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 50));
    expect(of("ui_comment")).toEqual([]);
    // Left and come back to: the same.
    leave();
    await open(client);
    await waitFor(() => expect(note()).toBe(NOT_NOW));
    expect(box().value).toBe("Still?");
    button("Comment on the page instead")!.click();
    await waitFor(() => expect(quoted()).toBeUndefined());
    await waitFor(() => expect(document.activeElement).toBe(box()));
    expect(box().value).toBe("Still?");
    await waitFor(() => expect(post().disabled).toBe(false));
    post().click();
    await waitFor(() => expect(stored()).toHaveLength(1));
    expect(on()).toEqual([undefined]);
    await waitFor(() => expect(sessionStorage.length).toBe(0)); // once the answer is back
  });

  it("and a link in them becomes one they can't see: the words chosen stay theirs, and aren't sent", async () => {
    let hidden = false;
    const { client, of } = clientWith({ ...verified, ui_page: pageAs((t) => `${t}\n\nThen see ${hidden ? "[restricted page]" : "the Zebra plan"} for more.\n`, () => true) });
    await open(client);
    await choose("the Zebra plan", "Still?");
    hidden = true;
    await askAgain();
    await waitFor(() => expect(note()).toBe(NOT_NOW));
    expect([quoted(), box().value, post().disabled]).toEqual(["the Zebra plan", "Still?", true]);
    expect(of("ui_comment")).toEqual([]);
  });

  it("unseen here: the server refuses, everything stays, and it can go on the page instead", async () => {
    // As if the page had been saved elsewhere since: what's shown is of another version than the server's.
    const { client } = clientWith({ ui_page: async (args) => ({ ...((await pageAs((t) => t)(args)) as object), version: "c".repeat(40) }) });
    await open(client);
    await choose(WORDS, "Still?");
    post().click();
    await waitFor(() => expect(form().querySelector("[role=alert]")?.textContent).toContain("the page has changed since you chose those words: reload it and choose them again, or comment on the page instead"));
    expect([quoted(), box().value]).toEqual([WORDS, "Still?"]);
    expect(stored()).toEqual([]);
    button("Comment on the page instead")!.click();
    await waitFor(() => expect(quoted()).toBeUndefined());
    post().click();
    await waitFor(() => expect(on()).toEqual([undefined]));
  });
});

describe("something else changes while words are chosen", () => {
  it("others are selected: they take the place of the first, and the text stays", async () => {
    await open();
    await choose(WORDS, "Still?");
    await choose("Shipyard run link");
    expect(box().value).toBe("Still?");
    await waitFor(() => expect(marked("dw-chosen")).toEqual(["Shipyard run link"]));
    post().click();
    await waitFor(() => expect(stored()).toHaveLength(1));
    expect(on()).toEqual(["Shipyard run link"]);
  });

  it("they're taken off: the text stays, on the page, and is so when come back to", async () => {
    const { client } = clientWith();
    await open(client);
    await choose(WORDS, "Still?");
    button("Comment on the page instead")!.click();
    await waitFor(() => expect(quoted()).toBeUndefined());
    leave();
    await open(client);
    await waitFor(() => expect(box().value).toBe("Still?"));
    expect(quoted()).toBeUndefined();
  });

  it("the page is left: words and text are there on coming back, with no text yet too", async () => {
    const { client } = clientWith();
    await open(client);
    await choose(WORDS);
    leave();
    await open(client);
    await waitFor(() => expect(quoted()).toBe(WORDS));
    type(box(), "Still?");
    leave();
    await open(client);
    await waitFor(() => expect(quoted()).toBe(WORDS));
    expect(box().value).toBe("Still?");
    // Emptied, the words stay; sent, neither does.
    type(box(), "");
    leave();
    await open(client);
    await waitFor(() => expect(quoted()).toBe(WORDS));
    type(box(), "Again");
    await waitFor(() => expect(post().disabled).toBe(false));
    post().click();
    await waitFor(() => expect(stored()).toHaveLength(1));
    await waitFor(() => expect(sessionStorage.length).toBe(0)); // once the answer is back
    leave();
    await open(client);
    await waitForButton("Comment on words in the page…");
    expect([quoted(), box().value]).toEqual([undefined, ""]);
  });

  it("nothing's typed yet: the session is kept alive for them, and no longer than they're chosen", async () => {
    const ticks = vi.spyOn(globalThis, "setInterval");
    const over = vi.spyOn(globalThis, "clearInterval");
    try {
      const { client } = clientWith();
      await open(client);
      const mine = () => ticks.mock.calls.flatMap(([, ms], i) => (ms === 10 * 60_000 ? [ticks.mock.results[i]!.value as unknown] : []));
      await waitForButton("Comment on words in the page…");
      expect(mine()).toEqual([]);
      await choose(WORDS);
      await waitFor(() => expect(mine()).toHaveLength(1));
      button("Comment on the page instead")!.click();
      await waitFor(() => expect(over.mock.calls.map(([id]) => id)).toContain(mine()[0]));
    } finally {
      ticks.mockRestore();
      over.mockRestore();
    }
  });

  it("the session ends: neither comes back, which is said once", async () => {
    await open(clientWith().client);
    await choose(WORDS);
    leave();
    const { client } = clientWith(); // as after a reload, once the server has restarted
    await open(client);
    await waitFor(() => expect(section().textContent).toContain("What you'd chosen here can't be restored: this tab's session with the server has ended since."));
    expect(quoted()).toBeUndefined();
    expect(Object.values({ ...sessionStorage }).join()).not.toContain("traffic");
    leave();
    await open(client);
    await waitForButton("Comment on words in the page…");
    expect(section().textContent).not.toContain("can't be restored");
    await choose(WORDS, "typed too");
    leave();
    await open(clientWith().client);
    await waitFor(() => expect(section().textContent).toContain("What you'd typed here can't be restored"));
  });

  it("new comments arrive, and sending fails: neither touches it", async () => {
    let now = answer({ checking: true });
    const { client } = clientWith({ ui_comments: () => now, ui_comment: () => Promise.reject(new DocsworthError("unavailable", "other comments kept landing while this one was written; try again")) });
    await open(client);
    await choose(WORDS, "Still?");
    now = answer({ threads: [thread(1, { on: { words: WORDS, before: "", after: "" } })] });
    await waitFor(() => expect(threads()).toHaveLength(1));
    expect([quoted(), box().value]).toEqual([WORDS, "Still?"]);
    await waitFor(() => expect(marked("dw-commented")).toEqual([WORDS]));
    post().click();
    await waitFor(() => expect(form().querySelector("[role=alert]")?.textContent).toContain("other comments kept landing"));
    expect([quoted(), box().value]).toEqual([WORDS, "Still?"]);
    leave();
    await open(client);
    await waitFor(() => expect([quoted(), box().value]).toEqual([WORDS, "Still?"]));
  });

  it("other words chosen while the first are being sent stay chosen", async () => {
    let land = () => {};
    const { client, of } = clientWith({ ui_comment: () => new Promise((r) => (land = () => r({ id: "rb-deploy-prod", action: "add", comment: "0".repeat(16), applied: true, path: "x" }))) });
    await open(client);
    await choose(WORDS, "First");
    post().click();
    await waitFor(() => expect(of("ui_comment")).toHaveLength(1));
    await choose("Shipyard run link");
    land();
    await waitFor(() => expect(box().value).toBe(""));
    expect(quoted()).toBe("Shipyard run link");
    leave();
    await open(client);
    await waitFor(() => expect([quoted(), box().value]).toEqual(["Shipyard run link", ""]));
  });

  it("other words and text, put there by a view opened since, outlast a first send that lands late", async () => {
    let land = () => {};
    const { client, of } = clientWith({ ui_comment: () => new Promise((r) => (land = () => r({ id: "rb-deploy-prod", action: "add", comment: "0".repeat(16), applied: true, path: "x" }))) });
    await open(client);
    await choose(WORDS, "First");
    post().click();
    await waitFor(() => expect(of("ui_comment")).toHaveLength(1));
    leave();
    await open(client);
    await waitFor(() => expect([quoted(), box().value]).toEqual([WORDS, "First"]));
    await choose("Shipyard run link", "Second");
    land();
    await new Promise((r) => setTimeout(r, 100)); // the first view's, which draws nothing now
    leave();
    await open(client);
    await waitFor(() => expect([quoted(), box().value]).toEqual(["Shipyard run link", "Second"]));
  });

  it.each<[string, (land: () => Promise<void>) => Promise<void>]>([
    ["before it lands", async (land) => (type(box(), "First, and more"), land())],
    ["after it lands", async (land) => (await land(), type(box(), "First, and more"))],
    ["after it lands, the box emptied before", async (land) => (type(box(), ""), await land(), type(box(), "First, and more"))],
  ])("the words stay with a newer text on them, typed %s, when a first send lands late", async (_when, retype) => {
    let land = () => {};
    const { client, of } = clientWith({ ui_comment: () => new Promise((r) => (land = () => r({ id: "rb-deploy-prod", action: "add", comment: "0".repeat(16), applied: true, path: "x" }))) });
    await open(client);
    await choose(WORDS, "First");
    post().click();
    await waitFor(() => expect(of("ui_comment")).toHaveLength(1));
    leave();
    await open(client);
    await waitFor(() => expect([quoted(), box().value]).toEqual([WORDS, "First"]));
    await retype(async () => {
      land();
      await new Promise((r) => setTimeout(r, 100)); // the first view's, which draws nothing now
    });
    expect([quoted(), box().value]).toEqual([WORDS, "First, and more"]);
    leave();
    await open(client);
    await waitFor(() => expect([quoted(), box().value]).toEqual([WORDS, "First, and more"]));
  });

  it.each<[string, (land: () => Promise<void>, client: ReturnType<typeof clientWith>["client"]) => Promise<void>]>([
    ["and it lands", async (land) => {
      await choose(WORDS);
      await land();
      await waitFor(() => expect([quoted(), box().value]).toEqual([WORDS, ""]));
    }],
    ["and it lands once that view has gone", async (land) => {
      await choose(WORDS);
      leave();
      await new Promise((r) => setTimeout(r, 50)); // an effect's cleanup runs a frame after its view goes
      await land();
    }],
    ["in a view opened since, and it lands", async (land, client) => {
      leave();
      await open(client);
      await waitFor(() => expect([quoted(), box().value]).toEqual([WORDS, "First"]));
      type(box(), "");
      await choose(WORDS);
      await land();
      expect([quoted(), box().value]).toEqual([WORDS, ""]);
    }],
  ])("the same words, chosen again while they're being sent %s, are kept for the next", async (_how, again) => {
    let land = () => {};
    const { client, of } = clientWith({ ui_comment: () => new Promise((r) => (land = () => r({ id: "rb-deploy-prod", action: "add", comment: "0".repeat(16), applied: true, path: "x" }))) });
    await open(client);
    await choose(WORDS, "First");
    post().click();
    await waitFor(() => expect(of("ui_comment")).toHaveLength(1));
    await again(async () => {
      land();
      await new Promise((r) => setTimeout(r, 100));
    }, client);
    leave();
    await open(client);
    await waitFor(() => expect([quoted(), box().value]).toEqual([WORDS, ""]));
  });

  it("a reply and an edit are on nothing of their own", async () => {
    const { client, of } = clientWith();
    await open(client);
    await choose(WORDS, "First");
    post().click();
    (await waitForButton("Reply")).click();
    await waitFor(() => expect(box(threads()[0])).toBeTruthy());
    expect(threads()[0]!.querySelector(".dw-comment-box .dw-comment-quote")).toBeNull();
    type(box(threads()[0]), "Yes");
    const reply = () => threads()[0]!.querySelector<HTMLButtonElement>("[type=submit]")!;
    await waitFor(() => expect(reply().disabled).toBe(false));
    reply().click();
    await waitFor(() => expect(stored()).toHaveLength(2));
    expect(of("ui_comment").map((a) => "on" in a)).toEqual([true, false]);
  });
});
