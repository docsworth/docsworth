import { type ComponentProps, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openingView, viewText } from "../../../src/core/collection-view.js";
import { type Collection, nameProblem } from "../../../src/core/page-fields.js";
import { ChangeView } from "../src/components/diff.js";
import { type Details, DetailsForm, detailsOf, fieldChanges, wordsFor } from "../src/components/details.js";
import { FieldInputs, FieldList } from "../src/components/fields.js";
import { CaptureForm } from "../src/components/forms.js";
import { asSent, fieldProblem, formText, leftEmpty } from "../src/fields.js";
import { hashFor, hashTarget } from "../src/headings.js";
import { type Form, joinFields } from "../src/join.js";
import type { Capabilities, DraftResult, HistoryChange } from "../src/types.js";

// A collection's fields in a page's view and in its forms: a value is drawn as text, a form holds each as a text of its
// own, and what's sent is the value the server takes.

const INCIDENTS: Collection = {
  folder: "incidents",
  fields: [
    { name: "severity", type: "select", options: ["sev1", "sev2"] },
    { name: "started", type: "date" },
    { name: "services", type: "list" },
    { name: "minutes", type: "number" },
    { name: "reviewed", type: "checkbox" },
    { name: "cause", type: "text" },
  ],
};
const def = (name: string) => INCIDENTS.fields.find((f) => f.name === name)!;
const PAGE = { title: "The queue stuck", type: "guide", status: "canonical", review_every: "90d", collection: INCIDENTS, fields: { severity: "sev1", services: ["payments", "a, b"], minutes: 95, reviewed: false } } as const;
const LOADED = detailsOf({ ...PAGE, fields: { ...PAGE.fields, services: [...PAGE.fields.services] } });

let root: HTMLElement;
afterEach(() => {
  if (!root) return;
  void act(() => render(null, root));
  root.remove();
});
function mount(node: preact.ComponentChildren) {
  root = document.createElement("div");
  document.body.appendChild(root);
  void act(() => render(node, root));
  return root;
}
const field = <T extends HTMLElement = HTMLInputElement>(name: string) => root.querySelector<T>(`[name="fields.${name}"]`)!;
const type = (name: string, value: string, event: "input" | "change" = "input") =>
  void act(() => {
    const el = field(name);
    el.value = value;
    el.dispatchEvent(new Event(event, { bubbles: true }));
  });

describe("a form's text", () => {
  it("is each value's, and is sent as the value the server takes", () => {
    expect(LOADED).toMatchObject({ "fields.severity": "sev1", "fields.started": "", "fields.services": "payments\na, b", "fields.minutes": "95", "fields.reviewed": "false", "fields.cause": "" });
    for (const [name, value] of Object.entries(PAGE.fields)) expect(asSent(def(name), formText(value as never))).toEqual(value);
    expect([asSent(def("services"), " x \n\n y "), asSent(def("services"), " \n "), asSent(def("cause"), "  "), asSent(def("minutes"), "7.50"), asSent(def("started"), "soon")]).toEqual([["x", "y"], null, null, 7.5, "soon"]);
  });

  it("says what the server would refuse, before it's sent", () => {
    expect(fieldProblem(def("started"), "soon")).toBe("Started must be a date, as YYYY-MM-DD.");
    expect(fieldProblem(def("severity"), "sev9")).toBe("Severity must be one of sev1, sev2.");
    expect(fieldProblem(def("cause"), "See [restricted page]")).toMatch(/^Cause can't hold \[restricted page\]/);
    expect([fieldProblem(def("started"), ""), fieldProblem(def("minutes"), " 3 ")]).toEqual([null, null]);
  });

  it("sends only what changed, null for one emptied, and never one its reader can't see whole", () => {
    const now = { ...LOADED, "fields.severity": "sev2", "fields.minutes": "", "fields.services": "payments\na, b\n", "fields.cause": "A cable" } as Details;
    expect(fieldChanges(LOADED, now, { collection: INCIDENTS })).toEqual({ fields: { severity: "sev2", minutes: null, cause: "A cable" } });
    expect(fieldChanges(LOADED, now, { collection: INCIDENTS, fieldsLocked: ["severity", "cause"] })).toEqual({ fields: { minutes: null } });
    expect(fieldChanges(LOADED, now)).toEqual({}); // a page that's in no collection has none
    expect(wordsFor("fields.services", "a\nb")).toBe("a, b");
  });

  it("leaves one empty that would read as if it fitted, so that giving it again is a change", () => {
    // `" sev1 "`, `[sev1]`, `services: payments` and `cause: [One]`, beside one that reads as what it is.
    const said = { severity: ["sev1"], services: "payments", cause: ["One"], started: "soon" };
    const page = { ...PAGE, fields: said, invalid_fields: Object.keys(said) };
    const loaded = detailsOf(page as unknown as Parameters<typeof detailsOf>[0]);
    expect(loaded).toMatchObject({ "fields.severity": "", "fields.services": "", "fields.cause": "", "fields.started": "soon" });
    expect(detailsOf({ ...page, fields: { severity: "sev1" }, invalid_fields: ["severity"] } as unknown as Parameters<typeof detailsOf>[0])).toMatchObject({ "fields.severity": "" });
    expect(detailsOf({ ...page, redacted_fields: ["cause"] } as unknown as Parameters<typeof detailsOf>[0])).toMatchObject({ "fields.cause": "One" });
    expect(fieldChanges(loaded, loaded, { collection: INCIDENTS })).toEqual({});
    expect(fieldChanges(loaded, { ...loaded, "fields.severity": "sev1", "fields.services": "payments" }, { collection: INCIDENTS })).toEqual({ fields: { severity: "sev1", services: ["payments"] } });
    const base = { ...loaded, path: "a.md" } as Form;
    expect(joinFields(base, { ...base, "fields.severity": "sev1" } as Form, base)).toMatchObject({ form: { "fields.severity": "sev1" }, clashes: [], lost: [] });
    mount(<FieldInputs collection={INCIDENTS} value={(name) => loaded[`fields.${name}`] ?? ""} had={(name) => leftEmpty(page as unknown as Parameters<typeof leftEmpty>[0], name)} onChange={() => {}} />);
    expect([...root.querySelectorAll("label .dw-field-had")].map((x) => x.textContent)).toEqual(["The page has “sev1”, not an option as it's written: give it again to put it right.", "The page has “payments”, not a list as it's written: give it again to put it right.", "The page has “One”, not one line of text as it's written: give it again to put it right."]);
  });

  it("joins with someone else's as the page's own fields do", () => {
    const base = { ...LOADED, path: "incidents/a.md" } as Form;
    const mine = { ...base, "fields.severity": "sev2", "fields.cause": "A cable" } as Form;
    expect(joinFields(base, mine, { ...base, "fields.minutes": "120" } as Form)).toEqual({ form: { ...base, "fields.severity": "sev2", "fields.cause": "A cable", "fields.minutes": "120" }, clashes: [], lost: [] });
    expect(joinFields(base, mine, { ...base, "fields.severity": "sev3" } as Form)).toMatchObject({ clashes: ["fields.severity"], lost: [] });
    expect(joinFields(base, mine, base, ["fields.cause"])).toMatchObject({ form: { "fields.severity": "sev2", "fields.cause": "" }, lost: ["fields.cause"] });
    // The page has left its collection: what was typed can't be one of its fields, and isn't lost without a word.
    const { "fields.severity": _, "fields.cause": __, ...elsewhere } = base;
    expect(joinFields(base, mine, elsewhere as Form)).toMatchObject({ clashes: [], lost: ["fields.severity", "fields.cause"] });
  });
});

describe("a field's name", () => {
  it("is never one that every object has, so a page's or a form's own is what's read by it", () => {
    expect(Object.getOwnPropertyNames(Object.prototype)).toContain("constructor");
    for (const name of Object.getOwnPropertyNames(Object.prototype)) expect(nameProblem(name), name).not.toBeNull();
  });
});

describe("a view's address", () => {
  it("is written by hashFor, and read back whole", () => {
    const text = viewText({ ...INCIDENTS, sort: "-started" }, { ...openingView(INCIDENTS), group: "severity", where: { reviewed: "true", severity: "sev2" } });
    expect(hashFor(text)).toBe("#view--board-severity--up-title--is-severity--sev2--is-reviewed--true");
    expect(hashTarget(hashFor(text)!)).toBe(text);
  });
});

describe("a page's fields", () => {
  it("are listed in the collection's order, as text, those that don't fit marked", () => {
    const bold = "<b>a</b> [x](https://x.example)";
    mount(<FieldList page={{ collection: INCIDENTS, fields: { cause: bold, services: [bold, "web"], severity: "sev9", reviewed: true }, invalid_fields: ["severity"] }} />);
    expect([...root.querySelectorAll("dt")].map((d) => d.textContent)).toEqual(["Severity", "Services", "Reviewed", "Cause"]);
    expect([...root.querySelectorAll("dd")].map((d) => d.textContent)).toEqual(["sev9 not an option", `${bold}web`, "Yes", bold]);
    expect(root.querySelector("b, a, [style], dd[id]")).toBeNull();
  });

  it("aren't there for a page that says none, or is in no collection", () => {
    mount(<><FieldList page={{ collection: INCIDENTS }} /><FieldList page={{ fields: { severity: "sev1" } }} /></>);
    expect(root.innerHTML).toBe("");
  });
});

describe("their inputs", () => {
  const inputs = (values: Record<string, string>, more: Partial<ComponentProps<typeof FieldInputs>> = {}) => {
    const onChange = vi.fn();
    mount(<FieldInputs collection={INCIDENTS} value={(name) => values[name] ?? ""} onChange={onChange} {...more} />);
    return onChange;
  };

  it("are by the field's type, each named", () => {
    const onChange = inputs({ severity: "sev1", started: "2026-10-12", services: "a\nb" });
    expect(INCIDENTS.fields.map(({ name }) => [field(name).localName, field(name).type])).toEqual([["select", "select-one"], ["input", "date"], ["textarea", "textarea"], ["input", "text"], ["select", "select-one"], ["input", "text"]]);
    expect([...root.querySelectorAll("label")].every((l) => l.querySelector("input, select, textarea"))).toBe(true);
    type("severity", "", "change");
    type("cause", "A cable");
    expect(onChange.mock.calls).toEqual([["severity", ""], ["cause", "A cable"]]);
  });

  it("show a value that doesn't fit as it's written, where a date's input would show nothing", () => {
    inputs({ severity: "sev9", started: "last week", reviewed: "maybe" });
    expect([field("started").type, field("started").value]).toEqual(["text", "last week"]);
    expect(field<HTMLSelectElement>("severity").selectedOptions[0]!.textContent).toBe("sev9 (not an option)");
    expect(field<HTMLSelectElement>("reviewed").selectedOptions[0]!.textContent).toBe("maybe (not true or false)");
  });

  it("show a day there isn't, and keep a list's entries apart where it isn't one it takes", () => {
    inputs({ started: "2026-02-31" });
    expect([field("started").type, field("started").value]).toEqual(["text", "2026-02-31"]);
    const odd = detailsOf({ ...PAGE, fields: { services: ["a", "", "b, c"], cause: ["x", "y"] } });
    expect([odd["fields.services"], odd["fields.cause"]]).toEqual(["a\n\nb, c", "x, y"]);
  });

  it("hold still one that names a page the person can't see, and say so", () => {
    inputs({ cause: "See [restricted page]", severity: "sev1" }, { locked: ["cause", "severity"] });
    expect([field("cause").readOnly, field("severity").disabled, field("minutes").readOnly]).toEqual([true, true, false]);
    expect(root.textContent).toContain("It names a page you can't see, so only its owners can change it.");
  });
});

describe("Details", () => {
  it("lists what the page says of its fields, marks a change, and says what's wrong with one", () => {
    const show = (value: Details) => <DetailsForm page={{ owner_team: "devex", acl: "internal", last_verified: "2026-10-15" }} loaded={LOADED} value={value} onChange={() => {}} descriptionLocked={false} heading={null} collection={INCIDENTS} readOnly={false} />;
    mount(show({ ...LOADED, "fields.minutes": "", "fields.started": "soon" } as Details));
    const facts = [...root.querySelectorAll(".dw-edit-facts dl:last-child div")].map((d) => d.textContent!.replace(/\s+/g, " "));
    expect(facts.slice(-5)).toEqual(["Severitysev1", "Startedsoon changed", "Servicespayments, a, b", "Minutesnone changed", "ReviewedNo"]);
    expect([...root.querySelectorAll('[role="alert"]')].map((a) => a.textContent!.trim())).toEqual(["Started must be a date, as YYYY-MM-DD."]);
  });
});

describe("a change to one, in a history", () => {
  it("is shown as text, from what it was to what it is", () => {
    const fields = { type: "guide", status: "canonical", owner_team: "devex", acl: "internal", review_every: "90d", last_verified: "2026-10-15", applies_to: [], description: null, supersedes: [], sources: 0 } as const;
    const side = (its: object) => ({ title: "T", body: "Same.\n", fields: { ...fields, fields: its } });
    mount(<ChangeView change={{ before: side({ severity: "sev1", minutes: 3, services: ["a"] }), after: side({ severity: "sev2", minutes: 3, cause: "<b>x</b>" }) } as unknown as HistoryChange} title="What changed" />);
    expect([...root.querySelectorAll(".dw-change-fields div")].map((d) => d.textContent)).toEqual(["severitysev1 → sev2", "servicesa → none", "causenone → <b>x</b>"]);
    // By the values, not by how they read: an entry with a comma in it is one, and "none" is a word like another.
    mount(<ChangeView change={{ before: side({ services: ["payments, ledger"], cause: "none", severity: "sev1" }), after: side({ services: ["payments", "ledger"], severity: "sev1" }) } as unknown as HistoryChange} title="What changed" />);
    const said = [...root.querySelectorAll(".dw-change-fields div")].map((d) => [d.querySelector("dt")!.textContent, ...[...d.querySelectorAll("del, ins")].map((x) => [...x.querySelectorAll(".dw-tag, .dw-muted")].map((t) => `${t.className}: ${t.textContent}`).join(" | ") || x.textContent)]);
    expect(said).toEqual([["services", "dw-tag: payments, ledger", "dw-tag: payments | dw-tag: ledger"], ["cause", "none", "dw-muted: none"]]);
  });
});

describe("New page", () => {
  const CAPS = { mode: "github", login: "a", org: "acme", repo: "acme/knowledge", knowledge_root: "knowledge", writes: true, write_tools: ["draft_page"], teams: ["devex", "security"], collections: [INCIDENTS, { folder: "services", fields: [{ name: "tier", type: "select", options: ["1", "2"] }] }] } as unknown as Capabilities;
  const form = (initial: object, more: Partial<ComponentProps<typeof CaptureForm>> = {}) => {
    const onSubmit = vi.fn(async () => ({ id: "x", pr_number: 1, pr_url: "https://github.com/acme/knowledge/pull/1", branch: "b", path: "p" }) as unknown as DraftResult);
    mount(<CaptureForm caps={CAPS} teams={["devex"]} initial={{ title: "T", body: "It went down.", reason: "why", ...initial }} onSubmit={onSubmit} {...more} />);
    return onSubmit;
  };
  const names = () => [...root.querySelectorAll<HTMLElement>('[name^="fields."]')].map((e) => e.getAttribute("name")!.slice(7));

  it("asks for the fields of the folder it goes in, and sends them as values", async () => {
    const onSubmit = form({ type: "guide", dir: "knowledge/incidents/2026/" });
    expect(names()).toEqual(INCIDENTS.fields.map((f) => f.name));
    type("severity", "sev2", "change");
    type("services", "payments\nledger");
    type("minutes", "soon");
    expect(root.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);
    type("minutes", "95");
    expect(root.querySelector(".dw-preview")!.textContent).toContain("fields:\n  severity: sev2\n  services: [payments, ledger]\n  minutes: 95\n---");
    void act(() => void root.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ fields: { severity: "sev2", services: ["payments", "ledger"], minutes: 95 } })));
  });

  it("has none elsewhere, sends none it isn't asked for there, and finds a service's in its own folder", async () => {
    const onSubmit = form({ type: "guide", dir: "guides", fields: { severity: "sev1" } });
    expect(names()).toEqual([]);
    void act(() => void root.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect((onSubmit.mock.calls[0] as unknown[])[0]).not.toHaveProperty("fields");
    void act(() => render(null, root));
    form({ type: "service" });
    expect(names()).toEqual(["tier"]);
    // Whatever services there are: its folder has no name yet, so it's none of theirs.
    void act(() => render(null, root));
    const inside = [..."ab"].map((name) => ({ folder: `services/${name}`, fields: [{ name: "revision", type: "text" }] })) as Collection[];
    form({ type: "service" }, { caps: { ...CAPS, collections: [...CAPS.collections!, ...inside] } });
    expect(names()).toEqual(["tier"]);
  });

  it("doesn't send a page without the fields filled in where they couldn't be looked up, and asks again", async () => {
    const vault: Collection = { folder: "vault", fields: [{ name: "rotated", type: "date" }] };
    let answer: (c: Collection[] | Error) => void = () => {};
    const teamCollections = vi.fn(() => new Promise<Collection[]>((yes, no) => (answer = (c) => (c instanceof Error ? no(c) : yes(c)))));
    const onSubmit = form({ type: "guide", dir: "vault", acl: "security", fields: { rotated: "2026-10-01" } }, { teamCollections, saveKey: true });
    const send = () => root.querySelector<HTMLButtonElement>("button[type=submit]")!;
    const line = () => root.querySelector("#dw-capture-why")!.textContent;
    expect([send().disabled, line()]).toEqual([true, "The fields you filled in are being looked up."]);
    await vi.waitFor(() => expect(teamCollections).toHaveBeenCalledTimes(1));
    answer(new Error("no answer"));
    await vi.waitFor(() => expect(line()).toBe("The fields you filled in couldn't be looked up: try again, beside them."));
    const audience = [...root.querySelectorAll("label")].find((l) => l.textContent!.startsWith("Audience"))!.querySelector("input")!;
    for (const acl of ["securit", "security"])
      void act(() => {
        audience.value = acl;
        audience.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await vi.waitFor(() => expect(teamCollections).toHaveBeenCalledTimes(2));
    answer([vault]);
    await vi.waitFor(() => expect(send().disabled).toBe(false));
    void act(() => void root.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ acl: "security", fields: { rotated: "2026-10-01" } })));
  });

  it("doesn't take a collection everyone is told of for the team's own inside it, while that isn't known", async () => {
    // Both have `severity`, and only the team's own has `rotated`.
    const keys: Collection = { folder: "incidents/keys", fields: [{ name: "severity", type: "text" }, { name: "rotated", type: "date" }] };
    let answer: (c: Collection[] | Error) => void = () => {};
    const teamCollections = vi.fn(() => new Promise<Collection[]>((yes, no) => (answer = (c) => (c instanceof Error ? no(c) : yes(c)))));
    const filled = { severity: "sev1", rotated: "2026-10-01" };
    const onSubmit = form({ type: "guide", dir: "incidents/keys", acl: "security", fields: filled }, { teamCollections });
    const send = () => root.querySelector<HTMLButtonElement>("button[type=submit]")!;
    const note = () => root.querySelector(".dw-fields-asked")?.textContent ?? null;
    // Said where the fields are: the extension's form has no line by its button.
    expect([send().disabled, note()]).toEqual([true, "Looking up the fields that security's pages have here, to send what you filled in…"]);
    expect([...root.querySelectorAll<HTMLSelectElement | HTMLInputElement>('[name^="fields."]')].every((e) => e.disabled || (e as HTMLInputElement).readOnly)).toBe(true);
    await vi.waitFor(() => expect(teamCollections).toHaveBeenCalledTimes(1));
    void act(() => void root.querySelector("form")!.requestSubmit());
    answer(new Error("no answer"));
    await vi.waitFor(() => expect(note()).toBe("The fields that security's pages have here couldn't be looked up. Try again"));
    expect(send().disabled).toBe(true);
    void act(() => root.querySelector<HTMLButtonElement>(".dw-fields-asked button")!.click());
    await vi.waitFor(() => expect(teamCollections).toHaveBeenCalledTimes(2));
    expect(note()).toMatch(/^Looking up/);
    answer([...CAPS.collections!, keys]);
    await vi.waitFor(() => expect([send().disabled, note(), names()]).toEqual([false, null, ["severity", "rotated"]]));
    expect(onSubmit).not.toHaveBeenCalled();
    void act(() => void root.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ acl: "security", fields: filled })));
  });

  it("doesn't judge what's filled in by everyone's fields while the team's own aren't known", () => {
    // Text for the team's own `severity`, and no option of the one around it.
    form({ type: "guide", dir: "incidents/keys", acl: "security", fields: { severity: "Bad" } }, { teamCollections: () => new Promise<Collection[]>(() => {}), saveKey: true });
    expect(root.querySelector("#dw-capture-why")!.textContent).toBe("The fields you filled in are being looked up.");
    expect(root.querySelector(".dw-preview")!.textContent).not.toContain("fields:");
  });

  it("says which of the fields filled in the pages of its folder haven't, since they aren't sent", () => {
    const said = () => root.querySelector(".dw-fields-unsent")?.textContent ?? null;
    form({ type: "guide", dir: "guides", fields: { severity: "sev1", cause: "", on_call: "x" } });
    expect(said()).toBe("Not sent: Severity and On call, which the pages of this folder don't have.");
    void act(() => render(null, root));
    form({ type: "guide", dir: "incidents", fields: { severity: "sev1" } });
    expect(said()).toBeNull();
    // Not before it's known what the server's pages have.
    void act(() => render(null, root));
    form({ type: "guide", dir: "incidents", fields: { severity: "sev1" } }, { caps: null });
    expect([said(), root.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled]).toEqual([null, true]);
  });

  it("asks for a team's own where the person is on it, though it owns no page", async () => {
    const teamCollections = vi.fn(async () => [{ folder: "vault", fields: [{ name: "rotated", type: "date" }] }] as Collection[]);
    form({ type: "guide", dir: "vault", acl: "security" }, { teamCollections, caps: { ...CAPS, teams: ["devex"], on_teams: ["devex", "security"] } });
    await vi.waitFor(() => expect(names()).toEqual(["rotated"]));
    void act(() => render(null, root));
    // And not for one that owns pages, but isn't theirs: a page can't be for it.
    form({ type: "guide", dir: "vault", acl: "payments" }, { teamCollections, caps: { ...CAPS, teams: ["devex", "payments"], on_teams: ["devex"] } });
    expect(teamCollections).toHaveBeenCalledTimes(1);
  });

  it("goes by a team's name whatever it is", async () => {
    const teamCollections = vi.fn(async () => [{ folder: "vault", fields: [{ name: "rotated", type: "date" }] }] as Collection[]);
    form({ type: "guide", dir: "vault", acl: "constructor" }, { teamCollections, caps: { ...CAPS, teams: ["constructor"] } });
    await vi.waitFor(() => expect(names()).toEqual(["rotated"]));
    expect(teamCollections).toHaveBeenCalledTimes(1);
  });

  it("asks for a team's own collections once the page is for that team, and not while it's being typed", async () => {
    const vault: Collection = { folder: "vault", fields: [{ name: "rotated", type: "date" }] };
    const teamCollections = vi.fn(async () => [...CAPS.collections!, vault]);
    form({ type: "guide", dir: "vault" }, { teamCollections });
    const audience = [...root.querySelectorAll("label")].find((l) => l.textContent!.startsWith("Audience"))!.querySelector("input")!;
    const say = (v: string) =>
      void act(() => {
        audience.value = v;
        audience.dispatchEvent(new Event("input", { bubbles: true }));
      });
    say("secu");
    expect(names()).toEqual([]);
    say("security");
    await vi.waitFor(() => expect(names()).toEqual(["rotated"]));
    expect(teamCollections.mock.calls).toEqual([["security"]]);
    say("internal");
    expect(names()).toEqual([]);
  });
});
