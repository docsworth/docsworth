import { type ComponentProps, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type EditedPage, EditPage } from "../src/components/edit.js";
import { CaptureForm, type DraftInput, PrDone } from "../src/components/forms.js";
import { ADD_IT } from "../src/components/source-files.js";
import { SourceLine } from "../src/components/source-line.js";
import type { DraftStore } from "../src/drafts.js";
import { filesIn, NO_FILES, readFile, withFile } from "../src/source-files.js";
import type { Capabilities, DraftResult, PageSources, SourceState, WriteResult } from "../src/types.js";

// "Files it describes": what someone pastes or types read as a file, the field in New page and in an
// edit's Details, and the line under a page's verified date that says what it was checked against.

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

const F = { repo: "acme/infra", path: "docs/deploy.sh" };
const at = (path: string, repo = F.repo) => ({ repo, path });

describe("readFile: a pasted address, or owner/name/path", () => {
  it.each([
    ["https://github.com/acme/infra/blob/main/docs/deploy.sh", F],
    ["  https://github.com/acme/infra/blob/main/docs/deploy.sh?plain=1#L10-L20\n", F],
    ["https://www.github.com/acme/infra/blame/3f1c2d4/docs/deploy.sh", F],
    ["github.com/acme/infra/edit/main/docs/deploy.sh", F],
    ["https://github.com/acme/infra/raw/refs/heads/main/docs/deploy.sh", F],
    ["https://raw.githubusercontent.com/acme/infra/main/docs/deploy.sh", F],
    ["https://raw.githubusercontent.com/acme/infra/refs/heads/main/docs/deploy.sh", F],
    ["https://GitHub.com/acme/infra/blob/main/a%20b/c%23d.md", at("a b/c#d.md")],
    ["acme/infra/docs/deploy.sh", F],
    [" acme/infra/Makefile ", at("Makefile")],
    // A folder, as GitHub's address of it or by its path: with no slash at its end, which an older Docsworth refuses.
    ["https://github.com/acme/infra/tree/main/docs", at("docs")],
    ["https://github.com/acme/infra/tree/main/services/worker/", at("services/worker")],
    ["acme/infra/docs/", at("docs")],
  ])("%s", (given, file) => {
    expect(readFile(given)).toMatchObject({ file });
  });

  const own = { repo: "acme/knowledge", pages: "knowledge" };
  const mine = (path: string) => at(path, own.repo);
  it.each([
    ["scripts/deploy.sh", { file: mine("scripts/deploy.sh") }],
    [" Makefile ", { file: mine("Makefile") }],
    ["/scripts/ci/deploy.sh", { file: mine("scripts/ci/deploy.sh") }],
    ["./scripts/ci/deploy.sh", { file: mine("scripts/ci/deploy.sh") }],
    [".github/workflows/deploy.yml", { file: mine(".github/workflows/deploy.yml") }],
    ["https://github.com/acme/knowledge/blob/main/deploy.sh", { file: mine("deploy.sh") }],
    ["scripts/", { file: mine("scripts") }],
    ["/services/worker/", { file: mine("services/worker") }],
    ["services/worker/lib/", { file: at("lib", "services/worker"), or: mine("services/worker/lib") }],
    ["acme/infra/docs/deploy.sh", { file: F }],
    ["Acme/infra/docs/deploy.sh", { file: at(F.path, "Acme/infra") }],
    // Three names or more can be either: read as before, and the other is offered.
    ["scripts/ci/deploy.sh", { file: at("deploy.sh", "scripts/ci"), or: mine("scripts/ci/deploy.sh") }],
  ])("in this repository, %s", (given, read) => {
    expect(readFile(given, undefined, own)).toEqual(read);
  });

  it("refuses one of this repository's pages before it's sent, however it's named", () => {
    for (const given of ["knowledge/deploy.md", "/knowledge/runbooks/deploy.md", "knowledge/runbooks/deploy.md", "Knowledge/deploy.md", "acme/knowledge/knowledge/deploy.md", "https://github.com/ACME/knowledge/blob/main/knowledge/deploy.md", "/.knowledge/config.yaml"])
      expect(readFile(given, undefined, own), given).toEqual({ why: expect.stringMatching(/^That's in the folder the pages are in\./) });
    // Nor a folder that holds them.
    for (const given of ["docs/", "/docs", "Docs", "https://github.com/acme/knowledge/tree/main/docs"])
      expect(readFile(given, undefined, { repo: own.repo, pages: "docs/kb" }), given).toEqual({ why: "The folder the pages are in is inside that one. Of this repository's folders, a page can name only one with no pages in it." });
    expect(readFile("/docs/ci", undefined, { repo: own.repo, pages: "docs/kb" })).toEqual({ file: mine("docs/ci") });
    // Another repository's folder of that name is no page's here; and an older server doesn't say where the pages are.
    expect(readFile("acme/infra/knowledge/deploy.md", undefined, own)).toEqual({ file: at("knowledge/deploy.md") });
    expect(readFile("/knowledge/deploy.md", undefined, { repo: own.repo })).toEqual({ file: mine("knowledge/deploy.md") });
    // Nor is an owner that this repository has too taken for the folder of that name.
    expect(readFile("knowledge/infra/deploy.sh", undefined, { repo: "knowledge/kb", pages: "knowledge" })).toEqual({ file: at("deploy.sh", "knowledge/infra") });
    // Where the pages are the whole repository, no file of it is meant: another owner's is the only reading.
    const all = { repo: own.repo, pages: "." };
    expect(readFile("hashicorp/terraform/main.tf", undefined, all)).toEqual({ file: at("main.tf", "hashicorp/terraform") });
    // Not so where they're in a folder of any name.
    expect(readFile("scripts/ci/deploy.sh", undefined, { repo: own.repo, pages: "any/kb" })).toHaveProperty("or");
    expect(readFile("scripts/deploy.sh", undefined, all)).toEqual({ why: expect.stringMatching(/^That's in the folder the pages are in\./) });
  });

  it("refuses an address on another server, where a repository of that name would be another", () => {
    const own = "https://git.acme.example/acme/infra/blob/main/deploy.sh";
    const elsewhere = (host: string) => ({ why: `That address isn't on ${host}, the GitHub this knowledge base is on.` });
    for (const url of [own, "https://docs.google.com/document/d/abc/edit", "https://gitlab.com/acme/infra/-/blob/main/a.sh", "https://github.com.evil.example/acme/infra/blob/main/a.sh", "https://notgithub.com/acme/infra/blob/main/a.sh"]) expect(readFile(url), url).toEqual(elsewhere("github.com"));
    // On a GitHub of their own, that one's are taken, and github.com's aren't.
    expect(readFile(own, "git.acme.example")).toEqual({ file: at("deploy.sh") });
    expect(readFile("git.acme.example/acme/infra/blob/main/deploy.sh", "git.acme.example")).toEqual({ file: at("deploy.sh") });
    for (const url of ["https://github.com/acme/infra/blob/main/deploy.sh", "https://raw.githubusercontent.com/acme/infra/main/deploy.sh"]) expect(readFile(url, "git.acme.example"), url).toEqual(elsewhere("git.acme.example"));
  });

  it("says which branch it read an address with, wherever that name may go on past a slash", () => {
    const read = (ref: string) => readFile(`https://github.com/acme/infra/blob/${ref}/deploy.sh`);
    expect(read("release/2026")).toEqual({ file: at("2026/deploy.sh"), branch: "release" });
    expect(read("main/docs")).toEqual({ file: at("docs/deploy.sh"), branch: "main" });
    expect(readFile("https://github.com/acme/infra/raw/refs/heads/release/2026/deploy.sh")).toEqual({ file: at("2026/deploy.sh"), branch: "release" });
    // One name and one file, or a commit: read one way only. Nor is anything guessed of what's typed.
    expect(read("release")).toEqual({ file: at("deploy.sh") });
    expect(read(`${"a".repeat(40)}/docs`)).toEqual({ file: at("docs/deploy.sh") });
    expect(readFile("acme/infra/release/2026/deploy.sh")).toEqual({ file: at("release/2026/deploy.sh") });
  });

  it.each([
    ["https://github.com/acme/infra/tree/main", /^That address isn't a file's or a folder's\./],
    ["https://github.com/acme/infra/tree/main/", /^That address isn't a file's or a folder's\./],
    ["https://github.com/acme/infra", /^That address isn't a file's or a folder's\./],
    ["https://github.com/acme/infra/pull/12", /^That address isn't a file's or a folder's\./],
    ["https://github.com/acme/infra/blob/main", /^That address isn't a file's or a folder's\./],
    ["https://github.com/acme/infra/blob/main/%E0%A4%A", /^That address isn't a file's or a folder's\./],
    ["https://github.com/acme/infra/blob/main/a%5Cb.sh", /^That address isn't a file's or a folder's\./],
    ["docs/deploy.sh", /^Paste the file's address/],
    ["acme/infra/../x", /^Paste the file's address/],
    ["acme/infra/docs//", /^Paste the file's address/],
    ["", /^Paste the file's address/],
  ])("%s isn't one, and says what to do", (given, why) => {
    expect(readFile(given)).toEqual({ why: expect.stringMatching(why) });
  });

  it("adds a file once, brings back one taken off, and stops at 20", () => {
    expect(withFile(NO_FILES, F, [])).toEqual({ add: [F], remove: [] });
    expect(withFile(NO_FILES, at(F.path, "ACME/Infra"), [F])).toEqual({ why: "It's there already." });
    expect(withFile({ add: [F], remove: [] }, F, [])).toEqual({ why: "It's there already." });
    expect(withFile({ add: [], remove: [F] }, F, [F])).toEqual(NO_FILES);
    const many = Array.from({ length: 20 }, (_, i) => at(`${i}`));
    expect(withFile(NO_FILES, F, many)).toEqual({ why: "A page names at most 20 files." });
    expect(withFile({ add: [], remove: [many[0]!] }, F, many)).toMatchObject({ add: [F] });
  });

  it("reads a kept list by its shape alone", () => {
    expect(filesIn([F, { ...F, path: "x", more: 1 }, { repo: "x" }, null, "a/b/c", { repo: "a/b", path: "../c" }])).toEqual([F, at("x")]);
    for (const bad of [undefined, null, {}, "x"]) expect(filesIn(bad)).toEqual([]);
  });
});

describe("SourceLine: what the page was checked against", () => {
  const url = "https://github.com/acme/infra/compare/a..b";
  const of = (checked: boolean | null | undefined, over: Partial<SourceState> = {}, path = F.path) => ({ repo: F.repo, path, commit: "abc1234", state: "unchanged", checked, day: "2026-10-14", ...over }) as SourceState;
  const changed = { state: "changed", change: "modified", compare_url: url, file_url: null } as Partial<SourceState>;
  const line = (...sources: SourceState[]) => draw(<SourceLine sources={{ checked: true, problem: false, sources }} />).textContent;

  it("says of one file only what's known", () => {
    expect(line(of(true))).toBe("Checked against docs/deploy.sh as it was on 2026-10-14");
    expect(root!.querySelector("code")!.textContent).toBe("docs/deploy.sh");
    expect(line(of(true, changed))).toBe("Checked against docs/deploy.sh as it was on 2026-10-14, changed since");
    expect(line(of(true, { day: undefined }))).toBe("Checked against docs/deploy.sh");
    expect(line(of(false))).toBe("Describes docs/deploy.sh, not checked against it yet");
    expect(line(of(false, changed))).toBe("Describes docs/deploy.sh, not checked against it yet");
    expect(line(of(null))).toBe("Describes docs/deploy.sh");
    expect(line(of(null, changed))).toBe("Describes docs/deploy.sh, which changed since the version this page names"); // as in local mode
    expect(line(of(undefined))).toBe("Describes docs/deploy.sh"); // an older server
    expect(line(of(true, { folder: true }, "services/worker"))).toBe("Checked against services/worker/ as it was on 2026-10-14");
  });

  it("counts several, and never counts one it can't tell of as checked", () => {
    const n = (checked: boolean | null, count: number, over = {}) => Array.from({ length: count }, (_, i) => of(checked, over, `${checked}${i}`));
    expect(line(...n(true, 3))).toBe("Checked against 3 files");
    expect(line(...n(true, 2), ...n(true, 1, changed))).toBe("Checked against 3 files, 1 changed since");
    expect(line(...n(true, 1, changed), ...n(false, 1))).toBe("Checked against 1 file, changed since; describes 1 more, not checked against it yet");
    expect(line(...n(false, 2))).toBe("Describes 2 files, not checked against them yet");
    expect(line(...n(null, 2))).toBe("Describes 2 files");
    expect(line(...n(null, 2), ...n(null, 1, changed))).toBe("Describes 3 files, 1 changed since the version this page names");
    expect(line(...n(true, 1), ...n(null, 1, changed))).toBe("Checked against 1 file; describes 1 more, changed since the version this page names");
    expect(line(...n(null, 1), of(null, { folder: true }, "services/worker"))).toBe("Describes 2 files and folders");
    expect(line(...n(true, 1), ...n(false, 2), ...n(null, 1))).toBe("Checked against 1 file; describes 2 more, not checked against them yet; describes 1 more");
    expect(line(...n(false, 1), ...n(null, 2))).toBe("Describes 1 file, not checked against it yet; describes 2 more");
  });

  it("says nothing where no file is named to this person, or none could be read", () => {
    expect(line({ state: "unchecked", reason: "it's in the knowledge repository's pages folder" })).toBe("");
    for (const sources of [undefined, null, { checked: true, problem: true, sources: [] }, { checked: false, count: 2, problem: false, why: "x" }] as const) expect(draw(<SourceLine sources={sources as PageSources} />).textContent).toBe("");
  });

  it("draws a file's path as text", () => {
    line(of(true, {}, "<img src=x onerror=alert(1)>"));
    expect(root!.querySelector("img")).toBeNull();
  });
});

const field = () => root!.querySelector<HTMLInputElement>("#dw-source-files");
const listed = () => [...root!.querySelectorAll(".dw-source-files .dw-picked li")].map((li) => [li.querySelector("code")!.textContent, li.querySelector("s") ? "off" : li.querySelector(".dw-badge") ? "new" : "", li.querySelector("button")!.textContent]);
const said = () => root!.querySelector("#dw-source-files-hint")!;
const type = (text: string) =>
  act(() => {
    field()!.value = text;
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
const enter = () => {
  const e = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  act(() => void field()!.dispatchEvent(e));
  return e.defaultPrevented;
};
const paste = (text: string) => {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  Object.assign(e, { clipboardData: { getData: (t: string) => (t === "text/plain" ? text : "") } });
  act(() => void field()!.dispatchEvent(e));
  return e.defaultPrevented;
};
const press = (label: string) => act(() => [...root!.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label)!.click());
const memory = (): DraftStore & { kept: Map<string, string> } => {
  const kept = new Map<string, string>();
  return { kept, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } as never;
};
const CAPS = { mode: "github", login: "alice", repo: "acme/knowledge", org: "acme", writes: true, write_tools: ["draft_page", "propose_edit"], teams: ["platform"], pro: [] } as unknown as Capabilities;

describe("New page", () => {
  const PR = { id: "rb-argo", pr_number: 7, pr_url: "https://github.com/acme/knowledge/pull/7", branch: "docsworth/draft/rb-argo", path: "runbooks/argo.md" } as unknown as DraftResult;
  const WRITTEN = { title: "Deploy with Argo", body: "Promote it.", reason: "It's new." };
  function form(props: Partial<ComponentProps<typeof CaptureForm>> = {}) {
    const submit = vi.fn(async (_: DraftInput) => PR);
    draw(<CaptureForm caps={CAPS} teams={["platform"]} initial={WRITTEN} onSubmit={submit} saveKey describes {...props} />);
    return submit;
  }
  const send = () => root!.querySelector<HTMLButtonElement>("button[type=submit]")!;

  it("isn't asked in the extension's panel, nor in a folder with no GitHub repository", () => {
    form({ describes: undefined });
    expect(field()).toBeNull();
    form({ caps: { ...CAPS, mode: "local" } as Capabilities });
    expect(field()).toBeNull();
  });

  it("adds an address as it's pasted, and one typed on Enter or Add, and sends them with no commit", async () => {
    const submit = form();
    expect(paste("https://github.com/acme/infra/blob/main/docs/deploy.sh")).toBe(true);
    expect([listed(), field()!.value]).toEqual([[["docs/deploy.sh", "", "Take off"]], ""]);
    type("acme/infra/Makefile");
    expect(enter()).toBe(true); // it adds, and doesn't send the page
    type("acme/infra/ci.yml");
    press("Add");
    press("Take off Makefile");
    expect(listed().map(([path]) => path)).toEqual(["docs/deploy.sh", "ci.yml"]);
    expect(submit).not.toHaveBeenCalled();
    expect(root!.querySelector(".dw-preview")!.textContent).toContain("sources:  # each with its newest commit, looked up as this is sent\n  - repo: acme/infra\n    path: docs/deploy.sh\n  - repo: acme/infra\n    path: ci.yml\n");
    act(() => send().click());
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({ title: "Deploy with Argo", sources: [F, at("ci.yml")] });
  });

  it("says why what's typed isn't a file, and doesn't save while it's there", async () => {
    const submit = form();
    type("https://github.com/acme/infra/pull/12");
    expect(root!.querySelector("#dw-capture-why")!.textContent).toBe(ADD_IT);
    expect(send().disabled).toBe(true);
    enter();
    expect([said().getAttribute("role"), said().textContent]).toEqual(["alert", "That address isn't a file's or a folder's. Open it on GitHub, then copy its address."]);
    expect(field()!.value).toBe("https://github.com/acme/infra/pull/12");
    type("");
    expect(said().getAttribute("role")).toBeNull();
    expect(send().disabled).toBe(false);
    act(() => send().click());
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).not.toHaveProperty("sources");
  });

  it("takes a folder's address as it's pasted, and names it with no slash at its end", async () => {
    const submit = form();
    paste("https://github.com/acme/infra/tree/main/services/worker/");
    expect(listed().map(([path]) => path)).toEqual(["services/worker"]);
    act(() => send().click());
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({ sources: [at("services/worker")] });
  });

  it("says how it read an address, for as long as that file is there", () => {
    form();
    paste("https://github.com/acme/infra/blob/release/2026/deploy.sh");
    const note = () => root!.querySelector(".dw-read-as");
    expect([note()!.getAttribute("role"), note()!.textContent]).toEqual(["status", "Read as 2026/deploy.sh on the branch release. Not that file? Take it off, and type owner/name/path."]);
    press("Take off 2026/deploy.sh");
    expect(note()).toBeNull();
    type("acme/infra/deploy.sh");
    enter();
    expect([listed().map(([path]) => path), note()]).toEqual([["deploy.sh"], null]);
    paste("https://github.com/acme/infra/blob/main/a/b.sh");
    expect(note()!.textContent).toContain("Read as a/b.sh on the branch main.");
    paste("https://github.com/acme/infra/blob/main/c.sh");
    expect(note()).toBeNull();
  });

  it("takes a path in this repository, and offers it where what was typed may be one", async () => {
    const submit = form({ caps: { ...CAPS, knowledge_root: "knowledge" } as Capabilities });
    type("scripts/deploy.sh");
    enter();
    expect(root!.querySelector(".dw-read-as")).toBeNull();
    type("scripts/ci/release.sh");
    enter();
    expect(root!.querySelector(".dw-read-as")!.textContent).toBe("Read as release.sh in the repository scripts/ci. It's a path in this repository");
    press("It's a path in this repository");
    expect([listed().map(([path]) => path), root!.querySelector(".dw-read-as")]).toEqual([["scripts/deploy.sh", "scripts/ci/release.sh"], null]);
    type("knowledge/deploy.md");
    enter();
    expect([said().getAttribute("role"), said().textContent]).toEqual(["alert", "That's in the folder the pages are in. Of this repository's files, a page can name only the others, such as a script."]);
    type("");
    act(() => send().click());
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({ sources: [at("scripts/deploy.sh", "acme/knowledge"), at("scripts/ci/release.sh", "acme/knowledge")] });
  });

  it("takes addresses on the GitHub the knowledge base is on, in both forms", async () => {
    const caps = { ...CAPS, github_host: "git.acme.example" } as Capabilities;
    form({ caps });
    expect(field()!.placeholder).toBe("https://git.acme.example/…/blob/main/deploy.sh");
    paste("https://github.com/acme/infra/blob/main/a.sh");
    expect([listed(), said().textContent]).toEqual([[], "That address isn't on git.acme.example, the GitHub this knowledge base is on."]);
    paste("https://git.acme.example/acme/infra/blob/main/a.sh");
    expect(listed().map(([path]) => path)).toEqual(["a.sh"]);
    const page = { id: "p", title: "P", path: "knowledge/p.md", type: "guide", status: "canonical", owner_team: "platform", last_verified: "2026-10-15", due: null, sla_state: "fresh", citable: true, review_every: "90d", acl: "internal", supersedes: [], applies_to: [], flags: [], content: "x\n", links: {}, source_count: 0 } as unknown as EditedPage;
    draw(<EditPage page={page} caps={caps} navigate={() => {}} onSubmit={vi.fn()} onCancel={() => {}} onDone={() => {}} sources={vi.fn()} naming load={() => new Promise<never>(() => {})} />);
    paste("https://git.acme.example/acme/infra/blob/main/a.sh");
    expect(listed().map(([path]) => path)).toEqual(["a.sh"]);
  });

  it("leaves a paste into words already there to the field", () => {
    form();
    type("acme/infra/");
    expect(paste("https://github.com/acme/infra/blob/main/docs/deploy.sh")).toBe(false);
    expect(paste("docs/deploy.sh")).toBe(false);
    expect(listed()).toEqual([]);
  });

  it("keeps the files with the draft, and gives them back", async () => {
    const drafts = memory();
    form({ drafts, session: "s1", initial: undefined });
    paste("https://github.com/acme/infra/blob/main/docs/deploy.sh");
    leave();
    expect([...drafts.kept.values()].join()).toContain("docs/deploy.sh");
    form({ drafts, session: "s1", initial: undefined });
    expect(listed()).toEqual([]);
    press("Restore it");
    expect(listed().map(([path]) => path)).toEqual(["docs/deploy.sh"]);
  });
});

describe("An edit's Details", () => {
  const PAGE = {
    id: "rb-deploy-prod", title: "Deploy", path: "knowledge/runbooks/deploy.md", type: "runbook", status: "canonical", owner_team: "platform", last_verified: "2026-10-15", due: null, sla_state: "fresh", citable: true,
    review_every: "90d", acl: "internal", supersedes: [], applies_to: [], flags: [], content: "# Deploy\n\nPromote.\n", links: {}, source_count: 3,
  } as unknown as EditedPage;
  const NAMES: PageSources = { checked: true, problem: false, sources: [{ ...F, commit: "abc1234", state: "unchanged", checked: true }, { ...at("old.sh"), commit: "abc1234", state: "unchanged", checked: null }, { state: "unchecked", reason: "x" }] };
  const PR: WriteResult = { pr_url: "https://github.com/acme/knowledge/pull/7", pr_number: 7, branch: "docsworth/propose/x" };
  function open(props: Partial<Parameters<typeof EditPage>[0]> = {}) {
    const calls = { submit: vi.fn(async () => PR), sources: vi.fn(async () => NAMES), done: vi.fn(), dirty: vi.fn() };
    draw(<EditPage page={PAGE} caps={CAPS} navigate={() => {}} onSubmit={calls.submit} onDirty={calls.dirty} onCancel={() => {}} onDone={calls.done} sources={calls.sources} load={() => new Promise<never>(() => {})} {...props} />);
    return calls;
  }
  const fact = () => [...root!.querySelectorAll(".dw-details dt")].find((dt) => dt.textContent === "Files it describes")?.nextElementSibling?.textContent;
  const reason = (text: string) =>
    act(() => {
      const input = root!.querySelector<HTMLInputElement>("input[name=reason]")!;
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const line = () => root!.querySelector("#dw-edit-why")!.textContent;

  it("says how many it names, and asks which only once Details is open", async () => {
    const { sources } = open();
    expect([fact(), field(), sources.mock.calls.length]).toEqual(["3", null, 0]);
    press("Details");
    await vi.waitFor(() => expect(listed()).toEqual([["docs/deploy.sh", "", "Take off"], ["old.sh", "", "Take off"]]));
    // The one this person isn't told of is counted, never named, and no change here touches it.
    expect(root!.querySelector(".dw-source-files")!.textContent).toContain("And 1 not shown: Docsworth couldn't confirm its repository, or it's one a page can't name.");
    expect(sources).toHaveBeenCalledOnce();
  });

  it("sends the files to name and to stop naming, alone, and says them changed", async () => {
    const { submit, dirty } = open();
    press("Details");
    await vi.waitFor(() => expect(listed()).toHaveLength(2));
    paste("https://github.com/acme/infra/blob/main/new.sh");
    press("Take off old.sh");
    expect(listed()).toEqual([["docs/deploy.sh", "", "Take off"], ["old.sh", "off", "Keep"], ["new.sh", "new", "Take off"]]);
    expect(dirty).toHaveBeenLastCalledWith(true);
    press("Details");
    expect(fact()).toBe("3 changed");
    reason("It moved.");
    press("Open a PR");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]).toEqual([{ frontmatter: { sources: { add: [at("new.sh")], remove: [at("old.sh")] } } }, "It moved."]);
  });

  it("sends them beside a change to a field, and nothing for a file taken off and kept", async () => {
    const { submit } = open();
    press("Details");
    await vi.waitFor(() => expect(listed()).toHaveLength(2));
    press("Take off old.sh");
    press("Keep old.sh");
    expect(line()).toBe("Nothing is changed yet.");
    paste("https://github.com/acme/infra/blob/main/new.sh");
    act(() => {
      const title = root!.querySelector<HTMLInputElement>("input[name=title]")!;
      title.value = "Deploy it";
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
    reason("r");
    press("Open a PR");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]).toEqual([{ frontmatter: { title: "Deploy it", sources: { add: [at("new.sh")] } } }, "r"]);
  });

  it("doesn't save past one typed and not added, whether or not Details is open", async () => {
    const { submit } = open({ page: { ...PAGE, source_count: 0 } });
    press("Details");
    type("acme/infra/new.sh");
    reason("r");
    expect(line()).toBe(ADD_IT);
    // The same beside a change that could be saved.
    act(() => {
      const title = root!.querySelector<HTMLInputElement>("input[name=title]")!;
      title.value = "Deploy it";
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(line()).toBe(ADD_IT);
    press("Details");
    expect(root!.querySelector(".dw-fields")!.textContent).toContain(ADD_IT);
    press("Open a PR");
    expect(submit).not.toHaveBeenCalled();
  });

  it("opens at the field when asked to name one", () => {
    open({ naming: true, page: { ...PAGE, source_count: 0 } });
    expect(document.activeElement).toBe(field());
  });

  it("takes a path in this repository there too, and refuses one of its pages", async () => {
    const { submit } = open({ page: { ...PAGE, source_count: 0 }, caps: { ...CAPS, knowledge_root: "knowledge" } as Capabilities, naming: true });
    type("knowledge/x.md");
    enter();
    expect(said().getAttribute("role")).toBe("alert");
    type("scripts/deploy.sh");
    enter();
    reason("r");
    press("Open a PR");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]).toEqual([{ frontmatter: { sources: { add: [at("scripts/deploy.sh", "acme/knowledge")] } } }, "r"]);
  });

  it("isn't offered on a change to a PR, or in a folder", () => {
    for (const props of [{ pr: { number: 3, url: null } }, { caps: { ...CAPS, mode: "local" } as Capabilities }, { sources: undefined }]) {
      open({ ...props, naming: true });
      expect([field(), fact()]).toEqual([null, undefined]);
    }
    open({ pr: { number: 3, url: null }, caps: { ...CAPS, knowledge_root: "knowledge" } as Capabilities });
    press("Details");
    expect(root!.textContent).toContain("A change to your PR can't move the page, or name the files it describes: open a new PR for that.");
  });

  it("says so where the page's files can't be looked up, or its list isn't valid", async () => {
    open({ sources: () => Promise.reject(new Error("no")) });
    press("Details");
    await vi.waitFor(() => expect(root!.textContent).toContain("The files it names couldn't be looked up"));
    open({ sources: async () => ({ checked: true, problem: true, sources: [] }) });
    press("Details");
    await vi.waitFor(() => expect(root!.textContent).toContain("Its list of files isn't valid, so it can't be changed here"));
  });

  it("keeps the change with the draft, and gives it back", async () => {
    const drafts = memory();
    open({ drafts, session: "s1" });
    press("Details");
    await vi.waitFor(() => expect(listed()).toHaveLength(2));
    paste("https://github.com/acme/infra/blob/main/new.sh");
    press("Take off old.sh");
    leave();
    const { submit } = open({ drafts, session: "s1" });
    expect(fact()).toBe("3");
    press("Restore those changes");
    expect(fact()).toBe("3 changed");
    reason("r");
    press("Open a PR");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]).toEqual([{ frontmatter: { sources: { add: [at("new.sh")], remove: [at("old.sh")] } } }, "r"]);
  });
});

it("says a file is named as it is now where GitHub doesn't have it as it stood", () => {
  draw(<PrDone result={{ pr_url: "https://github.com/acme/knowledge/pull/3", pr_number: 3, branch: "b", sources: { named: [{ ...F, commit: "a".repeat(40), newest: true }] } }} what="Proposed" />);
  expect(root!.textContent).toContain("docs/deploy.sh is named as it is now: GitHub doesn't have it as it stood when the page was last verified, so a change since isn't known.");
});

it("what a PR says once it's open: a file that changed since the page was verified, and where to see it", () => {
  const named = [{ ...F, commit: "a".repeat(40), changed_since: "https://github.com/acme/infra/compare/a..b" }, { ...at("same.sh"), commit: "a".repeat(40) }, { ...at("odd.sh"), commit: "a".repeat(40), changed_since: "javascript:alert(1)" }];
  draw(<PrDone result={{ pr_url: "https://github.com/acme/knowledge/pull/3", pr_number: 3, branch: "b", sources: { named } }} what="Proposed" />);
  expect(root!.textContent).toBe("Proposed: PR #3. Its owners review it there; nothing changes until they merge it.docs/deploy.sh has changed since the page was last verified: what changed. Check the page against it.");
  expect([...root!.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://github.com/acme/knowledge/pull/3", "https://github.com/acme/infra/compare/a..b"]);
});
