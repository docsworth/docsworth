import { readFileSync, writeFileSync } from "node:fs";
import { type CommentThread, DocsworthClient, DocsworthError } from "@docsworth/ui";
import { render } from "preact";
import { describe, expect, it, vi } from "vitest";
import { answer, box, button, byline, clientWith, container, file, open, origin, PAGE, section, send, servingAcme, stored, thread, threads, TOKEN, type, waitFor, waitForButton } from "./comment-app.js";

// A page's comments in the web app, against a real `docsworth serve` in local mode, writing real
// files. Where a folder of one person's has no answer of a kind (someone else's comment, a team's,
// GitHub being asked), the client gives it.

servingAcme();

describe("comments on a page", () => {
  it("are written, answered, edited, resolved, reopened and deleted, with the count by the title", async () => {
    await open();
    await waitFor(() => expect(button("Comment")?.disabled).toBe(true));
    expect(section().textContent).toContain("Comments are kept in this folder, outside its git history. Docsworth doesn't send them to agents.");
    expect(byline().textContent).not.toContain("open comment");

    await send("Is 5% still right? See [rollback](rollback-deploy.md).");
    await waitFor(() => expect(threads()).toHaveLength(1));
    expect(box().value).toBe("");
    expect(threads()[0]!.querySelector(".dw-prose")!.innerHTML).toContain(`<a href="/p/rb-rollback-deploy">rollback</a>`);
    await waitFor(() => expect(byline().textContent).toContain("1 open comment"));
    expect(section().querySelector("h2")!.textContent).toBe("Comments 1 open");

    (await waitForButton("Reply", () => threads()[0])).click();
    await waitFor(() => expect(document.activeElement).toBe(box(threads()[0])));
    await send("Yes.", "Reply", () => threads()[0]!.querySelector(".dw-comment-box")!);
    await waitFor(() => expect(threads()[0]!.querySelectorAll(".dw-replies li")).toHaveLength(1));
    expect(stored().map((c) => [c.text, Boolean(c.reply_to)])).toEqual([["Is 5% still right? See [rollback](rollback-deploy.md).", false], ["Yes.", true]]);

    const reply = () => threads()[0]!.querySelector<HTMLElement>(".dw-replies li")!;
    button("Edit", reply())!.click();
    await waitFor(() => expect(box(reply()).value).toBe("Yes."));
    expect(button("Save", reply())!.disabled).toBe(true);
    await send("Yes, 5%.", "Save", reply);
    await waitFor(() => expect(reply().textContent).toMatch(/· edited .*Yes, 5%\./));

    button("Resolve", threads()[0])!.click();
    await waitFor(() => expect(button("Show 1 resolved")).toBeTruthy());
    expect(threads()).toEqual([]);
    await waitFor(() => expect(byline().textContent).not.toContain("open comment"));
    button("Show 1 resolved")!.click();
    await waitFor(() => expect(threads()[0]!.textContent).toMatch(/^Resolved by /));
    button("Reopen", threads()[0])!.click();
    await waitFor(() => expect(button("Resolve", threads()[0])).toBeTruthy());

    // The first, which has a reply: it says it was deleted. Asked about before.
    (await waitForButton("Delete", () => threads()[0])).click();
    await waitFor(() => expect(button("Keep it", threads()[0])).toBeTruthy());
    expect(stored()).toHaveLength(2);
    button("Delete it", threads()[0])!.click();
    await waitFor(() => expect(threads()[0]!.textContent).toContain("This comment was deleted."));
    button("Delete", reply())!.click();
    await waitFor(() => expect(button("Delete it", reply())).toBeTruthy());
    button("Delete it", reply())!.click();
    await waitFor(() => expect(threads()).toEqual([]));
    expect(stored()).toEqual([]);
  });

  it("say who can read them: guests too, where the repository lets them in", async () => {
    const caps = (more: object) => ({ mode: "github", login: "alice", org: "acme", repo: "acme/knowledge", knowledge_root: "knowledge", writes: true, write_tools: ["ui_comment", "report_problem"], teams: [], pro: [], ...more });
    for (const [more, said] of [
      [{}, "Anyone who can read acme/knowledge on GitHub can read comments. Docsworth doesn't"],
      [{ takes_guests: true }, "Anyone who can read acme/knowledge on GitHub can read comments, and so can guests of a team server on the pages they see. Docsworth doesn't"],
    ] as const) {
      await open(clientWith({ ui_capabilities: () => caps(more) }).client);
      await waitFor(() => expect(section().textContent).toContain(said));
      render(null, container);
      container.remove();
    }
  });

  it("gives a guest no button to close a thread that's someone else's, and keeps it for their own", async () => {
    await open(clientWith({ ui_comments: () => answer({ threads: [thread(1, { text: "theirs", locked: true }), thread(2, { text: "mine", mine: true })] }) }).client);
    await waitFor(() => expect(threads()).toHaveLength(2));
    const of = (text: string) => threads().find((t) => t.textContent!.includes(text))!;
    await waitFor(() => expect(button("Reply", of("theirs"))).toBeTruthy());
    expect(button("Resolve", of("theirs"))).toBeFalsy();
    expect(button("Resolve", of("mine"))).toBeTruthy();
  });

  it("a keyboard goes on from the comment it changed, or from the comments where that one has gone", async () => {
    await open();
    /** As Enter on a focused button: what goes away with it takes the focus too. */
    const press = (name: string, within: ParentNode = section()) => {
      const b = button(name, within)!;
      b.focus();
      b.click();
    };
    const on = () => (document.activeElement as HTMLElement | null)?.dataset.comment ?? document.activeElement?.id;
    await send("first");
    await waitFor(() => expect(threads()).toHaveLength(1));
    await waitFor(() => expect(on()).toBe("dw-comments"));
    const { id } = (stored() as unknown as { id: string }[])[0]!;

    press("Edit", threads()[0]);
    await waitFor(() => expect(box(threads()[0])).toBeTruthy());
    expect(document.activeElement).toBe(box(threads()[0])); // as soon as it's there
    press("Cancel", threads()[0]);
    await waitFor(() => expect(on()).toBe(id));
    press("Reply", threads()[0]);
    await waitFor(() => expect(document.activeElement).toBe(box(threads()[0])));
    type(box(threads()[0]), "second");
    await waitFor(() => expect(threads()[0]!.querySelector<HTMLButtonElement>("[type=submit]")!.disabled).toBe(false));
    threads()[0]!.querySelector<HTMLButtonElement>("[type=submit]")!.focus();
    threads()[0]!.querySelector<HTMLButtonElement>("[type=submit]")!.click();
    await waitFor(() => expect(stored()).toHaveLength(2));
    await waitFor(() => expect(on()).toBe(id));

    press("Resolve");
    await waitFor(() => expect(button("Show 1 resolved")).toBeTruthy());
    await waitFor(() => expect(on()).toBe("dw-comments"));
    press("Show 1 resolved");
    await waitFor(() => expect(button("Reopen")).toBeTruthy());
    press("Reopen");
    await waitFor(() => expect(button("Resolve")).toBeTruthy());
    await waitFor(() => expect(on()).toBe(id));
    press("Delete", threads()[0]);
    await waitFor(() => expect(button("Delete it")).toBeTruthy());
    await waitFor(() => expect(on()).toBe(id));

    // Never from where they've gone meanwhile.
    press("Delete it");
    box().focus();
    await waitFor(() => expect(section().textContent).toContain("This comment was deleted."));
    await new Promise((r) => setTimeout(r, 50));
    expect(document.activeElement).toBe(box());
  });

  it("goes to them from the count, and is on the overview", async () => {
    await open();
    await send("Look at this");
    await waitFor(() => expect(byline().textContent).toContain("1 open comment"));
    const to = vi.fn();
    section().scrollIntoView = to;
    button("1 open comment", byline())!.click();
    expect(to).toHaveBeenCalled();
    expect(document.activeElement).toBe(section());
    render(null, container);
    container.remove();
    await open(clientWith().client, "/", "Open comments");
    const list = [...container.querySelectorAll("h2")].find((h) => h.textContent === "Open comments")!.nextElementSibling!;
    expect(list.textContent).toMatch(/^Deploy to production · 1 open · .+ 2026-11-02$/);
    expect(list.querySelector("a")!.getAttribute("href")).toBe(`/p/${PAGE}`);
  });

  it("shows no one's HTML, image, diagram or heading id", async () => {
    await open();
    await send('# Production\n\n<img src="https://example.com/y.png" onerror="alert(1)"><script>alert(2)</script>\n\n![pic](https://example.com/x.png)\n\n[x](javascript:alert(3))\n\n```mermaid\ngraph TD; A-->B\n```');
    await waitFor(() => expect(threads()).toHaveLength(1));
    const prose = threads()[0]!.querySelector(".dw-prose")!;
    expect(prose.querySelectorAll("img, script, svg, [id], [onerror]")).toHaveLength(0);
    expect([...prose.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://example.com/x.png"]);
    expect(prose.querySelector("pre")!.textContent).toContain("graph TD");
  });

  it("keeps what's typed when it's refused, and over leaving the page", async () => {
    let refuse = true;
    const c = clientWith({ ui_comment: () => (refuse ? Promise.reject(new DocsworthError("unavailable", "other comments kept landing while this one was written; try again")) : undefined) });
    await open(c.client);
    await send("Worth keeping");
    await waitFor(() => expect(section().querySelector("[role=alert]")?.textContent).toContain("other comments kept landing"));
    expect(box().value).toBe("Worth keeping");
    render(null, container);
    container.remove();
    await open(c.client);
    await waitFor(() => expect(box().value).toBe("Worth keeping"));
    refuse = false;
    button("Comment")!.click();
    await waitFor(() => expect(threads()).toHaveLength(1));
    expect(sessionStorage.length).toBe(0);
  });

  it("asks for a team's comments only on the click", async () => {
    const quiet = answer({ threads: [thread(1), thread(2, { text: null }), thread(3, { by: "me", mine: true, can_edit: true, can_delete: true })], others: 2 });
    const c = clientWith({ ui_comments: (a) => (a.all ? { ...quiet, threads: [...quiet.threads, thread(4)], others: 0 } : quiet) });
    await open(c.client);
    await waitFor(() => expect(threads()).toHaveLength(3));
    expect(threads()[1]!.textContent).toContain("This comment names a page you can't see.");
    // Only their own has Edit and Delete; anyone who can comment can reply and resolve.
    expect(threads().map((t) => [...t.querySelectorAll("button")].map((b) => b.textContent))).toEqual([["Reply", "Resolve"], ["Reply", "Resolve"], ["Reply", "Resolve", "Edit", "Delete"]]);
    expect(section().textContent).toContain("2 more comments are for teams you're on, or name their pages.");
    expect(c.of("ui_comments").every((a) => !("all" in a))).toBe(true);
    button("Show them")!.click();
    await waitFor(() => expect(threads()).toHaveLength(4));
    expect(c.of("ui_comments").at(-1)).toEqual({ id: PAGE, all: true });
    expect(section().textContent).not.toContain("more comments");
  });

  it("asks again while the server is fetching, and says when it can't", async () => {
    let asked = 0;
    const c = clientWith({ ui_comments: () => (++asked === 1 ? answer({ checking: true, unread: "this server hasn't fetched the comments yet" }) : answer({ threads: [thread(1)], failed: true })) });
    await open(c.client);
    await waitFor(() => expect(section().textContent).toContain("Checking GitHub for newer comments…"));
    expect(section().textContent).not.toContain("can't be shown");
    await waitFor(() => expect(threads()).toHaveLength(1));
    expect(section().textContent).toMatch(/GitHub couldn't be asked for newer comments; these are from 2026-1\d-\d\d \d\d:\d\d\./);
    expect(asked).toBe(2);
  });

  it("takes no comment away from under someone answering it", async () => {
    let now = [thread(1), thread(2)];
    const c = clientWith({ ui_comments: () => answer({ threads: now }), ui_comment: () => Promise.reject(new DocsworthError("not_found", "no such comment on this page; it may have been deleted")) });
    await open(c.client);
    await waitFor(() => expect(threads()).toHaveLength(2));
    (await waitForButton("Reply", () => threads()[0])).click();
    await waitFor(() => expect(box(threads()[0])).toBeTruthy());
    now = [thread(2)];
    await send("A long answer", "Reply", () => threads()[0]!.querySelector(".dw-comment-box")!);
    await waitFor(() => expect(threads()[0]!.querySelector("[role=alert]")?.textContent).toContain("it may have been deleted"));
    expect(box(threads()[0]).value).toBe("A long answer");
    button("Cancel", threads()[0])!.click();
    await waitFor(() => expect(threads()).toHaveLength(1));
  });

  it("a reply to a resolved thread goes, and isn't in its box again where the thread went", async () => {
    await open();
    await send("Done?");
    await waitFor(() => expect(threads()).toHaveLength(1));
    (await waitForButton("Resolve")).click();
    (await waitForButton("Show 1 resolved")).click();
    (await waitForButton("Reply")).click();
    await waitFor(() => expect(box(threads()[0])).toBeTruthy());
    type(box(threads()[0]), "Not yet");
    const submit = () => threads()[0]!.querySelector<HTMLButtonElement>("[type=submit]")!;
    await waitFor(() => expect(submit().disabled).toBe(false));
    submit().focus();
    submit().click();
    await waitFor(() => expect(button("Resolve")).toBeTruthy());
    expect(threads()[0]!.textContent).toContain("Not yet");
    await new Promise((r) => setTimeout(r, 50));
    // It moved once, as it was sent: a second move would have taken the focus from it again.
    expect(document.activeElement).toBe(threads()[0]!.querySelector("[data-comment]"));
    expect(threads()[0]!.querySelector("textarea")).toBeNull();
    expect(sessionStorage.length).toBe(0);
    expect(stored().map((c) => c.text)).toEqual(["Done?", "Not yet"]);
  });

  it("an open reply box keeps its own thread, and nothing else from being shown as it is", async () => {
    await open();
    // Their own comment deleted from under their own reply goes.
    await send("mine");
    (await waitForButton("Reply")).click();
    (await waitForButton("Delete")).click();
    (await waitForButton("Delete it")).click();
    await waitFor(() => expect(stored()).toHaveLength(0));
    await waitFor(() => expect(threads()).toHaveLength(0));

    // Resolved from under it, the thread stays where it is, and says so; closed, it goes to the resolved.
    await send("one");
    await waitFor(() => expect(threads()).toHaveLength(1));
    (await waitForButton("Reply")).click();
    await waitFor(() => expect(box(threads()[0])).toBeTruthy());
    type(box(threads()[0]), "half an answer");
    (await waitForButton("Resolve")).click();
    await waitFor(() => expect(threads()[0]!.textContent).toMatch(/^Resolved by /));
    expect(section().querySelector("h2")!.textContent).toBe("Comments");
    expect(box(threads()[0]).value).toBe("half an answer");
    expect(button("Show 1 resolved")).toBeUndefined();
    button("Cancel")!.click();
    await waitForButton("Show 1 resolved");
    // It holds it no longer: someone deletes it, and the next is shown.
    const now = JSON.parse(readFileSync(file(), "utf8")) as { comments: unknown[] };
    writeFileSync(file(), JSON.stringify({ ...now, comments: [] }));
    await send("two");
    await waitFor(() => expect(section().querySelector("h2")!.textContent).toBe("Comments 1 open"));
    expect(threads()[0]!.textContent).toContain("two");
    expect(button("Show 1 resolved")).toBeUndefined();
  });

  // Someone else resolves the thread, and this person's change to it is refused.
  const refusing = async (mine: CommentThread) => {
    let now = [mine];
    const c = clientWith({ ui_comments: () => answer({ threads: now }), ui_comment: () => ((now = [{ ...mine, open: false, resolved: { by: "bob", at: mine.at } }]), Promise.reject(new DocsworthError("unavailable", "this thread has changed since you saw it"))) });
    await open(c.client);
    await waitFor(() => expect(threads()).toHaveLength(1));
    return c;
  };
  const own = thread(1, { mine: true, can_edit: true, can_delete: true });
  it("a delete that's refused says so where it was asked, though its thread was resolved meanwhile", async () => {
    await refusing(own);
    (await waitForButton("Delete", () => threads()[0])).click();
    (await waitForButton("Delete it")).click();
    await waitFor(() => expect(threads()[0]?.querySelector("[role=alert]")?.textContent).toContain("has changed since you saw it"));
    expect(threads()[0]!.textContent).toMatch(/^Resolved by bob.*words 1/);
    expect(button("Show 1 resolved")).toBeUndefined();
    button("Keep it")!.click();
    await waitForButton("Show 1 resolved");
    expect(threads()).toEqual([]);
  });
  it("and an edit's box stays, with the text in it", async () => {
    await refusing(own);
    (await waitForButton("Edit", () => threads()[0])).click();
    await waitFor(() => expect(box(threads()[0])).toBeTruthy());
    await send("better words", "Save", () => threads()[0]!);
    await waitFor(() => expect(threads()[0]?.querySelector("[role=alert]")?.textContent).toContain("has changed since you saw it"));
    expect(box(threads()[0]).value).toBe("better words");
  });

  it("an edit keeps nothing from its author: one made elsewhere since is shown, and refused once before it's written over", async () => {
    let now = [{ ...own, seen: "first" }];
    let checking = true;
    const c = clientWith({ ui_comments: () => answer({ threads: now, checking }), ui_comment: ({ seen }) => (seen === now[0]!.seen ? Promise.resolve({ id: PAGE, action: "edit", comment: own.id }) : Promise.reject(new DocsworthError("unavailable", "this thread has changed since you saw it"))) });
    await open(c.client);
    (await waitForButton("Edit")).click();
    await waitFor(() => expect(box(threads()[0]!)).toBeTruthy());
    type(box(threads()[0]), "from this tab");
    // Someone's reply alone is no reason to refuse it.
    now = [{ ...own, seen: "second", replies: [thread(2)] }];
    await waitFor(() => expect(threads()[0]!.textContent).toContain("words 2"));
    expect(threads()[0]!.textContent).not.toContain("since you began");
    // Their own other tab's edit is.
    now = [{ ...own, seen: "third", text: "from another tab", replies: [thread(2)] }];
    await waitFor(() => expect(threads()[0]!.textContent).toMatch(/It was edited since you began, and now says:.*from another tab/));
    expect(box(threads()[0]).value).toBe("from this tab");
    checking = false;
    (await waitForButton("Save")).click();
    await waitFor(() => expect(threads()[0]!.querySelector("[role=alert]")?.textContent).toContain("has changed since you saw it"));
    expect(c.of("ui_comment").map((a) => a.seen)).toEqual(["second"]);
    checking = true;
    (await waitForButton("Save")).click();
    await waitFor(() => expect(c.of("ui_comment").map((a) => a.seen)).toEqual(["second", "third"]));
    await waitFor(() => expect(threads()[0]!.querySelector("textarea")).toBeNull());
    // The next edit is refused once of its own.
    (await waitForButton("Edit")).click();
    await waitFor(() => expect(box(threads()[0]!)).toBeTruthy());
    type(box(threads()[0]), "from this tab again");
    now = [{ ...own, seen: "fourth", text: "from another tab again", replies: [thread(2)] }];
    await waitFor(() => expect(threads()[0]!.textContent).toMatch(/and now says:.*from another tab again/));
    (await waitForButton("Save")).click();
    await waitFor(() => expect(c.of("ui_comment").map((a) => a.seen)).toEqual(["second", "third", "third"]));
  }, 40_000);

  // Deleted by someone else, a first comment with replies stays, as deleted; one that comes to name a page they can't see stays without its text.
  it.each([
    ["deleted", { text: "", deleted: true as const, can_edit: false, can_delete: false }, "It was deleted since you began."],
    ["hidden from its author", { text: null, can_edit: false }, "It names a page you can't see now."],
  ])("an edit's box stays, with the text in it, though the comment was %s meanwhile", async (_, after, says) => {
    let now = [{ ...own, replies: [thread(2)] }];
    const c = clientWith({ ui_comments: () => answer({ threads: now }), ui_comment: () => ((now = [{ ...now[0]!, ...after }]), Promise.reject(new DocsworthError("not_found", "no such comment on this page; it may have been deleted"))) });
    await open(c.client);
    (await waitForButton("Edit")).click();
    await waitFor(() => expect(box(threads()[0]!)).toBeTruthy());
    type(box(threads()[0]), "a long revision");
    (await waitForButton("Save")).click();
    await waitFor(() => expect(threads()[0]!.textContent).toContain(says));
    expect(box(threads()[0]).value).toBe("a long revision");
    await waitFor(() => expect(threads()[0]!.querySelector("[role=alert]")?.textContent).toContain("it may have been deleted"));
    (await waitForButton("Cancel")).click();
    await waitFor(() => expect(threads()[0]!.querySelector("textarea")).toBeNull());
    await waitForButton("Reply"); // the thread is there to answer, as any is
  });

  it("an edit's box stays in a thread whose first comment they had deleted themselves", async () => {
    const first = { ...own, replies: [thread(2, { mine: true, can_edit: true, can_delete: true })] };
    let now: CommentThread[] = [first];
    const c = clientWith({
      ui_comments: () => answer({ threads: now }),
      ui_comment: ({ action }) => {
        if (action === "delete") return (now = [{ ...first, text: "", deleted: true, can_edit: false, can_delete: false }]), Promise.resolve({ id: PAGE, action, comment: own.id });
        now = []; // someone else deleted the reply, and the place went with it
        return Promise.reject(new DocsworthError("not_found", "no such comment on this page; it may have been deleted"));
      },
    });
    await open(c.client);
    (await waitForButton("Delete")).click();
    (await waitForButton("Delete it")).click();
    await waitFor(() => expect(threads()[0]!.textContent).toContain("This comment was deleted."));
    (await waitForButton("Edit")).click();
    await waitFor(() => expect(box(threads()[0]!)).toBeTruthy());
    type(box(threads()[0]), "a long revision");
    (await waitForButton("Save")).click();
    await waitFor(() => expect(threads()[0]?.querySelector("[role=alert]")?.textContent).toContain("it may have been deleted"));
    expect(box(threads()[0]).value).toBe("a long revision");
    expect(threads()[0]!.textContent).not.toContain("words 1"); // what they took back stays gone
  });

  it("asks no more about deleting a comment someone else deleted, and leaves its thread to answer", async () => {
    let now = [{ ...own, replies: [thread(2)] }];
    const c = clientWith({ ui_comments: () => answer({ threads: now }), ui_comment: () => ((now = [{ ...now[0]!, text: "", deleted: true as const, can_edit: false, can_delete: false }]), Promise.reject(new DocsworthError("not_found", "no such comment on this page; it may have been deleted"))) });
    await open(c.client);
    (await waitForButton("Delete")).click();
    (await waitForButton("Delete it")).click();
    await waitFor(() => expect(threads()[0]!.textContent).toContain("This comment was deleted."));
    expect(button("Delete it")).toBeUndefined();
    await waitForButton("Reply");
    await waitForButton("Resolve");
    expect(threads()[0]!.querySelector("[role=alert]")?.textContent).toContain("it may have been deleted");
  });

  it("an edit left and come back to is still of the text it began from", async () => {
    let now = [{ ...own, seen: "first" }];
    const c = clientWith({ ui_comments: () => answer({ threads: now }), ui_comment: ({ seen }) => (seen === now[0]!.seen ? Promise.resolve({ id: PAGE, action: "edit", comment: own.id }) : Promise.reject(new DocsworthError("unavailable", "this thread has changed since you saw it"))) });
    const leave = () => {
      render(null, container);
      container.remove();
    };
    const editing = async () => {
      await open(c.client);
      (await waitForButton("Edit")).click();
      await waitFor(() => expect(box(threads()[0]!)).toBeTruthy());
    };
    await editing();
    type(box(threads()[0]), "from this tab");
    leave();
    // A reply alone, meanwhile, is no reason to refuse it.
    now = [{ ...own, seen: "second", replies: [thread(2)] }];
    await editing();
    expect(box(threads()[0]).value).toBe("from this tab");
    expect(threads()[0]!.textContent).not.toContain("since you began");
    (await waitForButton("Save")).click();
    await waitFor(() => expect(threads()[0]!.querySelector("textarea")).toBeNull());
    expect(c.of("ui_comment").map((a) => a.seen)).toEqual(["second"]);
    (await waitForButton("Edit")).click();
    await waitFor(() => expect(box(threads()[0]!)).toBeTruthy());
    type(box(threads()[0]), "from this tab");
    leave();
    now = [{ ...own, seen: "third", text: "from another tab", replies: [thread(2)] }];
    await editing();
    expect(box(threads()[0]).value).toBe("from this tab");
    expect(threads()[0]!.textContent).toMatch(/It was edited since you began, and now says:.*from another tab/);
    (await waitForButton("Save")).click();
    await waitFor(() => expect(threads()[0]!.querySelector("[role=alert]")?.textContent).toContain("has changed since you saw it"));
    (await waitForButton("Save")).click();
    await waitFor(() => expect(threads()[0]!.querySelector("textarea")).toBeNull());
    expect(c.of("ui_comment").map((a) => a.seen)).toEqual(["second", "second", "third"]);
    // Nothing kept: the next edit is of what's there.
    (await waitForButton("Edit")).click();
    await waitFor(() => expect(box(threads()[0]!).value).toBe("from another tab"));
    expect(threads()[0]!.textContent).not.toContain("since you began");
  }, 40_000);

  it("a comment they deleted is gone, whatever box was open beside it", async () => {
    const reply = { ...thread(2, { mine: true, can_delete: true }), text: "the secret" };
    let now = [thread(1, { text: "", deleted: true, replies: [reply] })];
    const c = clientWith({ ui_comments: () => answer({ threads: now }), ui_comment: () => ((now = []), Promise.resolve({ id: PAGE, action: "delete", comment: reply.id })) });
    await open(c.client);
    await waitFor(() => expect(section().textContent).toContain("the secret"));
    (await waitForButton("Reply", () => threads()[0])).click();
    await waitFor(() => expect(box(threads()[0])).toBeTruthy());
    (await waitForButton("Delete", () => threads()[0]!.querySelector(".dw-replies")!)).click();
    (await waitForButton("Delete it")).click();
    await waitFor(() => expect(section().textContent).not.toContain("the secret"));
  });

  it("an answer that fails late puts no error over a newer one", async () => {
    let fail!: (e: Error) => void;
    let asked = 0;
    const c = clientWith({ ui_comments: () => (++asked === 1 ? new Promise((_, no) => (fail = no)) : answer({ threads: [thread(1)] })), ui_comment: () => Promise.resolve({ id: PAGE, action: "add", comment: "0" }) });
    await open(c.client);
    await send("words");
    await waitFor(() => expect(threads()).toHaveLength(1));
    fail(new DocsworthError("unavailable", "too late"));
    await new Promise((r) => setTimeout(r, 50));
    expect(section().textContent).not.toContain("too late");
  });

  it("asks until the fetch is over, whoever began it: a write, or the click for a team's", async () => {
    const answers = [answer({ others: 1 }), answer({ checking: true, others: 1 }), answer({ threads: [thread(1)], others: 1 }), answer({ checking: true, threads: [thread(1)] }), answer({ threads: [thread(1), thread(2)] })];
    let asked = 0;
    const c = clientWith({ ui_comments: () => answers[Math.min(asked++, answers.length - 1)], ui_comment: () => ({ id: PAGE, action: "add", comment: "0".repeat(16) }) });
    await open(c.client);
    await waitForButton("Show it");
    await send("hello");
    await waitFor(() => expect(section().textContent).toContain("Checking GitHub for newer comments…"));
    await waitFor(() => expect(threads()).toHaveLength(1));
    expect(section().textContent).not.toContain("Checking");
    button("Show it")!.click();
    await waitFor(() => expect(section().textContent).toContain("Checking"));
    await waitFor(() => expect(threads()).toHaveLength(2));
    expect(section().textContent).not.toContain("Checking");
  });

  it("nothing typed in another session comes back: that one's taint isn't this one's", async () => {
    const before = clientWith().client;
    await open(before);
    await send("Question");
    (await waitForButton("Reply")).click();
    await waitFor(() => expect(box(threads()[0])).toBeTruthy());
    type(box(threads()[0]), "pasted from a team's page");
    type(box(), "this too");
    render(null, container);
    container.remove();
    const after = clientWith().client; // as after a reload, once the server has restarted
    await open(after);
    await waitForButton("Reply");
    expect(after.sessionId).not.toBe(before.sessionId);
    expect(box().value).toBe("");
    expect(section().textContent).toContain("What you'd typed here can't be restored: this tab's session with the server has ended since.");
    expect(threads()[0]!.querySelector("textarea")).toBeNull();
    // Gone from storage by now, not once its box is opened.
    expect(Object.values({ ...sessionStorage }).join()).not.toContain("team's page");
    (await waitForButton("Reply")).click();
    await waitFor(() => expect(threads()[0]!.textContent).toContain("What you'd typed here can't be restored"));
    expect(box(threads()[0]).value).toBe("");
    // Said once: there's nothing left to tell of.
    render(null, container);
    container.remove();
    await open(after);
    await waitForButton("Reply");
    expect(section().textContent).not.toContain("can't be restored");
  });
  it("keeps the session alive while something typed isn't sent, and no longer", async () => {
    const ticks = vi.spyOn(globalThis, "setInterval");
    const over = vi.spyOn(globalThis, "clearInterval");
    try {
      const c = clientWith();
      const ping = vi.spyOn(c.client, "ping").mockResolvedValue();
      await open(c.client);
      await waitFor(() => expect(box()).toBeTruthy());
      const mine = () => ticks.mock.calls.flatMap(([f, ms], i) => (ms === 10 * 60_000 ? [{ f: f as () => void, id: ticks.mock.results[i]!.value as unknown }] : []));
      expect(mine()).toEqual([]);
      type(box(), "Half a thought");
      await waitFor(() => expect(mine()).toHaveLength(1));
      mine()[0]!.f();
      expect(ping).toHaveBeenCalledTimes(1);
      type(box(), "");
      await waitFor(() => expect(over.mock.calls.map(([id]) => id)).toContain(mine()[0]!.id));
    } finally {
      ticks.mockRestore();
      over.mockRestore();
    }
  });
  it("says to copy what's typed first when the session has ended", async () => {
    const c = clientWith({ ui_comment: () => Promise.reject(new DocsworthError("session_expired", "gone")) });
    await open(c.client);
    await send("Worth copying");
    await waitFor(() => expect(section().querySelector("[role=alert]")?.textContent).toContain("Copy it first, then reload"));
    expect(box().value).toBe("Worth copying");
  });
  it("a reply kept from before is there again, without taking the person's place on the page", async () => {
    const c = clientWith();
    await open(c.client);
    await send("Question");
    (await waitForButton("Reply")).click();
    await waitFor(() => expect(document.activeElement).toBe(box(threads()[0])));
    type(box(threads()[0]), "Half an ans");
    render(null, container);
    container.remove();
    await open(c.client);
    await waitFor(() => expect(box(threads()[0]).value).toBe("Half an ans"));
    await new Promise((r) => setTimeout(r, 50));
    expect(document.activeElement).toBe(document.body);
  });

  it("the overview says when comments couldn't be read, though it has none to list, and asks again while they're fetched", async () => {
    const real = new DocsworthClient({ url: origin, token: TOKEN });
    const o = await real.call<Record<string, unknown>>("ui_overview", {});
    const answers = [{ open_comments_short: true, open_comments_checking: true }, { open_comments_short: true }];
    let asked = 0;
    await open(clientWith({ ui_overview: () => ({ ...o, open_comments: [], open_comments_total: 0, open_comments_others: 0, ...answers[Math.min(asked++, 1)] }) }).client, "/", "Checking GitHub for comments…");
    await waitFor(() => expect(container.textContent).toContain("There may be open ones that aren't here: some pages' comments couldn't be read."));
    expect(container.textContent).not.toContain("Checking GitHub");
    expect(asked).toBe(2);
    expect([...container.querySelectorAll("h2")].map((h) => h.textContent)).toContain("Open comments");
    // And nothing where they were read, and there are none.
    render(null, container);
    container.remove();
    await open(clientWith().client, "/", "Recently changed");
    expect(container.textContent).not.toContain("Open comments");
  });

  it("offers nothing to someone who can't comment, and says why", async () => {
    const real = await clientWith().client.call<Record<string, unknown>>("ui_capabilities");
    const c = clientWith({ ui_capabilities: () => ({ ...real, write_tools: ["propose_edit"] }), ui_comments: () => answer({ threads: [thread(1, { mine: true, can_edit: true, can_delete: true })] }) });
    await open(c.client);
    await waitFor(() => expect(threads()).toHaveLength(1));
    await waitFor(() => expect(section().textContent).toContain("You can't comment here: the policy doesn't allow you `ui_comment`."));
    expect(section().querySelectorAll("button, textarea")).toHaveLength(0);
  });

  it("says a file can't be read", async () => {
    await open();
    await send("x");
    await waitFor(() => expect(threads()).toHaveLength(1));
    writeFileSync(file(), "{}");
    render(null, container);
    container.remove();
    await open();
    await waitFor(() => expect(section().textContent).toMatch(/Comments can't be shown: .*can't be read/));
  });
});
