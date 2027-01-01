import { type CommentThread, DocsworthClient, DocsworthError, type ForYouItem, pageRoute } from "@docsworth/ui";
import { beforeEach, describe, expect, it } from "vitest";
import { answer, askAgain, box, button, byline, clientWith, container, leave, open, type Over, PAGE, prose, section, select, send, servingAcme, shortcut, stored, thread, threads, TOKEN, type, waitFor, waitForButton, withHighlights } from "./comment-app.js";

// A problem with a page, or with a step of it, said from the page in the web app (a comment marked as one), and
// where the page, Verify, the overview and "For you" say that it's still open. On a real `docsworth serve` of a
// folder; what other people and agents wrote is given in its place, as a server on GitHub answers.

servingAcme();
withHighlights();

const ASKS = "What did you try, and what happened?";
let caps: Record<string, unknown> & { write_tools: string[] };
beforeEach(async () => {
  caps ??= await clientWith().client.call<typeof caps>("ui_capabilities");
});
/** A server from before problem reports: it lists no such tool, and marks no thread. */
const older: Over = { ui_capabilities: () => ({ ...caps, write_tools: caps.write_tools.filter((t) => t !== "report_problem") }) };
/** A browser that keeps which steps are ticked. */
const keeping = () => ({ personal: { storage: localStorage, token: TOKEN, connected: () => true } });
const report = (n: number, over: Partial<CommentThread> = {}) => thread(n, { problem: true, ...over });
const reports = () => stored() as unknown as { text: string; problem?: true; agent?: true; on?: { exact: string }; resolved?: object[] }[];
const marked = () => section().querySelector<HTMLInputElement>(".dw-comment-problem input");
const banner = () => container.querySelector<HTMLElement>(".dw-problem");
const beside = () => container.querySelector<HTMLElement>(".dw-still-open");
/** What it says, its date and time as `WHEN`. */
const said = (el: HTMLElement | null) => el?.textContent!.replace(/\d{4}-\d\d-\d\d \d\d:\d\d/g, "WHEN");
const on = () => section().querySelector(".dw-comment-on .dw-comment-quote")?.textContent;
/** The first button of the page's that says `name`, wherever it is. */
const press = async (name: string) => (await waitForButton(name, () => container)).click();

describe("reporting a problem", () => {
  it("from the page's actions: one line in the comment box, marked, and the page says so until it's resolved", async () => {
    const c = clientWith();
    await open(c.client);
    await waitFor(() => expect(marked()!.checked).toBe(false));
    container.querySelector<HTMLElement>(".dw-more-toggle")!.click();
    await press("Report a problem");
    await waitFor(() => expect(document.activeElement).toBe(box()));
    expect(container.querySelector<HTMLElement>(".dw-more-panel")!.hidden).toBe(true);
    expect([marked()!.checked, box().placeholder, on()]).toEqual([true, ASKS, undefined]);
    expect(section().textContent).toContain("Agents that read the page are told that a problem is reported, not what you write.");
    expect(banner()).toBeNull();

    await send("`shipyard deploy` says *no such* command.", "Report it");
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(reports()).toMatchObject([{ text: "`shipyard deploy` says *no such* command.", problem: true }]);
    expect(reports()[0]).not.toHaveProperty("agent");
    expect(said(banner())).toMatch(/^Problem reported by .+, WHEN: \u201Cshipyard deploy says no such command\.\u201DSee it$/);
    expect(threads()[0]!.querySelector(".dw-comment-head")!.textContent).toMatch(/^Problem /);
    // The box is for the next comment, an ordinary one.
    expect([marked()!.checked, box().placeholder, box().value]).toEqual([false, "Comment on this page…", ""]);

    const link = banner()!.querySelector("a")!;
    expect(link.getAttribute("href")).toBe(`${pageRoute(PAGE)}#comment-${threads()[0]!.querySelector<HTMLElement>(".dw-comment")!.dataset.comment}`);
    link.focus(); // as a press on it does
    link.click();
    await waitFor(() => expect(document.activeElement).toBe(threads()[0]!.querySelector(".dw-comment")));

    button("Resolve", threads()[0])!.click();
    await waitFor(() => expect(banner()).toBeNull());
    button("Show 1 resolved")!.click();
    await waitFor(() => expect(threads()[0]!.textContent).toMatch(/^Resolved by .+Problem /));
    button("Reopen", threads()[0])!.click();
    await waitFor(() => expect(banner()).toBeTruthy());
    // All of it from the comments' own answer, never asked for what would taint the tab.
    expect(c.of("ui_comments").every((a) => JSON.stringify(a) === JSON.stringify({ id: PAGE }))).toBe(true);
  });

  it("is a choice in the box too, for a new thread alone, taken back as it was made", async () => {
    const c = clientWith();
    await open(c.client);
    await waitFor(() => expect(marked()).toBeTruthy());
    marked()!.click();
    await waitFor(() => expect(button("Report it")).toBeTruthy());
    marked()!.click();
    await waitFor(() => expect(button("Comment")).toBeTruthy());
    await send("Just a question");
    await waitFor(() => expect(threads()).toHaveLength(1));
    expect(c.of("ui_comment")).toEqual([{ id: PAGE, action: "add", text: "Just a question" }]);
    expect([banner(), beside(), threads()[0]!.querySelector(".dw-badge")]).toEqual([null, null, null]);
    for (const name of ["Reply", "Edit"]) {
      (await waitForButton(name, () => threads()[0])).click();
      await waitFor(() => expect(threads()[0]!.querySelector("textarea")).toBeTruthy());
      expect(threads()[0]!.querySelector(".dw-comment-problem")).toBeNull();
      button("Cancel", threads()[0])!.click();
      await waitFor(() => expect(threads()[0]!.querySelector("textarea")).toBeNull());
    }
  });

  it("from a step that didn't work: on that step's words, which are marked in the page, and the step isn't ticked", async () => {
    await open(clientWith().client, `/p/${PAGE}`, "Comments", keeping());
    await waitFor(() => expect(marked()).toBeTruthy());
    await press("Work through the steps");
    const failed = () => [...prose().querySelectorAll<HTMLElement>(".dw-step-failed")];
    await waitFor(() => expect(failed()).toHaveLength(4));
    failed()[1]!.click();
    await waitFor(() => expect(document.activeElement).toBe(box()));
    expect([marked()!.checked, on()]).toEqual([true, "Run shipyard deploy <service> --env prod --sha <commit>."]);
    // Another step, before anything's written: that one's words.
    failed()[3]!.click();
    await waitFor(() => expect(on()).toBe("Post the Shipyard run link in #deploys."));
    await send("There's no such channel", "Report it");
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(reports()).toMatchObject([{ problem: true, on: { exact: "Post the Shipyard run link in #deploys." } }]);
    expect(prose().querySelectorAll(".dw-step[aria-checked=true]")).toHaveLength(0);
    expect([marked()!.checked, on()]).toEqual([false, undefined]);
  });

  it("from a step with no words a comment can be on, is on the page: never on words chosen before for something else", async () => {
    const page = async (args: Record<string, unknown>) => {
      const real = await clientWith().client.call<Record<string, unknown>>("ui_page", args);
      return { ...real, content: "Some words.\n\n1. [restricted page]\n2. Then this.\n" };
    };
    const c = clientWith({ ui_page: page });
    await open(c.client, `/p/${PAGE}`, "Comments", keeping());
    await waitFor(() => expect(marked()).toBeTruthy());
    await waitFor(() => {
      select("Some words.");
      shortcut();
      expect(on()).toBe("Some words.");
    });
    await press("Work through the steps");
    await waitFor(() => expect(prose().querySelector(".dw-step-failed")).toBeTruthy());
    prose().querySelector<HTMLElement>(".dw-step-failed")!.click();
    await waitFor(() => expect(marked()!.checked).toBe(true));
    expect(on()).toBeUndefined();
  });

  it("with the page leaves what's written, and the words it's on, as they are; with nothing written, it's on the whole page", async () => {
    await open();
    await waitForButton("Comment on words in the page\u2026"); // words can be chosen
    const chosen = "Post the Shipyard run link in";
    await waitFor(() => {
      select(chosen); // anew each time: the page is drawn once more as its links arrive, and the shortcut follows a frame later
      shortcut();
      expect(on()).toBe(chosen);
    });
    type(box(), "Which channel?");
    await press("Report a problem");
    await waitFor(() => expect(marked()!.checked).toBe(true));
    expect([on(), box().value]).toEqual([chosen, "Which channel?"]);
    type(box(), "");
    await press("Report a problem");
    await waitFor(() => expect(on()).toBeUndefined());
    expect(marked()!.checked).toBe(true);
  });

  it("is kept with what's written over leaving the page, and stays where it's refused", async () => {
    let refuse = true;
    const c = clientWith({ ui_comment: () => (refuse ? Promise.reject(new DocsworthError("unavailable", "try again")) : undefined) });
    await open(c.client);
    await waitFor(() => expect(marked()).toBeTruthy());
    await press("Report a problem");
    await send("It hangs", "Report it");
    await waitFor(() => expect(section().textContent).toContain("try again"));
    expect([marked()!.checked, box().value]).toEqual([true, "It hangs"]);
    leave();
    await open(c.client);
    await waitFor(() => expect(box()?.value).toBe("It hangs"));
    expect(marked()!.checked).toBe(true);
    refuse = false;
    (await waitForButton("Report it")).click();
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(reports()).toMatchObject([{ text: "It hangs", problem: true }]);
    leave();
    await open(c.client);
    await waitFor(() => expect(marked()).toBeTruthy());
    expect([marked()!.checked, box().value]).toEqual([false, ""]);
  });

  it("said while a comment is on its way is the next one's: neither is sent as the other", async () => {
    let land!: () => void;
    const c = clientWith({ ui_comment: async (args) => (await new Promise<void>((r) => (land = r)), clientWith().client.call("ui_comment", args)) });
    await open(c.client);
    await send("Only a question");
    await waitFor(() => expect(land).toBeTruthy());
    await press("Report a problem");
    await waitFor(() => expect(marked()!.checked).toBe(true));
    land();
    await waitFor(() => expect(threads()).toHaveLength(1));
    expect(reports()[0]).not.toHaveProperty("problem");
    expect([marked()!.checked, box().value]).toEqual([true, ""]);
  });

  it("lets go of what was sent where the other half was chosen meanwhile", async () => {
    const lands: (() => void)[] = [];
    const c = clientWith({ ui_comment: async (args) => (await new Promise<void>((r) => lands.push(r)), clientWith().client.call("ui_comment", args)) });
    await open(c.client);
    // A report on its way, and words chosen for the next comment: that one isn't a report.
    await press("Report a problem");
    await send("It hangs", "Report it");
    await waitFor(() => expect(lands).toHaveLength(1));
    select("Shipyard");
    const float = () => container.querySelector<HTMLElement>(".dw-comment-float");
    (await waitForButton("Comment", () => float() ?? undefined)).click();
    await waitFor(() => expect(on()).toContain("Shipyard"));
    lands[0]!();
    await waitFor(() => expect(threads()).toHaveLength(1));
    expect([marked()!.checked, on()]).toEqual([false, expect.stringContaining("Shipyard")]);
    // Nor is it one once the page is left and opened again.
    leave();
    await open(c.client);
    await waitFor(() => expect(on()).toContain("Shipyard"));
    expect(marked()!.checked).toBe(false);
    // A comment on those words on its way, and a report of the page: it isn't on them.
    await send("Why this one?");
    await waitFor(() => expect(lands).toHaveLength(2));
    await press("Report a problem");
    lands[1]!();
    await waitFor(() => expect(threads()).toHaveLength(2));
    expect([marked()!.checked, on()]).toEqual([true, undefined]);
  });

  it("isn't offered by an older server, nor where the policy refuses it, and nothing else of it shows", async () => {
    for (const over of [older, { ui_capabilities: () => ({ ...caps, writes: false, writes_off: "off here" }) }]) {
      localStorage.clear();
      const c = clientWith(over);
      await open(c.client, `/p/${PAGE}`, "Comments", keeping());
      await waitFor(() => expect(c.of("ui_comments")).toHaveLength(1));
      await press("Work through the steps");
      await waitFor(() => expect(prose().querySelectorAll(".dw-step")).toHaveLength(4));
      expect(prose().querySelectorAll(".dw-step-failed")).toHaveLength(0);
      expect(button("Report a problem", container)).toBeUndefined();
      expect([marked(), banner(), beside()]).toEqual([null, null, null]);
      leave();
    }
    await open(clientWith(older).client);
    await send("As ever");
    await waitFor(() => expect(threads()).toHaveLength(1));
    expect(reports()[0]).not.toHaveProperty("problem");
  });
});

describe("a page with a problem reported", () => {
  /** The page, its comments those given. */
  const shows = async (list: CommentThread[], over: Over = {}, others = 0) => {
    const c = clientWith({ ui_comments: () => answer({ threads: list, others }), ...over });
    await open(c.client);
    await waitFor(() => expect(threads().length + others).toBeGreaterThan(0));
    await waitFor(() => expect(button("Edit", container)?.disabled ?? false).toBe(false));
    return c;
  };

  it.each<[string, CommentThread[], string]>([
    ["one", [report(1, { text: "It *hangs* at [step 3](deploy-production.md).\n\n- twice" })], "Problem reported by sam, WHEN: \u201CIt hangs at step 3. twice\u201DSee it"],
    ["one an agent wrote for someone", [report(1, { agent: true })], "Problem reported by an agent for sam, WHEN: \u201Cwords 1\u201DSee it"],
    ["several, with the latest", [report(3, { by: "bob" }), thread(2), report(1)], "2 problems reported, the latest by bob, WHEN: \u201Cwords 3\u201DSee the latest"],
    ["one whose text its reader can't see: that it's there, and no more", [report(1, { text: null, agent: true })], "Problem reported with this pageSee it"],
    ["several, the latest of them such a one", [report(2, { text: null }), report(1)], "2 problems reported with this pageSee the latest"],
    ["a long one: its first words", [report(1, { text: `${"word ".repeat(60)}` })], `Problem reported by sam, WHEN: \u201C${"word ".repeat(28)}\u2026\u201DSee it`],
    ["one with no words to show", [report(1, { text: "<!-- -->" })], "Problem reported by sam, WHENSee it"],
  ])("says so above its text: %s", async (_, list, says) => {
    await shows(list);
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(said(banner())).toBe(says);
    expect(banner()!.compareDocumentPosition(prose()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(banner()!.querySelector("a")!.hash).toBe(`#comment-${list[0]!.id}`);
    expect(byline().textContent).not.toContain("problem");
  });

  it("says nothing of one that's resolved, of a comment that isn't one, or that there are more its reader hasn't asked for", async () => {
    await shows([thread(2), report(1, { open: false, resolved: { by: "bob", at: "2026-11-01T13:00:00.000Z" } })], {}, 3);
    await waitFor(() => expect(section().textContent).toContain("3 more comments are for teams you're on"));
    expect([banner(), beside()]).toEqual([null, null]);
  });

  it("says who it's by on its thread, and that an agent wrote it", async () => {
    await shows([report(2, { agent: true, by: "bob" }), report(1), thread(3)]);
    const heads = threads().map((t) => said(t.querySelector(".dw-comment-head")));
    expect(heads).toEqual(["Problem bob WHEN · written by an agent", "Problem sam WHEN", "sam WHEN"]);
  });

  it("says so beside Verify, which leaves it open; Resolve there resolves it", async () => {
    // The folder's person is on no team, so the page's verify is its owner's server's answer.
    await open(clientWith({ verify: () => ({ applied: true, path: "knowledge/runbooks/deploy-production.md", status: "canonical" }) }).client);
    await waitFor(() => expect(marked()).toBeTruthy());
    await press("Report a problem");
    await send("It hangs", "Report it");
    await waitFor(() => expect(beside()).toBeTruthy());
    expect(beside()!.textContent).toBe("1 problem is still open: verifying the page doesn't resolve it. Resolve");
    const verify = [...container.querySelectorAll<HTMLElement>(".dw-verify")];
    expect(verify).toHaveLength(1);
    expect(beside()!.parentElement).toBe(verify[0]!.parentElement);
    await askAgain();
    await waitFor(() => expect(container.querySelector(".dw-more-panel")!.textContent).toContain("is canonical, reviewed today"));
    expect([Boolean(banner()), Boolean(beside()), reports()[0]!.resolved]).toEqual([true, true, undefined]);
    // The page is drawn anew, and the report asked for before isn't asked for again.
    await waitFor(() => expect(marked()).toBeTruthy());
    expect(marked()!.checked).toBe(false);
    const resolve = button("Resolve", beside()!)!;
    resolve.focus();
    resolve.click();
    await waitFor(() => expect(beside()).toBeNull());
    expect(banner()).toBeNull();
    expect(reports()[0]!.resolved).toHaveLength(1);
    // The keyboard goes on from beside where it was.
    await waitFor(() => expect(document.activeElement!.closest(".dw-more-panel, .dw-status-action")).toBeTruthy());
  });

  it("is said once where Verify is above the text: there, with what it says and the way to it", async () => {
    const real = await clientWith().client.call<Record<string, unknown>>("ui_page", { id: PAGE });
    for (const list of [[report(1, { agent: true })], [report(2, { text: null }), report(1)]]) {
      await shows(list, { ui_page: () => ({ ...real, can_verify: true, sla_state: "overdue" }) });
      await waitForButton("Resolve", () => beside() ?? container);
      expect(banner()).toBeNull();
      expect([...beside()!.querySelectorAll("li")].map(said)).toEqual(list.length === 1 ? ["\u201Cwords 1\u201D by an agent for sam WHEN · See it · Resolve"] : ["One whose text you can't see · See it · Resolve", "\u201Cwords 1\u201D by sam WHEN · See it · Resolve"]);
      expect([...beside()!.querySelectorAll("a")].map((a) => a.hash)).toEqual(list.map((t) => `#comment-${t.id}`));
      leave();
    }
  });

  it("lists several there, each with its own Resolve, the one pressed being the one resolved", async () => {
    const c = await shows([report(7), report(6, { text: null }), report(5, { agent: true, seen: "five" }), report(4), report(3), report(2), report(1)], { ui_comment: () => ({}) });
    await waitForButton("Resolve", () => beside() ?? container);
    expect([...beside()!.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["\u201Cwords 7\u201D by sam Resolve", "One whose text you can't see Resolve", "\u201Cwords 5\u201D by an agent for sam Resolve", "\u201Cwords 4\u201D by sam Resolve", "\u201Cwords 3\u201D by sam Resolve"]);
    expect(beside()!.textContent).toMatch(/^7 problems are still open: verifying the page doesn't resolve them\. .+The other 2 are under the page\.$/);
    beside()!.querySelectorAll("button")[2]!.click();
    await waitFor(() => expect(c.of("ui_comment")).toEqual([{ id: PAGE, action: "resolve", comment: report(5).id, seen: "five" }]));
  });

  it("says why there, where resolving it is refused, and has no Resolve for someone who can't", async () => {
    await shows([report(1)], { ui_comment: () => Promise.reject(new DocsworthError("unavailable", "this thread changed since you saw it")) });
    await waitFor(() => expect(beside()).toBeTruthy());
    (await waitForButton("Resolve", () => beside()!)).click();
    await waitFor(() => expect(beside()!.textContent).toContain("this thread changed since you saw it"));
    expect(button("Resolve", beside()!)!.disabled).toBe(false);
    leave();
    await shows([report(1)], { ui_capabilities: () => ({ ...caps, write_tools: ["verify"] }) });
    await waitFor(() => expect(beside()).toBeTruthy());
    expect(beside()!.querySelector("button")).toBeNull();
    expect(banner()).toBeTruthy(); // reading it takes no such right
  });

  it("is told of once: the comments are asked for one time as it opens", async () => {
    const c = await shows([report(1)]);
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(c.of("ui_comments")).toEqual([{ id: PAGE }]);
  });
});

describe("the overview", () => {
  it("says how many problems are reported with a page, among its open comments", async () => {
    await open();
    await waitFor(() => expect(marked()).toBeTruthy());
    await press("Report a problem");
    await send("It hangs", "Report it");
    await waitFor(() => expect(banner()).toBeTruthy());
    await send("A question");
    await waitFor(() => expect(threads()).toHaveLength(2));
    leave();
    await open(clientWith().client, "/", "Open comments");
    const list = [...container.querySelectorAll("h2")].find((h) => h.textContent === "Open comments")!.nextElementSibling!;
    expect(list.textContent).toMatch(/^Deploy to production · 1 problem reported, since today · 2 open · .+ 2026-11-02$/);
  });

  it("says in For you that it was a problem, before a comment on the same page", async () => {
    const item = (n: number, over: Partial<ForYouItem>): ForYouItem => ({ id: thread(n).id, mark: thread(n).mark, why: "team", by: "sam", at: "2026-11-01T12:00:00.000Z", ...over });
    const page = (id: string, title: string, items: ForYouItem[]) => ({ id, title, items });
    const c = clientWith({
      ui_for_you: () => ({ pages: [page("a", "One", [item(3, {}), item(1, { problem: true, agent: true })]), page("b", "Two", [item(2, { why: "named", problem: true })]), page("c", "Three", [item(5, { problem: true }), item(4, { why: "named" })]), page("d", "Four", [item(6, { problem: true, resolved: true }), item(7, {})])], others: [] }),
    });
    await open(c.client, "/", "For you", keeping());
    await waitFor(() => expect(container.querySelectorAll(".dw-for-you li")).toHaveLength(4));
    expect([...container.querySelectorAll(".dw-for-you li")].map((li) => li.textContent)).toEqual([
      "One · an agent for sam reported a problem with your team's page 2026-11-01 · and 1 more",
      "Two · sam reported a problem and named you 2026-11-01",
      "Three · sam named you 2026-11-01 · and 1 more",
      "Four · sam commented on your team's page 2026-11-01 · and 1 more",
    ]);
  });
});
