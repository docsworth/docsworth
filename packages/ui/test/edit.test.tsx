import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocsworthError } from "../src/client.js";
import { BEHIND, type EditedPage, EditPage, FIELDS_HINT, NO_ANSWER } from "../src/components/edit.js";
import { QuickOpen } from "../src/components/quick-open.js";
import { type Drawer, PAUSE_MS } from "../src/diagrams.js";
import { PLACEHOLDER_CHANGED } from "../src/edits.js";
import { MAC } from "../src/shortcuts.js";
import type { Capabilities, ReadResponse, WriteResult } from "../src/types.js";

// The edit screen: the page's Markdown in an editor beside the preview the page view would
// show, a reason, and a PR. What it sends is propose_edit's `edits` (packages/ui/src/edits.ts).

let root: HTMLElement;
const leave = () => {
  if (!root) return;
  render(null, root);
  root.remove();
};
afterEach(leave);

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
  leave(); // one screen at a time, as in the app: each listens for its shortcut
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
    }, 4000);
    expect(view!.state.doc.toString()).toBe(PAGE.content);
    // Tab indents there, so how the keyboard leaves it is said; in the plain text box it leaves as anywhere.
    await vi.waitFor(() => expect(root.textContent).toContain("Escape, then Tab, leaves the text."));
    open({ linkTargets: async () => ({ root: "knowledge", pages: [] }) });
    expect(root.textContent).toContain("Type [[ to link to a page.");
    expect(root.textContent).not.toContain("Escape, then Tab");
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
    const calls = open({ now: async () => PAGE, onSubmit: vi.fn(async () => Promise.reject(new DocsworthError("invalid", "edit 1: `old` text not found in the current page"))) });
    type(edited);
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(root.textContent).toContain(BEHIND));
    expect(root.textContent).not.toContain("`old`");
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

  it("says it's already like that when nothing would change there", async () => {
    open({ now: async () => ({ ...PAGE, status: "deprecated" }), onSubmit: vi.fn(async () => Promise.reject(new DocsworthError("invalid", "the change is empty"))) });
    choose("status", "deprecated");
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(root.textContent).toContain("It says what you changed already, so there's nothing left to save."));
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

/** The line beside Save: that it's ready, or what it waits for. */
const line = () => root.querySelector<HTMLElement>("#dw-edit-why")!;

describe("EditPage, the details in a line", () => {
  const button = () => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Details")!;
  const fields = () => root.querySelector<HTMLElement>("#dw-edit-fields")!;
  /** Each fact shown: its name, its value, and " changed" where it says so. */
  const facts = () => Object.fromEntries([...details().querySelectorAll("dl div")].map((d) => [d.querySelector("dt")!.textContent, d.querySelector("dd")!.textContent]));
  const FIXED = { Owner: "platform", Audience: "internal", "Last verified": "2026-10-15" };
  const FACTS = { ...FIXED, Type: "Runbook", Status: "Canonical", "Review every": "90 days", Path: "runbooks/deploy-production.md", Description: "Ship a service." };
  const WHOLE = { page: { ...PAGE, description: "Ship a service." }, caps: { ...CAPS, knowledge_root: "knowledge" } };

  it("shows them as they are, the title alone to change, until Details opens the rest", async () => {
    open(WHOLE);
    expect(facts()).toEqual(FACTS);
    expect([fields().hidden, button().getAttribute("aria-expanded"), button().getAttribute("aria-controls")]).toEqual([true, "false", fields().id]);
    expect([...details().querySelectorAll("[name]")].filter((f) => !fields().contains(f)).map((f) => f.getAttribute("name"))).toEqual(["title"]);
    button().click();
    await vi.waitFor(() => expect(fields().hidden).toBe(false));
    expect([button().getAttribute("aria-expanded"), facts()]).toEqual(["true", FIXED]); // the rest are in their fields now
    button().click();
    await vi.waitFor(() => expect(facts()).toEqual(FACTS));
    expect(fields().hidden).toBe(true);
  });

  it("marks each one changed, and says what's wrong with it and what it means, while closed", async () => {
    open(WHOLE);
    choose("type", "guide");
    choose("status", "deprecated");
    fill("review_n", "");
    fill("path", "Deploying");
    fill("description", " ");
    await vi.waitFor(() =>
      expect(facts()).toEqual({ ...FIXED, Type: "Guide changed", Status: "Deprecated (retired) changed", "Review every": "? days changed", Path: "Deploying changed", Description: "none changed" }),
    );
    expect(fields().hidden).toBe(true);
    const shown = [...details().querySelectorAll(".dw-note")].filter((n) => !fields().contains(n));
    expect(shown.filter((n) => n.getAttribute("role") === "alert").map((n) => n.textContent)).toEqual(["Review every needs a number from 1 to 9999.", "The new path must end with .md, under the knowledge root."]);
    for (const said of ["the description is removed", "Retired: agents never cite it", "Lint warns when a page's type"]) expect(shown.map((n) => n.textContent).join("\n")).toContain(said);
  });

  it("shows no description the reader saw redacted to nothing as none, and no path where it isn't known", () => {
    open({ page: { ...PAGE, description: "", description_redacted: true } });
    expect(facts()).toEqual({ ...FIXED, Type: "Runbook", Status: "Canonical", "Review every": "90 days", Description: "not shown" });
    expect(field("path")).toBeNull();
  });

  it("gives the path in full in a folder with the knowledge root's own name, which from there would be read as from the repository's top", async () => {
    open({ ...WHOLE, page: { ...WHOLE.page, path: "knowledge/knowledge/deploy.md" } });
    expect(field("path").value).toBe("knowledge/knowledge/deploy.md");
    open(WHOLE);
    expect(field("path").value).toBe(PAGE.path.slice("knowledge/".length));
  });

  it("opens at the path for a move", async () => {
    open({ ...WHOLE, move: true });
    await vi.waitFor(() => expect(document.activeElement).toBe(field("path")));
    expect([fields().hidden, button().getAttribute("aria-expanded")]).toEqual([false, "true"]);
  });
});

describe("EditPage, Save", () => {
  it.each([
    ["on GitHub", CAPS, "Open a PR", "To open a PR, say what changed and why.", "Ready to open the PR."],
    // Which keeps no reason, so none is asked for.
    ["in a folder", { ...CAPS, mode: "local" as const }, "Save", null, "Ready to save."],
  ])("says beside it what it waits for, or that it's ready: %s", async (_where, caps, name, askWhy, readyTo) => {
    open({ caps: { ...caps, knowledge_root: "knowledge" } });
    const save = root.querySelector<HTMLButtonElement>("button[type=submit]")!;
    /** The line says `text`, and the button agrees with it. */
    const says = async (text: string) => {
      await vi.waitFor(() => expect(line().textContent).toBe(text));
      expect(save.disabled).toBe(text !== readyTo);
    };
    expect(save.textContent).toBe(name);
    expect((root.querySelector("input[name=reason]") ?? save).getAttribute("aria-describedby")).toBe(line().id);
    expect(root.querySelector("input[name=reason]") === null).toBe(askWhy === null);
    await says("Nothing is changed yet.");
    choose("status", "draft");
    await says(askWhy ?? readyTo);
    fill("title", " ");
    fill("path", "deploying");
    if (askWhy) {
      await says(`A title is needed. The new path must end with .md, under the knowledge root. ${askWhy}`);
      reason("r");
    }
    await says("A title is needed. The new path must end with .md, under the knowledge root.");
    fill("title", "Deploying");
    await says("The new path must end with .md, under the knowledge root.");
    fill("path", "runbooks/deploying.md");
    await says(readyTo);
  });

  it("says it's off, whatever is changed", async () => {
    open({ caps: { ...CAPS, writes: false, write_tools: [], writes_off: "writes are off" } });
    expect(line().textContent).toBe("Saving is off here: writes are off.");
    choose("status", "draft");
    reason("r");
    await settled();
    expect(line().textContent).toBe("Saving is off here: writes are off.");
  });
});

/** Cmd-S, or Ctrl-S on this system: whether the browser's own Save was held off. */
function pressSave(over: KeyboardEventInit = {}, target: EventTarget = document.body) {
  const e = new KeyboardEvent("keydown", { key: "s", metaKey: MAC, ctrlKey: !MAC, bubbles: true, cancelable: true, composed: true, ...over });
  target.dispatchEvent(e);
  return e.defaultPrevented;
}

describe("EditPage, Cmd-S", () => {
  /** This screen listens for the key: its effect runs after the first paint, as the last screen's cleanup does. */
  const listening = () =>
    vi.waitFor(() => {
      pressSave();
      expect(line().getAttribute("role")).toBe("alert");
    });

  it("sends the change once it's ready, from inside the text too, and once however often it's pressed", async () => {
    let finish!: (r: WriteResult) => void;
    const submit = vi.fn(() => new Promise<WriteResult>((r) => (finish = r)));
    const calls = open({ onSubmit: submit });
    await listening();
    type(PAGE.content.replace("30 minutes", "45 minutes"));
    reason("Soak time is now 45 minutes.");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    const area = root.querySelector(".dw-editor textarea")!;
    expect([pressSave({}, area), pressSave({}, area)]).toEqual([true, true]); // two before a render
    await vi.waitFor(() => expect(root.textContent).toContain("Opening the PR…"));
    expect(line().textContent).toBe("");
    // While it's being opened: the browser's own Save stays shut, and nothing is said to be missing.
    expect(pressSave()).toBe(true);
    await settled();
    expect(line().textContent).toBe("");
    finish(PR);
    await vi.waitFor(() => expect(calls.done).toHaveBeenCalledWith(PR));
    expect(submit.mock.calls).toEqual([[{ edits: [{ old: "\n1. Soak for 30 minutes.\n", new: "\n1. Soak for 45 minutes.\n" }] }, "Soak time is now 45 minutes."]]);
  });

  it("says what's missing as an alert, put in again at each press, and sends nothing", async () => {
    const into = vi.spyOn(Element.prototype, "scrollIntoView");
    const calls = open();
    expect(line().getAttribute("role")).toBeNull(); // not read out by itself
    await listening();
    await settled();
    const first = line();
    pressSave();
    await vi.waitFor(() => expect(line()).not.toBe(first));
    expect([line().getAttribute("role"), line().textContent, line().className]).toEqual(["alert", "Nothing is changed yet.", "dw-hint dw-asked"]);
    await vi.waitFor(() => expect(into.mock.contexts.at(-1)).toBe(line())); // in view, on a screen so short that it scrolls away
    into.mockRestore();
    fill("title", " ");
    reason("r");
    await vi.waitFor(() => expect(line().textContent).toBe("A title is needed."));
    expect([line().getAttribute("role"), line().className]).toEqual([null, "dw-hint"]); // not what was asked about
    fill("title", PAGE.title);
    await vi.waitFor(() => expect(line().textContent).toBe("Nothing is changed yet."));
    expect([line().getAttribute("role"), line().className]).toEqual([null, "dw-hint"]); // the same words, but no press asked now
    fill("title", " ");
    await vi.waitFor(() => expect(line().textContent).toBe("A title is needed."));
    pressSave();
    await vi.waitFor(() => expect(line().getAttribute("role")).toBe("alert"));
    expect(calls.submit).not.toHaveBeenCalled();
  });

  it("brings a refusal into view, what it means too, which are drawn after the line", async () => {
    const into = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    try {
      open({ onSubmit: vi.fn(async () => Promise.reject(new DocsworthError("invalid", "edit 1: `old` text not found in the current page"))) });
      await listening();
      type(PAGE.content.replace("30 minutes", "45 minutes"));
      reason("Soak time is now 45 minutes.");
      await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
      await settled();
      into.mockClear();
      pressSave();
      await vi.waitFor(() => expect(into.mock.contexts.map((e) => (e as Element).textContent)).toEqual([expect.stringContaining(NO_ANSWER)]), 4_000);
    } finally {
      into.mockRestore();
    }
  });

  it("puts the focus on the reason once that's all that's missing, and not before", async () => {
    open();
    await listening();
    fill("title", " ");
    await vi.waitFor(() => expect(line().textContent).toContain("A title is needed."));
    field("title").focus();
    pressSave();
    expect(document.activeElement).toBe(field("title"));
    fill("title", "Deploying");
    await vi.waitFor(() => expect(line().textContent).toBe("To open a PR, say what changed and why."));
    pressSave();
    expect(document.activeElement).toBe(field("reason"));
  });

  it("held down, acts once, and keeps the browser's own Save shut", async () => {
    open();
    await listening();
    await settled();
    const said = line();
    expect([pressSave({ repeat: true }), pressSave({ repeat: true })]).toEqual([true, true]);
    await settled();
    expect(line()).toBe(said);
    // Another key held is that key's own business.
    expect([pressSave({ key: "a" }), pressSave({ key: "a", repeat: true })]).toEqual([false, false]);
  });

  it("sends nothing from behind quick open", async () => {
    const calls = open();
    await listening();
    choose("status", "draft");
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    const over = document.body.appendChild(document.createElement("div"));
    render(<QuickOpen loadPages={async () => []} navigate={() => {}} />, over);
    over.querySelector("button")!.click();
    await vi.waitFor(() => expect(over.querySelector("[role=dialog]")).not.toBeNull());
    expect(pressSave()).toBe(false);
    render(null, over);
    over.remove();
    expect(pressSave()).toBe(true);
    await vi.waitFor(() => expect(calls.submit).toHaveBeenCalledOnce());
  });

  it("is the browser's again once the screen is left", async () => {
    open();
    await listening();
    expect(pressSave()).toBe(true);
    leave();
    await vi.waitFor(() => expect(pressSave()).toBe(false));
  });
});

describe("EditPage, a draft in a full storage", () => {
  it("is kept with the fields it was made from, without the page", async () => {
    const kept = new Map<string, string>();
    const drafts = { getItem: (k: string) => kept.get(k) ?? null, removeItem: (k: string) => void kept.delete(k), setItem: (k: string, v: string) => { if (v.includes('"head"')) throw new Error("full"); kept.set(k, v); } };
    open({ drafts, session: "s" });
    fill("title", "Deploy, carefully");
    await vi.waitFor(() => expect(kept.size).toBe(1));
    expect(JSON.parse([...kept.values()][0]!)).toMatchObject({ fields: { title: "Deploy, carefully" }, was: { form: { title: PAGE.title, status: "canonical" }, locked: [] } });
  });
});

describe("EditPage, find and replace", () => {
  it("replaces nothing on a line whose link the reader can't see, which would have the whole save refused", async () => {
    const calls = open({ page: { ...PAGE, content: "The k8s way.\n\nSee [restricted page] for k8s.\n" }, load: undefined });
    await vi.waitFor(() => expect(root.querySelector(".dw-tool-find")).not.toBeNull(), { timeout: 10_000 });
    root.querySelector<HTMLButtonElement>(".dw-tool-find")!.click();
    const bar = root.querySelector(".dw-editor-host")!.shadowRoot!.querySelector(".cm-find")!;
    for (const [name, value] of [["Find", "k8s"], ["Replace with", "Kubernetes"]]) {
      const field = bar.querySelector<HTMLInputElement>(`[aria-label="${name}"]`)!;
      field.value = value!;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    bar.querySelector<HTMLButtonElement>('[aria-label="Replace all"]')!.click();
    expect(bar.querySelector("[role=status]")!.textContent).toBe("1 replaced, 1 left: its line links to a page you can't see");
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(calls.submit).toHaveBeenCalledWith({ edits: [{ old: "\nThe k8s way.\n", new: "\nThe Kubernetes way.\n" }] }, "r"));
  });
});

describe("EditPage, the preview's diagrams", () => {
  it("draws them once the typing pauses, keeps the picture while other text changes, and stops with the screen", { timeout: 20_000 }, async () => {
    const drew: string[] = [];
    let ended = 0;
    /** The worker's stand-in, whose every drawing is of the one label. */
    const drawer = (): Drawer => {
      const d: Drawer = {
        onmessage: null,
        onerror: null,
        postMessage(source: string) {
          drew.push(source);
          queueMicrotask(() => d.onmessage?.({ data: { svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>one</text></svg>' } } as MessageEvent));
        },
        terminate: () => void ended++,
      };
      setTimeout(() => d.onmessage?.({ data: { ready: true } } as MessageEvent));
      return d;
    };
    const figure = () => preview().querySelector("figure.dw-diagram");
    open({ drawer });
    const withDiagram = `${PAGE.content}\n\`\`\`mermaid\none\n\`\`\`\n`;
    type(withDiagram);
    await vi.waitFor(() => expect(preview().querySelector("code.language-mermaid")).not.toBeNull());
    expect(figure()).toBeNull();
    await vi.waitFor(() => expect(figure()).not.toBeNull(), PAUSE_MS + 5000);
    const drawn = figure();
    type(`${withDiagram}\nMore.\n`);
    await vi.waitFor(() => expect(preview().textContent).toContain("More."));
    expect(figure()).toBe(drawn);
    expect([drew, ended]).toEqual([["one\n"], 1]);
    // Left before the pause is over: nothing more is drawn.
    type(withDiagram.replace("\none\n", "\none again\n"));
    await vi.waitFor(() => expect(figure()).toBeNull());
    leave();
    await new Promise((r) => setTimeout(r, PAUSE_MS + 100));
    expect(drew).toEqual(["one\n"]);
  });
});

/** On GitHub, where someone else changed the page meanwhile: what a folder's own test (packages/web, clash.test.tsx) can't have. */
describe("EditPage, a page that changed on GitHub", () => {
  const MOVED_ON = new DocsworthError("invalid", "edit 1: `old` text not found in the current page");
  const said = () => [...root.querySelectorAll(".dw-edit-save > .dw-note")].map((n) => n.textContent).join(" ");
  async function send() {
    reason("r");
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
  }
  const area = () => root.querySelector<HTMLTextAreaElement>(".dw-editor textarea")!.value;

  it("says so where the server's copy is behind, changes nothing, and asks again at the next save", async () => {
    let now: EditedPage = PAGE;
    const submit = vi.fn(async (): Promise<WriteResult> => Promise.reject(MOVED_ON));
    open({ now: async () => now, onSubmit: submit });
    const edited = PAGE.content.replace("30 minutes", "45 minutes");
    type(edited);
    await send();
    await vi.waitFor(() => expect(said()).toContain(BEHIND));
    expect(area()).toBe(edited);
    // The copy has caught up.
    now = { ...PAGE, content: PAGE.content.replace("2. Promote.", "2. Promote slowly.") };
    await vi.waitFor(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await vi.waitFor(() => expect(said()).toContain("Nothing is saved yet: read it over, then open the PR."));
    expect(area()).toBe(edited.replace("2. Promote.", "2. Promote slowly."));
    expect(submit).toHaveBeenCalledTimes(2);
    // From here on it's a change to that page.
    submit.mockResolvedValue(PR);
    submitButton().click();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(3));
    expect(submit.mock.lastCall).toEqual([{ edits: [{ old: "\n1. Soak for 30 minutes.\n", new: "\n1. Soak for 45 minutes.\n" }] }, "r"]);
  });

  it("in a folder, whose page is seen changed a moment after it is, asks for it until it does", async () => {
    let asked = 0;
    const now = async () => (++asked < 3 ? PAGE : { ...PAGE, content: PAGE.content.replace("2. Promote.", "2. Promote slowly.") });
    const { submit } = open({ caps: { ...CAPS, mode: "local" }, now, looks: [0, 5, 5, 5], onSubmit: vi.fn(async () => Promise.reject(MOVED_ON)) });
    type(PAGE.content.replace("30 minutes", "45 minutes"));
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false));
    root.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await vi.waitFor(() => expect(said()).toContain("Nothing is saved yet: read it over, then save."));
    expect([asked, area().includes("Promote slowly")]).toEqual([3, true]);
  });

  it("shows what was typed in a title that now names a page they can't see, and sends the page's", async () => {
    const calls = open({ now: async () => ({ ...PAGE, title: "See [restricted page]", title_redacted: true }) });
    fill("title", "Deploy, carefully");
    type(PAGE.content.replace("30 minutes", "45 minutes"));
    await send();
    await vi.waitFor(() => expect(said()).toContain("The title names a page you can't see now, so it can't be changed here. You'd typed: Deploy, carefully"));
    expect(calls.submit).not.toHaveBeenCalled();
    expect(root.querySelector<HTMLInputElement>("input[name=title]")!.value).toBe("See [restricted page]");
    submitButton().click();
    await vi.waitFor(() => expect(calls.submit).toHaveBeenCalledOnce());
    expect(calls.submit.mock.lastCall).toEqual([{ edits: [expect.anything()] }, "r"]);
  });

  it("gives them all they typed to copy, the fields too, where a kept draft can't be put back", async () => {
    const copied = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const kept = new Map<string, string>();
    const drafts = { getItem: (k: string) => kept.get(k) ?? null, removeItem: (k: string) => void kept.delete(k), setItem: (k: string, v: string) => void kept.set(k, v) };
    try {
      open({ drafts, session: "s" });
      fill("title", "Deploy, carefully");
      choose("status", "deprecated");
      type(PAGE.content.replace("30 minutes", "45 minutes"));
      reason("slower");
      await vi.waitFor(() => expect([...kept.values()][0]).toContain("slower"));
      const [[key, draft]] = [...kept] as [[string, string]];
      leave();
      const { was, ...rest } = JSON.parse(draft) as { was: { page?: unknown } };
      delete was.page; // a full storage's
      kept.set(key, JSON.stringify({ ...rest, was, dropped: [["description", "How to ship."]] }));
      open({ drafts, session: "s", page: { ...PAGE, content: `${PAGE.content}\nMore.\n` } });
      await vi.waitFor(() => expect(root.querySelector(".dw-draft")).not.toBeNull());
      expect(root.innerHTML).not.toContain("carefully"); // copied, not shown
      [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Copy your text")!.click();
      expect(copied).toHaveBeenLastCalledWith(`Title: Deploy, carefully\nStatus: Deprecated (retired)\nDescription: How to ship.\nWhat changed and why: slower\n\n${PAGE.content.replace("30 minutes", "45 minutes")}`);
    } finally {
      copied.mockRestore();
    }
  });

  it("goes by the page a kept draft was made from for what fits in a field, not by the page as it is now", async () => {
    const kept = new Map<string, string>();
    const drafts = { getItem: (k: string) => kept.get(k) ?? null, removeItem: (k: string) => void kept.delete(k), setItem: (k: string, v: string) => void kept.set(k, v) };
    const collection = { folder: "runbooks", fields: [{ name: "tier", type: "select" as const, options: ["1", "2"] }] };
    open({ drafts, session: "s", page: { ...PAGE, collection, fields: { tier: "1" } } });
    choose('"fields.tier"', "");
    type(PAGE.content.replace("30 minutes", "45 minutes"));
    await vi.waitFor(() => expect([...kept.values()][0]).toMatch(/45 minutes[^]*"tier":null/));
    leave();
    // Someone else wrote the tier as a list, and the same line another way: the two are to be chosen between.
    const now = { ...PAGE, content: PAGE.content.replace("30 minutes", "60 minutes"), collection, fields: { tier: ["1"] }, invalid_fields: ["tier"] };
    open({ drafts, session: "s", page: now });
    expect(root.querySelector(".dw-field-had")!.textContent).toContain("The page has “1”, not an option");
    [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Restore those changes")!.click();
    await vi.waitFor(() => expect(root.querySelector(".dw-draft")).toBeNull());
    await settled();
    expect(root.querySelector<HTMLSelectElement>('[name="fields.tier"]')!.value).toBe("");
    expect(root.querySelector(".dw-field-had")).toBeNull();
  });

  it("asks before leaving while that's all there is left of it: it's nowhere else", async () => {
    const calls = open({ now: async () => ({ ...PAGE, title: "See [restricted page]", title_redacted: true }) });
    fill("title", "Deploy, carefully");
    await send();
    await vi.waitFor(() => expect(said()).toContain("You'd typed: Deploy, carefully"));
    await settled();
    expect([line().textContent, calls.dirty.mock.lastCall]).toEqual(["Nothing is changed yet.", [true]]);
  });

  it("sends a field's change where the page couldn't be asked for, as it would have", async () => {
    const calls = open({ now: async () => Promise.reject(new Error("offline")) });
    choose("status", "draft");
    await send();
    await vi.waitFor(() => expect(calls.submit).toHaveBeenCalledOnce());
  });

  it("says when their own PR can't take it any more, and how to go on; and gives them the text where the session ended", async () => {
    const copied = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    try {
      for (const [code, message, says] of [
        ["not_found", "no open Docsworth PR #7 of yours changes only `rb-deploy-prod`", "Your PR #7 can't take this change any more"],
        ["session_expired", "This tab's session ended.", "This tab's session with the server has ended"],
      ] as const) {
        const edited = PAGE.content.replace("30 minutes", "45 minutes");
        open({ pr: { number: 7, url: null }, now: async () => PAGE, onSubmit: vi.fn(async () => Promise.reject(new DocsworthError(code, message))) });
        type(edited);
        await send();
        await vi.waitFor(() => expect(said()).toContain(says));
        expect(root.textContent).not.toContain("no open Docsworth PR");
        [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Copy your text")!.click();
        await vi.waitFor(() => expect(said()).toContain("Copied."));
        expect(copied).toHaveBeenLastCalledWith(edited);
      }
    } finally {
      copied.mockRestore();
    }
  });

  it("says what to do about a file whose name someone else's has taken", async () => {
    open({ onSubmit: vi.fn(async () => Promise.reject(new DocsworthError("invalid", "`deploy-production.assets/graph.png` already exists; give the file another name"))) });
    type(PAGE.content.replace("30 minutes", "45 minutes"));
    await send();
    await vi.waitFor(() => expect(said()).toContain("A file named deploy-production.assets/graph.png is on this page already, and it isn't the one you attached."));
  });
});
