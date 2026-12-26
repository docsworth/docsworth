import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LinkedPage, LinksOut } from "@docsworth/ui";
import { beforeAll, describe, expect, it } from "vitest";
import { page } from "../../../test/helpers.js";
import { box, button, clientWith, container, marked, open, prose, root, section, select, servingAcme, shortcut, threads, type, waitFor, waitForButton, withHighlights } from "./comment-app.js";

// What helps while a page is read, against a real `docsworth serve` in local mode: a link's preview, a
// table sorted, with a comment on its words, and the list of shortcuts. An image opened full size is
// packages/ui's full-size.test.tsx.

servingAcme();
withHighlights();
beforeAll(() => {
  writeFileSync(
    join(root, "knowledge/onboarding/ports.md"),
    page(
      { id: "guide-ports", title: "Ports", type: "guide", owner_team: "devex" },
      "# Ports\n\nSee [roll back](../runbooks/rollback-deploy.md), [again](../runbooks/rollback-deploy.md#steps) and [the vault](../security/index.md).\n\n| Service | Port |\n| --- | --- |\n| web | 443 |\n| ledger | 8080 |\n| cache | 80 |\n\nThat is all of them.\n",
    ),
  );
});
const PORTS = "/p/guide-ports";
const read = (over = {}) => {
  const c = clientWith(over);
  return waitFor(() => c.client.call("ui_page", { id: "guide-ports" })).then(() => {
    c.calls.length = 0;
    return open(c.client, PORTS, "That is all of them").then(() => c);
  });
};
const link = (text: string) => [...prose().querySelectorAll("a")].find((a) => a.textContent === text)!;
const card = () => container.querySelector<HTMLElement>(".dw-peek");
const rest = (el: Element) => el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
const leave = (el: Element) => el.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }));
const linksTo = () => container.querySelector('.dw-rail [aria-label="Links to"]');
const rows = () => [...prose().querySelectorAll("tbody tr")].map((r) => r.firstElementChild!.textContent);
const sortBy = (header: string) => prose().querySelector<HTMLButtonElement>(`.dw-sort[aria-label="Sort by ${header}"]`)!.click();

describe("a link's preview", () => {
  it("is what the server says of the page, from the answer the rail asked for", async () => {
    const { calls, of } = await read();
    await waitFor(() => expect(linksTo()?.querySelector("li")).toBeTruthy());
    const asked = calls.length;
    for (const text of ["roll back", "again"]) {
      rest(link(text));
      await waitFor(() => expect(card()?.querySelector("b")?.textContent).toBe("Roll back a deploy"));
      expect(card()!.querySelector("p")!.textContent).toBe("Return a service to its previous version after a bad production deploy.");
      expect(card()!.textContent).toContain("platform");
      leave(link(text));
      await waitFor(() => expect(card()).toBeNull());
    }
    // The page's comments come by themselves; nothing else was asked for.
    expect(calls.slice(asked).map(([n]) => n).filter((n) => n !== "ui_comments")).toEqual([]);
    expect(of("ui_links_out")).toEqual([{ id: "guide-ports" }]);
    // The vault is a page they can't see: no link, so nothing to rest on.
    expect(prose().textContent).toContain("[restricted page]");
  });

  it("isn't there for another audience's page, even once the rail has shown it", async () => {
    const vault = { id: "rb-rollback-deploy", title: "For security", path: "knowledge/x.md", type: "guide", status: "canonical", owner_team: "security", last_verified: "2026-10-01", due: null, sla_state: "fresh", citable: true, description: "Theirs" } as LinkedPage;
    const answer = (over: Partial<LinksOut>): LinksOut => ({ pages: [], attachments: [], web: [], others: 0, ...over });
    await read({ ui_links_out: (a: Record<string, unknown>) => (a.all ? answer({ pages: [vault] }) : answer({ others: 1 })) });
    await waitFor(() => expect(linksTo()?.querySelector("button")).toBeTruthy());
    const quiet = async () => {
      rest(link("roll back"));
      await new Promise((r) => setTimeout(r, 600));
      expect(card()).toBeNull();
      expect(link("roll back").getAttributeNames()).toEqual(["href"]);
      leave(link("roll back"));
    };
    await quiet();
    linksTo()!.querySelector("button")!.click();
    await waitFor(() => expect(linksTo()!.textContent).toContain("For security"));
    await quiet();
  });
});

describe("a table sorted", () => {
  it("keeps a comment on the words it's on, and reads as the page does", async () => {
    await read();
    await waitForButton("Comment on words in the page…");
    select("8080");
    await waitFor(() => expect(section().querySelector(".dw-comment-float")?.textContent).toBe("Comment"));
    expect(shortcut()).toBe(true);
    await waitFor(() => expect(section().querySelector(".dw-comment-box .dw-comment-quote")?.textContent).toBe("8080"));
    type(box(), "Still this one?");
    await waitFor(() => expect(button("Comment", section().querySelector(".dw-comment-box")!)!.disabled).toBe(false));
    // By the keys the list gives for it, the one a Mac has and the one elsewhere.
    for (const [mod, text] of [["metaKey", "Still this one?"], ["ctrlKey", "And the page?"]] as const) {
      if (box().value !== text) type(box(), text);
      await waitFor(() => expect(button("Comment", section().querySelector(".dw-comment-box")!)!.disabled).toBe(false));
      box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", [mod]: true, bubbles: true, cancelable: true }));
      await waitFor(() => expect(threads().some((t) => t.textContent!.includes(text))).toBe(true));
      await waitFor(() => expect(box().value).toBe(""));
    }
    await waitFor(() => expect(threads()).toHaveLength(2));
    await waitFor(() => expect(marked("dw-commented")).toEqual(["8080"]));
    expect(rows()).toEqual(["web", "ledger", "cache"]);
    for (const want of [["cache", "web", "ledger"], ["ledger", "web", "cache"], ["web", "ledger", "cache"]]) {
      sortBy("Port");
      expect(rows()).toEqual(want);
      await new Promise((r) => setTimeout(r, 120)); // the page is read again once it has settled
      expect(marked("dw-commented")).toEqual(["8080"]);
      const range = [...(CSS.highlights as unknown as Map<string, Set<Range>>).get("dw-commented")!][0]!;
      expect((range.startContainer.parentElement as Element).closest("tr")!.firstElementChild!.textContent).toBe("ledger");
    }
  });

  it("refuses words from rows the page has apart, and says what to do", async () => {
    await read();
    await waitForButton("Comment on words in the page…");
    sortBy("Port"); // cache, web, ledger: web and ledger are together on the page too, cache and web aren't
    select("cache", "443");
    await waitFor(() => expect(section().querySelector(".dw-comment-float")?.textContent).toBe("The page has those rows apart: this table is sorted. Put it back in the page's order, or choose words in one row."));
    select("web", "8080");
    await waitFor(() => expect(section().querySelector(".dw-comment-float")?.textContent).toBe("Comment"));
    section().querySelector<HTMLButtonElement>(".dw-comment-float button")!.click();
    await waitFor(() => expect(section().querySelector(".dw-comment-box .dw-comment-quote")?.textContent?.replace(/\s+/g, " ")).toBe("web 443 ledger 8080"));
  });
});

describe("the list of shortcuts", () => {
  const help = (target: EventTarget = document.body) => {
    const e = new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true, cancelable: true });
    target.dispatchEvent(e);
    return e.defaultPrevented;
  };
  it("opens with `?` on any page, not from the comment being written, and is in Settings", async () => {
    await read();
    await waitFor(() => expect(box()).toBeTruthy());
    expect(help(box())).toBe(false);
    expect(help()).toBe(true);
    await waitFor(() => expect(container.querySelector("dialog.dw-dialog")?.textContent).toContain("Comment on the words you've selected"));
    const listed = container.querySelector("dialog .dw-shortcuts")!.textContent;
    container.querySelector<HTMLDialogElement>("dialog.dw-dialog")!.close();
    await waitFor(() => expect(container.querySelector("dialog.dw-dialog")).toBeNull());
    container.querySelector<HTMLAnchorElement>('a[href="/settings"]')!.click();
    await waitFor(() => expect(container.querySelector(".dw-shortcuts")?.textContent).toBe(listed));
  });
});
