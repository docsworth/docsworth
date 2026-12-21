import { DocsworthClient, DocsworthError } from "@docsworth/ui";
import { render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ConnectView, Connector } from "../src/connect.js";
import { Options, type OptionsEnv } from "../src/options/app.js";
import { Panel, type PanelEnv } from "../src/panel/app.js";
import { DEFAULT_SERVER } from "../src/settings.js";
import { type Joined, TEAM } from "../src/team.js";
import { memoryTokenStore } from "../src/token-store.js";
import { FakeArea } from "./fake-chrome.js";

// The options page and the side panel on a team's server (R30): who the extension is connected as,
// no pairing, an invite pasted to join (straight from the submit, for Chrome's permission prompt),
// and Disconnect that revokes the token on the server before it goes back to this computer's
// Docsworth. The calls themselves are team.test.ts's, against a real team server.

const SERVER = "https://docs.example.com";
const LINK = `${SERVER}/#i=AbCdEfGhIjKlMnOp01-_xy`;

let container: HTMLElement;
afterEach(() => {
  render(null, container);
  container.remove();
});

const buttons = (root: HTMLElement) => [...root.querySelectorAll("button")].map((b) => b.textContent);
const button = (root: HTMLElement, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text)!;
const input = (root: HTMLElement, label: string) => [...root.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))?.querySelector("input") ?? null;

/** A connector that never asks serve. */
const idleConnector = (onView: (v: ConnectView) => void) =>
  new Connector({ server: "http://127.0.0.1:1", fetch: () => Promise.reject(new TypeError("no")), session: new FakeArea(), tokens: memoryTokenStore(), watch: () => () => {} }, onView);

function options(over: Partial<OptionsEnv> = {}) {
  container = document.createElement("div");
  document.body.appendChild(container);
  const env: OptionsEnv = { extensionId: "abcdefghijklmnopabcdefghijklmnop", server: SERVER, check: async () => "none", saving: async () => vi.fn().mockResolvedValue(true), connector: idleConnector, ...over };
  render(<Options env={env} />, container);
  return { root: container, env };
}

describe("the options page on a team's server", () => {
  const team = (over: Partial<NonNullable<OptionsEnv["team"]>> = {}): OptionsEnv["team"] => ({ check: async () => ({ state: "ok", login: "alice" }), disconnect: async () => true, ...over });

  it("says who it's connected as, and offers no pairing", async () => {
    const { root } = options({ team: team(), join: vi.fn() });
    await vi.waitFor(() => expect(root.textContent).toContain("Connected to docs.example.com as @alice."));
    expect(root.textContent).toContain("The extension talks to your team's Docsworth at docs.example.com.");
    expect(buttons(root)).not.toContain("Connect");
    expect(buttons(root)).toContain("Disconnect");
  });

  it("says a token the server refuses was revoked, opens the invite field, and doesn't try it again", async () => {
    let checks = 0;
    const { root } = options({ team: team({ check: async () => (checks++, { state: "unrecognised" }) }), join: vi.fn(), retryMs: 5 });
    await vi.waitFor(() => expect(root.textContent).toContain(TEAM.refused("docs.example.com")));
    expect(input(root, "Invite link")).not.toBeNull();
    await new Promise((r) => setTimeout(r, 60));
    expect(checks).toBe(1);
  });

  it("tries one that didn't answer again, on its schedule", async () => {
    const answers = [{ state: "unreachable" as const }, { state: "ok" as const, login: "alice" }];
    let checks = 0;
    const { root } = options({ team: team({ check: async () => answers[Math.min(checks++, 1)]! }), retryMs: 5 });
    await vi.waitFor(() => expect(root.textContent).toContain("Connected to docs.example.com as @alice."));
  });

  it("Disconnect goes through the server first, and the page then has nothing kept", async () => {
    const asked: boolean[] = [];
    const { root } = options({ team: team({ disconnect: async (anyway) => (asked.push(anyway), true) }) });
    await vi.waitFor(() => expect(root.textContent).toContain("Connected to docs.example.com as @alice."));
    button(root, "Disconnect").click();
    await vi.waitFor(() => expect(buttons(root)).not.toContain("Disconnect"));
    expect(asked).toEqual([false]);
  });

  it("keeps the token when the server couldn't be told, until asked to forget it anyway", async () => {
    const asked: boolean[] = [];
    const { root } = options({ team: team({ disconnect: async (anyway) => (asked.push(anyway), anyway) }) });
    await vi.waitFor(() => expect(buttons(root)).toContain("Disconnect"));
    button(root, "Disconnect").click();
    await vi.waitFor(() => expect(root.textContent).toContain("docs.example.com didn't answer, so it wasn't told to revoke this extension's token."));
    button(root, "Forget it here anyway").click();
    await vi.waitFor(() => expect(asked).toEqual([false, true]));
  });
});

describe("a team server let go of, whose token couldn't be revoked (round 2's finding)", () => {
  it("is said after the switch's reload, until dismissed", async () => {
    const dismiss = vi.fn(async () => undefined);
    const { root } = options({ team: { check: async () => ({ state: "ok", login: "alice" }), disconnect: async () => true }, unrevoked: { hosts: ["a.example.com", "b.example.com"], dismiss } });
    await vi.waitFor(() => expect(root.textContent).toContain(TEAM.unrevoked("a.example.com")));
    expect(root.textContent).toContain(TEAM.unrevoked("b.example.com")); // every one, not the last
    button(root, "Dismiss").click();
    await vi.waitFor(() => expect(root.textContent).not.toContain("didn't answer when this extension let go of it"));
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it("is said at once by a join that reports it, on a team server's page", async () => {
    const { root } = options({
      server: "https://a.example.com",
      team: { check: async () => ({ state: "ok", login: "alice" }), disconnect: async () => true },
      join: async () => ({ ok: true, origin: SERVER, login: "alice", unrevoked: "https://a.example.com" }),
    });
    await vi.waitFor(() => expect(buttons(root)).toContain("Use an invite link"));
    button(root, "Use an invite link").click();
    const field = await vi.waitFor(() => {
      const f = input(root, "Invite link");
      if (!f) throw new Error("no field yet");
      return f;
    });
    field.value = LINK;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(root.textContent).toContain(TEAM.unrevoked("a.example.com")));
  });
});

describe("joining a team's server from the options page", () => {
  it("shows no field until asked, then joins straight from the submit, and clears the field", async () => {
    let answer!: (j: Joined) => void;
    const join = vi.fn(() => new Promise<Joined>((r) => (answer = r)));
    const { root } = options({ server: "http://127.0.0.1:4747", join });
    await vi.waitFor(() => expect(buttons(root)).toContain("Use an invite link"));
    // Outside Advanced, no field until the person asks for one (local mode's rule).
    const outside = root.cloneNode(true) as HTMLElement;
    outside.querySelector("details")?.remove();
    expect(outside.querySelector("input")).toBeNull();
    button(root, "Use an invite link").click();
    await vi.waitFor(() => expect(input(root, "Invite link")).not.toBeNull());
    const field = input(root, "Invite link")!;
    expect(field.type).toBe("password");
    field.value = LINK;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(button(root, "Connect with this invite").disabled).toBe(false));
    // Called within the submit itself, nothing awaited first: Chrome's prompt needs the gesture.
    field.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(join).toHaveBeenCalledWith(LINK);
    await vi.waitFor(() => expect(input(root, "Invite link")!.value).toBe(""));
    answer({ ok: true, origin: SERVER, login: "alice" });
    await vi.waitFor(() => expect(root.textContent).toContain("Connected to docs.example.com as @alice."));
  });

  it("says why an invite didn't join", async () => {
    const { root } = options({ server: "http://127.0.0.1:4747", join: async () => ({ ok: false, message: TEAM.used }) });
    await vi.waitFor(() => expect(buttons(root)).toContain("Use an invite link"));
    button(root, "Use an invite link").click();
    const field = await vi.waitFor(() => {
      const f = input(root, "Invite link");
      if (!f) throw new Error("no field yet");
      return f;
    });
    field.value = LINK;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(root.textContent).toContain(TEAM.used));
  });
});

describe("the side panel on a team's server", () => {
  function panel(over: Partial<PanelEnv>) {
    container = document.createElement("div");
    document.body.appendChild(container);
    const env: PanelEnv = { client: null, captures: () => () => {}, done: vi.fn(), openOptions: vi.fn(), newSession: vi.fn(), capture: vi.fn(), extensionId: "x", server: SERVER, team: true, ...over };
    render(<Panel env={env} />, container);
    return { root: container, env };
  }

  it("says a refused token was revoked, and sends Connect to the options page, with no pairing", async () => {
    const client = new DocsworthClient({ url: SERVER, token: "t" });
    client.call = () => Promise.reject(new DocsworthError("unauthorized", "x"));
    const { root, env } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain(TEAM.refused("docs.example.com")));
    expect(root.textContent).not.toContain("doesn't recognise this extension");
    expect(root.querySelector("[data-pair-waiting]")).toBeNull();
    button(root, "Connect").click();
    expect(env.openOptions).toHaveBeenCalled();
  });

  it("says one that didn't answer may be off its network", async () => {
    const client = new DocsworthClient({ url: SERVER, token: "t" });
    client.call = () => Promise.reject(new DocsworthError("unreachable", "x"));
    const { root } = panel({ client });
    await vi.waitFor(() => expect(root.textContent).toContain(TEAM.unreachable("docs.example.com")));
    expect(root.textContent).not.toContain("isn't running on this computer");
  });

  it("says why there's no client, when it knows", () => {
    const { root } = panel({ notice: "GitHub gives you access to none of the repositories at docs.example.com. Ask your team's Docsworth admin." });
    expect(root.textContent).toContain("GitHub gives you access to none of the repositories at docs.example.com.");
    expect(root.textContent).not.toContain("Not connected to Docsworth yet.");
  });
});
