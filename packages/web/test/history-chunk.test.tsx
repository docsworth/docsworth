import type { DocsworthClient, TreeFolder } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app.js";
import { open, servingAcme } from "./comment-app.js";

// An old version's view is in a chunk loaded on demand, and so are a page's comments. Where one can't load
// (offline, or a server updated since the page was opened), the app says so, and the rest is as it was.

vi.mock("@docsworth/ui/diff", () => {
  throw new Error("no such chunk");
});
vi.mock("@docsworth/ui/comments", () => {
  throw new Error("no such chunk");
});

const container = document.createElement("div");
afterEach(() => {
  render(null, container);
  container.remove();
});

it("says the history couldn't load, and doesn't leave the page tree waiting for it", async () => {
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(`http://127.0.0.1:4747/p/guide/version/${"a".repeat(40)}`);
  const answers: Record<string, unknown> = {
    ui_capabilities: { mode: "local", login: "sam", teams: [], writes: true, knowledge_root: "knowledge", pages: 1, tools: [] },
    ui_tree: { path: ".", index: null, pages: [], dirs: ["runbooks"], others: 0 } satisfies TreeFolder,
  };
  const client = {
    call: (tool: string) => (tool in answers ? Promise.resolve(answers[tool]) : new Promise(() => {})),
  } as unknown as DocsworthClient;
  document.body.append(container);
  render(<App client={client} />, container);
  await vi.waitFor(() => expect(container.textContent).toContain("The page's history couldn't load."), { timeout: 8000 });
  await vi.waitFor(() => expect(container.querySelector(".dw-tree")?.textContent).toContain("runbooks"), { timeout: 8000 });
});

describe("a page's comments", () => {
  servingAcme();

  it("say they couldn't load, and no report of a problem is offered: their box is where one's written", async () => {
    const page = await open(undefined, undefined, "The comments couldn't load.");
    const more = page.querySelector(".dw-more-panel")!;
    await vi.waitFor(() => expect(more.querySelector<HTMLButtonElement>(".dw-verify")?.disabled).toBe(false), { timeout: 8000 }); // it knows what the person may do
    expect(more.textContent).toContain("Copy link");
    expect(more.textContent).not.toContain("Report a problem");
  });
});
