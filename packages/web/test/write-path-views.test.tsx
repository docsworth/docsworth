import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Capabilities, DocsworthClient, DocsworthError, type ReadResponse, type WriteResult } from "@docsworth/ui";
import { EditorView } from "@codemirror/view";
import { render } from "preact";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyAcme } from "../../../test/helpers.js";
import { otherPng, png } from "../../../test/image-fixtures.js";
import { App } from "../src/app.js";
import { leave } from "./leave.js";

// The write path in the web app (R11, R20–R22), against the real `docsworth serve` CLI on a copy of
// examples/acme with a page that has attachments: the page view draws its images from
// ui_attachment's bytes and saves its other files; the edit screen moves the page, attaches files
// and, by default, adds to the caller's own open PR. serve runs in local mode, where nothing can be
// written, so the write calls and the GitHub-only reads are answered by the test, and what the app
// sends is what's checked; core's tests and the live check run those tools against GitHub.

const PAGE = "knowledge/runbooks/diagrams.md";
const FLOW = png();
const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");

let origin = "";
let TOKEN = "";

beforeAll(async () => {
  const acme = copyAcme();
  const files: Record<string, string | Buffer> = {
    [PAGE]: [
      "---",
      "title: Deploy diagrams",
      "id: rb-diagrams",
      "type: runbook",
      "status: canonical",
      "owner_team: platform",
      "last_verified: 2026-10-20",
      "review_every: 90d",
      "---",
      "# Deploy diagrams",
      "",
      "![The deploy flow](diagrams.assets/flow.png)",
      "",
      '![x" onerror="alert(1)](diagrams.assets/flow.png)',
      "",
      "The [checklist](diagrams.assets/checklist.pdf), and the [vault's](../security/rotate-db-credentials.assets/vault.png).",
      "",
      "![outside](https://example.com/x.png)",
      "",
    ].join("\n"),
    "knowledge/runbooks/diagrams.assets/flow.png": FLOW,
    "knowledge/runbooks/diagrams.assets/checklist.pdf": PDF,
    // A file of a page the reader can't see (acl: security): a link to it names that page.
    "knowledge/security/rotate-db-credentials.assets/vault.png": otherPng(),
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(acme.root, rel)), { recursive: true });
    writeFileSync(join(acme.root, rel), content);
  }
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
}, 30_000);

let container: HTMLElement;
afterEach(() => {
  leave(container);
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const setURL = (path: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`${origin}${path}`);

/** A client that answers some tools itself (each may be async) and sends the rest to the real server. */
function clientWith(answers: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const client = new DocsworthClient({ url: origin, token: TOKEN });
  const real = client.call.bind(client);
  client.call = (async (name: string, args?: Record<string, unknown>) => (name in answers ? answers[name]!(args ?? {}) : real(name, args))) as typeof client.call;
  return { client, real };
}

async function open(path: string, text: string | RegExp, client = new DocsworthClient({ url: origin, token: TOKEN })) {
  setURL(path);
  container = document.createElement("div");
  document.body.appendChild(container);
  render(<App client={client} />, container);
  await vi.waitFor(() => expect(container.textContent).toMatch(text), { timeout: 8000 });
  return container;
}

async function editorView(root: HTMLElement): Promise<EditorView> {
  let view: EditorView | null = null;
  await vi.waitFor(() => {
    const editor = root.querySelector(".dw-editor-host")?.shadowRoot?.querySelector(".cm-editor");
    view = editor ? EditorView.findFromDOM(editor as HTMLElement) : null;
    expect(view).not.toBeNull();
  }, { timeout: 8000 });
  return view!;
}

const button = (root: HTMLElement, label: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;
const type = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

/** A server that lets the caller write, as GitHub mode would: the edit screen's Open a PR works. */
async function writable(real: DocsworthClient["call"], login = "alice"): Promise<Capabilities> {
  const caps = await real<Capabilities>("ui_capabilities");
  return { ...caps, mode: "github", login, writes: true, write_tools: ["propose_edit", "verify", "draft_page"] };
}

describe("the page view draws a page's own attachments (R11)", () => {
  it("fills each image from ui_attachment's bytes, as a data: URL, and nothing from page text", async () => {
    const root = await open("/p/rb-diagrams", "Deploy diagrams");
    const prose = root.querySelector<HTMLElement>(".dw-page .dw-prose")!;
    await vi.waitFor(() => {
      const drawn = [...prose.querySelectorAll("img")];
      expect(drawn).toHaveLength(2);
      expect(drawn.every((img) => img.getAttribute("src"))).toBe(true);
    });
    const imgs = [...prose.querySelectorAll("img")];
    // Once it's drawn, the app makes it a button that opens it full size: four attributes of its own.
    await vi.waitFor(() => expect(imgs.every((img) => img.hasAttribute("role"))).toBe(true));
    for (const img of imgs) {
      expect(img.getAttribute("src")).toBe(`data:image/png;base64,${FLOW.toString("base64")}`);
      expect(img.getAttributeNames().sort()).toEqual(["alt", "aria-haspopup", "aria-label", "class", "data-dw-att", "role", "src", "tabindex"]);
      expect(["aria-haspopup", "aria-label", "role", "tabindex"].map((name) => img.getAttribute(name))).toEqual(["dialog", `View full size: ${img.alt}`, "button", "0"]);
    }
    expect(imgs.map((i) => i.getAttribute("alt"))).toEqual(["The deploy flow", 'x" onerror="alert(1)']);
    // An image from elsewhere stays a link: nothing outside the repo is fetched.
    expect(prose.innerHTML).not.toContain('src="https://');
    expect(prose.querySelector('a[href="https://example.com/x.png"]')?.textContent).toBe("image: outside");
  });

  it("saves a PDF it links to as a file, from ui_attachment's bytes, of no type a browser opens", async () => {
    const made: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((b) => (made.push(b as Blob), "blob:saved"));
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const clicked: { download: string; href: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ download: this.download, href: this.getAttribute("href") ?? "" });
    });
    const root = await open("/p/rb-diagrams", "Deploy diagrams");
    // An attachment is a link once the app knows the knowledge root (ui_capabilities), which can
    // answer after the page: till then, "checklist" is text.
    const link = await vi.waitFor(() => {
      const a = [...root.querySelectorAll<HTMLAnchorElement>(".dw-prose a")].find((a) => a.textContent === "checklist");
      expect(a).toBeDefined();
      return a!;
    });
    expect(link.getAttribute("href")).toBe("#");
    expect(link.classList.contains("dw-attachment-link")).toBe(true);
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    await vi.waitFor(() => expect(clicked).toEqual([{ download: "checklist.pdf", href: "blob:saved" }]));
    expect(made[0]!.type).toBe("application/octet-stream");
    expect(Buffer.from(await made[0]!.arrayBuffer()).equals(PDF)).toBe(true);
    expect(location.pathname).toBe("/p/rb-diagrams");
  });

  it("shows a link into a hidden page's attachments as a link to that page: the placeholder", async () => {
    const root = await open("/p/rb-diagrams", "Deploy diagrams");
    expect(root.querySelector(".dw-prose")!.textContent).toContain("[restricted page]");
    expect(root.innerHTML).not.toContain("rotate-db-credentials");
  });
});

describe("the edit screen's write path (R20–R22)", () => {
  let sent: Record<string, unknown>[];
  const answer = (args: Record<string, unknown>): WriteResult => {
    sent.push(args);
    return {
      pr_url: "https://github.com/acme/knowledge/pull/12",
      pr_number: 12,
      branch: "docsworth/propose/rb-diagrams-x",
      ...(typeof args.move_to === "string" ? { moved: { from: PAGE, to: `knowledge/${args.move_to}` }, links_updated: [] } : {}),
      ...(typeof args.pr_number === "number" ? { updated: true } : {}),
    };
  };
  beforeEach(() => {
    sent = [];
    vi.stubGlobal("confirm", vi.fn(() => true));
  });

  async function editing(extra: Record<string, (args: Record<string, unknown>) => unknown> = {}, login = "alice") {
    const { client, real } = clientWith({ propose_edit: answer, ...extra });
    client.call = ((orig) => (async (name: string, args?: Record<string, unknown>) => (name === "ui_capabilities" ? writable(real, login) : orig(name, args))) as typeof client.call)(client.call);
    const root = await open("/p/rb-diagrams/edit", "Edit “Deploy diagrams”", client);
    const view = await editorView(root);
    // happy-dom reports a focused editor's selection inside CodeMirror's update, which a browser
    // never does: focus is only recorded, as the editor's own tests do.
    vi.spyOn(view, "focus").mockImplementation(() => {});
    await vi.waitFor(() => expect(root.textContent).not.toContain("Saving is off"));
    return { root, view };
  }
  const submit = async (root: HTMLElement, reason: string) => {
    type(root.querySelector<HTMLInputElement>("input[name=reason]")!, reason);
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(false));
    button(root, "Open a PR").click();
  };

  it("moves the page: the path under the knowledge root, sent as move_to, and the new place shown after", async () => {
    const { root } = await editing();
    const path = root.querySelector<HTMLInputElement>("input[name=path]")!;
    expect(path.value).toBe("runbooks/diagrams.md");
    type(path, "runbooks/deploy/diagrams.md");
    await submit(root, "Group the deploy pages.");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ id: "rb-diagrams", move_to: "runbooks/deploy/diagrams.md", reason: "Group the deploy pages." });
    await vi.waitFor(() => expect(root.textContent).toContain("moving the page to knowledge/runbooks/deploy/diagrams.md"));
  });

  it("refuses a path that isn't a page's before anything is sent", async () => {
    const { root } = await editing();
    type(root.querySelector<HTMLInputElement>("input[name=path]")!, "runbooks/diagrams");
    type(root.querySelector<HTMLInputElement>("input[name=reason]")!, "r");
    await vi.waitFor(() => expect(root.textContent).toContain("The new path must end with .md, under the knowledge root."));
    expect(button(root, "Open a PR").disabled).toBe(true);
    expect(sent).toHaveLength(0);
  });

  /** Picks files with the toolbar's Attach button. */
  const attach = (root: HTMLElement, ...files: File[]) => {
    const input = root.querySelector<HTMLInputElement>(".dw-toolbar input[type=file]")!;
    Object.defineProperty(input, "files", { value: files, configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };

  it("attaches a picked image: linked at the cursor, previewed from its own bytes, and sent while linked", async () => {
    const { root, view } = await editing();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const shot = otherPng();
    attach(root, new File([shot], "Rollout Chart.png", { type: "image/png" }));
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("![Rollout Chart](diagrams.assets/rollout-chart.png)"));
    const preview = root.querySelector<HTMLElement>(".dw-edit-preview")!;
    await vi.waitFor(() => {
      const img = [...preview.querySelectorAll("img")].find((i) => i.getAttribute("alt") === "Rollout Chart");
      expect(img?.getAttribute("src")).toBe(`data:image/png;base64,${shot.toString("base64")}`);
    });
    // The page's own image, already on the default branch, is drawn from ui_attachment.
    await vi.waitFor(() => expect(preview.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${FLOW.toString("base64")}`));
    expect(root.textContent).toContain("Attached with this change: rollout-chart.png.");
    await submit(root, "Add the rollout chart.");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.attachments).toEqual([{ name: "rollout-chart.png", data: shot.toString("base64") }]);
    expect(sent[0]).not.toHaveProperty("move_to");
    expect(sent[0]).not.toHaveProperty("pr_number");
  });

  it("names two uploads picked at once apart, and links both (the merge gate's finding)", async () => {
    const { root, view } = await editing();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const one = png();
    const two = otherPng();
    // Two picks before either is ready: neither may take the name the other is still choosing.
    attach(root, new File([one], "image.png", { type: "image/png" }));
    attach(root, new File([two], "image.png", { type: "image/png" }));
    await vi.waitFor(() => {
      const doc = view.state.doc.toString();
      expect(doc).toContain("![image](diagrams.assets/image.png)");
      expect(doc).toContain("![image](diagrams.assets/image-2.png)");
    });
    await submit(root, "Two images.");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.attachments).toEqual([
      { name: "image.png", data: one.toString("base64") },
      { name: "image-2.png", data: two.toString("base64") },
    ]);
  });

  it("never gives a new upload the name of one whose link was taken out (one name, one file)", async () => {
    const { root, view } = await editing();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    attach(root, new File([png()], "image.png", { type: "image/png" }));
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("![image](diagrams.assets/image.png)"));
    const at = view.state.doc.toString().indexOf("![image](diagrams.assets/image.png)");
    view.dispatch({ changes: { from: at, to: at + "![image](diagrams.assets/image.png)".length, insert: "" } });
    const second = otherPng();
    attach(root, new File([second], "image.png", { type: "image/png" }));
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("![image](diagrams.assets/image-2.png)"));
    await submit(root, "r");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.attachments).toEqual([{ name: "image-2.png", data: second.toString("base64") }]);
  });

  it("opens no PR while a file is being prepared, then sends it with the change (the merge gate's finding)", async () => {
    const { root, view } = await editing();
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\nAn edit first.\n" } });
    type(root.querySelector<HTMLInputElement>("input[name=reason]")!, "r");
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(false));
    // A file whose bytes come only when the test says (a photo being re-encoded, say).
    const shot = otherPng();
    let release!: () => void;
    const slow = new File([shot], "slow.png", { type: "image/png" });
    Object.defineProperty(slow, "arrayBuffer", { value: () => new Promise<ArrayBuffer>((done) => (release = () => done(Uint8Array.from(shot).buffer))) });
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    attach(root, slow);
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(true));
    expect(root.textContent).toContain("Attaching files: the PR can be opened once they're linked.");
    expect(root.querySelector("#dw-edit-why")!.textContent).toBe("Files are still being attached.");
    button(root, "Open a PR").click();
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(0);
    release();
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("![slow](diagrams.assets/slow.png)"));
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(false));
    button(root, "Open a PR").click();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.attachments).toEqual([{ name: "slow.png", data: shot.toString("base64") }]);
  });

  it("takes no file while a PR is being opened from the change", async () => {
    // propose_edit that hasn't answered yet: the PR is being opened.
    const { root, view } = await editing({ propose_edit: () => new Promise(() => {}) });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\nAn edit.\n" } });
    await submit(root, "r");
    await vi.waitFor(() => expect(root.textContent).toContain("Opening the PR…"));
    const before = view.state.doc.toString();
    // As a paste or drop would, past the disabled button.
    attach(root, new File([png()], "late.png", { type: "image/png" }));
    await vi.waitFor(() => expect(root.textContent).toContain("A PR is being opened from this change: attach files once it's done."));
    expect(view.state.doc.toString()).toBe(before);
  });

  it("drops an upload whose link was taken out again", async () => {
    const { root, view } = await editing();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    attach(root, new File([png()], "chart.png", { type: "image/png" }));
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("diagrams.assets/chart.png"));
    const doc = view.state.doc.toString();
    const at = doc.indexOf("![chart](diagrams.assets/chart.png)");
    view.dispatch({ changes: { from: at, to: at + "![chart](diagrams.assets/chart.png)".length, insert: "No chart after all." } });
    await vi.waitFor(() => expect(root.textContent).not.toContain("Attached with this change"));
    await submit(root, "r");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).not.toHaveProperty("attachments");
  });

  it("refuses SVG with the reason, and a name already linked gets another", async () => {
    const { root, view } = await editing();
    attach(root, new File(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], "logo.png", { type: "image/png" }));
    await vi.waitFor(() => expect(root.querySelector("[role=alert]")?.textContent).toBe("SVG and other markup can carry script, so they can't be attached: export a PNG instead"));
    expect(view.state.doc.toString()).not.toContain("logo");
    // flow.png is linked already: the upload is flow-2.png.
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    attach(root, new File([otherPng()], "flow.png", { type: "image/png" }));
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("![flow](diagrams.assets/flow-2.png)"));
  });

  it("says which files a restored draft lost, and opens no PR while their links stay (Codex's final branch review)", async () => {
    // The draft keeps the text, not the bytes: one tab, one session, as a reload keeps it.
    const { client, real } = clientWith({ propose_edit: answer });
    client.call = ((orig) => (async (name: string, args?: Record<string, unknown>) => (name === "ui_capabilities" ? writable(real) : orig(name, args))) as typeof client.call)(client.call);
    let root = await open("/p/rb-diagrams/edit", "Edit “Deploy diagrams”", client);
    let view = await editorView(root);
    vi.spyOn(view, "focus").mockImplementation(() => {});
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    attach(root, new File([otherPng()], "chart.png", { type: "image/png" }));
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("diagrams.assets/chart.png"));
    render(null, container);
    container.remove();
    await new Promise((r) => setTimeout(r, 50));
    root = await open("/p/rb-diagrams/edit", "Restore those changes", client);
    button(root, "Restore those changes").click();
    view = await editorView(root);
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("diagrams.assets/chart.png"));
    await vi.waitFor(() => expect(root.textContent).toContain("Files attached before aren't kept with a draft: chart.png."));
    type(root.querySelector<HTMLInputElement>("input[name=reason]")!, "r");
    await new Promise((r) => setTimeout(r, 0));
    expect(button(root, "Open a PR").disabled).toBe(true);
    expect(root.querySelector("#dw-edit-why")!.textContent).toBe("Some files need attaching again.");
    // Its link gone, the change can go.
    const doc = view.state.doc.toString();
    const at = doc.indexOf("![chart](diagrams.assets/chart.png)");
    view.dispatch({ changes: { from: at, to: at + "![chart](diagrams.assets/chart.png)".length, insert: "A chart to come." } });
    await vi.waitFor(() => expect(button(root, "Open a PR").disabled).toBe(false));
    button(root, "Open a PR").click();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).not.toHaveProperty("attachments");
  });

  it("keeps saying so after the draft is kept and restored again (Codex's review of the final fixes)", async () => {
    const { client, real } = clientWith({ propose_edit: answer });
    client.call = ((orig) => (async (name: string, args?: Record<string, unknown>) => (name === "ui_capabilities" ? writable(real) : orig(name, args))) as typeof client.call)(client.call);
    const leave = async () => {
      render(null, container);
      container.remove();
      await new Promise((r) => setTimeout(r, 50));
    };
    let root = await open("/p/rb-diagrams/edit", "Edit “Deploy diagrams”", client);
    let view = await editorView(root);
    vi.spyOn(view, "focus").mockImplementation(() => {});
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    attach(root, new File([otherPng()], "chart.png", { type: "image/png" }));
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("diagrams.assets/chart.png"));
    for (let restored = 1; restored <= 2; restored++) {
      await leave();
      root = await open("/p/rb-diagrams/edit", "Restore those changes", client);
      button(root, "Restore those changes").click();
      view = await editorView(root);
      await vi.waitFor(() => expect(root.textContent, `restore ${restored}`).toContain("Files attached before aren't kept with a draft: chart.png."));
      // A change made after the restore is kept too, with what was lost.
      view.dispatch({ changes: { from: 0, insert: " " } });
      await new Promise((r) => setTimeout(r, 20));
    }
    type(root.querySelector<HTMLInputElement>("input[name=reason]")!, "r");
    await new Promise((r) => setTimeout(r, 0));
    expect(button(root, "Open a PR").disabled).toBe(true);
  });

  it("keeps a move in a draft: the path comes back with it, and still moves the page (the merge gate's finding)", async () => {
    const { client, real } = clientWith({ propose_edit: answer });
    client.call = ((orig) => (async (name: string, args?: Record<string, unknown>) => (name === "ui_capabilities" ? writable(real) : orig(name, args))) as typeof client.call)(client.call);
    let root = await open("/p/rb-diagrams/edit", "Edit “Deploy diagrams”", client);
    await editorView(root);
    type(root.querySelector<HTMLInputElement>("input[name=path]")!, "runbooks/deploy/diagrams.md");
    await new Promise((r) => setTimeout(r, 20));
    // A reload keeps what the screen saved as it went (written out on pagehide), not what leaving saves.
    window.dispatchEvent(new Event("pagehide"));
    expect(Object.values({ ...sessionStorage }).join("\n")).toContain('"path":"runbooks/deploy/diagrams.md"');
    render(null, container);
    container.remove();
    await new Promise((r) => setTimeout(r, 50));
    root = await open("/p/rb-diagrams/edit", "Restore those changes", client);
    button(root, "Restore those changes").click();
    await vi.waitFor(() => expect(root.querySelector<HTMLInputElement>("input[name=path]")!.value).toBe("runbooks/deploy/diagrams.md"));
    await submit(root, "Group the deploy pages.");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ id: "rb-diagrams", move_to: "runbooks/deploy/diagrams.md", reason: "Group the deploy pages." });
  });

  const PRS = (author: string) => ({
    ui_page_prs: () => ({
      id: "rb-diagrams",
      checked: true,
      truncated: false,
      prs: [{ number: 7, url: "https://github.com/acme/knowledge/pull/7", kind: "propose", author, opened: "2026-11-01T09:00:00Z", draft: false }],
    }),
  });
  const prVersion = (real: DocsworthClient["call"]) => async (args: Record<string, unknown>) => {
    expect(args).toEqual({ id: "rb-diagrams", pr_number: 7 });
    const page = await real<ReadResponse & { links: Record<string, string> }>("ui_page", { id: "rb-diagrams" });
    return { id: page.id, path: page.path, type: page.type, status: page.status, review_every: page.review_every, title: page.title, description: null, content: `${page.content}\nA line from PR 7.\n`, links: page.links, pr: { number: 7, url: "https://github.com/acme/knowledge/pull/7" } };
  };

  it("has the PR's own fields and no more: one it took out isn't the default branch's again", async () => {
    const { real } = clientWith();
    const collection = { folder: "runbooks", fields: [{ name: "tier", type: "select", options: ["1", "2"] }, { name: "cause", type: "text" }] };
    const { root } = await editing({
      ...PRS("alice"),
      ui_page: async (args) => ({ ...(await real<object>("ui_page", args)), collection, fields: { tier: "3", cause: "A cable" }, invalid_fields: ["tier"], redacted_fields: ["cause"] }),
      ui_pr_page: async (args) => ({ ...(await prVersion(real)(args)), collection }),
    });
    await vi.waitFor(() => expect(root.textContent).toContain("You're changing this page as your open PR #7 has it"));
    const field = (name: string) => root.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="fields.${name}"]`)!;
    expect([field("tier").value, field("cause").value, (field("cause") as HTMLInputElement).readOnly]).toEqual(["", "", false]);
  });

  it("opens the caller's own PR's version by default, and adds the change to it with pr_number", async () => {
    const { real } = clientWith();
    const { root, view } = await editing({ ...PRS("Alice"), ui_pr_page: prVersion(real) });
    await vi.waitFor(() => expect(root.textContent).toContain("You're changing this page as your open PR #7 has it"));
    expect(view.state.doc.toString()).toContain("A line from PR 7.");
    // A move can't go into an update: the path stays as it is.
    expect(root.querySelector<HTMLInputElement>("input[name=path]")!.readOnly).toBe(true);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "And one more.\n" } });
    await submit(root, "One more line.");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.pr_number).toBe(7);
    expect(JSON.stringify(sent[0]!.edits ?? sent[0]!.append)).toContain("And one more.");
    await vi.waitFor(() => expect(root.textContent).toContain("Added to your PR #12"));
  });

  it("opens the page itself for a move, whose path can be changed, with the caller's own PR open", async () => {
    const { client, real } = clientWith({ propose_edit: answer, ...PRS("alice"), ui_pr_page: () => Promise.reject(new Error("the PR's version was asked for")) });
    client.call = ((orig) => (async (name: string, args?: Record<string, unknown>) => (name === "ui_capabilities" ? writable(real) : orig(name, args))) as typeof client.call)(client.call);
    const root = await open("/p/rb-diagrams/edit?move", "Edit “Deploy diagrams”", client);
    const view = await editorView(root);
    expect(view.state.doc.toString()).not.toContain("A line from PR 7.");
    await vi.waitFor(() => expect(root.textContent).toContain("An open pull request already changes this page"));
    const path = root.querySelector<HTMLInputElement>("input[name=path]")!;
    expect([path.readOnly, document.activeElement === path]).toEqual([false, true]);
    type(path, "runbooks/deploy/diagrams.md");
    await submit(root, "Group the deploy pages.");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ id: "rb-diagrams", move_to: "runbooks/deploy/diagrams.md", reason: "Group the deploy pages." });
  });

  it("draws your PR's own files from that PR, and the default branch's apart (the merge gate's finding)", async () => {
    const { real } = clientWith();
    const asked: Record<string, unknown>[] = [];
    const prOnly = otherPng();
    const { root } = await editing({
      ...PRS("alice"),
      ui_pr_page: async (args) => ({ ...(await prVersion(real)(args)), content: "# Deploy diagrams\n\n![Added in PR 7](diagrams.assets/pr-only.png)\n" }),
      ui_attachment: async (args) => {
        asked.push(args);
        if (args.pr_number === 7) return { id: "rb-diagrams", path: "knowledge/runbooks/diagrams.assets/pr-only.png", mime: "image/png", size: prOnly.length, data: prOnly.toString("base64") };
        return real("ui_attachment", args);
      },
    });
    const preview = root.querySelector<HTMLElement>(".dw-edit-preview")!;
    await vi.waitFor(() => expect(preview.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${prOnly.toString("base64")}`));
    expect(asked).toEqual([{ id: "rb-diagrams", src: "diagrams.assets/pr-only.png", pr_number: 7 }]);
  });

  it("opens a new PR instead from the page on the default branch, when asked", async () => {
    const { real } = clientWith();
    const { root, view } = await editing({ ...PRS("alice"), ui_pr_page: prVersion(real) });
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("A line from PR 7."));
    button(root, "Open a new PR instead").click();
    await vi.waitFor(() => expect(root.textContent).not.toContain("You're changing this page as your open PR #7"));
    const fresh = await editorView(root);
    await vi.waitFor(() => expect(fresh.state.doc.toString()).not.toContain("A line from PR 7."));
    expect(root.textContent).toContain("An open pull request already changes this page");
    fresh.dispatch({ changes: { from: fresh.state.doc.length, insert: "A new line.\n" } });
    await submit(root, "r");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).not.toHaveProperty("pr_number");
  });

  it("edits the default branch's page, and says why, when the caller's PR can't take more (it moves the page, say)", async () => {
    const { root, view } = await editing({
      ...PRS("alice"),
      ui_pr_page: () => {
        throw new DocsworthError("not_found", "no open Docsworth PR #7 of yours changes only `rb-diagrams`");
      },
    });
    await vi.waitFor(() => expect(root.textContent).toContain("Your open PR #7 can't take this change"));
    expect(view.state.doc.toString()).not.toContain("A line from PR 7.");
    expect(root.querySelector("[role=alert]")).toBeNull();
    view.dispatch({ changes: { from: view.state.doc.length, insert: "A new line.\n" } });
    await submit(root, "r");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).not.toHaveProperty("pr_number");
  });

  /**
   * Team mode (R29): the server's account (docsbot) opens every PR, crediting the person, and its
   * ledger says whose each is: `yours` to the caller, and whom it's `for`.
   */
  const TEAM_PRS = (yours: boolean, forLogin: string | null, author = "docsbot") => ({
    ui_page_prs: () => ({
      id: "rb-diagrams",
      checked: true,
      truncated: false,
      prs: [{ number: 7, url: "https://github.com/acme/knowledge/pull/7", kind: "propose", author, opened: "2026-11-01T09:00:00Z", draft: false, yours, for: forLogin }],
    }),
  });

  it("in team mode, resumes Alice's own PR, which the server's account opened, by `yours`, and adds to it", async () => {
    const { real } = clientWith();
    const { root, view } = await editing({ ...TEAM_PRS(true, "alice"), ui_pr_page: prVersion(real) });
    await vi.waitFor(() => expect(root.textContent).toContain("You're changing this page as your open PR #7 has it"));
    expect(view.state.doc.toString()).toContain("A line from PR 7.");
    view.dispatch({ changes: { from: view.state.doc.length, insert: "And one more.\n" } });
    await submit(root, "One more line.");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.pr_number).toBe(7);
  });

  it("in team mode, resuming Alice's own PR still lists another person's open PR on the page, and not hers (the real run's step 6)", async () => {
    const { real } = clientWith();
    const pr = (number: number, yours: boolean, forLogin: string) => ({ number, url: `https://github.com/acme/knowledge/pull/${number}`, kind: "propose", author: "docsbot", opened: "2026-11-01T09:00:00Z", draft: false, yours, for: forLogin });
    const { root } = await editing({
      ui_page_prs: () => ({ id: "rb-diagrams", checked: true, truncated: false, prs: [pr(8, false, "bob"), pr(7, true, "alice")] }),
      ui_pr_page: prVersion(real),
    });
    await vi.waitFor(() => expect(root.textContent).toContain("You're changing this page as your open PR #7 has it"));
    const pending = () => root.querySelector<HTMLElement>(".dw-pending");
    await vi.waitFor(() => expect(pending()?.textContent ?? "").toContain("An open pull request already changes this page: PR #8 (a change, for @bob, opened on 2026-11-01)"));
    expect(pending()!.textContent).not.toContain("PR #7");
  });

  it("in team mode, opens Bob his own PR, never adding to Alice's, and names whom hers is for", async () => {
    const { root, view } = await editing({ ...TEAM_PRS(false, "alice"), ui_pr_page: () => expect.unreachable("ui_pr_page") }, "bob");
    await vi.waitFor(() => expect(root.textContent).toContain("(a change, for @alice, opened on 2026-11-01)"));
    expect(root.textContent).not.toContain("opened by @docsbot");
    expect(root.textContent).not.toContain("You're changing this page as your open");
    view.dispatch({ changes: { from: view.state.doc.length, insert: "Bob's line.\n" } });
    await submit(root, "r");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).not.toHaveProperty("pr_number");
  });

  it("goes by `yours` over the author: a PR the server says isn't the caller's is left alone, whoever its author", async () => {
    const { root, view } = await editing({ ...TEAM_PRS(false, null, "alice"), ui_pr_page: () => expect.unreachable("ui_pr_page") });
    await vi.waitFor(() => expect(root.textContent).toContain("opened by @alice"));
    expect(view.state.doc.toString()).not.toContain("A line from PR 7.");
    expect(root.textContent).not.toContain("You're changing this page as your open");
  });

  it("in team mode, the page's rail names whom a PR is for, rather than the server's account", async () => {
    const { client, real } = clientWith(TEAM_PRS(false, "alice"));
    client.call = ((orig) => (async (name: string, args?: Record<string, unknown>) => (name === "ui_capabilities" ? writable(real, "bob") : orig(name, args))) as typeof client.call)(client.call);
    const root = await open("/p/rb-diagrams", "Deploy diagrams", client);
    const pending = () => root.querySelector<HTMLElement>('.dw-rail [aria-label="Pending changes"]');
    await vi.waitFor(() => expect(pending()?.textContent).toContain("#7"));
    expect(pending()!.textContent).toContain("propose for @alice, 2026-11-01");
    expect(pending()!.textContent).not.toContain("docsbot");
  });

  it("leaves another person's PR alone: the page on the default branch, with their PR listed", async () => {
    const { root, view } = await editing({ ...PRS("bob"), ui_pr_page: () => expect.unreachable("ui_pr_page") });
    await vi.waitFor(() => expect(root.textContent).toContain("opened by @bob"));
    expect(view.state.doc.toString()).not.toContain("A line from PR 7.");
    expect(root.textContent).not.toContain("You're changing this page as your open");
  });
});
