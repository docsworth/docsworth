import { type ComponentProps, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangeView } from "../src/components/diff.js";
import { type EditedPage, EditPage } from "../src/components/edit.js";
import { CaptureForm, type DraftInput } from "../src/components/forms.js";
import { TruthLine } from "../src/components/source-line.js";
import { NAME_THE_FILE, truthNeeds } from "../src/components/truth.js";
import type { DraftStore } from "../src/drafts.js";
import type { Capabilities, DraftResult, HistorySide, PageSources, WriteResult } from "../src/types.js";

// Where a page's truth lives: the question in New page and in an edit's Details, what's sent of the answer,
// what isn't lost of it, and the line on the page.

let root: HTMLElement | undefined;
const leave = () => {
  if (!root) return;
  act(() => render(null, root!));
  root.remove();
  root = undefined;
};
afterEach(leave);
const draw = (what: preact.ComponentChild) => {
  leave();
  root = document.createElement("div");
  document.body.appendChild(root);
  act(() => render(what, root!));
  return root;
};
const LINK = "https://docs.example.com/price-list";
const question = () => root!.querySelector<HTMLSelectElement>("#dw-truth");
const link = () => root!.querySelector<HTMLInputElement>("input[name=source_of_truth]");
const answers = () => [...question()!.options].map((o) => o.value);
const answer = (value: string) =>
  act(() => {
    question()!.value = value;
    question()!.dispatchEvent(new Event("change", { bubbles: true }));
  });
const type = (field: HTMLInputElement, text: string) =>
  act(() => {
    field.value = text;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (label: string) => act(() => [...root!.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label)!.click());
const memory = (): DraftStore & { kept: Map<string, string> } => {
  const kept = new Map<string, string>();
  return { kept, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } as never;
};
const CAPS = { mode: "github", login: "alice", repo: "acme/knowledge", org: "acme", knowledge_root: "knowledge", writes: true, write_tools: ["draft_page", "propose_edit"], teams: ["platform"], pro: [] } as unknown as Capabilities;
const FOLDER = { ...CAPS, mode: "local", repo: null } as unknown as Capabilities;

it("truthNeeds: what's wrong with an answer, in a person's words", () => {
  for (const ok of ["", "page", "code", LINK, ` ${LINK} `]) expect(truthNeeds(ok), ok).toBeNull();
  expect(truthNeeds("https://")).toBe("Paste the link where its truth is kept up to date.");
  expect(truthNeeds("https://ana:pw@example.com")).toContain("take it out");
  for (const bad of ["wiki/prices", "ftp://x", "https://a b", `https://${LINK}`]) expect(truthNeeds(bad), bad).toBe("Where its truth lives needs an http or https link.");
});

describe("New page", () => {
  const PR = { id: "rb-argo", pr_number: 7, pr_url: "https://github.com/acme/knowledge/pull/7", branch: "b", path: "runbooks/argo.md" } as unknown as DraftResult;
  function form(props: Partial<ComponentProps<typeof CaptureForm>> = {}) {
    const submit = vi.fn(async (_: DraftInput) => PR);
    draw(<CaptureForm caps={CAPS} teams={["platform"]} initial={{ title: "T", body: "B.", reason: "r" }} onSubmit={submit} saveKey describes {...props} />);
    return submit;
  }
  const why = () => root!.querySelector("#dw-capture-why")!.textContent;
  const send = async (submit: ReturnType<typeof form>) => {
    act(() => root!.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    return submit.mock.calls[0]![0];
  };

  it("opens unanswered, and sends nothing of it so", async () => {
    const submit = form();
    expect([question()!.value, answers()]).toEqual(["", ["", "page", "code", "link"]]);
    expect(await send(submit)).not.toHaveProperty("source_of_truth");
  });

  it("isn't asked in the extension's panel, and offers no files to follow in a folder", () => {
    form({ describes: undefined });
    expect(question()).toBeNull();
    form({ caps: FOLDER });
    expect(answers()).toEqual(["", "page", "link"]);
  });

  it("asks for the link once that's the answer, and waits for a whole one", async () => {
    const submit = form();
    answer("link");
    // Empty, so that a link pasted there is the whole of it.
    expect([link()!.value, link()!.placeholder, document.activeElement === link(), why()]).toEqual(["", "https://", true, "Paste the link where its truth is kept up to date."]);
    type(link()!, "docs.example.com");
    expect(why()).toBe("Where its truth lives needs an http or https link.");
    type(link()!, LINK);
    expect(root!.querySelector(".dw-preview")!.textContent).toContain(`source_of_truth: ${LINK}\n`);
    expect(await send(submit)).toMatchObject({ source_of_truth: LINK });
  });

  it("keeps the answer a link while the field is emptied, and drops the link with another answer", () => {
    form();
    answer("link");
    type(link()!, "");
    expect([question()!.value, link()!.value]).toEqual(["link", ""]);
    // Nor is a word of the other answers one of them, typed there.
    for (const word of ["page", "code"]) {
      type(link()!, word);
      expect([question()!.value, link()!.value]).toEqual(["link", `https://${word}`]);
    }
    answer("page");
    expect(link()).toBeNull();
    expect(root!.querySelector(".dw-preview")!.textContent).toContain("source_of_truth: page\n");
  });

  it("doesn't save one that follows files until it names one", async () => {
    const submit = form();
    answer("code");
    expect(why()).toBe(NAME_THE_FILE);
    type(root!.querySelector<HTMLInputElement>("#dw-source-files")!, "acme/infra/deploy.sh");
    press("Add");
    expect(await send(submit)).toMatchObject({ source_of_truth: "code", sources: [{ repo: "acme/infra", path: "deploy.sh" }] });
  });

  it("keeps the answer with the draft", () => {
    const drafts = memory();
    form({ drafts, session: "s", initial: undefined });
    answer("page");
    leave();
    form({ drafts, session: "s", initial: undefined });
    press("Restore it");
    expect(question()!.value).toBe("page");
  });
});

describe("An edit's Details", () => {
  const PAGE = {
    id: "rb-deploy-prod", title: "Deploy", path: "knowledge/runbooks/deploy.md", type: "runbook", status: "canonical", owner_team: "platform", last_verified: "2026-10-15", due: null, sla_state: "fresh", citable: true,
    review_every: "90d", acl: "internal", supersedes: [], applies_to: [], flags: [], content: "# Deploy\n\nPromote.\n", links: {}, source_count: 0, source_of_truth: null,
  } as unknown as EditedPage;
  const PR: WriteResult = { pr_url: "https://github.com/acme/knowledge/pull/7", pr_number: 7, branch: "b" };
  function open(props: Partial<Parameters<typeof EditPage>[0]> = {}) {
    const submit = vi.fn(async (..._: unknown[]) => PR);
    draw(<EditPage page={PAGE} caps={CAPS} navigate={() => {}} onSubmit={submit} onCancel={() => {}} onDone={() => {}} sources={async () => ({ checked: true, problem: false, sources: [] })} load={() => new Promise<never>(() => {})} {...props} />);
    return submit;
  }
  const fact = () => [...root!.querySelectorAll(".dw-details dt")].find((dt) => dt.textContent === "Where its truth lives")?.nextElementSibling?.textContent;
  const line = () => root!.querySelector("#dw-edit-why")!.textContent;
  const save = async (submit: ReturnType<typeof open>) => {
    type(root!.querySelector<HTMLInputElement>("input[name=reason]")!, "r");
    press("Open a PR");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    return submit.mock.calls[0]![0];
  };

  it("says what the page says, and sends a new answer, a changed one, and one taken away", async () => {
    let submit = open();
    // Of a page that doesn't say, the closed line says nothing: it would take a line from the text on a phone.
    expect(fact()).toBeUndefined();
    answer("page");
    expect(fact()).toBe("This page is the original changed");
    expect(await save(submit)).toEqual({ frontmatter: { source_of_truth: "page" } });
    submit = open({ page: { ...PAGE, source_of_truth: LINK } });
    expect([fact(), link()!.value]).toEqual(["docs.example.com/price-list", LINK]);
    type(link()!, `${LINK}/new`);
    expect(await save(submit)).toEqual({ frontmatter: { source_of_truth: `${LINK}/new` } });
    submit = open({ page: { ...PAGE, source_of_truth: "page" } });
    answer("");
    expect(fact()).toBe("Not stated changed");
    expect(await save(submit)).toEqual({ frontmatter: { source_of_truth: null } });
    // However long the link, it's a few words of that line.
    open({ page: { ...PAGE, source_of_truth: `${LINK}?${"x".repeat(1900)}` } });
    expect(fact()).toBe(`docs.example.com/price-list?${"x".repeat(28)}\u2026`);
  });

  it("wants a file named for one that follows files, whichever of the two is changed", async () => {
    let submit = open();
    press("Details");
    answer("code");
    expect(line()).toContain(NAME_THE_FILE);
    const add = () => (type(root!.querySelector<HTMLInputElement>("#dw-source-files")!, "acme/infra/deploy.sh"), press("Add"));
    add();
    expect(await save(submit)).toEqual({ frontmatter: { source_of_truth: "code", sources: { add: [{ repo: "acme/infra", path: "deploy.sh" }] } } });
    // The last one taken off a page that follows it.
    const sources = async (): Promise<PageSources> => ({ checked: true, problem: false, sources: [{ repo: "acme/infra", path: "deploy.sh", commit: "abc1234", state: "unchanged" }] });
    submit = open({ page: { ...PAGE, source_of_truth: "code", source_count: 1 }, sources });
    press("Details");
    await vi.waitFor(() => press("Take off deploy.sh"));
    expect(line()).toContain(NAME_THE_FILE);
    answer("page");
    expect(await save(submit)).toEqual({ frontmatter: { source_of_truth: "page", sources: { remove: [{ repo: "acme/infra", path: "deploy.sh" }] } } });
  });

  it("offers files to follow only where the page can name some", () => {
    open({ caps: FOLDER });
    expect(answers()).toEqual(["", "page", "link"]);
    open({ caps: FOLDER, page: { ...PAGE, source_count: 2 } });
    expect(answers()).toEqual(["", "page", "code", "link"]);
    // On a PR's version, whose files the page's count doesn't tell, the server decides.
    open({ pr: { number: 3, url: null } });
    answer("code");
    expect(line()).not.toContain(NAME_THE_FILE);
  });

  it("can't be changed where it names a page they can't see, and says why", () => {
    open({ page: { ...PAGE, source_of_truth: "[restricted page]", truth_redacted: true } });
    expect([fact(), question()!.disabled, link()]).toEqual(["not shown", true, null]);
    expect(root!.querySelector("#dw-truth-hint")!.textContent).toBe("It's a page you can't see, so only its owners can change this.");
    expect(line()).toBe("Nothing is changed yet.");
  });

  it("opens at the question when asked to say it", () => {
    open({ telling: true });
    expect(document.activeElement).toBe(question());
  });

  it("gives back a draft that set it, and one that took it away", async () => {
    for (const [page, to, sent] of [[PAGE, "page", "page"], [{ ...PAGE, source_of_truth: "page" }, "", null]] as const) {
      const drafts = memory();
      open({ drafts, session: "s", page });
      answer(to);
      leave();
      const submit = open({ drafts, session: "s", page });
      press("Restore those changes");
      expect(question()!.value).toBe(to);
      expect(await save(submit)).toEqual({ frontmatter: { source_of_truth: sent } });
    }
  });

  it("over a draft of something else, says that someone changed where its truth lives meanwhile, or took it away", async () => {
    for (const [was, now, said] of [
      ["page", LINK, `this page is the original \u2192 ${LINK}`],
      ["page", null, "this page is the original \u2192 not stated"],
      [null, "page", "not stated \u2192 this page is the original"],
    ] as const) {
      const drafts = memory();
      open({ drafts, session: "s", page: { ...PAGE, source_of_truth: was } });
      type(root!.querySelector<HTMLInputElement>("input[name=title]")!, "Deploy it");
      leave();
      open({ drafts, session: "s", page: { ...PAGE, source_of_truth: now } });
      press("Restore those changes");
      press("See what changed");
      await vi.waitFor(() => expect(root!.querySelector("dialog .dw-change")?.textContent).toContain(said));
    }
  });

  it("gives back a draft kept before the app asked, whose page then had no such field", async () => {
    const drafts = memory();
    open({ drafts, session: "s" });
    type(root!.querySelector<HTMLInputElement>("input[name=title]")!, "Deploy it");
    leave();
    // As the version before this one kept it.
    const [key, kept] = [...drafts.kept][0]!;
    const old = JSON.parse(kept) as { was: { form: Record<string, unknown> } };
    expect(old.was.form).toHaveProperty("source_of_truth", "");
    delete old.was.form.source_of_truth;
    drafts.kept.set(key, JSON.stringify(old));
    let submit = open({ drafts, session: "s" });
    press("Restore those changes");
    expect(await save(submit)).toEqual({ frontmatter: { title: "Deploy it" } });
    // And over a page that says it by now: what it says stays.
    drafts.kept.set(key, JSON.stringify(old));
    submit = open({ drafts, session: "s", page: { ...PAGE, source_of_truth: "page" } });
    press("Restore those changes");
    expect(question()!.value).toBe("page");
    expect(await save(submit)).toEqual({ frontmatter: { title: "Deploy it" } });
  });

  it("puts two different answers to the person, in words", async () => {
    const submit = open({ now: async () => ({ ...PAGE, source_of_truth: LINK }) as EditedPage });
    answer("page");
    type(root!.querySelector<HTMLInputElement>("input[name=reason]")!, "r");
    press("Open a PR");
    await vi.waitFor(() => expect(document.querySelector("dialog.dw-clashes")).toBeTruthy());
    const asked = document.querySelector("dialog.dw-clashes")!.textContent!;
    for (const said of ["Where its truth lives", LINK, "This page is the original"]) expect(asked).toContain(said);
    expect(submit).not.toHaveBeenCalled();
  });
});

it("a change to it is shown as it is, a link's letters among it", () => {
  const side = (source_of_truth: string | null): HistorySide => ({ title: "T", body: "b", fields: { type: "guide", status: "canonical", owner_team: "platform", acl: "internal", review_every: "90d", last_verified: "2026-10-15", applies_to: [], description: null, supersedes: [], sources: 0, source_of_truth } });
  const said = (before: string | null, after: string | null) => draw(<ChangeView change={{ before: side(before), after: side(after) }} />).textContent;
  expect(said(null, "page")).toContain("not stated \u2192 this page is the original");
  expect(said("https://example.com/Prices", "https://example.com/prices")).toContain("https://example.com/Prices \u2192 https://example.com/prices");
  expect(said("page", "page")).not.toContain("where its truth lives");
  // A server from before the field.
  expect(draw(<ChangeView change={{ before: side(undefined as never), after: side(null) }} />).textContent).not.toContain("where its truth lives");
});

describe("TruthLine", () => {
  const line = (page: ComponentProps<typeof TruthLine>["page"], more: Partial<ComponentProps<typeof TruthLine>> = {}) => draw(<TruthLine page={page} sources={null} navigate={() => {}} {...more} />).textContent;
  const names = (...paths: string[]): PageSources => ({ checked: true, problem: false, sources: paths.map((path) => ({ repo: "acme/infra", path, commit: "abc1234", state: "unchanged" as const })) });

  it("says what the page says, and that it doesn't where it doesn't", () => {
    expect(line({ source_of_truth: null })).toBe("Source of truth not stated");
    expect(line({ source_of_truth: null }, { sayHref: "/p/x/edit?truth" })).toBe("Source of truth not stated \u00b7 Say where it lives");
    expect(root!.querySelector("a")!.getAttribute("href")).toBe("/p/x/edit?truth");
    expect(line({ source_of_truth: "page" })).toBe("This page is the original");
    expect(line({ source_of_truth: "code" }, { sources: names("docs/deploy.md") })).toBe("Follows docs/deploy.md");
    expect(line({ source_of_truth: "code" }, { sources: names("a", "b") })).toBe("Follows the 2 files it names");
    expect(line({ source_of_truth: "code" })).toBe("Follows the files it names");
    expect(line({ source_of_truth: null, truth_problem: true }, { sayHref: "/x" })).toBe("Its source of truth isn't valid: docsworth lint says why");
    expect(line({})).toBe(""); // an older server
  });

  it("shows where a link goes before it's followed, and opens it apart", () => {
    expect(line({ source_of_truth: LINK })).toBe("The truth is at docs.example.com/price-list, and Docsworth can't tell when that changes");
    const a = root!.querySelector("a")!;
    expect([a.getAttribute("href"), a.target, a.rel, a.title]).toEqual([LINK, "_blank", "noopener noreferrer", LINK]);
    expect(line({ source_of_truth: `https://example.com/${"x".repeat(80)}` })).toContain(`example.com/${"x".repeat(39)}\u2026, and`);
    expect(line({ source_of_truth: "https://example.com" })).toContain("The truth is at example.com, and");
    // The server's name as it's reached, not as it's drawn: one that only looks like another's.
    expect(line({ source_of_truth: "https://\u0430pple.com/x" })).toContain("xn--");
  });

  it("links nowhere for one hidden from the reader, or that isn't a link at all", () => {
    for (const page of [{ source_of_truth: "[restricted page]", truth_redacted: true as const }, { source_of_truth: "javascript:alert(1)" }, { source_of_truth: "https://" }]) {
      expect(line(page)).toBe("The truth is on a page you can't see, and Docsworth can't tell when that changes");
      expect(root!.querySelector("a")).toBeNull();
    }
  });
});
