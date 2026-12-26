import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type DocsworthClient, DocsworthError } from "../src/client.js";
import { useCall, useKept } from "../src/components/call.js";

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

describe("useKept", () => {
  /** A client whose calls the test settles, in any order. */
  function settled() {
    const calls: { args: Record<string, unknown>; done: (v: string) => void; fail: (e: unknown) => void }[] = [];
    const client = { call: (_tool: string, args: Record<string, unknown>) => new Promise((done, fail) => calls.push({ args, done, fail })) } as unknown as DocsworthClient;
    return { client, calls };
  }
  function List({ client, ready }: { client: DocsworthClient; ready?: boolean }) {
    const list = useKept<string>(client, "ui_list", { limit: 1 }, ready);
    return (
      <p onClick={() => list.ask({ ...list.args, all: true })}>
        {list.data ?? "none"} {list.error ? "failed" : ""} {list.busy ? "busy" : "idle"}
      </p>
    );
  }
  const show = (client: DocsworthClient, ready?: boolean) => render(<List client={client} ready={ready} />, root);
  const says = (text: string) => vi.waitFor(() => expect(root.textContent!.replace(/\s+/g, " ")).toBe(text));
  const start = () => {
    root = document.createElement("div");
    document.body.appendChild(root);
    return settled();
  };

  it("waits until it's ready, asks once, and not again when that changes", async () => {
    const { client, calls } = start();
    show(client, false);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(0);
    show(client, true);
    calls[0]!.done("one");
    await says("one idle");
    show(client, false);
    show(client, true);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.map((c) => c.args)).toEqual([{ limit: 1 }]);
  });

  it("keeps the last answer up while the next comes, and after one that failed", async () => {
    const { client, calls } = start();
    show(client);
    calls[0]!.done("one");
    await says("one idle");
    root.querySelector("p")!.click();
    await says("one busy");
    calls[1]!.fail(new Error("no"));
    await says("one failed idle");
    root.querySelector("p")!.click();
    await says("one busy");
    calls[2]!.done("all of it");
    await says("all of it idle");
    expect(calls.map((c) => c.args)).toEqual([{ limit: 1 }, { limit: 1, all: true }, { limit: 1, all: true }]);
  });

  it("drops an answer that a later question overtook", async () => {
    const { client, calls } = start();
    show(client);
    root.querySelector("p")!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.done("all of it");
    await says("all of it idle");
    calls[0]!.done("one");
    await new Promise((r) => setTimeout(r, 20));
    await says("all of it idle");
  });

  it("reloads the page on an ended session, but not for a view that has gone", async () => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
    try {
      const { client, calls } = start();
      show(client);
      calls[0]!.fail(expired());
      await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
      root.querySelector("p")!.click();
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      render(<p>another screen</p>, root);
      calls[1]!.fail(expired());
      await new Promise((r) => setTimeout(r, 20));
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      reload.mockRestore();
    }
  });
});
