import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MoreMenu, PageActions, PageMenu } from "../src/components/actions.js";
import type { UiReadResponse } from "../src/types.js";
import { useState } from "preact/hooks";

// A page's actions: Edit beside the title, and More, a button that shows a panel (Verify, Retire)
// and works as a menu does from the keyboard.

let root: HTMLElement;
afterEach(() => {
  render(null, root);
  root.remove();
});
function mount(node: preact.ComponentChildren) {
  root = document.createElement("div");
  document.body.appendChild(root);
  render(node, root);
  return root;
}

const toggle = () => root.querySelector<HTMLButtonElement>(".dw-more-toggle")!;
const panel = () => root.querySelector<HTMLElement>(".dw-more-panel")!;
const key = (el: Element, k: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
const named = (text: string) => [...root.querySelectorAll<HTMLElement>("a, button")].find((el) => el.textContent === text)!;

/** Three controls, as the page's panel has at most: a button, a disabled one, and a link. */
function Three() {
  return (
    <MoreMenu label="More page actions">
      <button type="button">First</button>
      <button type="button" disabled>
        Off
      </button>
      <span class="dw-muted">Off here: why.</span>
      <hr />
      <a href="/p/x/edit?retire">Last</a>
    </MoreMenu>
  );
}

describe("PageActions", () => {
  it("shows Edit, and keeps More's panel hidden until it's opened", () => {
    mount(
      <PageActions editHref="/p/svc-payments/edit" navigate={() => {}}>
        <a href="/p/svc-payments/edit?retire">Retire this page…</a>
      </PageActions>,
    );
    const edit = root.querySelector<HTMLAnchorElement>(".dw-page-tools > a")!;
    expect([edit.textContent, edit.getAttribute("href")]).toEqual(["Edit", "/p/svc-payments/edit"]);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(toggle().getAttribute("aria-label")).toBe("More page actions");
    // The button names the panel it controls, a group with the same name.
    expect(toggle().getAttribute("aria-controls")).toBe(panel().id);
    expect(panel().id).not.toBe("");
    expect([panel().getAttribute("role"), panel().getAttribute("aria-label")]).toEqual(["group", "More page actions"]);
    expect(panel().hidden).toBe(true);
  });
});

describe("MoreMenu", () => {
  it("opens on a click with focus on its first enabled control, and closes on another", async () => {
    mount(<Three />);
    toggle().click();
    await vi.waitFor(() => expect(toggle().getAttribute("aria-expanded")).toBe("true"));
    expect(panel().hidden).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(named("First")));
    toggle().click();
    await vi.waitFor(() => expect(toggle().getAttribute("aria-expanded")).toBe("false"));
    expect(panel().hidden).toBe(true);
  });

  it("moves between its controls with the arrows, Home and End, past a disabled one, and wraps", async () => {
    mount(<Three />);
    toggle().click();
    await vi.waitFor(() => expect(document.activeElement).toBe(named("First")));
    key(named("First"), "ArrowDown");
    expect(document.activeElement).toBe(named("Last"));
    key(named("Last"), "ArrowDown");
    expect(document.activeElement).toBe(named("First"));
    key(named("First"), "ArrowUp");
    expect(document.activeElement).toBe(named("Last"));
    key(named("Last"), "Home");
    expect(document.activeElement).toBe(named("First"));
    key(named("First"), "End");
    expect(document.activeElement).toBe(named("Last"));
  });

  it("opens from the keyboard with ArrowDown on More, and Escape closes it and gives More the focus", async () => {
    mount(<Three />);
    toggle().focus();
    key(toggle(), "ArrowDown");
    await vi.waitFor(() => expect(document.activeElement).toBe(named("First")));
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    key(named("First"), "Escape");
    await vi.waitFor(() => expect(panel().hidden).toBe(true));
    expect(document.activeElement).toBe(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on a press outside it, not on one inside", async () => {
    mount(<Three />);
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    try {
      toggle().click();
      await vi.waitFor(() => expect(panel().hidden).toBe(false));
      panel().querySelector("span")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      expect(panel().hidden).toBe(false);
      outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      await vi.waitFor(() => expect(panel().hidden).toBe(true));
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
    } finally {
      outside.remove();
    }
  });

  it("closes when focus leaves it (Tab out), not when focus goes nowhere", async () => {
    mount(<Three />);
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    try {
      toggle().click();
      await vi.waitFor(() => expect(document.activeElement).toBe(named("First")));
      // A control that went away or was disabled while it had focus: focus goes to no element.
      named("First").dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
      await new Promise((r) => setTimeout(r, 20));
      expect(panel().hidden).toBe(false);
      // Shift+Tab back to More stays inside.
      toggle().focus();
      await new Promise((r) => setTimeout(r, 20));
      expect(panel().hidden).toBe(false);
      outside.focus();
      await vi.waitFor(() => expect(panel().hidden).toBe(true));
    } finally {
      outside.remove();
    }
  });

  it("puts focus on the panel when none of its controls can take it", async () => {
    mount(
      <MoreMenu label="More page actions">
        <button type="button" disabled>
          Verify (still true)
        </button>
        <span class="dw-muted">Verifying is off here: no GitHub token.</span>
      </MoreMenu>,
    );
    toggle().click();
    await vi.waitFor(() => expect(document.activeElement).toBe(panel()));
    key(panel(), "Escape");
    await vi.waitFor(() => expect(panel().hidden).toBe(true));
    expect(document.activeElement).toBe(toggle());
  });

  it("keeps what a control inside was showing when closed and opened again (a confirm, say)", async () => {
    // Verify's shape: a button that asks before it acts, its own buttons inside the question.
    function Asks() {
      const [asking, setAsking] = useState(false);
      const [done, setDone] = useState(false);
      if (done) return <p>Done.</p>;
      return (
        <>
          <button type="button" disabled={asking} onClick={() => setAsking(true)}>
            Ask
          </button>
          {asking && (
            <div class="dw-note">
              Sure? <button type="button" onClick={() => setDone(true)}>Yes</button> <button type="button" onClick={() => setAsking(false)}>No</button>
            </div>
          )}
        </>
      );
    }
    mount(
      <MoreMenu label="More page actions">
        <Asks />
      </MoreMenu>,
    );
    toggle().click();
    await vi.waitFor(() => expect(document.activeElement).toBe(named("Ask")));
    named("Ask").click();
    await vi.waitFor(() => expect(panel().textContent).toContain("Sure?"));
    // A press on the question's own buttons is inside: it stays open.
    named("No").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(panel().hidden).toBe(false);
    key(named("Yes"), "Escape");
    await vi.waitFor(() => expect(panel().hidden).toBe(true));
    toggle().click();
    await vi.waitFor(() => expect(panel().hidden).toBe(false));
    // Still asking: Ask is held while it asks, so focus goes to the question's first button.
    expect(panel().textContent).toContain("Sure?");
    await vi.waitFor(() => expect(document.activeElement).toBe(named("Yes")));
    named("Yes").click();
    await vi.waitFor(() => expect(panel().textContent).toBe("Done."));
    expect(panel().hidden).toBe(false);
    // The button that had focus went with the question: focus fell to the body, and Escape
    // still closes it.
    expect(document.activeElement).toBe(document.body);
    key(document.body, "Escape");
    await vi.waitFor(() => expect(panel().hidden).toBe(true));
    expect(document.activeElement).toBe(toggle());
  });

  it("leaves Escape to whatever has focus outside it", async () => {
    mount(<Three />);
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    try {
      toggle().click();
      await vi.waitFor(() => expect(document.activeElement).toBe(named("First")));
      // Focus to nowhere (it stays open), then to a field outside without passing through it.
      named("First").blur();
      outside.focus();
      await new Promise((r) => setTimeout(r, 20));
      expect([panel().hidden, document.activeElement]).toEqual([false, outside]);
      const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      outside.dispatchEvent(escape);
      await new Promise((r) => setTimeout(r, 20));
      expect([escape.defaultPrevented, panel().hidden, document.activeElement]).toEqual([false, false, outside]);
    } finally {
      outside.remove();
    }
  });
});

describe("PageMenu", () => {
  const PAGE = { id: "rb-deploy-prod", title: "Deploy to production", type: "runbook", acl: "internal", content: "# Deploy to production\n\nSee [restricted page].\n" } as UiReadResponse;
  const MD = "# Deploy to production\n\nSee [restricted page].\n";
  const at = (url: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(url);
  const clipboard = (writeText: ((text: string) => Promise<void>) | null) =>
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: writeText ? { writeText } : undefined });
  const menu = (over: Partial<UiReadResponse> = {}) => mount(<PageMenu page={{ ...PAGE, ...over }} navigate={() => {}} />);
  const said = () => root.querySelector("[role=status]")?.textContent;
  afterEach(() => {
    vi.restoreAllMocks();
    clipboard(null);
  });

  it("copies the page's address, without what the tab was opened with, and says who it opens for", async () => {
    const copied = vi.fn(async () => {});
    clipboard(copied);
    at("http://127.0.0.1:4747/p/rb-deploy-prod?version=1#t=secret");
    menu();
    named("Copy link").click();
    await vi.waitFor(() => expect(said()).toBe("Link copied. It opens only on this computer."));
    expect(copied.mock.calls).toEqual([["http://127.0.0.1:4747/p/rb-deploy-prod"]]);
    render(null, root);
    at("https://docs.acme.test/p/rb-deploy-prod#i=invite");
    menu({ acl: "security" });
    named("Copy link").click();
    await vi.waitFor(() => expect(said()).toBe("Link copied. Docsworth shows this page only to the security team."));
    expect(copied.mock.calls.at(-1)).toEqual(["https://docs.acme.test/p/rb-deploy-prod"]);
  });

  it("shows the link to copy by hand where the browser refuses, or has no clipboard", async () => {
    at("http://127.0.0.1:4747/p/rb-deploy-prod");
    for (const c of [null, () => Promise.reject(new Error("denied"))]) {
      clipboard(c);
      menu();
      named("Copy link").click();
      await vi.waitFor(() => expect(root.querySelector<HTMLInputElement>("[role=status] input")?.value).toBe("http://127.0.0.1:4747/p/rb-deploy-prod"));
      named("Copy as Markdown").click();
      await vi.waitFor(() => expect(said()).toBe("The browser didn't let the page be copied. Download it instead."));
      render(null, root);
    }
  });

  it("copies and saves the Markdown it was given, placeholders and all, and says who the page is for", async () => {
    const copied = vi.fn(async () => {});
    clipboard(copied);
    menu({ acl: "security" });
    named("Copy as Markdown").click();
    await vi.waitFor(() => expect(said()).toBe("Copied as Markdown. Docsworth shows this page only to the security team."));
    expect(copied.mock.calls).toEqual([[MD]]);
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((b) => (blobs.push(b as Blob), "blob:x"));
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    named("Download as Markdown").click();
    await vi.waitFor(() => expect(said()).toBe("Saved as rb-deploy-prod.md. Docsworth shows this page only to the security team."));
    expect(saved).toEqual(["rb-deploy-prod.md"]);
    expect(await blobs[0]!.text()).toBe(MD);
  });

  it("prints under the page's id, never its title, and gives the document its name back", () => {
    const names: string[] = [];
    Object.assign(window, { print: () => names.push(document.title) });
    document.title = "Docsworth";
    menu();
    named("Print or save as PDF").click();
    expect(names).toEqual(["rb-deploy-prod"]);
    dispatchEvent(new Event("afterprint"));
    expect(document.title).toBe("Docsworth");
  });

  it("goes to a move, and to a copy of a page Capture can write", () => {
    menu();
    expect(named("Move…").getAttribute("href")).toBe("/p/rb-deploy-prod/edit?move");
    expect(named("Make a copy…").getAttribute("href")).toBe("/capture?from=rb-deploy-prod");
    render(null, root);
    menu({ type: "adr" });
    expect(named("Move…")).toBeDefined();
    expect(named("Make a copy…")).toBeUndefined();
  });
});
