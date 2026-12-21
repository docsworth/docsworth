import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocsworthError } from "../src/client.js";
import { ALREADY_HINT, EditPage, FIELDS_HINT } from "../src/components/edit.js";
import { PLACEHOLDER_CHANGED } from "../src/edits.js";
import type { Capabilities, ReadResponse, WriteResult } from "../src/types.js";

// The edit screen: the page's Markdown in an editor beside the preview the page view would
// show, a reason, and a PR. What it sends is propose_edit's `edits` (packages/ui/src/edits.ts).

let root: HTMLElement;
afterEach(() => {
  render(null, root);
  root.remove();
});

const PAGE: ReadResponse & { links: Record<string, string> } = {
  id: "rb-deploy-prod",
  title: "Deploy to production",
  path: "knowledge/runbooks/deploy-production.md",
  type: "runbook",
  status: "canonical",
  owner_team: "platform",
  last_verified: "2026-10-15",
  due: "2027-01-13",
  sla_state: "fresh",
  citable: true,
  review_every: "90d",
  acl: "internal",
  supersedes: [],
  applies_to: [],
  flags: [],
  content: "# Deploy to production\n\n1. Soak for 30 minutes.\n2. Promote.\n\nSee [rollback](rollback-deploy.md).\n",
  links: { "knowledge/runbooks/rollback-deploy.md": "rb-rollback-deploy" },
};

const CAPS: Capabilities = {
  mode: "github",
  login: "alice",
  org: "acme",
  repo: "acme/knowledge",
  writes: true,
  write_tools: ["draft_page", "propose_edit", "verify"],
  teams: ["platform"],
  pro: [],
};

const PR: WriteResult = { pr_url: "https://github.com/acme/knowledge/pull/7", pr_number: 7, branch: "docsworth/propose/rb-deploy-prod-x" };

/** Keeps the editor a textarea, which a test can type into. */
const textarea = () => new Promise<never>(() => {});

function open(props: Partial<Parameters<typeof EditPage>[0]> = {}) {
  const calls = { submit: vi.fn(async () => PR), dirty: vi.fn(), cancel: vi.fn(), done: vi.fn(), navigate: vi.fn() };
  root = document.createElement("div");
  document.body.appendChild(root);
  render(
    <EditPage
      page={PAGE}
      caps={CAPS}
      navigate={calls.navigate}
      onSubmit={calls.submit}
      onDirty={calls.dirty}
      onCancel={calls.cancel}
      onDone={calls.done}
      load={textarea}
      {...props}
    />,
    root,
  );
  return calls;
}

function type(text: string) {
  const area = root.querySelector<HTMLTextAreaElement>(".dw-editor textarea")!;
  area.value = text;
  area.dispatchEvent(new Event("input", { bubbles: true }));
}
function reason(text: string) {
  const input = root.querySelector<HTMLInputElement>("input[name=reason]")!;
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
const submitButton = () => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Open a PR")!;
const preview = () => root.querySelector(".dw-edit-preview .dw-prose")!;
/** After Preact has re-rendered for what was just typed (it renders on a later tick). */
const settled = () => new Promise((r) => setTimeout(r, 0));

describe("EditPage", () => {
  it("holds the page's Markdown exactly as ui_page gave it, title line included", async () => {
    open({ load: undefined });
    let view: EditorView | null = null;
    await vi.waitFor(() => {
      const editor = root.querySelector(".dw-editor-host")?.shadowRoot?.querySelector(".cm-editor");
      view = editor ? EditorView.findFromDOM(editor as HTMLElement) : null;
      expect(view).not.toBeNull();
    });
    expect(view!.state.doc.toString()).toBe(PAGE.content);
  });

  it("previews the edited text as the page view renders it, links to visible pages routed in the app", async () => {
    open();
    expect(preview().querySelector("h1")?.textContent).toBe("Deploy to production");
    expect(preview().querySelector("a")?.getAttribute("href")).toBe("/p/rb-rollback-deploy");
    type(`${PAGE.content}\n## Afterwards\n\nWatch the dashboards.\n`);
    await vi.waitFor(() => expect(preview().querySelector("h2")?.textContent).toBe("Afterwards"));
  });

  it("previews hostile text as inert, as the page view does", async () => {
    open();
    type('<img src=x onerror="alert(1)">\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n<iframe src="https://example.com"></iframe>\n\n![i](https://example.com/p.png)\n');
    await vi.waitFor(() => expect(preview().textContent).toContain("image: i"));
    expect(preview().querySelectorAll("img, script, iframe, object, embed")).toHaveLength(0);
    for (const a of preview().querySelectorAll("a")) expect(a.getAttribute("href")).toMatch(/^(https?:|\/p\/)/);
  });

  it("opens no PR until something changed and there's a reason", async () => {
    open();
    expect(submitButton().disabled).toBe(true);
    // A reason alone: the screen has re-rendered with it, and the button is still off.
    reason("Soak time is now 45 minutes.");
    await settled();
    expect(root.querySelector<HTMLInputElement>("input[name=reason]")!.value).toBe("Soak time is now 45 minutes.");
    expect(submitButton().disabled).toBe(true);
    // A change alone, without a reason: off.
    reason("");
    type(PAGE.content.replace("30 minutes", "45 minutes"));
    await vi.waitFor(() => expect(preview().textContent).toContain("45 minutes"));
    await settled();
    expect(submitButton().disabled).toBe(true);
    // Both: on.
    reason("Soak time is now 45 minutes.");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
  });

  it("says why saving is off, and opens no PR even with a change and a reason", async () => {
    open({ caps: { ...CAPS, writes: false, write_tools: [], writes_off: "writes need github.repo in .knowledge/config.yaml and a GitHub token" } });
    expect(root.textContent).toContain("Saving is off here: writes need github.repo in .knowledge/config.yaml and a GitHub token.");
    type(PAGE.content.replace("30 minutes", "45 minutes"));
    reason("r");
    await vi.waitFor(() => expect(preview().textContent).toContain("45 minutes"));
    await settled();
    expect(submitButton().disabled).toBe(true);
  });

  it("sends only the changed line as an edit, with the reason, then reports the PR", async () => {
    const calls = open();
    type(PAGE.content.replace("30 minutes", "45 minutes"));
    reason("Soak time is now 45 minutes.");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(calls.done).toHaveBeenCalledWith(PR));
    expect(calls.submit).toHaveBeenCalledWith({ edits: [{ old: "\n1. Soak for 30 minutes.\n", new: "\n1. Soak for 45 minutes.\n" }] }, "Soak time is now 45 minutes.");
    // Clean again before it says it's done, so leaving doesn't ask.
    expect(calls.dirty.mock.calls.map(([d]) => d)).toEqual([true, false]);
    expect(calls.dirty.mock.invocationCallOrder.at(-1)!).toBeLessThan(calls.done.mock.invocationCallOrder[0]!);
  });

  it("holds the text still while the PR is being opened, so nothing typed then is lost", async () => {
    let finish!: (r: WriteResult) => void;
    const calls = open({ onSubmit: vi.fn(() => new Promise<WriteResult>((r) => (finish = r))) });
    type(PAGE.content.replace("30 minutes", "45 minutes"));
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    const area = root.querySelector<HTMLTextAreaElement>(".dw-editor textarea")!;
    await vi.waitFor(() => expect(area.readOnly).toBe(true));
    finish(PR);
    await vi.waitFor(() => expect(calls.done).toHaveBeenCalledWith(PR));
  });

  it("refuses to send a change to a line holding [restricted page], and says why", async () => {
    const content = "# Payments API\n\n- The [restricted page] for every balance change.\n- PSPs: Stripe.\n";
    const calls = open({ page: { ...PAGE, content } });
    type(content.replace("every balance change", "every balance update"));
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(root.textContent).toContain(PLACEHOLDER_CHANGED));
    expect(calls.submit).not.toHaveBeenCalled();
  });

  it("explains a refusal because the page changed under the edit, and keeps the text", async () => {
    const edited = PAGE.content.replace("30 minutes", "45 minutes");
    const calls = open({ onSubmit: vi.fn(async () => Promise.reject(new DocsworthError("invalid", "edit 1: `old` text not found in the current page"))) });
    type(edited);
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(root.textContent).toContain("Part of what you changed doesn't match the page on GitHub"));
    expect(root.querySelector<HTMLTextAreaElement>(".dw-editor textarea")!.value).toBe(edited);
    expect(calls.done).not.toHaveBeenCalled();
  });

  it("says a page with no text yet gets the text added after its frontmatter, and only text counts as a change there", async () => {
    open({ page: { ...PAGE, content: "" } });
    expect(root.textContent).toContain("This page has no text yet");
    reason("r");
    type("\n\n");
    await settled();
    expect(submitButton().disabled).toBe(true);
    type("Hello\n");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
  });

  it("Cancel hands back to the app, which asks before dropping changes", () => {
    const calls = open();
    [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Cancel")!.click();
    expect(calls.cancel).toHaveBeenCalledOnce();
  });
});

function choose(name: string, value: string) {
  const select = root.querySelector<HTMLSelectElement>(`select[name=${name}]`)!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
function fill(name: string, value: string) {
  const input = root.querySelector<HTMLInputElement>(`input[name=${name}]`)!;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
const details = () => root.querySelector<HTMLFieldSetElement>("fieldset.dw-fields")!;
const field = (name: string) => root.querySelector<HTMLInputElement & HTMLSelectElement>(`[name=${name}]`)!;

describe("EditPage, the page's details", () => {
  const WITH_DESCRIPTION = { ...PAGE, description: "Ship a service with Shipyard." };

  it("holds the five fields as the page has them, and shows the rest read-only", () => {
    open({ page: WITH_DESCRIPTION });
    expect(details().querySelector("legend")?.textContent).toBe("Details");
    expect([field("title").value, field("type").value, field("status").value, field("review_n").value, field("review_unit").value, field("description").value]).toEqual([
      "Deploy to production",
      "runbook",
      "canonical",
      "90",
      "d",
      "Ship a service with Shipyard.",
    ]);
    const fixed = details().querySelector(".dw-fixed")!.textContent;
    expect(fixed).toContain("Ownerplatform");
    expect(fixed).toContain("Audienceinternal");
    expect(fixed).toContain("Last verified2026-10-15");
    for (const name of ["owner_team", "acl", "last_verified", "id"]) expect(root.querySelector(`[name=${name}]`)).toBeNull();
    // The next due date, from last_verified and the cadence.
    expect(details().textContent).toContain("next due 2027-01-13");
  });

  it("offers Canonical only on a page that is canonical: on GitHub as in a folder, only Verify makes a page canonical", () => {
    const options = () => [...field("status").querySelectorAll("option")].map((o) => o.value);
    open({ page: { ...PAGE, status: "draft" } });
    expect(options()).toEqual(["draft", "deprecated"]);
    expect(details().textContent).toContain("To make it canonical, someone on platform verifies it: Verify is under the page's notice that it's a draft.");
    open({ page: { ...PAGE, status: "deprecated" } });
    expect(options()).toEqual(["draft", "deprecated"]);
    expect(details().textContent).toContain("To make it canonical again, make it a draft, then someone on platform verifies it.");
    open({ page: WITH_DESCRIPTION });
    expect(options()).toEqual(["canonical", "draft", "deprecated"]);
    expect(details().textContent).not.toContain("To make it canonical");
  });

  it("sends a field change alone, as frontmatter with only that field", async () => {
    const calls = open({ page: WITH_DESCRIPTION });
    choose("status", "deprecated");
    reason("Replaced by the Argo runbook.");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    expect(calls.dirty).toHaveBeenLastCalledWith(true);
    // What retiring does, said where it's chosen.
    expect(details().textContent).toContain("Retired: agents never cite it, search lists it as excluded, and stale stops listing it.");
    submitButton().click();
    await vi.waitFor(() => expect(calls.done).toHaveBeenCalledWith(PR));
    expect(calls.submit).toHaveBeenCalledWith({ frontmatter: { status: "deprecated" } }, "Replaced by the Argo runbook.");
  });

  it("sends a text change and field changes in one call", async () => {
    const calls = open();
    type(PAGE.content.replace("30 minutes", "45 minutes"));
    fill("review_n", "30");
    choose("review_unit", "d");
    reason("r");
    await vi.waitFor(() => expect(details().textContent).toContain("next due 2026-11-14"));
    submitButton().click();
    await vi.waitFor(() => expect(calls.done).toHaveBeenCalledWith(PR));
    expect(calls.submit).toHaveBeenCalledOnce();
    expect(calls.submit).toHaveBeenCalledWith({ edits: [{ old: "\n1. Soak for 30 minutes.\n", new: "\n1. Soak for 45 minutes.\n" }], frontmatter: { review_every: "30d" } }, "r");
  });

  it("sends the fields again with each retry that adds context", async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new DocsworthError("invalid", "edit 1: `old` text matches more than once; include more context"))
      .mockResolvedValueOnce(PR);
    const calls = open({ onSubmit: submit });
    type(PAGE.content.replace("30 minutes", "45 minutes"));
    choose("status", "draft");
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(calls.done).toHaveBeenCalledWith(PR));
    expect(submit).toHaveBeenCalledTimes(2);
    for (const [proposal] of submit.mock.calls) expect(proposal).toMatchObject({ frontmatter: { status: "draft" } });
  });

  it("opens with a preset (Retire this page), changed and unsaved from the start", async () => {
    const calls = open({ preset: { status: "deprecated" } });
    expect(field("status").value).toBe("deprecated");
    expect(details().textContent).toContain("Retired: agents never cite it");
    await vi.waitFor(() => expect(calls.dirty).toHaveBeenCalledWith(true));
  });

  it("shows a redacted description read-only, says why, and never sends it", async () => {
    const calls = open({ page: { ...PAGE, description: "See [restricted page] first.", description_redacted: true } });
    expect(field("description").readOnly).toBe(true);
    expect(details().textContent).toContain("It links to a page you can't see, so only its owners can change it.");
    fill("description", "Mine now.");
    choose("type", "guide");
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(calls.done).toHaveBeenCalled());
    expect(calls.submit).toHaveBeenCalledWith({ frontmatter: { type: "guide" } }, "r");
  });

  it("shows a redacted title read-only, says why, and never sends it", async () => {
    const calls = open({ page: { ...PAGE, title: "[restricted page]", title_redacted: true } });
    expect(field("title").readOnly).toBe(true);
    expect(details().textContent).toContain("Its title names a page you can't see, so only its owners can change it.");
    fill("title", "Mine now.");
    choose("type", "guide");
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(calls.done).toHaveBeenCalled());
    expect(calls.submit).toHaveBeenCalledWith({ frontmatter: { type: "guide" } }, "r");
  });

  it("treats a description redacted to nothing as redacted too", () => {
    open({ page: { ...PAGE, description: "", description_redacted: true } });
    expect(field("description").readOnly).toBe(true);
  });

  it("finds the heading the body opens with after blank lines, and not an indented code line (self-review)", async () => {
    open({ page: { ...PAGE, content: "\n\n# Deploy to production\n\nText.\n" } });
    fill("title", "Deploying");
    await vi.waitFor(() => expect(details().textContent).toContain("The page's first heading still says"));
    render(null, root);
    root.remove();
    open({ page: { ...PAGE, content: "    # Deploy to production\n\nText.\n" } });
    fill("title", "Deploying");
    await settled();
    expect(details().textContent).not.toContain("The page's first heading still says");
  });

  it("reads a heading's own # as part of it: only a closing sequence after a space is dropped (self-review)", async () => {
    open({ page: { ...PAGE, title: "Using C#", content: "# Using C#\n\nText.\n" } });
    fill("title", "Using C# 12");
    await vi.waitFor(() => expect(details().textContent).toContain("The page's first heading still says “Using C#”"));
  });

  it("says when the page's heading still has the old title, and when lint will want the type to match its folder", async () => {
    open();
    fill("title", "Deploying to production");
    await vi.waitFor(() => expect(details().textContent).toContain("The page's first heading still says “Deploy to production”: change it in the text too if it should match."));
    choose("type", "guide");
    await vi.waitFor(() => expect(details().textContent).toContain("Lint warns when a page's type doesn't match its folder"));
  });

  it("saves a page whose untouched description is longer than the form would take (Codex branch review)", async () => {
    const calls = open({ page: { ...PAGE, description: "d".repeat(400) } });
    choose("status", "deprecated");
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    expect(details().textContent).not.toContain("over 280");
    submitButton().click();
    await vi.waitFor(() => expect(calls.done).toHaveBeenCalled());
    expect(calls.submit).toHaveBeenCalledWith({ frontmatter: { status: "deprecated" } }, "r");
  });

  it("won't send a field the server would refuse, and says why", async () => {
    open();
    fill("title", "   ");
    reason("r");
    await vi.waitFor(() => expect(details().textContent).toContain("A title is needed."));
    expect(submitButton().disabled).toBe(true);
  });

  it("keeps the cadence's unit when a count that isn't one is typed (self-review)", async () => {
    open({ page: { ...PAGE, review_every: "12w" } });
    fill("review_n", "-5");
    await settled();
    expect(field("review_unit").value).toBe("w");
    expect(field("review_n").value).toBe("5");
  });

  it("says what a person can do when the frontmatter on GitHub can't be changed field by field (self-review)", async () => {
    open({ onSubmit: vi.fn(async () => Promise.reject(new DocsworthError("invalid", "this page's frontmatter on the default branch can't be changed field by field; edit the page's text with `edits` instead"))) });
    choose("status", "draft");
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(root.textContent).toContain(FIELDS_HINT));
  });

  it("says it's already like that on GitHub when nothing would change there", async () => {
    open({ onSubmit: vi.fn(async () => Promise.reject(new DocsworthError("invalid", "the change is empty"))) });
    choose("status", "deprecated");
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(root.textContent).toContain(ALREADY_HINT));
  });

  it("shows the form with writes off, and saves nothing", async () => {
    open({ caps: { ...CAPS, writes: false, write_tools: [], writes_off: "writes are off" } });
    choose("status", "deprecated");
    reason("r");
    await settled();
    expect(details()).not.toBeNull();
    expect(submitButton().disabled).toBe(true);
  });
});
