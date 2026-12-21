import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PAGE_TEMPLATES } from "../../../src/core/templates.js";
import { CaptureForm } from "../src/components/forms.js";
import type { Capabilities } from "../src/types.js";

// Capture's templates: an empty body starts as the type's template (core's), and changing the
// type swaps it, but never what the person has written.

let root: HTMLElement;
afterEach(() => {
  render(null, root);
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

describe("Capture's preview", () => {
  it("shows the id the server tries first: the title's whole words, no random end", () => {
    mount(<CaptureForm caps={CAPS} teams={["platform"]} initial={{ type: "runbook", title: "Deploy a commit Railway skipped and check its status afterwards" }} onSubmit={vi.fn()} />);
    const preview = root.querySelector(".dw-preview")!.textContent!;
    expect(preview).toContain("id: rb-deploy-a-commit-railway-skipped  # -2, -3 if a page has it\n");
    expect(preview).not.toMatch(/hex/);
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
