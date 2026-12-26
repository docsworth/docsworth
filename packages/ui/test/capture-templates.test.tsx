import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PAGE_TEMPLATES } from "../../../src/core/templates.js";
import { CaptureForm } from "../src/components/forms.js";
import type { Capabilities, PageTemplate } from "../src/types.js";

// Capture with a repository's own templates (`ui_templates`): one named as a type is what that type
// starts from, any other is one more choice, and none ever takes what the person has written.

let root: HTMLElement;
afterEach(() => {
  render(null, root);
  root.remove();
  vi.unstubAllGlobals();
});

const CAPS = { mode: "github", login: "alice", repo: "acme/knowledge", writes: true, write_tools: ["draft_page"], teams: ["platform"] } as unknown as Capabilities;
const INCIDENT: PageTemplate = { name: "incident-review", title: "Incident review", type: "guide", dir: "incidents", path: "knowledge/incidents/incident-review.md", body: "## What happened\n", links: {} };
const ONCALL: PageTemplate = { name: "on-call", title: "On-call notes", type: "guide", path: "knowledge/onboarding/on-call.md", body: "## Who\n", links: {} };
const RUNBOOK: PageTemplate = { name: "runbook", title: "Our runbook", type: "runbook", dir: "runbooks/ours", path: "knowledge/runbooks/ours/runbook.md", body: "## Ours\n", links: {} };

type Props = Partial<Parameters<typeof CaptureForm>[0]>;
function show(props: Props = {}) {
  if (!root?.isConnected) {
    root = document.createElement("div");
    document.body.appendChild(root);
  }
  render(<CaptureForm caps={CAPS} teams={["platform"]} onSubmit={vi.fn()} {...props} />, root);
}
const tick = () => new Promise((r) => setTimeout(r, 30)); // Preact runs effects after a frame
const labelled = (label: string) => [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))?.querySelector<HTMLInputElement | HTMLSelectElement>("input, select");
const template = () => labelled("Template") as HTMLSelectElement | undefined;
const body = () => root.querySelector<HTMLTextAreaElement>("textarea")!;
const enter = async (el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  await tick();
};
/** Type, directory and text, as the form has them. */
const form = () => [labelled("Type")!.value, labelled("Directory")!.value, body().value];
const storage = () => {
  const store = new Map<string, string>();
  return { store, drafts: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } };
};

describe("Capture with a repository's own templates", () => {
  it("is the same form where there are none as where they never came", async () => {
    show();
    await tick();
    const before = root.innerHTML;
    show({ templates: [] });
    await tick();
    expect(root.innerHTML).toBe(before);
    expect(template()).toBeUndefined();
  });

  it("offers the named ones; choosing one sets the type, its directory and the text together, and going back undoes it", async () => {
    show({ templates: [INCIDENT, ONCALL, RUNBOOK] });
    expect([...template()!.options].map((o) => o.textContent)).toEqual(["The runbook template", "Incident review", "On-call notes"]);
    await enter(template()!, "incident-review");
    expect(form()).toEqual(["guide", "incidents", INCIDENT.body]);
    expect(root.textContent).toContain("The body is still the “Incident review” template");
    // One that names no directory leaves none behind, not the last one's.
    await enter(template()!, "on-call");
    expect(form()).toEqual(["guide", "", ONCALL.body]);
    await enter(template()!, "incident-review");
    await enter(template()!, "");
    expect(form()).toEqual(["guide", "", PAGE_TEMPLATES.guide]);
  });

  it("starts a type from the one named for it, with no choice to make, and leaves the other types theirs", async () => {
    show({ templates: [RUNBOOK] });
    expect(template()).toBeUndefined();
    expect(form()).toEqual(["runbook", "runbooks/ours", RUNBOOK.body]);
    expect(root.textContent).toContain("The body is still the runbook template");
    await enter(labelled("Type")!, "policy");
    expect(form()).toEqual(["policy", "", PAGE_TEMPLATES.policy]);
    await enter(labelled("Type")!, "runbook");
    expect(form()).toEqual(["runbook", "runbooks/ours", RUNBOOK.body]);
  });

  it("takes one that arrives late only where nothing's written, and that isn't the person's writing", async () => {
    const { store, drafts } = storage();
    const kept = JSON.stringify({ v: 1, saved: new Date().toISOString(), session: "s1", input: { type: "guide", title: "Half written", owner_team: "platform", body: "## Mine\n", reason: "" } });
    store.set("docsworth-draft:capture", kept);
    const written = vi.fn();
    show({ drafts, session: "s1", onWritten: written });
    await tick();
    show({ drafts, session: "s1", onWritten: written, templates: [RUNBOOK] });
    await tick();
    expect(form()).toEqual(["runbook", "runbooks/ours", RUNBOOK.body]);
    await new Promise((r) => setTimeout(r, 600)); // past the draft's own delay
    expect(written.mock.calls).toEqual([[false]]);
    expect(Object.fromEntries(store)).toEqual({ "docsworth-draft:capture": kept });
    expect(root.textContent).toContain("You were writing a page here");
  });

  it("keeps one chosen as they arrive, before the form has taken the type's", async () => {
    show();
    await tick();
    show({ templates: [INCIDENT, RUNBOOK] });
    template()!.value = "incident-review"; // before the effects of that render
    template()!.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(form()).toEqual(["guide", "incidents", INCIDENT.body]);
  });

  it("leaves text already written when they arrive late", async () => {
    show();
    await enter(body(), "Mine.");
    show({ templates: [RUNBOOK] });
    await tick();
    expect(form()).toEqual(["runbook", "", "Mine."]);
  });

  it("starts in the directory the form was opened for, unless a template is chosen that names one", async () => {
    show({ templates: [INCIDENT, ONCALL, RUNBOOK], initial: { type: "runbook", dir: "services/payments" } });
    expect(form()).toEqual(["runbook", "services/payments", RUNBOOK.body]);
    await enter(template()!, "on-call");
    expect(form()).toEqual(["guide", "services/payments", ONCALL.body]);
    await enter(template()!, "incident-review");
    expect(form()).toEqual(["guide", "incidents", INCIDENT.body]);
    await enter(template()!, "on-call");
    expect(form()).toEqual(["guide", "services/payments", ONCALL.body]);
  });

  it("takes the last template's directory away with it once its text was edited, or emptied, too", async () => {
    vi.stubGlobal("confirm", () => true);
    show({ templates: [INCIDENT, ONCALL] });
    await enter(template()!, "incident-review");
    await enter(body(), "## What happened\n\nIt broke.");
    await enter(template()!, "on-call");
    expect(form()).toEqual(["guide", "", ONCALL.body]);
    await enter(template()!, "incident-review");
    await enter(body(), "");
    await enter(labelled("Type")!, "policy");
    expect(form()).toEqual(["policy", "", PAGE_TEMPLATES.policy]);
  });

  it("leaves a directory the person wrote, whatever they choose", async () => {
    show({ templates: [INCIDENT, ONCALL], initial: { dir: "services/payments" } });
    await enter(labelled("Directory")!, "incidents/2026");
    for (const name of ["incident-review", "on-call", ""]) {
      await enter(template()!, name);
      expect(labelled("Directory")!.value, name).toBe("incidents/2026");
    }
    // Emptied, it's where the type goes, not the one the form was opened for; a template's can fill it.
    await enter(labelled("Directory")!, "");
    await enter(labelled("Type")!, "policy");
    expect(labelled("Directory")!.value).toBe("");
    await enter(template()!, "incident-review");
    expect(labelled("Directory")!.value).toBe("incidents");
  });

  it("isn't written in because the type, and with it a template's directory, changed", async () => {
    const written = vi.fn();
    show({ templates: [RUNBOOK], onWritten: written });
    await enter(labelled("Type")!, "policy");
    await enter(labelled("Type")!, "runbook");
    expect(written.mock.calls).toEqual([[false]]);
  });

  it("asks before it replaces what's written: on no, nothing changes, the choice included", async () => {
    const ask = vi.fn(() => false);
    vi.stubGlobal("confirm", ask);
    show({ templates: [INCIDENT] });
    await enter(body(), "Mine.");
    expect(template()!.options[0]!.textContent).toBe("What you've written");
    await enter(template()!, "incident-review");
    expect(ask.mock.calls).toEqual([["Replace what you've written with the “Incident review” template?"]]);
    expect([template()!.value, ...form()]).toEqual(["", "runbook", "", "Mine."]);
    ask.mockReturnValue(true);
    await enter(template()!, "incident-review");
    expect([template()!.value, ...form()]).toEqual(["incident-review", "guide", "incidents", INCIDENT.body]);
    // Over a template, there's nothing to ask.
    await enter(template()!, "");
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("keeps a chosen template's text with where its links are written from, and offers both back", async () => {
    const { store, drafts } = storage();
    show({ drafts, session: "s1", templates: [INCIDENT] });
    await enter(template()!, "incident-review");
    await enter(body(), "## What happened\n\nIt broke.");
    await vi.waitFor(() => expect(JSON.parse(store.get("docsworth-draft:capture") ?? "{}").input).toMatchObject({ dir: "incidents", links_from: INCIDENT.path }), { timeout: 2000 });
    render(null, root);
    const onSubmit = vi.fn(() => Promise.resolve({} as never));
    show({ drafts, session: "s1", onSubmit });
    await tick();
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Restore it")!.click();
    await tick();
    expect(form()).toEqual(["guide", "incidents", "## What happened\n\nIt broke."]);
    await enter(labelled("Title")!, "The outage");
    await enter(labelled("Why")!, "r");
    root.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls as unknown[][])[0]![0]).toMatchObject({ links_from: INCIDENT.path });
  });

  it("restores a page written from no template as it was, whatever the form itself started from", async () => {
    const { store, drafts } = storage();
    store.set("docsworth-draft:capture", JSON.stringify({ v: 1, saved: new Date().toISOString(), session: "s1", input: { type: "runbook", title: "Mine", owner_team: "platform", body: "See [it](./it.md).\n", reason: "r" } }));
    const onSubmit = vi.fn(() => Promise.resolve({} as never));
    show({ drafts, session: "s1", templates: [RUNBOOK], onSubmit });
    await tick();
    expect(labelled("Directory")!.value).toBe("runbooks/ours");
    [...root.querySelectorAll("button")].find((b) => b.textContent === "Restore it")!.click();
    await tick();
    expect(form()).toEqual(["runbook", "", "See [it](./it.md).\n"]);
    root.querySelector<HTMLButtonElement>("button[type=submit]")!.click();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls as unknown[][])[0]![0]).not.toHaveProperty("links_from", expect.anything());
  });
});
