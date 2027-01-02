import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memoryStorage } from "../src/boot.js";
import { answer, box, clientWith, container, open, PAGE, prose, root, section, servingAcme, TOKEN, type, waitFor } from "./comment-app.js";

// "It worked" in the web app, against a real `docsworth serve` in local mode, writing real files: asked once every step is ticked, or
// from More; shown under the page's date; and taken back.

servingAcme();
const file = () => join(root, `.knowledge/comments/followed/${PAGE}.json`);
afterEach(() => rmSync(file(), { force: true }));

const keeping = () => ({ personal: { storage: memoryStorage(), token: TOKEN, connected: () => true } });
const buttonIn = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === text);
const press = async (text: string) => {
  await waitFor(() => expect(buttonIn(text)).toBeTruthy());
  buttonIn(text)!.click();
};
const line = () => container.querySelector(".dw-followed")?.textContent;
const asked = () => container.querySelector(".dw-it-worked")?.textContent;
const ticks = () => [...prose().querySelectorAll<HTMLElement>(".dw-step")];

describe("someone who followed a page", () => {
  it("is asked whether it worked once the last step is ticked, says so, and can take it back", async () => {
    await open(clientWith().client, `/p/${PAGE}`, "Comments", keeping());
    await press("Work through the steps");
    await waitFor(() => expect(ticks()).toHaveLength(4));
    for (const i of [0, 1, 2]) ticks()[i]!.click();
    await waitFor(() => expect(container.textContent).toContain("3 of 4 steps done."));
    expect(asked()).toBeUndefined();
    ticks()[3]!.click();
    await waitFor(() => expect(asked()).toBe("Did it work?It workedSomething didn'tSaying so shows your name and the day to everyone who can see this page."));
    expect(line()).toBeUndefined();
    await press("It worked");
    await waitFor(() => expect(line()).toMatch(/^.+ followed this page as it is now on 2026-11-02, and it worked\.$/));
    // Said on a day gone by (the server's clock is pinned), so they may say it again.
    expect(asked()).toBe("You said on 2026-11-02 that it worked.It worked againTake it back");
    expect(JSON.parse(readFileSync(file(), "utf8")).followed).toMatchObject([{ on: "2026-11-02", acl: "internal" }]);
    // The page is as it was: nothing of it says that it was verified.
    expect(container.querySelector(".dw-byline, .dw-page-head, .dw-reading")!.textContent).toContain("verified 2026-10-15");
    await press("Take it back");
    await waitFor(() => expect(line()).toBeUndefined());
    expect(asked()).toBe("Did it work?It workedSomething didn'tSaying so shows your name and the day to everyone who can see this page.");
  });

  it("can say so from More with no step ticked, and is taken to the comments for what didn't", async () => {
    await open(clientWith().client, `/p/${PAGE}`, "Comments", keeping());
    await press("I followed this, and it worked");
    await waitFor(() => expect(asked()).toContain("Did it work?"));
    expect(existsSync(file())).toBe(false); // asked, and not said by opening the question
    await press("Something didn't");
    await waitFor(() => expect(section().querySelector<HTMLInputElement>(".dw-comment-problem input")!.checked).toBe(true));
    expect(existsSync(file())).toBe(false);
  });

  it("is told where the page changed since they opened it, and nothing's said", async () => {
    await open(clientWith({ ui_page: async (args) => ({ ...(await clientWith().client.call<object>("ui_page", args)), version: "0".repeat(40) }) }).client, `/p/${PAGE}`, "Comments", keeping());
    await press("I followed this, and it worked");
    await press("It worked");
    await waitFor(() => expect(container.querySelector(".dw-it-worked")!.textContent).toContain("changed since you opened it, so what you followed isn't what it says now; reload it"));
    expect(line()).toBeUndefined();
  });
});

describe("whoever reads the page", () => {
  it.each([
    [{ now: { people: 3, last: { by: "pat", on: "2026-10-28" }, mine: undefined } }, "3 people followed this page as it is now, and it worked: last pat, on 2026-10-28."],
    [{ now: { people: 20, more: true as const, last: { by: "pat", on: "2026-10-28" } } }, "20 or more people followed this page as it is now, and it worked: last pat, on 2026-10-28."],
    [{ before: { by: "pat", on: "2026-09-14" } }, "Last followed on 2026-09-14 by pat, before its text last changed."],
  ])("is told who followed it: %j", async (followed, said) => {
    await open(clientWith({ ui_comments: () => answer({ followed }) }).client);
    await waitFor(() => expect(line()).toBe(said));
  });

  it("is told beside Verify too, where they're asked whether it's still true", async () => {
    await open(clientWith({ ui_comments: () => answer({ followed: { now: { people: 1, last: { by: "pat", on: "2026-10-28" } } } }) }).client);
    await waitFor(() => expect(container.querySelector(".dw-verify")!.parentElement!.querySelector(".dw-followed")?.textContent).toBe("pat followed this page as it is now on 2026-10-28, and it worked."));
  });

  it("isn't shown an answer from before someone said so: one on its way is let go", async () => {
    // The first answer is there; the next, asked for as a comment is sent, is made now and comes after they've said that it worked.
    let asks = 0;
    let arrive: (() => void) | undefined;
    const c = clientWith({
      ui_comments: async () => {
        if (++asks !== 2) return undefined; // the server's own
        const early = answer({ threads: [] });
        await new Promise<void>((r) => (arrive = r));
        return early;
      },
      ui_comment: () => ({ id: PAGE, action: "add", comment: "0".repeat(16) }),
    });
    await open(c.client, `/p/${PAGE}`, "Comments", keeping());
    await press("I followed this, and it worked");
    await waitFor(() => expect(asked()).toBeTruthy());
    type(box(), "Hm.");
    await waitFor(() => expect(buttonIn("Comment")!.disabled).toBe(false));
    await press("Comment");
    await waitFor(() => expect(arrive).toBeTruthy());
    // As soon as what they said is on the page, before anything that waits for the page to be drawn.
    const drawn = new MutationObserver(() => line() && (drawn.disconnect(), arrive!()));
    drawn.observe(container, { childList: true, subtree: true, characterData: true });
    const lines: (string | undefined)[] = [];
    await press("It worked");
    await waitFor(() => expect(line()).toMatch(/followed this page as it is now/));
    for (let i = 0; i < 60; i++) lines.push(await new Promise<string | undefined>((r) => setTimeout(() => r(line()), 5)));
    expect(lines.filter((l) => l === undefined)).toEqual([]);
    expect(line()).toMatch(/followed this page as it is now/);
  });

  it.each([
    [{}, /Anyone who can read acme\/knowledge on GitHub can see your name and the day\.$/],
    [{ takes_guests: true }, /Anyone who can read acme\/knowledge on GitHub can see your name and the day, and so can guests of a team server on the pages they see\.$/],
  ])("says that anyone who can read the repository on GitHub sees it, where it's kept there, and guests where it takes them: %j", async (more, told) => {
    const real = await clientWith().client.call<object>("ui_capabilities");
    await open(clientWith({ ui_capabilities: () => ({ ...real, mode: "github", login: "pat", repo: "acme/knowledge", ...more }) }).client, `/p/${PAGE}`, "Comments", keeping());
    await press("I followed this, and it worked");
    await waitFor(() => expect(asked()).toMatch(told));
  });

  it("isn't asked where the server has no such tool, or they may not comment", async () => {
    const caps = { mode: "local", login: "x", org: "local", repo: null, knowledge_root: "knowledge", writes: true, write_tools: ["ui_comment", "report_problem"], teams: [], pro: [] };
    await open(clientWith({ ui_capabilities: () => caps }).client, `/p/${PAGE}`, "Comments", keeping());
    await waitFor(() => expect(buttonIn("Report a problem")).toBeTruthy());
    expect(buttonIn("I followed this, and it worked")).toBeUndefined();
  });
});
