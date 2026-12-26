import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocsworthClient } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lintRepo } from "../../../src/core/lint.js";
import { loadRepo } from "../../../src/core/repo.js";
import { copyAcme, NOW, page } from "../../../test/helpers.js";
import { App } from "../src/app.js";
import { leave } from "./leave.js";

// What More does with a page (its link, its Markdown, a move, a copy), against the real `docsworth
// serve` CLI on a copy of examples/acme, writing to its folder. The person is Luke, on platform and
// security by their own local.yaml: they see the security pages, and not the ledger's.

const DEPLOY = "rb-deploy-prod";
const KEYS = "rb-rotate-keys"; // for security, among the runbooks
const NOTES = "rb-notes"; // links the ledger, which Luke can't see
const LINK = "../services/ledger/index.md";

let origin = "";
let token = "";
let root = "";

beforeAll(async () => {
  const acme = copyAcme();
  root = acme.root;
  const write = (name: string, over: Parameters<typeof page>[0], body: string) => writeFileSync(join(root, "knowledge/runbooks", name), page({ type: "runbook", owner_team: "platform", last_verified: "2026-10-20", ...over }, body));
  write("rotate-keys.md", { id: KEYS, title: "Rotate the signing keys", acl: "security" }, "Ask in [the policy](../security/index.md), then [deploy](deploy-production.md).\n");
  write("notes.md", { id: NOTES, title: "Notes" }, `See [the ledger](${LINK}).\n`);
  const home = mkdtempSync(join(tmpdir(), "docsworth-web-actions-"));
  mkdirSync(join(home, "config", "docsworth"), { recursive: true });
  writeFileSync(join(home, "config", "docsworth", "local.yaml"), `name: Luke\nrepos:\n  - path: ${root}\n    teams: [platform, security]\n`);
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--as-of", "2026-11-02", "serve", root, "--port", "0"], {
    env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), GIT_CONFIG_NOSYSTEM: "1", DOCSWORTH_NO_GH_CLI: "1" },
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
  [origin, token] = [url.origin, url.hash.slice(3)];
  return async () => {
    await new Promise<void>((r) => {
      child.once("exit", () => r());
      child.kill("SIGTERM");
    });
    acme.cleanup();
    rmSync(home, { recursive: true, force: true });
  };
}, 30_000);

let containers: HTMLElement[] = [];
const close = () => {
  leave(...containers);
  containers = [];
};
afterEach(() => {
  close();
  sessionStorage.clear();
});

/** Waits longer than vitest's second: a slow machine takes that long for a page. */
const until = <T,>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 8000 });
const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);

/** A tab at `path`, with its own session, and the calls it made. */
async function tab(path: string, text: string | RegExp, caps: Record<string, unknown> = {}) {
  const client = new DocsworthClient({ url: origin, token });
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const call = client.call.bind(client);
  client.call = ((tool: string, args: Record<string, unknown> = {}) => (calls.push({ tool, args }), call<object>(tool, args).then((r) => (tool === "ui_capabilities" ? { ...r, ...caps } : r)))) as typeof client.call;
  setURL(path);
  const el = document.createElement("div");
  document.body.appendChild(el);
  containers.push(el);
  render(<App client={client} />, el);
  await until(() => expect(el.textContent).toMatch(text));
  return { el, calls, tools: () => calls.map((c) => c.tool) };
}
const named = (el: Element, name: string) => {
  const found = [...el.querySelectorAll<HTMLElement>("a, button")].find((x) => x.textContent?.trim() === name);
  if (!found) throw new Error(`no "${name}" in: ${el.textContent}`);
  return found;
};
const field = (el: Element, label: string) => [...el.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector<HTMLInputElement>("input, select, textarea")!;
const type = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
/** The copy's form, once it's ready to write in. */
const form = (el: HTMLElement) =>
  until(() => {
    expect(el.querySelector("header")?.textContent).toContain("(local)");
    expect(field(el, "Title").value).toMatch(/^Copy of/);
    return el.querySelector("form.dw-form")!;
  });
const save = (el: HTMLElement) => el.querySelector<HTMLButtonElement>("form.dw-form button[type=submit]")!;
const files = () => readdirSync(join(root, "knowledge"), { recursive: true }).map(String).sort();

describe("More", () => {
  it("holds the page's menu between Verify and Retire, and asks the server for nothing", async () => {
    const { el, calls } = await tab(`/p/${DEPLOY}`, "Deploy to production");
    const panel = await until(() => {
      expect(el.querySelector(".dw-more-group")).not.toBeNull();
      return el.querySelector(".dw-more-panel")!;
    });
    await until(() => expect([...panel.querySelectorAll("a, button")].map((x) => x.textContent)).toEqual(["Verify (still true)", "Copy link", "Copy as Markdown", "Download as Markdown", "Print or save as PDF", "Move…", "Make a copy…", "Retire this page…"]));
    await new Promise((r) => setTimeout(r, 300)); // the page's own calls
    const before = calls.length;
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
    named(panel, "Copy link").click();
    named(panel, "Copy as Markdown").click();
    await until(() => expect(copied).toHaveLength(2));
    expect(copied[0]).toBe(`${origin}/p/${DEPLOY}`);
    expect(copied[1]).toMatch(/^# Deploy to production\n\nProduction deploys go through Shipyard/);
    expect(calls.slice(before)).toEqual([]);
  });

  it("copies a page with a link the reader can't see as they're shown it", async () => {
    const { el } = await tab(`/p/${NOTES}`, "Notes");
    await until(() => expect(el.querySelector(".dw-more-group")).not.toBeNull());
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
    named(el, "Copy as Markdown").click();
    await until(() => expect(copied).toEqual(["# Notes\n\nSee [restricted page].\n"]));
  });

  it("goes to the page's path in Edit, to move it", async () => {
    const { el } = await tab(`/p/${DEPLOY}`, "Deploy to production");
    (await until(() => named(el, "Move…"))).click();
    await until(() => expect((document.activeElement as HTMLInputElement | null)?.name).toBe("path"));
    expect((document.activeElement as HTMLInputElement).value).toBe("runbooks/deploy-production.md");
    expect(location.search).toBe("?move");
    // Edit itself leaves the focus where it was.
    close();
    const plain = await tab(`/p/${DEPLOY}/edit`, "Edit “Deploy to production”");
    await until(() => expect(plain.el.querySelector("input[name=path]")).not.toBeNull());
    expect((document.activeElement as HTMLInputElement | null)?.name).not.toBe("path");
  });
});

describe("Make a copy", () => {
  it("opens Capture filled in from the page, and saves a draft whose links go where the page's do", async () => {
    const { el, calls } = await tab(`/p/${KEYS}`, "Rotate the signing keys");
    (await until(() => named(el, "Make a copy…"))).click();
    await form(el);
    expect(location.pathname + location.search).toBe(`/capture?from=${KEYS}`);
    expect(el.querySelector("h1")!.textContent).toBe("Make a copy of “Rotate the signing keys”");
    expect(["Type", "Owning team", "Audience", "Title", "Directory"].map((l) => field(el, l).value)).toEqual(["runbook", "platform", "security", "Copy of Rotate the signing keys", "runbooks"]);
    // The preview reads the text from the page's own folder, whatever the copy's is.
    await until(() => expect([...el.querySelectorAll(".dw-edit-preview a")].map((a) => a.getAttribute("href"))).toEqual(["/p/pol-secrets", `/p/${DEPLOY}`]));
    type(field(el, "Title"), "Rotate the EU signing keys");
    type(field(el, "Directory"), "runbooks/eu");
    type(field(el, "Why"), "the EU region has its own");
    const source = readFileSync(join(root, "knowledge/runbooks/rotate-keys.md"), "utf8");
    await until(() => expect(save(el).disabled).toBe(false));
    save(el).click();
    const at = "knowledge/runbooks/eu/rotate-the-eu-signing-keys.md";
    // The save commits to the folder's own history: git's work, several times over.
    await vi.waitFor(() => expect(el.textContent).toContain("Saved."), { timeout: 25_000 });
    try {
      const text = readFileSync(join(root, at), "utf8");
      expect(text).toContain("status: draft\n");
      expect(text).toContain("acl: security\n");
      expect(text).toContain("Ask in [the policy](../../security/index.md), then [deploy](../deploy-production.md).");
      expect(lintRepo(loadRepo(root), NOW).diagnostics.filter((d) => d.path === at)).toEqual([]);
      expect(readFileSync(join(root, "knowledge/runbooks/rotate-keys.md"), "utf8")).toBe(source);
      // The page was read in the session that wrote the copy.
      expect(calls.map((c) => c.tool).filter((t) => ["ui_page", "ui_copy_links", "draft_page"].includes(t)).slice(-3)).toEqual(["ui_page", "ui_copy_links", "draft_page"]);
    } finally {
      rmSync(join(root, "knowledge/runbooks/eu"), { recursive: true, force: true });
    }
  }, 40_000);

  it("is refused for more readers than the page has, from the address alone too, and saves nothing", async () => {
    // Opened by its address: this tab never showed the page itself.
    const { el } = await tab(`/capture?from=${KEYS}`, "Make a copy of");
    await form(el);
    const before = files();
    type(field(el, "Audience"), "internal");
    type(field(el, "Why"), "everyone should have it");
    await until(() => expect(save(el).disabled).toBe(false));
    save(el).click();
    await until(() => expect(el.textContent).toContain("this session read pages restricted to @acme/security"));
    expect(files()).toEqual(before);
  });

  it("says the same of a page the reader can't see as of one that never was", async () => {
    const said = async (id: string) => {
      const { el } = await tab(`/capture?from=${id}`, /not found|No page|no page/i);
      const text = el.querySelector("main")!.innerHTML.replaceAll(id, "X");
      expect(el.querySelector("form.dw-form")).toBeNull();
      close();
      return text;
    };
    expect(await said("svc-ledger")).toBe(await said("svc-nowhere"));
  });

  it("keeps the page's owning team, whose folder it's in, for a person who isn't on it", async () => {
    const { el } = await tab(`/capture?from=${DEPLOY}`, "Make a copy of", { teams: ["security"] });
    await form(el);
    const owner = field(el, "Owning team") as unknown as HTMLSelectElement;
    expect([owner.value, [...owner.options].map((o) => o.value)]).toEqual(["platform", ["security", "platform"]]);
  });

  it("isn't for an ADR, which is written by hand", async () => {
    const { el } = await tab("/capture?from=adr-0001", "ADRs are written by hand, so this page can't be copied here.");
    expect(el.querySelector("form.dw-form")).toBeNull();
  });

  it("waits for a link the reader can't see to be taken out", async () => {
    const { el } = await tab(`/capture?from=${NOTES}`, "Make a copy of");
    await form(el);
    type(field(el, "Why"), "r");
    await until(() => expect(el.querySelector("[role=alert]")?.textContent).toContain("The body can't hold [restricted page]"));
    expect(save(el).disabled).toBe(true);
  });

  it("leaves a page being written in Capture as it was, and gives up its own on Cancel, back at the page", async () => {
    const first = await tab("/capture", "Capture a page");
    await until(() => expect(first.el.querySelector("header")?.textContent).toContain("(local)"));
    type(field(first.el, "Title"), "Half written");
    const drafts = () => Object.fromEntries(Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)!).filter((k) => k.startsWith("docsworth-draft:")).map((k) => [k, (JSON.parse(sessionStorage.getItem(k)!) as { input: { title: string } }).input.title]));
    await until(() => expect(drafts()).toEqual({ "docsworth-draft:capture": "Half written" }));
    // In the same tab: to a page, and a copy of it.
    setURL(`/capture?from=${DEPLOY}`);
    dispatchEvent(new PopStateEvent("popstate"));
    await form(first.el);
    expect(first.el.textContent).not.toContain("You were writing a page here");
    type(field(first.el, "Title"), "Copy of a deploy");
    await until(() => expect(drafts()).toEqual({ "docsworth-draft:capture": "Half written", "docsworth-draft:copy:rb-deploy-prod": "Copy of a deploy" }));
    named(first.el, "Cancel").click();
    await until(() => expect(first.el.querySelector("h1")?.textContent).toBe("Deploy to production"));
    await new Promise((r) => setTimeout(r, 600)); // past the draft's own delay
    expect(drafts()).toEqual({ "docsworth-draft:capture": "Half written" });
    setURL("/capture");
    dispatchEvent(new PopStateEvent("popstate"));
    await until(() => expect(first.el.textContent).toContain("You were writing a page here"));
  });
});

describe("A repository's own templates", () => {
  const DIR = ".knowledge/templates";
  const LINKED = "Start from [the deploy](../runbooks/deploy-production.md).";
  beforeEach(() => {
    mkdirSync(join(root, DIR), { recursive: true });
    writeFileSync(join(root, DIR, "incident-review.md"), `---\ntitle: Incident review\ntype: guide\ndir: incidents\n---\n## What happened\n\n${LINKED}\n\n<script>window.ran = 1</script>\n`);
    // One that names what not everyone can see isn't offered, to anyone.
    writeFileSync(join(root, DIR, "ledger.md"), `---\ntitle: Ledger change\ntype: guide\n---\nSee [it](${LINK}).\n`);
  });
  afterEach(() => rmSync(join(root, DIR), { recursive: true, force: true }));
  const capture = async (path = "/capture") => {
    const t = await tab(path, "Capture a page");
    await until(() => expect(t.el.querySelector("header")?.textContent).toContain("(local)"));
    await until(() => expect(t.tools()).toContain("ui_templates"));
    return t;
  };

  it("are offered in Capture, and a page from one is saved with its links written for where it lands", async () => {
    const { el, calls } = await capture();
    const select = await until(() => {
      const s = field(el, "Template") as unknown as HTMLSelectElement;
      expect([...s.options].map((o) => o.textContent)).toEqual(["The runbook template", "Incident review"]);
      return s;
    });
    select.value = "incident-review";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await until(() => expect(["Type", "Directory"].map((l) => field(el, l).value)).toEqual(["guide", "incidents"]));
    // Its text is shown as any page's is: links from its own folder, and no HTML of its own.
    await until(() => expect([...el.querySelectorAll(".dw-edit-preview a")].map((a) => a.getAttribute("href"))).toEqual([`/p/${DEPLOY}`]));
    expect(el.querySelector(".dw-edit-preview script")).toBeNull();
    type(field(el, "Title"), "The November outage");
    type(field(el, "Directory"), "incidents/2026");
    type(field(el, "Why"), "so it doesn't happen again");
    await until(() => expect(save(el).disabled).toBe(false));
    save(el).click();
    await vi.waitFor(() => expect(el.textContent).toContain("Saved."), { timeout: 25_000 });
    try {
      const at = "knowledge/incidents/2026/the-november-outage.md";
      expect(readFileSync(join(root, at), "utf8")).toContain("Start from [the deploy](../../runbooks/deploy-production.md).");
      expect(lintRepo(loadRepo(root), NOW).diagnostics.filter((d) => d.path === at)).toEqual([]);
      const sent = calls.find((c) => c.tool === "draft_page")!.args;
      expect(Object.keys(sent)).not.toContain("links_from");
    } finally {
      rmSync(join(root, "knowledge/incidents"), { recursive: true, force: true });
    }
  }, 40_000);

  it("aren't offered for a copy, which has a text of its own", async () => {
    const { el, tools } = await tab(`/capture?from=${DEPLOY}`, "Make a copy of");
    await form(el);
    expect(tools()).not.toContain("ui_templates");
    expect([...el.querySelectorAll("label")].map((l) => l.textContent)).not.toContainEqual(expect.stringMatching(/^Template/));
  });

  it("change nothing in Capture where there are none", async () => {
    rmSync(join(root, DIR), { recursive: true });
    const { el, calls } = await capture();
    expect([...el.querySelectorAll("label")].map((l) => l.textContent)).not.toContainEqual(expect.stringMatching(/^Template/));
    const owner = field(el, "Owning team") as unknown as HTMLSelectElement;
    owner.value = "platform"; // whose the runbooks are
    owner.dispatchEvent(new Event("change", { bubbles: true }));
    type(field(el, "Title"), "Plain");
    type(field(el, "Why"), "r");
    await until(() => expect(save(el).disabled).toBe(false));
    save(el).click();
    await vi.waitFor(() => expect(el.textContent).toContain("Saved."), { timeout: 25_000 });
    rmSync(join(root, "knowledge/runbooks/plain.md"));
    expect(calls.map((c) => c.tool)).not.toContain("ui_copy_links");
  }, 40_000);
});
