import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SERVER, loadSettings, PAIRED, PAIRING_PREFIX, parsePairing, saveSettings, serverOrigin } from "../src/settings.js";
import { memoryTokenStore } from "../src/token-store.js";
import { FakeArea } from "./fake-chrome.js";

// The token lives in the extension's own IndexedDB (token-store.ts), which content scripts
// can't read; storage.local, which they can, gets the server's address alone.

const TOKEN = `test_${"t".repeat(34)}-tok`; // 43 characters, the shape of a real one
const EXT = process.env.DOCSWORTH_EXTENSION_ROOT!;

describe("the server's address", () => {
  it("is http on 127.0.0.1, as an origin; exactly localhost becomes 127.0.0.1", () => {
    expect(serverOrigin("http://127.0.0.1:4747/")).toBe("http://127.0.0.1:4747");
    expect(serverOrigin(" http://localhost:9000/x#y ")).toBe("http://127.0.0.1:9000");
    expect(serverOrigin("http://127.1:4747")).toBe("http://127.0.0.1:4747");
    expect(serverOrigin("http://0x7f000001:4747")).toBe("http://127.0.0.1:4747");
  });

  it("refuses any other name, so the address the server proves it answers at is the one used", () => {
    for (const bad of [
      "http://[::1]:4747",
      "http://localhost.:4747",
      "http://a.localhost:4747",
      "http://192.168.1.10:4747",
      "https://127.0.0.1:4747",
      "http://127.0.0.2:4747",
      "http://localhost.evil.example:4747",
      "http://user:pw@127.0.0.1:4747",
      "http://example.com",
      "javascript:alert(1)",
      "127.0.0.1:4747",
    ])
      expect(serverOrigin(bad), bad).toBeNull();
  });

  it("comes with the token when the printed link is pasted", () => {
    expect(parsePairing(`http://127.0.0.1:4747/#t=${TOKEN}`)).toEqual({ server: "http://127.0.0.1:4747", token: TOKEN });
    expect(parsePairing(`http://localhost:4747/#t=${TOKEN}`)).toEqual({ server: "http://127.0.0.1:4747", token: TOKEN });
    expect(parsePairing(` ${TOKEN} `)).toEqual({ token: TOKEN });
    for (const bad of ["", "hello", `https://evil.example/#t=${TOKEN}`, `http://127.0.0.1:4747/?t=${TOKEN}`, TOKEN.slice(1)]) expect(parsePairing(bad), bad).toBeNull();
  });
});

describe("saving the settings", () => {
  it("puts the token in the token store and only the address in storage.local", async () => {
    const local = new FakeArea();
    const session = new FakeArea();
    const tokens = memoryTokenStore();
    await saveSettings({ local, session }, tokens, "http://localhost:4800", TOKEN);
    expect(Object.fromEntries(local.data)).toEqual({ server: "http://127.0.0.1:4800" });
    expect(tokens.value).toBe(TOKEN);
    expect(JSON.stringify(local.writes)).not.toContain(TOKEN);
    expect(JSON.stringify(session.writes)).not.toContain(TOKEN);
    expect(typeof session.data.get(PAIRED)).toBe("number"); // a time, so open panels start over
    expect(await loadSettings({ local }, tokens)).toEqual({ server: "http://127.0.0.1:4800", token: TOKEN });
  });

  it("starts every panel over on a new token; Disconnect forgets the token, the captures and any pairing", async () => {
    const local = new FakeArea();
    const session = new FakeArea();
    const tokens = memoryTokenStore(TOKEN);
    const seed = () => {
      session.data.set("session:3", "mcp-session-id");
      session.data.set("pending:a", { title: "an email thread" });
      session.data.set(`${PAIRING_PREFIX}${"A".repeat(22)}`, { server: DEFAULT_SERVER, request: "A".repeat(22), code: "K7Q4", expires: 1 });
    };
    seed();
    await saveSettings({ local, session }, tokens, DEFAULT_SERVER, TOKEN);
    expect([...session.data.keys()].sort()).toEqual(["paired", `${PAIRING_PREFIX}${"A".repeat(22)}`, "pending:a"]);
    seed();
    await saveSettings({ local, session }, tokens, DEFAULT_SERVER, null);
    expect([...session.data.keys()]).toEqual(["paired"]); // changed, so open pages start over
    expect(tokens.value).toBeNull();
  });

  it("commits the token before it writes the address, which a page reloads on", async () => {
    for (const token of [TOKEN, null]) {
      const order: string[] = [];
      const local = new FakeArea();
      const session = new FakeArea();
      const store = memoryTokenStore(TOKEN);
      const tokens = { get: store.get, set: async (t: string) => (await store.set(t), void order.push("token")), clear: async () => (await store.clear(), void order.push("token")) };
      const set = local.set.bind(local);
      local.set = async (items) => (await set(items), void order.push("address"));
      const sset = session.set.bind(session);
      session.set = async (items) => (await sset(items), void order.push(Object.keys(items).join()));
      await saveSettings({ local, session }, tokens, DEFAULT_SERVER, token);
      expect([String(token), order]).toEqual([String(token), ["token", "paired", "address"]]);
    }
  });

  it("changes the marker on Disconnect even when there was none, so open panels hear of it", async () => {
    const session = new FakeArea();
    await saveSettings({ local: new FakeArea(), session }, memoryTokenStore(TOKEN), DEFAULT_SERVER, null);
    expect(session.writes.some((w) => w.op === "set" && "paired" in (w.items as Record<string, unknown>))).toBe(true);
  });

  it("refuses a server it may not call and a value that isn't a token", async () => {
    const areas = { local: new FakeArea(), session: new FakeArea() };
    const tokens = memoryTokenStore();
    await expect(saveSettings(areas, tokens, "https://evil.example", TOKEN)).rejects.toThrow("the server must be http://127.0.0.1:<port>");
    await expect(saveSettings(areas, tokens, DEFAULT_SERVER, "not-a-token")).rejects.toThrow("that isn't a docsworth serve token");
    expect(areas.local.writes).toEqual([]);
    expect(tokens.value).toBeNull();
  });

  it("falls back to the default server and no token when what's stored is wrong", async () => {
    const local = new FakeArea();
    local.data.set("server", "https://evil.example");
    expect(await loadSettings({ local }, memoryTokenStore("short"))).toEqual({ server: DEFAULT_SERVER, token: null });
  });
});

describe("where the token may be", () => {
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  const sources = () => walk(join(EXT, "src")).map((f) => ({ file: relative(EXT, f), text: readFileSync(f, "utf8") }));

  it("settings.ts is the only code that touches storage.local, and it writes only the address there", () => {
    const users = sources().filter((s) => s.text.includes("storage.local") || /\blocal\.set\(/.test(s.text));
    expect(users.map((s) => s.file)).toEqual(["src/settings.ts"]);
    expect(readFileSync(join(EXT, "src/settings.ts"), "utf8").match(/local\.set\([^)]*\)/g)).toEqual(["local.set({ [SERVER]: origin })"]);
  });

  it("nothing widens storage.session to content scripts: the one setAccessLevel keeps it to trusted contexts", () => {
    const calls = sources().flatMap((s) => (s.text.match(/setAccessLevel\([^)]*\)/g) ?? []).map((c) => `${s.file}: ${c}`));
    expect(calls).toEqual(['src/background.ts: setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })']);
  });
});
