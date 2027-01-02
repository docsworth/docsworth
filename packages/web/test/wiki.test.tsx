import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DocsworthClient, DocsworthError, THEME_KEY } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadRepo } from "../../../src/core/repo.js";
import { gitAt } from "../../../test/git-fixture.js";
import { copyAcme, page } from "../../../test/helpers.js";
import { App } from "../src/app.js";

// The wiki shell against a real `docsworth serve` (local mode) on a copy of examples/acme with
// git history: the sidebar's tree, breadcrumbs, the index of pages, a page's rail (contents,
// details, gone files, linked from, history and its changes), the reading tools, recently
// changed, and a page's neighbours. Nothing between the app and the server is faked, but for
// GitHub's answers, which local mode can't give.

let origin = "";
let TOKEN = "";
let hidden: { id: string; title: string; path: string }[] = [];
let shas: string[] = [];

// Markup that names no page: `<img src=x>` would, and redaction takes it as it should.
const XSS = "<b onmouseover=alert(1)>Bold</b>";
// A code block the page view highlights, markup in it.
const CODE = "const greet = (who: string) => `<b onmouseover=alert(1)>${who}</b>`; // hi";

beforeAll(async () => {
  const acme = copyAcme();
  const write = (files: Record<string, string>) => {
    for (const [p, text] of Object.entries(files)) writeFileSync(join(acme.root, p), text);
  };
  // A security page among the runbooks, one linking to the deploy runbook, a page with sources,
  // and a page whose title and heading are markup as text.
  write({
    "knowledge/runbooks/rotate-keys.md": page({ id: "rb-rotate-keys", title: "Rotate the signing keys", type: "runbook", owner_team: "platform", acl: "security" }),
    "knowledge/security/deploy-notes.md": page({ id: "sec-deploy-notes", title: "Deploy notes", owner_team: "security", acl: "security" }, "# Deploy notes\n\n[deploy](../runbooks/deploy-production.md)\n"),
    "knowledge/onboarding/original.md": page({ id: "guide-original", title: "The original", type: "guide", owner_team: "devex", source_of_truth: "page" }),
    "knowledge/onboarding/elsewhere.md": page({ id: "guide-elsewhere", title: "Kept elsewhere", type: "guide", owner_team: "devex", source_of_truth: "https://docs.example.com/prices" }),
    "knowledge/onboarding/markup.md": page({ id: "guide-markup", title: XSS, owner_team: "devex" }, `# Markup\n\n## \\<b onmouseover=alert(1)\\>Bold\\</b\\>\n\nText.\n\n\`\`\`ts\n${CODE}\n\`\`\`\n`),
  });
  const g = gitAt(acme.root);
  g.write({ "tools/deploy/canary.sh": "echo canary\n" });
  shas.push(g.commit("2026-08-03", "Import, with Rotate the signing keys", "Ana Reyes"));
  const rollback = join(acme.root, "knowledge/runbooks/rollback-deploy.md");
  writeFileSync(rollback, `${readFileSync(rollback, "utf8")}\n## From the command line\n\nRun \`tools/deploy/canary.sh\`:\n\n\`\`\`bash\n./tools/deploy/canary.sh --abort\n\`\`\`\n`);
  shas.push(g.commit("2026-09-14", "Rollback: link the signing-keys runbook", "Bo Lindqvist"));
  g.git(["rm", "-q", "tools/deploy/canary.sh"]);
  shas.push(g.commit("2026-10-21", "Remove the canary script", "Cy Okafor"));
  hidden = loadRepo(acme.root).pages.filter((p) => p.acl !== "internal");
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "serve", acme.root, "--port", "0"], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? "", DOCSWORTH_NO_GH_CLI: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const url = await new Promise<URL>((done, fail) => {
    let err = "";
    child.stderr!.on("data", (d: Buffer) => {
      err += d;
      const m = / at (http:\/\/127\.0\.0\.1:\d+\/#t=[A-Za-z0-9_-]{43})\n/.exec(err);
      if (m) done(new URL(m[1]!));
    });
    child.on("exit", (code) => fail(new Error(`serve exited ${code}: ${err}`)));
  });
  origin = url.origin;
  TOKEN = url.hash.slice(3);
  return async () => {
    await new Promise<void>((r) => {
      child.once("exit", () => r());
      child.kill("SIGTERM");
    });
    acme.cleanup();
  };
  // Commits, then a server: on a loaded machine or CI runner, more than the view tests' 30 s.
}, 60_000);

let container: HTMLElement;
afterEach(() => {
  render(null, container);
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);

/** A client on the real server, its calls recorded, with `over` answering some tools itself. */
function clientWith(over: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const client = new DocsworthClient({ url: origin, token: TOKEN });
  const real = client.call.bind(client);
  const calls: [string, Record<string, unknown>][] = [];
  client.call = (async (name: string, args: Record<string, unknown> = {}) => {
    calls.push([name, args]);
    return name in over ? over[name]!(args) : real(name, args);
  }) as typeof client.call;
  return { client, calls };
}

async function open(path: string, text: string | RegExp, client = clientWith().client) {
  setURL(path);
  container = document.createElement("div");
  document.body.appendChild(container);
  render(<App client={client} />, container);
  await vi.waitFor(() => expect(container.textContent).toMatch(text), { timeout: 8000 });
  return container;
}

function assertNoHiddenPage(root: HTMLElement) {
  expect(hidden.length).toBeGreaterThan(2);
  for (const p of hidden) for (const needle of [p.id, p.title, p.path]) expect(root.innerHTML, `${p.id}: ${needle}`).not.toContain(needle);
}

const rail = (root: HTMLElement, label: string) => root.querySelector<HTMLElement>(`.dw-rail [aria-label="${label}"]`);

/** The tree's button that opens and closes the folder at `path`: the arrow beside its name. */
const arrow = (root: Element, path: string) => {
  const found = [...root.querySelectorAll<HTMLButtonElement>(".dw-sidebar button.dw-tree-toggle")].find((b) => b.getAttribute("aria-label") === `Pages in ${path}`);
  if (!found) throw new Error(`no arrow for ${path} in: ${root.querySelector(".dw-sidebar")?.textContent}`);
  return found;
};

describe("the shell", () => {
  it("keeps the repo and user in the header, and the whole-repo graph out of it", async () => {
    const root = await open("/", "Knowledge overview");
    await vi.waitFor(() => expect(root.querySelector("header")?.textContent).toContain("acme (local)"));
    expect([...root.querySelectorAll(".dw-nav a")].map((a) => a.textContent)).toEqual(["Overview", "All pages", "Search", "Capture"]);
    expect(root.querySelector("header")?.textContent).toContain("local mode");
  });

  it("shows the tree by folder, the current page open and marked, nothing hidden", async () => {
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy");
    await vi.waitFor(() => expect(root.querySelector(".dw-sidebar a[aria-current=page]")?.textContent).toBe("Roll back a deploy"));
    expect([...root.querySelectorAll(".dw-sidebar .dw-tree-folder")].map((f) => f.textContent)).toEqual(["decisions", "onboarding", "runbooks", "services"]);
    expect(arrow(root, "runbooks").getAttribute("aria-expanded")).toBe("true");
    expect(root.querySelector(".dw-sidebar a[aria-current=page]")?.getAttribute("href")).toBe("/p/rb-rollback-deploy");
    // A folder opened by a click loads its pages.
    arrow(root, "decisions").click();
    await vi.waitFor(() => expect(root.querySelector(".dw-sidebar")?.textContent).toContain("ADR-0001"));
    assertNoHiddenPage(root);
  });

  it("asks for the current page's folders with its audience, and the root with internal pages", async () => {
    const { client, calls } = clientWith();
    await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    await vi.waitFor(() => expect(calls.filter(([n]) => n === "ui_tree")).toHaveLength(2));
    expect(calls.filter(([n]) => n === "ui_tree").map(([, a]) => a)).toEqual([
      { with_acl: "internal", current: "rb-rollback-deploy" },
      { path: "runbooks", with_acl: "internal", current: "rb-rollback-deploy" },
    ]);
  });

  it("asks again for a folder when the page being read changes, keeping the new one", async () => {
    const { client, calls } = clientWith();
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    await vi.waitFor(() => expect(root.querySelector(".dw-sidebar a[aria-current=page]")?.textContent).toBe("Roll back a deploy"));
    [...root.querySelectorAll<HTMLAnchorElement>(".dw-sidebar a")].find((a) => a.textContent === "Deploy to production")!.click();
    await vi.waitFor(() => expect(root.querySelector(".dw-sidebar a[aria-current=page]")?.textContent).toBe("Deploy to production"));
    await vi.waitFor(() => expect(calls.filter(([n]) => n === "ui_tree").map(([, a]) => a)).toContainEqual({ path: "runbooks", with_acl: "internal", current: "rb-deploy-prod" }));
  });

  it("keeps the tree on screen while the next page loads, and a reopened folder as it was", async () => {
    const { client, calls } = clientWith();
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    await vi.waitFor(() => expect(root.querySelector(".dw-sidebar a[aria-current=page]")?.textContent).toBe("Roll back a deploy"));
    let blanked = false;
    const watch = new MutationObserver(() => {
      if (/^All pagesLoading…$/.test(root.querySelector(".dw-sidebar-tree")?.textContent ?? "")) blanked = true;
    });
    watch.observe(root.querySelector(".dw-sidebar")!, { childList: true, subtree: true, characterData: true });
    const clicked = calls.length;
    [...root.querySelectorAll<HTMLAnchorElement>(".dw-sidebar a")].find((a) => a.textContent === "Deploy to production")!.click();
    await vi.waitFor(() => expect(root.querySelector(".dw-sidebar a[aria-current=page]")?.textContent).toBe("Deploy to production"));
    await vi.waitFor(() => expect(calls.filter(([n]) => n === "ui_tree").map(([, a]) => a)).toContainEqual({ path: "runbooks", with_acl: "internal", current: "rb-deploy-prod" }));
    watch.disconnect();
    expect(blanked).toBe(false);
    // Nothing asked for while the page loaded, without it to keep.
    expect(calls.slice(clicked).filter(([n, a]) => n === "ui_tree" && !("current" in a))).toEqual([]);
    // Closed and opened again, the folder shows as it was: nothing unfiltered is asked for.
    const runbooks = arrow(root, "runbooks");
    const before = calls.length;
    runbooks.click();
    await vi.waitFor(() => expect(runbooks.getAttribute("aria-expanded")).toBe("false"));
    runbooks.click();
    await vi.waitFor(() => expect(runbooks.getAttribute("aria-expanded")).toBe("true"));
    expect(calls.slice(before).filter(([n]) => n === "ui_tree")).toEqual([]);
  });

  it("goes to a folder's page by its name, and shows there where that is, marking the tab with nothing more", async () => {
    const { client, calls } = clientWith();
    const root = await open("/", "Knowledge overview", client);
    const name = () => [...root.querySelectorAll<HTMLAnchorElement>(".dw-sidebar a.dw-tree-folder")].find((a) => a.textContent === "runbooks")!;
    await vi.waitFor(() => expect(name()).toBeDefined());
    expect(name().getAttribute("href")).toBe("/folder?path=runbooks");
    expect(arrow(root, "runbooks").getAttribute("aria-expanded")).toBe("false");
    const before = calls.length;
    name().click();
    await vi.waitFor(() => expect(root.querySelector("h1")?.textContent).toBe("runbooks"));
    await vi.waitFor(() => expect(root.querySelector(".dw-sidebar")?.textContent).toContain("Deploy to production"));
    expect(arrow(root, "runbooks").getAttribute("aria-expanded")).toBe("true");
    expect(name().getAttribute("aria-current")).toBe("page");
    expect(calls.slice(before).filter(([n]) => n === "ui_tree").map(([, a]) => a)).toEqual([{ path: "runbooks", with_acl: "internal" }]);
    // Closed there, it stays closed.
    arrow(root, "runbooks").click();
    await vi.waitFor(() => expect(arrow(root, "runbooks").getAttribute("aria-expanded")).toBe("false"));
    await new Promise((r) => setTimeout(r, 200));
    expect(arrow(root, "runbooks").getAttribute("aria-expanded")).toBe("false");
    assertNoHiddenPage(root);
  });

  it("opens the tree down to a folder in a folder, by its address", async () => {
    const root = await open("/folder?path=services/payments", "payments");
    await vi.waitFor(() => expect(root.querySelector(".dw-sidebar a.dw-tree-folder[aria-current=page]")?.getAttribute("href")).toBe("/folder?path=services%2Fpayments"));
    expect([arrow(root, "services"), arrow(root, "services/payments")].map((b) => b.getAttribute("aria-expanded"))).toEqual(["true", "true"]);
  });

  it("leads from a folder's own first page to the folder", async () => {
    const root = await open("/p/svc-payments", "Payments");
    const to = () => [...root.querySelectorAll<HTMLAnchorElement>(".dw-crumbs-row a")].find((a) => a.textContent === "Pages in this folder");
    await vi.waitFor(() => expect(to()?.getAttribute("href")).toBe("/folder?path=services%2Fpayments"));
    // Not from another page of it, whose breadcrumb says it, nor from the root's.
    for (const [path, title] of [["/p/rb-rollback-deploy", "Roll back a deploy"], ["/p/index", "Acme engineering knowledge"]] as const) {
      const other = await open(path, title);
      await vi.waitFor(() => expect(other.querySelector(".dw-crumbs-row")).not.toBeNull());
      expect(other.querySelector(".dw-crumbs-row")!.textContent).not.toContain("Pages in this folder");
    }
  });

  it("opens the root for a page route with no page to pin: an id that's no page", async () => {
    const root = await open("/p/no-such-page", "no page with id");
    await vi.waitFor(() => expect([...root.querySelectorAll(".dw-sidebar .dw-tree-folder")].map((f) => f.textContent)).toContain("runbooks"));
  });

  it("keeps a folder closed across a navigation, and reopened, it keeps the new page", async () => {
    const { client, calls } = clientWith();
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    const folder = () => arrow(root, "runbooks");
    await vi.waitFor(() => expect(folder().getAttribute("aria-expanded")).toBe("true"));
    folder().click();
    await vi.waitFor(() => expect(folder().getAttribute("aria-expanded")).toBe("false"));
    // A link in the page to another runbook: its folder is closed, and stays closed.
    [...root.querySelectorAll<HTMLAnchorElement>(".dw-prose a")].find((a) => a.textContent === "Deploy to production")!.click();
    await vi.waitFor(() => expect(root.querySelector("h1")?.textContent).toBe("Deploy to production"));
    await new Promise((r) => setTimeout(r, 300));
    expect(folder().getAttribute("aria-expanded")).toBe("false");
    folder().click();
    await vi.waitFor(() => expect(root.querySelector(".dw-sidebar a[aria-current=page]")?.textContent).toBe("Deploy to production"));
    await vi.waitFor(() => expect(calls.filter(([n]) => n === "ui_tree").map(([, a]) => a)).toContainEqual({ path: "runbooks", with_acl: "internal", current: "rb-deploy-prod" }));
  });

  it("has no tree on the capture and edit screens, and asks for none there", async () => {
    const { client, calls } = clientWith();
    const root = await open("/capture", "Capture a page", client);
    await new Promise((r) => setTimeout(r, 300));
    expect(root.querySelector(".dw-sidebar")).toBeNull();
    expect(root.querySelector(".dw-menu")).toBeNull();
    expect(calls.some(([n]) => n === "ui_tree")).toBe(false);
    render(null, container);
    container.remove();
    const edit = clientWith();
    const editing = await open("/p/rb-rollback-deploy/edit", /Open a PR|Save|saving is off|Loading the editor/i, edit.client);
    await new Promise((r) => setTimeout(r, 300));
    expect(editing.querySelector(".dw-sidebar")).toBeNull();
    expect(edit.calls.some(([n]) => n === "ui_tree")).toBe(false);
  });

  it("asks for no list of pages unasked on a phone on its side, though it's as wide as a computer's window", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const { client, calls } = clientWith();
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    await new Promise((r) => setTimeout(r, 300));
    expect(root.querySelector(".dw-tree")).toBeNull();
    expect(calls.some(([n]) => n === "ui_tree")).toBe(false);
  });

  it("has a menu with the header's links on a phone, and asks for no list of pages for it on the capture and edit screens", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse"), addEventListener() {}, removeEventListener() {} }));
    for (const [path, text, tree] of [["/capture", "Capture a page", false], ["/p/rb-rollback-deploy/edit", /Save|Loading the editor/i, false], ["/p/rb-rollback-deploy", "Roll back a deploy", true]] as const) {
      const { client, calls } = clientWith();
      const root = await open(path, text, client);
      expect(root.querySelector(".dw-header .dw-nav")).toBeNull();
      const menu = root.querySelector<HTMLButtonElement>(".dw-menu")!;
      expect(menu.getAttribute("aria-expanded")).toBe("false");
      menu.click();
      await vi.waitFor(() => expect([...root.querySelectorAll(".dw-sidebar .dw-nav a")].map((a) => a.textContent)).toEqual(["Overview", "All pages", "Search", "Capture", "Settings"]));
      if (tree) await vi.waitFor(() => expect(root.querySelector(".dw-sidebar .dw-tree a")).not.toBeNull(), { timeout: 8000 });
      else {
        await new Promise((r) => setTimeout(r, 300));
        expect(root.querySelector(".dw-tree")).toBeNull();
      }
      expect(calls.some(([n]) => n === "ui_tree"), path).toBe(tree);
      // Nor does the next screen, which has a tree nobody there has opened.
      if (path === "/capture") {
        [...root.querySelectorAll<HTMLAnchorElement>(".dw-sidebar .dw-nav a")].find((a) => a.textContent === "Settings")!.click();
        await vi.waitFor(() => expect(root.querySelector(".dw-main h1")?.textContent).toBe("Settings"));
        await new Promise((r) => setTimeout(r, 300));
        expect(calls.some(([n]) => n === "ui_tree")).toBe(false);
      }
      render(null, container);
      container.remove();
    }
  });

  it("collapses the tree and remembers it", async () => {
    const root = await open("/", "Knowledge overview");
    const menu = root.querySelector<HTMLButtonElement>(".dw-menu")!;
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    menu.click();
    await vi.waitFor(() => expect(root.querySelector<HTMLElement>(".dw-sidebar")!.hidden).toBe(true));
    expect(localStorage.getItem("docsworth.sidebar")).toBe("closed");
  });
});

describe("a page", () => {
  it("has breadcrumbs, its headings' # and Edit section links, and copy buttons on code", async () => {
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy");
    await vi.waitFor(() => expect(root.querySelector(".dw-crumbs")).not.toBeNull());
    expect([...root.querySelectorAll(".dw-crumbs li")].map((li) => li.textContent)).toEqual(["Pages", "runbooks", "Roll back a deploy"]);
    expect(root.querySelector(".dw-crumbs a[href='/folder?path=runbooks']")).not.toBeNull();
    const h = root.querySelector<HTMLElement>("#dw-h-from-the-command-line")!;
    expect(h.querySelector(".dw-hash-link")?.getAttribute("href")).toBe("#from-the-command-line");
    expect(h.querySelector(".dw-section-edit")?.getAttribute("href")).toBe("/p/rb-rollback-deploy/edit#from-the-command-line");
    // The controls add no text: the heading reads as written.
    expect(h.textContent).toBe("From the command line");
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const copy = root.querySelector<HTMLButtonElement>(".dw-prose pre .dw-copy")!;
    expect(copy.getAttribute("aria-label")).toBe("Copy code");
    expect(root.querySelector(".dw-prose pre code")?.textContent).toBe("./tools/deploy/canary.sh --abort\n");
    copy.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("./tools/deploy/canary.sh --abort\n"));
    await vi.waitFor(() => expect(copy.hasAttribute("data-copied")).toBe(true));
  });

  it("has a rail: contents, details, gone files, linked from and history, with no commit subject", async () => {
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy");
    await vi.waitFor(() => expect(rail(root, "History")?.querySelectorAll("li")).toHaveLength(2));
    const toc = [...rail(root, "Contents")!.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
    // The section the reader is at is a place in the page, not the page.
    expect([...rail(root, "Contents")!.querySelectorAll("a[aria-current]")].map((a) => a.getAttribute("aria-current"))).toEqual(["location"]);
    expect(toc).toContainEqual(["From the command line", "#from-the-command-line"]);
    expect(toc[0]).toEqual(["When to use", "#when-to-use"]);
    expect(rail(root, "Details")?.textContent).toContain("platform");
    await vi.waitFor(() => expect(rail(root, "Files it names that are gone")?.textContent).toContain("tools/deploy/canary.sh"));
    expect(rail(root, "Files it names that are gone")?.textContent).toContain(`removed 2026-10-21 in ${shas[2]!.slice(0, 7)}`);
    await vi.waitFor(() => expect(rail(root, "Linked from")?.querySelectorAll("a").length).toBeGreaterThan(0));
    const history = rail(root, "History")!.textContent!;
    expect(history).toContain("2026-09-14 · Bo Lindqvist");
    expect(history).toContain(shas[1]!.slice(0, 7));
    expect(rail(root, "Pending changes")?.textContent).toBe("Pending changesOpen pull requests show in GitHub mode.");
    expect(root.textContent).not.toMatch(/signing-keys runbook|Rotate the signing keys|Import, with/);
    assertNoHiddenPage(root);
  });

  it("opens a history entry's change: its lines added, as text, the rest folded", async () => {
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy");
    await vi.waitFor(() => expect(rail(root, "History")?.querySelectorAll("button")).toHaveLength(2));
    rail(root, "History")!.querySelectorAll<HTMLButtonElement>("button")[0]!.click();
    await vi.waitFor(() => expect(root.querySelector(".dw-change .dw-diff")).not.toBeNull(), { timeout: 8000 });
    const added = [...root.querySelectorAll(".dw-diff .dw-add")].map((s) => s.textContent);
    expect(added).toContain("+ ## From the command line\n");
    expect(added).toContain("+ ./tools/deploy/canary.sh --abort\n");
    expect(root.querySelector(".dw-diff .dw-fold")?.textContent).toMatch(/unchanged lines/);
    expect(root.querySelector(".dw-change header")?.textContent).toContain("2026-09-14 · Bo Lindqvist");
    expect(root.textContent).not.toContain("signing-keys runbook");
    root.querySelector<HTMLButtonElement>(".dw-change header button")!.click();
    await vi.waitFor(() => expect(root.querySelector(".dw-change")).toBeNull());
  });

  it("shows markup in a title and a heading as text, in the contents and the breadcrumbs", async () => {
    const root = await open("/p/guide-markup", "onmouseover");
    await vi.waitFor(() => expect(rail(root, "Contents")).not.toBeNull());
    expect(rail(root, "Contents")!.textContent).toContain(XSS);
    await vi.waitFor(() => expect(root.querySelector(".dw-crumbs [aria-current=page]")?.textContent).toBe(XSS));
    expect(root.querySelector(".dw-rail b, .dw-crumbs b, .dw-sidebar b, h1 b")).toBeNull();
  });

  it("highlights a code block by its language, as text, and copies it as written", async () => {
    const root = await open("/p/guide-markup", "onmouseover");
    await vi.waitFor(() => expect(root.querySelector(".dw-prose pre code .tok-keyword")?.textContent).toBe("const"));
    const code = root.querySelector(".dw-prose pre code")!;
    expect(code.className).toBe("language-ts");
    expect([...code.querySelectorAll("span")].map((s) => `${s.textContent}:${s.className}`)).toEqual(
      expect.arrayContaining(["greet:tok-variableName tok-definition", "string:tok-typeName", "// hi:tok-comment"]),
    );
    expect(code.textContent).toBe(`${CODE}\n`);
    expect(code.querySelector("b")).toBeNull();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    root.querySelector<HTMLButtonElement>(".dw-prose pre .dw-copy")!.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(`${CODE}\n`));
  });

  it("shows sources and pending changes as GitHub mode answers them", async () => {
    const { client } = clientWith({
      ui_capabilities: async () => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Record<string, unknown>>("ui_capabilities")), mode: "github", login: "sam" }),
      ui_page: async (args) => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Record<string, unknown>>("ui_page", args)), source_count: 2 }),
      ui_sources: () => ({
        checked: true,
        problem: false,
        sources: [
          { repo: "acme/payments", path: "docs/rollback.md", commit: "3de4f7e", state: "changed", change: "modified", compare_url: "https://github.com/acme/payments/compare/a..b", file_url: null },
          { state: "unchecked", reason: "a source whose repository couldn't be confirmed" },
        ],
      }),
      ui_page_prs: () => ({
        id: "rb-rollback-deploy",
        checked: true,
        prs: [
          { number: 12, url: "https://github.com/acme/knowledge/pull/12", kind: "propose", author: "ana", opened: "2026-10-30T09:00:00Z", draft: false },
          // The editor's tool gives no URL or author where it can't vouch for them: text, no link.
          { number: 14, url: null, kind: "verify", author: null, opened: "2026-11-01T10:00:00Z", draft: true, outdated: false },
          // A verify PR the page changed under since it opened.
          { number: 16, url: null, kind: "verify", author: "bo", opened: "2026-11-01T11:00:00Z", draft: false, outdated: true },
        ],
        truncated: true,
      }),
    });
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    await vi.waitFor(() => expect(rail(root, "Files it describes")?.textContent).toContain("docs/rollback.md"));
    expect(rail(root, "Files it describes")!.textContent).toContain("changed since");
    expect(rail(root, "Files it describes")!.querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/payments/compare/a..b");
    expect(rail(root, "Files it describes")!.textContent).toContain("couldn't be confirmed");
    await vi.waitFor(() => expect(rail(root, "Pending changes")?.textContent).toContain("#12"));
    expect(rail(root, "Pending changes")!.textContent).toContain("propose by ana, 2026-10-30");
    expect(rail(root, "Pending changes")!.textContent).toContain("#14 verify, draft, 2026-11-01");
    // Only the outdated verify PR says so, and what to do.
    const items = [...rail(root, "Pending changes")!.querySelectorAll("li")].map((li) => li.textContent);
    expect(items.filter((t) => t?.includes("outdated"))).toEqual([
      "#16 verify by bo, 2026-11-01 outdatedThe page changed since it opened, or the PR did: merging it would make citable text nobody verified. Close it, then verify again.",
    ]);
    expect([...rail(root, "Pending changes")!.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["#12"]);
    expect(rail(root, "Pending changes")!.textContent).toContain("Only the newest open pull requests were checked.");
  });

  it("says under the verified date what the page was checked against, and again once it's verified", async () => {
    const real = new DocsworthClient({ url: origin, token: TOKEN });
    let verified = false;
    const file = { repo: "acme/payments", path: "docs/rollback.md", commit: "3de4f7e" };
    const { client, calls } = clientWith({
      ui_capabilities: async () => ({ ...(await real.call<Record<string, unknown>>("ui_capabilities")), mode: "github", login: "sam", writes: true, write_tools: ["propose_edit", "verify"], teams: ["platform"] }),
      ui_page: async (args) => ({ ...(await real.call<Record<string, unknown>>("ui_page", args)), source_count: 1, can_verify: true, ...(verified ? { last_verified: "2026-11-02" } : {}) }),
      ui_page_prs: () => ({ id: "rb-rollback-deploy", checked: true, prs: [], truncated: false }),
      ui_sources: () => ({ checked: true, problem: false, sources: [verified ? { ...file, state: "unchanged", checked: true, day: "2026-11-01" } : { ...file, state: "changed", change: "modified", compare_url: "https://github.com/acme/payments/compare/a..b", file_url: null, checked: false, day: "2026-10-09" }] }),
      verify: () => ((verified = true), { id: "rb-rollback-deploy", last_verified: "2026-11-02", recorded: { branch: "docsworth/verifications", commit: "a".repeat(40), url: "https://github.com/x/y/blob/z" } }),
    });
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    const line = () => root.querySelector(".dw-source-line")?.textContent;
    await vi.waitFor(() => expect(line()).toBe("Describes docs/rollback.md, not checked against it yet"));
    expect(rail(root, "Files it describes")!.textContent).toContain("Not checked against it yet");
    // One answer says both.
    expect(calls.filter(([name]) => name === "ui_sources")).toHaveLength(1);
    root.querySelector<HTMLButtonElement>(".dw-more-toggle")!.click();
    // Off until the server has said what's allowed here.
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>(".dw-verify")?.disabled).toBe(false));
    root.querySelector<HTMLButtonElement>(".dw-verify")!.click();
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>(".dw-confirm button")).toBeTruthy());
    root.querySelector<HTMLButtonElement>(".dw-confirm button")!.click();
    await vi.waitFor(() => expect(line()).toBe("Checked against docs/rollback.md as it was on 2026-11-01"));
    expect(rail(root, "Files it describes")!.textContent).toContain("Checked against it as it was on 2026-11-01");
    expect(calls.filter(([name]) => name === "ui_sources")).toHaveLength(2);
  });

  it("says where a page's truth lives first, as the server gives it, and that it isn't stated where it isn't", async () => {
    const line = (root: HTMLElement) => root.querySelector(".dw-truth-line");
    let root = await open("/p/rb-rollback-deploy", "Roll back a deploy");
    await vi.waitFor(() => expect(line(root)?.textContent).toMatch(/^Source of truth not stated/));
    // Before what the page was checked against, and after its date.
    expect(line(root)!.previousElementSibling!.classList.contains("dw-byline")).toBe(true);
    render(null, container);
    container.remove();
    root = await open("/p/guide-original", "The original");
    await vi.waitFor(() => expect(line(root)?.textContent).toBe("This page is the original"));
    render(null, container);
    container.remove();
    root = await open("/p/guide-elsewhere", "Kept elsewhere");
    await vi.waitFor(() => expect(line(root)?.textContent).toBe("The truth is at docs.example.com/prices, and Docsworth can't tell when that changes"));
    render(null, container);
    container.remove();
    // Someone who can edit is taken to the question (phone.e2e.test.ts opens it).
    const real = new DocsworthClient({ url: origin, token: TOKEN });
    const { client } = clientWith({ ui_capabilities: async () => ({ ...(await real.call<Record<string, unknown>>("ui_capabilities")), writes: true, write_tools: ["propose_edit"] }) });
    root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    await vi.waitFor(() => expect(line(root)?.querySelector("a")?.getAttribute("href")).toBe("/p/rb-rollback-deploy/edit?truth"));
  });

  it("says a page names no file, with a way to name one for who can edit it, and asks nothing", async () => {
    const real = new DocsworthClient({ url: origin, token: TOKEN });
    const as = async (caps: Record<string, unknown>) => {
      const { client, calls } = clientWith({
        ui_capabilities: async () => ({ ...(await real.call<Record<string, unknown>>("ui_capabilities")), mode: "github", login: "sam", ...caps }),
        ui_page_prs: () => ({ id: "rb-rollback-deploy", checked: true, prs: [], truncated: false }),
      });
      const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
      await vi.waitFor(() => expect(rail(root, "Files it describes")?.textContent).toContain("Names no file."));
      const link = rail(root, "Files it describes")!.querySelector("a");
      expect(calls.some(([name]) => name === "ui_sources")).toBe(false);
      expect(root.querySelector(".dw-source-line")).toBeNull();
      render(null, container);
      container.remove();
      return link?.getAttribute("href") ?? null;
    };
    expect(await as({ writes: true, write_tools: ["propose_edit"] })).toBe("/p/rb-rollback-deploy/edit?sources");
    expect(await as({ writes: false, write_tools: [], writes_off: "x" })).toBeNull();
  });

  it("tells of a source that's gone once, where the source is; and of another repository's file of the same path, and of all of them where sources can't be read", async () => {
    const real = new DocsworthClient({ url: origin, token: TOKEN });
    const source = (repo: string, path: string, change: string) => ({ repo, path, commit: "3de4f7e", state: "changed", change, compare_url: "https://github.com/acme/knowledge/compare/a..b", file_url: null });
    const gone = (path: string) => ({ path, removed: "2026-10-21", commit: "0123456" });
    const lists = async (sources: () => unknown) => {
      const { client } = clientWith({
        ui_capabilities: async () => ({ ...(await real.call<Record<string, unknown>>("ui_capabilities")), mode: "github", login: "sam", repo: "acme/knowledge" }),
        ui_page: async (args) => ({ ...(await real.call<Record<string, unknown>>("ui_page", args)), source_count: 3 }),
        ui_page_prs: () => ({ id: "rb-rollback-deploy", checked: true, prs: [], truncated: false }),
        ui_since_verified: () => ({ since: null }),
        ui_sources: sources,
        ui_gone: () => ({ checked: true, files: [gone("tools/flush.sh"), gone("tools/theirs.sh"), gone("tools/link.sh"), gone("tools/text.sh")], undated: false }),
      });
      const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
      // Its link to its own file shows once the repository's name is known, and which sources are this repository's goes by that.
      await vi.waitFor(() => expect(root.querySelector('.dw-rail a[href^="https://github.com/acme/knowledge/blob/"]')).toBeTruthy());
      await vi.waitFor(() => expect(rail(root, "Files it describes")?.textContent).not.toContain("Checking"));
      await vi.waitFor(() => expect(rail(root, "Files it names that are gone")?.querySelector("li")).toBeTruthy());
      const said = ["Files it describes", "Files it names that are gone"].map((name) => [...rail(root, name)!.querySelectorAll("li")].map((li) => li.querySelector("code")!.textContent));
      render(null, container);
      container.remove();
      return said;
    };
    expect(await lists(() => ({ checked: true, problem: false, sources: [source("Acme/Knowledge", "tools/flush.sh", "removed"), source("acme/payments", "tools/theirs.sh", "removed"), source("acme/knowledge", "tools/link.sh", "not a file")] }))).toEqual([
      ["tools/flush.sh", "tools/theirs.sh", "tools/link.sh"],
      ["tools/theirs.sh", "tools/link.sh", "tools/text.sh"],
    ]);
    const all = ["tools/flush.sh", "tools/theirs.sh", "tools/link.sh", "tools/text.sh"];
    expect(await lists(() => ({ checked: false, count: 3, problem: false, why: "GitHub didn't answer" }))).toEqual([[], all]);
  });

  it("shows what changed in a source above the page, as text, one change at a time", async () => {
    const asked: unknown[] = [];
    const source = { repo: "acme/payments", path: "docs/rollback.md", commit: "3de4f7e", state: "changed", compare_url: "https://github.com/acme/payments/compare/a..b", file_url: null } as const;
    let answer: Record<string, unknown> = { ...source, change: "modified", before: "# Roll back\n\nRun the blue one.\n", after: "# Roll back\n\nRun <b onmouseover=alert(1)>green</b>.\n" };
    const real = new DocsworthClient({ url: origin, token: TOKEN });
    const { client } = clientWith({
      ui_capabilities: async () => ({ ...(await real.call<Record<string, unknown>>("ui_capabilities")), mode: "github", login: "sam" }),
      ui_page: async (args) => ({ ...(await real.call<Record<string, unknown>>("ui_page", args)), source_count: 3 }),
      ui_page_prs: () => ({ id: "rb-rollback-deploy", checked: true, prs: [], truncated: false }),
      ui_sources: () => ({ checked: true, problem: false, sources: [{ ...source, path: "docs/same.md", state: "unchanged" }, { ...source, change: "modified" }, { ...source, path: "docs/gone.md", change: "removed" }, { ...source, path: "docs/two.md", change: "modified" }, { ...source, path: "services/worker", folder: true, change: "modified" }, { ...source, path: "ours.sh", change: "modified", compare_url: "" }] }),
      ui_source_change: (args) => (asked.push(args), answer),
    });
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    const buttons = () => [...(rail(root, "Files it describes")?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    // Only a file that was modified has lines to show; one that's gone says so, and a folder has GitHub's comparison.
    await vi.waitFor(() => expect(buttons().map((b) => b.getAttribute("aria-label"))).toEqual(["Show what changed in docs/rollback.md", "Show what changed in docs/two.md", "Show what changed in ours.sh"]));
    expect(rail(root, "Files it describes")!.textContent).toContain("It's gone from the default branch.");
    // The last has no address on GitHub, as in local mode: its lines, and no link.
    expect([...rail(root, "Files it describes")!.querySelectorAll("li")].slice(-2).map((li) => li.textContent)).toEqual(["services/worker/ in acme/payments changed sincecompare on GitHub", "ours.sh in acme/payments changed sinceShow what changed"]);
    // Two things to press, told apart: run together, they read as one link.
    expect(rail(root, "Files it describes")!.textContent).toContain("Show what changed · compare on GitHub");
    expect(asked).toEqual([]);
    buttons()[0]!.click();
    const panel = () => root.querySelector<HTMLElement>(".dw-reading .dw-change");
    await vi.waitFor(() => expect(panel()?.querySelector(".dw-diff")).toBeTruthy());
    expect(asked).toEqual([{ id: "rb-rollback-deploy", source: 1 }]);
    expect(panel()!.querySelector("header")!.textContent).toBe("docs/rollback.mdin acme/payments, changed since 3de4f7eClose");
    expect([...panel()!.querySelectorAll(".dw-diff span")].map((s) => s.textContent)).toEqual(["  # Roll back\n", "  \n", "- Run the blue one.\n", "+ Run <b onmouseover=alert(1)>green</b>.\n"]);
    expect(panel()!.querySelector("b")).toBeNull();
    expect(buttons().map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false", "false"]);

    // A change from the page's history takes its place, and the other way about.
    await vi.waitFor(() => expect(rail(root, "History")?.querySelector(".dw-history button")).toBeTruthy());
    rail(root, "History")!.querySelector<HTMLButtonElement>(".dw-history button")!.click();
    await vi.waitFor(() => expect(root.querySelectorAll(".dw-reading .dw-change")).toHaveLength(1));
    await vi.waitFor(() => expect(panel()!.getAttribute("aria-label")).toBe("Change"));
    expect(buttons().map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "false", "false"]);

    // What can't be shown says why, with GitHub's link; a file by now unchanged, or not checked, says that.
    for (const [next, says, link] of [
      [{ ...source, change: "modified", why: "the file isn't text" }, "Its lines aren't shown: the file isn't text. The change on GitHub", true],
      [{ ...source, change: "removed" }, "The file is gone from the default branch, or isn't a regular file there now. The change on GitHub", true],
      [{ ...source, change: "modified", why: "the file isn't text", compare_url: "javascript:alert(1)" }, "Its lines aren't shown: the file isn't text.", false],
      [{ ...source, state: "unchanged" }, "The file is as it was: nothing has changed.", false],
      [{ state: "unchecked", reason: "GitHub didn't answer" }, "Not checked: GitHub didn't answer.", false],
    ] as const) {
      answer = next;
      buttons()[1]!.click();
      await vi.waitFor(() => expect(panel()?.querySelector("p")?.textContent).toBe(says));
      expect(panel()!.querySelector("a") !== null, says).toBe(link);
      panel()!.querySelector("button")!.click();
      await vi.waitFor(() => expect(panel()).toBeNull());
    }
  });

  it("says why pending changes weren't checked, as the editor's tool answers", async () => {
    const { client } = clientWith({
      ui_capabilities: async () => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Record<string, unknown>>("ui_capabilities")), mode: "github", login: "sam" }),
      ui_page_prs: () => ({ id: "rb-rollback-deploy", checked: false, why: "your token can't read pull requests in acme/knowledge: grant it Pull requests: read" }),
    });
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    await vi.waitFor(() => expect(rail(root, "Pending changes")?.textContent).toContain("grant it Pull requests: read."));
  });

  it("says what the editor's tool refused, that git has no change to show, and a reference it couldn't date", async () => {
    const { client } = clientWith({
      ui_capabilities: async () => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Record<string, unknown>>("ui_capabilities")), mode: "github", login: "sam" }),
      ui_page_prs: () => {
        throw new DocsworthError("upstream", "GitHub says the repository acme/knowledge was not found");
      },
      ui_history: () => ({ checked: true, commits: [], more: false }),
      ui_gone: () => ({ checked: true, files: [], undated: true }),
    });
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    await vi.waitFor(() => expect(rail(root, "Pending changes")?.textContent).toContain("repository acme/knowledge was not found"));
    expect(rail(root, "History")?.textContent).toContain("No committed change of this page to show.");
    // Nothing gone, but a reference git couldn't date by its line: said, not left out.
    await vi.waitFor(() => expect(rail(root, "Files it names that are gone")?.textContent).toContain("checked at its newest change only"));
    expect(rail(root, "Files it names that are gone")!.querySelector("ul")).toBeNull();
  });

  it("names the attachments a folder's hidden history doesn't keep", async () => {
    const { client } = clientWith({
      ui_history: () => ({ checked: true, commits: [{ sha: "a".repeat(40), date: "2026-09-01", author: "edited outside Docsworth" }], more: false, left_out: ["plan.png", "big.pdf"] }),
    });
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    await vi.waitFor(() => expect(rail(root, "History")?.textContent).toContain("Not kept in this history, being over 5 MiB: plan.png, big.pdf."));
    expect(rail(root, "History")?.textContent).toContain("edited outside Docsworth");
  });

  it("leaves pending changes out on a server without the editor's tool", async () => {
    const { client, calls } = clientWith({
      ui_capabilities: async () => ({ ...(await new DocsworthClient({ url: origin, token: TOKEN }).call<Record<string, unknown>>("ui_capabilities")), mode: "github", login: "sam" }),
      // A server from before the editor's tool: what the real server answers for a tool it hasn't.
      ui_page_prs: async () => {
        const err = await new DocsworthClient({ url: origin, token: TOKEN }).call("ui_no_such_tool").then(
          () => null,
          (e: unknown) => e,
        );
        if (!(err instanceof DocsworthError) || !/^Tool ui_no_such_tool not found$/.test(err.message)) throw new Error(`the server answered an unknown tool otherwise: ${String(err)}`);
        throw new DocsworthError(err.code, err.message.replace("ui_no_such_tool", "ui_page_prs"));
      },
    });
    const root = await open("/p/rb-rollback-deploy", "Roll back a deploy", client);
    await vi.waitFor(() => expect(rail(root, "History")?.querySelectorAll("li").length).toBeGreaterThan(0));
    // It shows "Checking…" until the server says it has no such tool, then leaves.
    await vi.waitFor(() => expect(rail(root, "Pending changes")).toBeNull());
    expect(calls.some(([n]) => n === "ui_page_prs")).toBe(true);
  });
});

describe("the index of pages", () => {
  it("lists every visible page, filtered and sorted from the URL, nothing hidden", async () => {
    const root = await open("/pages", "All pages");
    await vi.waitFor(() => expect(root.querySelectorAll(".dw-index tbody tr").length).toBeGreaterThan(10));
    expect(root.querySelectorAll(".dw-index tbody tr")).toHaveLength(24); // 25 pages, 3 of them team-only
    assertNoHiddenPage(root);
    render(null, container);
    container.remove();
    const runbooks = await open("/pages?type=runbook&sort=changed", "All pages");
    await vi.waitFor(() => expect(runbooks.querySelectorAll(".dw-index tbody tr").length).toBeGreaterThan(0));
    const rows = [...runbooks.querySelectorAll(".dw-index tbody tr")];
    expect(rows.every((r) => r.children[1]!.textContent === "runbook")).toBe(true);
    expect(rows[0]!.textContent).toContain("Roll back a deploy");
    expect(rows[0]!.children[4]!.textContent).toBe("2026-09-14");
  });

  it("moves a filter into the URL", async () => {
    const root = await open("/pages", "All pages");
    await vi.waitFor(() => expect(root.querySelectorAll(".dw-filters select")).toHaveLength(5)); // type, team, label, status and sort
    const team = root.querySelectorAll<HTMLSelectElement>(".dw-filters select")[1]!;
    team.value = "devex";
    team.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(location.search).toBe("?team=devex"));
    await vi.waitFor(() => expect([...root.querySelectorAll(".dw-index tbody tr")].every((r) => r.children[2]!.textContent === "devex")).toBe(true));
  });
});

describe("overview and graph", () => {
  it("lists recently changed pages, and links the whole-repo graph", async () => {
    const root = await open("/", "Recently changed");
    await vi.waitFor(() => expect(root.querySelector(".dw-recent li")?.textContent).toContain("Roll back a deploy"));
    expect(root.querySelector(".dw-recent li")?.textContent).toContain("2026-09-14");
    expect(root.querySelector("a[href='/graph']")?.textContent).toBe("The link graph");
    assertNoHiddenPage(root);
  });

  it("draws a page and its neighbours only", async () => {
    const root = await open("/p/rb-deploy-prod/graph", "Links of Deploy to production");
    const ids = [...root.querySelectorAll("circle[data-id]")].map((c) => c.getAttribute("data-id"));
    expect(ids).toContain("rb-deploy-prod");
    expect(ids).toContain("rb-rollback-deploy");
    expect(ids.length).toBeLessThan(12);
    assertNoHiddenPage(root);
  });
});

describe("the theme", () => {
  it("cycles system, light and dark on <html>, kept in localStorage", async () => {
    const root = await open("/", "Knowledge overview");
    const toggle = root.querySelector<HTMLButtonElement>(".dw-theme")!;
    expect(toggle.textContent).toBe("System theme");
    // A narrow header shows only the first word of the toggle's and Find's names; a reader still
    // gets all of each.
    expect(toggle.querySelector(".dw-wide")?.textContent).toBe(" theme");
    const find = root.querySelector<HTMLButtonElement>(".dw-header .dw-qo-open")!;
    expect(find.textContent).toMatch(/^Find a page /);
    expect(find.querySelector(".dw-wide")?.textContent).toBe(" a page");
    toggle.click();
    await vi.waitFor(() => expect(document.documentElement.getAttribute("data-theme")).toBe("light"));
    expect(localStorage.getItem(THEME_KEY)).toBe("light");
    toggle.click();
    await vi.waitFor(() => expect(document.documentElement.getAttribute("data-theme")).toBe("dark"));
    toggle.click();
    await vi.waitFor(() => expect(document.documentElement.hasAttribute("data-theme")).toBe(false));
    expect(localStorage.getItem(THEME_KEY)).toBeNull();
  });
});
