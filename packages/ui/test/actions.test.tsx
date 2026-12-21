import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MoreMenu, PageActions } from "../src/components/actions.js";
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
