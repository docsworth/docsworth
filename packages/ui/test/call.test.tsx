import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocsworthError } from "../src/client.js";
import { useCall } from "../src/components/call.js";

// useCall's reload on an ended session: only a view still on the page reloads it. A view the app
// has replaced (another tab's token, a remount) must not reload the screen that replaced it.

let root: HTMLElement;
afterEach(() => {
  render(null, root);
  root.remove();
});

function View({ run }: { run: () => Promise<string> }) {
  const call = useCall(run, "k");
  return <p>{call.loading ? "loading" : call.error ? "error" : call.data}</p>;
}

/** A call that fails when the test says, once the view has made it (its effect runs a frame later). */
function pending() {
  let fail!: (e: unknown) => void;
  let made = false;
  const promise = new Promise<string>((_, reject) => (fail = reject));
  return { run: () => ((made = true), promise), made: () => made, fail };
}

const expired = () => new DocsworthError("session_expired", "this tab's session with the server ended");

describe("useCall and an ended session", () => {
  it("reloads the page for a view still showing", async () => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
    try {
      root = document.createElement("div");
      document.body.appendChild(root);
      const call = pending();
      render(<View run={call.run} />, root);
      await vi.waitFor(() => expect(call.made()).toBe(true));
      call.fail(expired());
      await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    } finally {
      reload.mockRestore();
    }
  });

  it("never reloads for a view that has gone", async () => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
    try {
      root = document.createElement("div");
      document.body.appendChild(root);
      const call = pending();
      render(<View run={call.run} />, root);
      await vi.waitFor(() => expect(call.made()).toBe(true));
      render(<p>another screen</p>, root);
      call.fail(expired());
      await new Promise((r) => setTimeout(r, 20));
      expect(reload).not.toHaveBeenCalled();
      expect(root.textContent).toBe("another screen");
    } finally {
      reload.mockRestore();
    }
  });
});
