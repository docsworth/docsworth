import { type ComponentProps, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { PAGE_TEMPLATES } from "../../../src/core/templates.js";
import { CaptureForm, type DraftInput } from "../src/components/forms.js";
import { RESTRICTED_PLACEHOLDER } from "../src/page-copy.js";
import { MAC } from "../src/shortcuts.js";
import type { Capabilities, DraftResult } from "../src/types.js";

// Capture's templates: an empty body starts as the type's template (core's), and changing the
// type swaps it, but never what the person has written.

let root: HTMLElement;
/** Takes the form off, its effects' cleanups run now: Preact puts them off a frame, and till then it still has the key. */
const leave = () => void act(() => render(null, root));
afterEach(() => {
  leave();
  root.remove();
});
function mount(node: preact.ComponentChildren) {
  root = document.createElement("div");
  document.body.appendChild(root);
  render(node, root);
  return root;
}

const CAPS: Capabilities = { mode: "github", login: "alice", repo: "acme/knowledge", writes: true, write_tools: ["draft_page"], teams: ["platform"] } as unknown as Capabilities;
const body = () => root.querySelector<HTMLTextAreaElement>("textarea")!;
const pick = async (type: string) => {
  const select = root.querySelector<HTMLSelectElement>("select")!;
  select.value = type;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 0));
};

describe("Capture's owner", () => {
  it("is the first team once the teams arrive, and one picked as they do stays", async () => {
    const form = (teams: string[]) => <CaptureForm caps={CAPS} teams={teams} onSubmit={vi.fn()} />;
    const owner = () => root.querySelectorAll("select")[1]!;
    mount(form([]));
    await new Promise((r) => setTimeout(r, 50)); // Preact runs effects after a frame
    render(form(["devex", "platform"]), root);
    await vi.waitFor(() => expect(owner().value).toBe("devex"));
    render(null, root);
    render(form([]), root);
    await new Promise((r) => setTimeout(r, 50));
    render(form(["devex", "platform"]), root);
    owner().value = "platform";
    owner().dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    expect(owner().value).toBe("platform");
  });
});

describe("Capture's preview", () => {
  it("shows the id the server tries first: the title's whole words, no random end", () => {
    mount(<CaptureForm caps={CAPS} teams={["platform"]} initial={{ type: "runbook", title: "Deploy a commit Railway skipped and check its status afterwards" }} onSubmit={vi.fn()} />);
    const preview = root.querySelector(".dw-preview")!.textContent!;
    expect(preview).toContain("id: rb-deploy-a-commit-railway-skipped  # -2, -3 if a page has it\n");
    expect(preview).not.toMatch(/hex/);
  });
});

describe("Capture, Cmd-S", () => {
  const PR: DraftResult = { id: "rb-drain", pr_number: 7, pr_url: "https://github.com/acme/knowledge/pull/7", branch: "docsworth/draft/rb-drain", path: "runbooks/drain.md" } as unknown as DraftResult;
  const WRITTEN = { title: "Drain a partition", body: "Drain it.", reason: "It pages people." };
  const line = () => root.querySelector<HTMLElement>("#dw-capture-why")!;
  const button = () => root.querySelector<HTMLButtonElement>("button[type=submit]")!;
  const field = (label: string) => [...root.querySelectorAll("label")].find((l) => l.textContent!.startsWith(label))!.querySelector("input")!;
  const fill = (label: string, value: string) => {
    field(label).value = value;
    field(label).dispatchEvent(new Event("input", { bubbles: true }));
  };
  /** Presses it; whether the page kept it from the browser. */
  const press = () => !document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: !MAC, metaKey: MAC, bubbles: true, cancelable: true }));
  const form = (props: Partial<ComponentProps<typeof CaptureForm>> = {}) => {
    const submit = vi.fn(async (_: DraftInput) => PR);
    mount(<CaptureForm caps={CAPS} teams={["platform"]} initial={WRITTEN} onSubmit={submit} saveKey {...props} />);
    return submit;
  };
  /** The key is listened for from an effect, after the first paint. */
  const listening = () => vi.waitFor(() => expect(press()).toBe(true));

  it("says what's missing by the button, and as an alert at a press, and sends nothing", async () => {
    const submit = form({ initial: {}, teams: [] });
    const all = "A title is needed. An owning team is needed. Say why it's needed.";
    expect([line().textContent, line().getAttribute("role"), button().disabled]).toEqual([all, null, true]);
    expect([button().getAttribute("aria-describedby"), button().getAttribute("aria-keyshortcuts")]).toEqual([line().id, MAC ? "Meta+S" : "Control+S"]);
    await listening();
    await vi.waitFor(() => expect([line().textContent, line().getAttribute("role")]).toEqual([all, "alert"]));
    root.querySelector("textarea")!.value = "";
    root.querySelector("textarea")!.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(line().textContent).toBe("A title is needed. An owning team is needed. The page has no text yet. Say why it's needed."));
    fill("Title", `About ${RESTRICTED_PLACEHOLDER}`);
    await vi.waitFor(() => expect(line().textContent).toContain(`Take ${RESTRICTED_PLACEHOLDER} out of the title.`));
    expect(submit).not.toHaveBeenCalled();
  });

  it("goes to the reason once that's all that's missing", async () => {
    form({ initial: { ...WRITTEN, title: "", reason: "" } });
    await listening();
    expect(document.activeElement).not.toBe(field("Why"));
    fill("Title", "Drain a partition");
    await vi.waitFor(() => expect(line().textContent).toBe("Say why it's needed."));
    press();
    expect(document.activeElement).toBe(field("Why"));
  });

  it("sends the page once, and not again until it's changed, by the key or the button", async () => {
    let finish!: (r: DraftResult) => void;
    const submit = vi.fn((_: DraftInput) => new Promise<DraftResult>((r) => (finish = r)));
    form({ onSubmit: submit });
    expect([line().textContent, button().disabled]).toEqual(["Ready to open the PR.", false]);
    await listening(); // this press sends it
    await vi.waitFor(() => expect(button().textContent).toBe("Opening the PR\u2026"));
    expect([press(), line().textContent]).toEqual([true, ""]);
    finish(PR);
    await vi.waitFor(() => expect(line().textContent).toBe("Its PR is open. Change it to draft another page."));
    expect([press(), button().disabled]).toEqual([true, true]);
    await vi.waitFor(() => expect(line().getAttribute("role")).toBe("alert"));
    expect(submit).toHaveBeenCalledOnce();
    // The same page still, as it would be sent.
    fill("Description", "x");
    await vi.waitFor(() => expect(button().disabled).toBe(false));
    fill("Description", "");
    await vi.waitFor(() => expect(button().disabled).toBe(true));
    fill("Title", "Drain another");
    await vi.waitFor(() => expect(line().textContent).toBe("Ready to open the PR."));
    press();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls.map(([d]) => d.title)).toEqual(["Drain a partition", "Drain another"]);
  });

  it("brings the form's end into view once a refusal or the page's PR is there, and typing after it moves nothing", async () => {
    const into = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    try {
      let refuse!: (e: Error) => void;
      const submit = vi.fn(async (_: DraftInput) => PR).mockImplementationOnce(() => new Promise<DraftResult>((_, no) => (refuse = no)));
      form({ onSubmit: submit });
      await listening();
      await vi.waitFor(() => expect(line().textContent).toBe(""));
      expect(into).not.toHaveBeenCalled(); // nothing to show yet
      refuse(new Error("another team's folder"));
      await vi.waitFor(() => expect(into.mock.contexts).toEqual([line()]), 2_000);
      expect(root.textContent).toContain("another team's folder");
      fill("Title", "");
      await vi.waitFor(() => expect(line().textContent).toBe("A title is needed."));
      await new Promise((r) => setTimeout(r, 100)); // past where an effect would have scrolled
      expect(into).toHaveBeenCalledOnce();
      fill("Title", "Drain a partition");
      await vi.waitFor(() => expect(button().disabled).toBe(false));
      press();
      await vi.waitFor(() => expect(into.mock.contexts).toEqual([line(), line()]), 2_000);
      expect(root.textContent).toContain("Its PR is open.");
    } finally {
      into.mockRestore();
    }
  });

  it("stays where it is while a refused page is sent again, an earlier page's result still there", async () => {
    const into = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    onTestFinished(() => into.mockRestore());
    const submit = vi.fn((_: DraftInput) => new Promise<DraftResult>(() => {}));
    submit.mockResolvedValueOnce(PR).mockRejectedValueOnce(new Error("another team's folder"));
    form({ onSubmit: submit });
    await listening();
    await vi.waitFor(() => expect(into).toHaveBeenCalledTimes(1), 2_000);
    fill("Title", "Drain another");
    await vi.waitFor(() => expect(line().textContent).toBe("Ready to open the PR."));
    press();
    await vi.waitFor(() => expect(into).toHaveBeenCalledTimes(2), 2_000);
    press();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(3));
    await new Promise((r) => setTimeout(r, 100)); // past where an effect would have scrolled
    expect([line().textContent, into.mock.calls.length]).toEqual(["", 2]);
  });

  it("has the browser check the fields first, as the button does, and leaves the page where that took it", async () => {
    const into = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    onTestFinished(() => into.mockRestore());
    const submit = form({ initial: { ...WRITTEN, source_url: "not a link" } });
    await listening();
    await new Promise((r) => setTimeout(r, 0));
    expect(submit).not.toHaveBeenCalled();
    fill("Title", "");
    await vi.waitFor(() => expect(line().textContent).toBe("A title is needed."));
    await new Promise((r) => setTimeout(r, 100));
    expect(into).not.toHaveBeenCalled();
    fill("Title", "Drain a partition");
    fill("Captured from", "https://example.com/");
    await vi.waitFor(() => expect(field("Captured from").validity.valid).toBe(true));
    press();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
  });

  it("is in local mode's words there, and says when drafting is off", async () => {
    const submit = vi.fn(async () => ({ ...PR, applied: true }) as unknown as DraftResult);
    // A folder keeps no reason, so none is asked for; the server, which wants one, is given words of the app's own.
    form({ caps: { ...CAPS, mode: "local" }, initial: { ...WRITTEN, reason: "" }, onSubmit: submit });
    expect([...root.querySelectorAll("label")].map((l) => l.textContent)).not.toContainEqual(expect.stringContaining("Why"));
    expect(line().textContent).toBe("Ready to save.");
    await listening();
    await vi.waitFor(() => expect(line().textContent).toBe("It's saved. Change it to save another page."));
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ title: WRITTEN.title, reason: expect.stringMatching(/\S/) }));
    leave();
    form({ caps: { ...CAPS, writes: false } as Capabilities });
    expect(line().textContent).toMatch(/^Drafting is off here: .+\.$/);
  });

  it("is the browser's own where the form isn't the whole screen: the extension's panel", async () => {
    const submit = form({ saveKey: undefined });
    await new Promise((r) => setTimeout(r, 100)); // past where an effect would have listened
    expect([press(), line(), button().title]).toEqual([false, null, ""]);
    expect(submit).not.toHaveBeenCalled();
    // Its button doesn't send a page twice either.
    button().click();
    await vi.waitFor(() => expect(root.textContent).toContain("Drafted rb-drain"));
    await vi.waitFor(() => expect(button().disabled).toBe(true));
    fill("Title", "Drain another");
    await vi.waitFor(() => expect(button().disabled).toBe(false));
  });
});

describe("Capture, once the page is saved close to one that's there", () => {
  const PR = { id: "rb-drain", pr_number: 7, pr_url: "https://github.com/acme/knowledge/pull/7", branch: "b", path: "runbooks/drain.md" } as unknown as DraftResult;
  const NEAR = [
    { id: "rb-queue", title: "Empty a queue" },
    { id: "rb-kafka", title: "Kafka <b>basics</b>" },
  ];
  const send = async (result: DraftResult, props: Partial<ComponentProps<typeof CaptureForm>> = {}) => {
    mount(<CaptureForm caps={CAPS} teams={["platform"]} initial={{ title: "Drain a partition", body: "Drain it.", reason: "It pages people." }} onSubmit={async () => result} navigate={vi.fn()} {...props} />);
    root.querySelector("form")!.requestSubmit();
    await vi.waitFor(() => expect(root.querySelector("[role=status]")).not.toBeNull());
    return [...root.querySelectorAll(".dw-note")].map((n) => n.textContent!.replace(/\s+/g, " "));
  };

  it("names each by its title, as a link that opens it, and says what's left to say in the PR", async () => {
    const navigate = vi.fn();
    expect(await send({ ...PR, similar: NEAR }, { navigate })).toContain("Close to what's already here: Empty a queue, Kafka <b>basics</b>. If one of them covers the same subject, say in the PR which should stay.");
    const links = [...root.querySelectorAll<HTMLAnchorElement>(".dw-note a")].filter((a) => a.getAttribute("href")!.startsWith("/p/"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/p/rb-queue", "/p/rb-kafka"]);
    links[1]!.click();
    expect(navigate).toHaveBeenCalledWith("/p/rb-kafka");
  });

  it("speaks of no PR in a folder without GitHub", async () => {
    const saved = { id: "rb-drain", path: "runbooks/drain.md", applied: true, status: "draft", history: null } as unknown as DraftResult;
    const said = await send({ ...saved, similar: [NEAR[0]!] }, { caps: { ...CAPS, mode: "local" } as Capabilities });
    expect(said.at(-1)).toBe("Close to what's already here: Empty a queue. If it covers the same subject, keep one of the two.");
  });

  it("says nothing where none is close", async () => {
    expect((await send(PR)).join(" ")).not.toContain("already here");
  });
});

describe("Capture's templates", () => {
  it("starts a runbook from the runbook template, and says it's still the template", () => {
    mount(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={vi.fn()} />);
    expect(body().value).toBe(PAGE_TEMPLATES.runbook);
    expect(body().value).toContain("## Rollback");
    expect(root.textContent).toContain("The body is still the runbook template");
  });

  it("swaps an untouched template when the type changes", async () => {
    mount(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={vi.fn()} />);
    for (const type of ["service", "guide", "policy", "runbook"] as const) {
      await pick(type);
      expect(body().value, type).toBe(PAGE_TEMPLATES[type]);
      expect(root.textContent).toContain(`The body is still the ${type} template`);
    }
  });

  it("keeps what the person wrote when the type changes, and the hint goes", async () => {
    mount(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={vi.fn()} />);
    const written = `${PAGE_TEMPLATES.runbook.replace("_The alert, symptom or request that calls for this, one per line._", "- The queue backs up.")}`;
    body().value = written;
    body().dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(root.textContent).not.toContain("still the runbook template");
    await pick("guide");
    expect(body().value).toBe(written);
  });

  it("keeps a body it was given, and fills one given empty", () => {
    mount(<CaptureForm caps={CAPS} teams={["platform"]} initial={{ type: "guide", body: "## Deploy\n\nmake deploy" }} onSubmit={vi.fn()} />);
    expect(body().value).toBe("## Deploy\n\nmake deploy");
    render(null, root);
    root.remove();
    mount(<CaptureForm caps={CAPS} teams={["platform"]} initial={{ type: "policy", body: "" }} onSubmit={vi.fn()} />);
    expect(body().value).toBe(PAGE_TEMPLATES.policy);
  });

  it("doesn't stop the template being sent, if that's what's wanted", async () => {
    const onSubmit = vi.fn(async () => ({ pr_url: "https://github.com/acme/knowledge/pull/1", pr_number: 1, branch: "b", id: "rb-x", path: "knowledge/runbooks/x.md" }));
    mount(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={onSubmit} />);
    for (const [label, value] of [["Title", "Drain a partition"], ["Why", "From the thread"]] as const) {
      const field = [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await new Promise((r) => setTimeout(r, 0));
    root.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls[0] as unknown[])[0]).toMatchObject({ type: "runbook", body: PAGE_TEMPLATES.runbook });
  });

  it("keeps its draft while the PR is being opened and when it fails, and drops it once it opens", async () => {
    const store = new Map<string, string>();
    const drafts = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    let answer!: { resolve: (r: unknown) => void; reject: (e: unknown) => void };
    const onSubmit = vi.fn(() => new Promise<never>((resolve, reject) => (answer = { resolve: resolve as (r: unknown) => void, reject })));
    mount(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={onSubmit} drafts={drafts} session="s1" />);
    for (const [label, value] of [["Title", "Drain a partition"], ["Why", "From the thread"]] as const) {
      const field = [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await new Promise((r) => setTimeout(r, 50)); // Preact runs effects after a frame: the draft is queued then
    const submit = () => root.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    submit();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(JSON.parse(store.get("docsworth-draft:capture")!).input.title).toBe("Drain a partition");
    answer.reject(new Error("GitHub said no"));
    await vi.waitFor(() => expect(root.textContent).toContain("GitHub said no"));
    expect(store.has("docsworth-draft:capture")).toBe(true);
    submit();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    answer.resolve({ pr_url: "https://github.com/acme/knowledge/pull/1", pr_number: 1, branch: "b", id: "rb-x", path: "knowledge/runbooks/x.md" });
    await vi.waitFor(() => expect(root.textContent).toContain("Drafted rb-x"));
    await new Promise((r) => setTimeout(r, 600));
    expect(store.has("docsworth-draft:capture")).toBe(false);
    // The form stays, and a second page written in it is kept as the first was.
    const title = [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith("Title"))!.querySelector("input")!;
    title.value = "Drain another partition";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(JSON.parse(store.get("docsworth-draft:capture") ?? "{}").input?.title).toBe("Drain another partition"), { timeout: 2000 });
  });

  it("drops its draft when the PR opens after the form has gone", async () => {
    const store = new Map<string, string>();
    const drafts = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    let open!: (r: unknown) => void;
    const onSubmit = vi.fn(() => new Promise<never>((resolve) => (open = resolve as (r: unknown) => void)));
    mount(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={onSubmit} drafts={drafts} session="s1" />);
    for (const [label, value] of [["Title", "Drain a partition"], ["Why", "From the thread"]] as const) {
      const field = [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    // Preact runs effects after a frame: the draft is queued then.
    await new Promise((r) => setTimeout(r, 50));
    root.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(store.has("docsworth-draft:capture")).toBe(true);
    render(null, root); // the person leaves Capture
    open({ pr_url: "https://github.com/acme/knowledge/pull/1", pr_number: 1, branch: "b", id: "rb-x", path: "knowledge/runbooks/x.md" });
    await new Promise((r) => setTimeout(r, 600));
    expect(store.has("docsworth-draft:capture")).toBe(false);
  });

  it("keeps an offer while the form fills itself in, and only the person's writing declines it", async () => {
    const store = new Map<string, string>();
    const drafts = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    store.set("docsworth-draft:capture", JSON.stringify({ v: 1, saved: new Date().toISOString(), session: "s1", input: { type: "guide", title: "Kept title", owner_team: "platform", body: "## Kept\n", reason: "r" } }));
    // Mounted before the capabilities: no teams yet, then they arrive and the owner fills in.
    const owner = () => root.querySelectorAll("select")[1] as HTMLSelectElement;
    mount(<CaptureForm caps={CAPS} teams={[]} onSubmit={vi.fn()} drafts={drafts} session="s1" />);
    expect(root.textContent).toContain("You were writing a page here at");
    expect(owner().value).toBe("");
    render(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={vi.fn()} drafts={drafts} session="s1" />, root);
    await vi.waitFor(() => expect(owner().value).toBe("platform"));
    await new Promise((r) => setTimeout(r, 100));
    expect(root.textContent).toContain("You were writing a page here at");
    expect(store.has("docsworth-draft:capture")).toBe(true);
    // Writing does decline it: what's written now is kept instead.
    const title = [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith("Title"))!.querySelector("input")!;
    title.value = "New title";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(root.textContent).not.toContain("You were writing a page here at"));
    await vi.waitFor(() => expect(JSON.parse(store.get("docsworth-draft:capture") ?? "{}").input?.title).toBe("New title"), { timeout: 2000 });
  });

  it("only offers to discard a draft kept in another session, and offers nothing before the session is known", async () => {
    const store = new Map<string, string>();
    const drafts = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    store.set("docsworth-draft:capture", JSON.stringify({ v: 1, saved: new Date().toISOString(), session: "old", input: { type: "guide", title: "SECRET TITLE", owner_team: "platform", body: "## SECRET\n", reason: "r" } }));
    mount(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={vi.fn()} drafts={drafts} session={null} />);
    expect(root.textContent).not.toContain("You were writing");
    render(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={vi.fn()} drafts={drafts} session="new" />, root);
    await vi.waitFor(() => expect(root.textContent).toContain("this tab's session with the server has ended since, so it can't be restored here"));
    expect(root.textContent).not.toContain("Restore it");
    expect(root.innerHTML).not.toContain("SECRET");
  });

  it("writing before the session is known, while no offer shows, declines nothing", async () => {
    const store = new Map<string, string>();
    const drafts = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    store.set("docsworth-draft:capture", JSON.stringify({ v: 1, saved: new Date().toISOString(), session: "s1", input: { type: "guide", title: "Kept title", owner_team: "platform", body: "## Kept\n", reason: "r" } }));
    mount(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={vi.fn()} drafts={drafts} session={null} />);
    const title = [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith("Title"))!.querySelector("input")!;
    title.value = "Typed early";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 100));
    render(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={vi.fn()} drafts={drafts} session="s1" />, root);
    await vi.waitFor(() => expect(root.textContent).toContain("You were writing a page here at"));
    expect(JSON.parse(store.get("docsworth-draft:capture")!).input.title).toBe("Kept title");
  });
});

describe("Capture opened from a page's copy", () => {
  const COPY = { type: "runbook", title: "Copy of Deploy", owner_team: "platform", acl: "platform", dir: "runbooks", description: "Ship it.", body: "Step.\n" } as const;
  const storage = () => {
    const store = new Map<string, string>();
    return { store, drafts: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } };
  };
  const field = (label: string) => [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
  const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };

  const OWN = "docsworth-draft:copy:knowledge/a.md";
  const open = (drafts: Pick<Storage, "getItem" | "setItem" | "removeItem">, onWritten?: (written: boolean) => void) =>
    mount(<CaptureForm caps={CAPS} teams={["platform", "sre"]} initial={COPY} onSubmit={vi.fn()} drafts={drafts} draftName="copy:knowledge/a.md" session="s1" onWritten={onWritten} />);

  it("is nobody's writing as it opens, and leaves the draft Capture itself keeps alone", async () => {
    const { store, drafts } = storage();
    const kept = JSON.stringify({ v: 1, saved: new Date().toISOString(), session: "s1", input: { type: "guide", title: "Half written", owner_team: "platform", body: "## Mine\n", reason: "" } });
    store.set("docsworth-draft:capture", kept);
    const written = vi.fn();
    open(drafts, written);
    await new Promise((r) => setTimeout(r, 600)); // past the draft's own delay
    expect(root.textContent).not.toContain("You were writing a page here");
    expect(Object.fromEntries(store)).toEqual({ "docsworth-draft:capture": kept });
    expect(written.mock.calls).toEqual([[false]]);
  });

  // Each field a copy fills in: changed, it's kept as a draft of its own; changed back, it isn't.
  const FIELDS: [string, () => HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, string][] = [
    ["title", () => field("Title"), "changed"],
    ["description", () => field("Description"), "changed"],
    ["directory", () => field("Directory"), "changed"],
    ["audience", () => field("Audience"), "changed"],
    ["text", body, "changed"],
    ["text, emptied", body, ""],
    ["type", () => root.querySelectorAll("select")[0]!, "guide"],
    ["owner", () => root.querySelectorAll("select")[1]!, "sre"],
  ];
  it.each(FIELDS)("keeps a draft of its own while its %s is changed", async (_, get, to) => {
    const { store, drafts } = storage();
    open(drafts);
    const el = get();
    const from = el.value;
    for (const value of [to, from]) {
      el.value = value;
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
      await vi.waitFor(() => expect([...store.keys()], JSON.stringify(value)).toEqual(value === to ? [OWN] : []), { timeout: 2000 });
    }
  });

  it("can't be sent while it holds the placeholder for a link its reader can't see", async () => {
    const onSubmit = vi.fn(async () => ({ id: "rb-x", path: "p", applied: true }) as never);
    mount(<CaptureForm caps={CAPS} teams={["platform"]} initial={{ ...COPY, description: "See [restricted page].", body: "See [restricted page].\n" }} onSubmit={onSubmit} />);
    type(field("Why"), "another region");
    const submit = root.querySelector<HTMLButtonElement>("button[type=submit]")!;
    await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toContain("The description and the body can't hold [restricted page], which stands in for a link you can't see."));
    root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(submit.disabled).toBe(true);
    type(field("Description"), "See the vault.");
    await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toContain("The body can't hold"));
    type(body(), "See the vault.\n");
    await vi.waitFor(() => expect(submit.disabled).toBe(false));
    expect(root.querySelector("[role=alert]")).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
    submit.click();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });
});
