// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_IDENTITY } from "../../../src/core/identity.js";
import { startServer } from "../../../src/core/serve/server.js";
import { copyAcme, fixedIdentity, NOW } from "../../../test/helpers.js";
import { claimCode } from "../src/auth.js";

// The app's claimCode against a real serve, in-process. In Node rather than happy-dom, whose
// Request and Response would replace the ones the server needs; core's typecheck has no DOM,
// so this lives here rather than beside core's /connect tests.

const TOKEN = "t".repeat(43);
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

describe("claimCode against a real serve", () => {
  it("gets the token for the code in serve's link, and null once it's used", async () => {
    const acme = copyAcme();
    cleanups.push(acme.cleanup);
    const s = await startServer({
      root: acme.root,
      identity: fixedIdentity(LOCAL_IDENTITY),
      who: LOCAL_IDENTITY,
      audit: null,
      includeQueries: false,
      now: () => NOW,
      port: 0,
      token: TOKEN,
      extensions: new Set(),
      webRoot: null,
    });
    cleanups.push(() => s.close());
    const own = `http://127.0.0.1:${s.port}`;
    // In a tab, fetch resolves /connect against the page and sends the page's Origin; Node's has neither.
    const asTab: typeof fetch = (url, init) => fetch(new URL(String(url), own), { ...init, headers: { ...(init?.headers as Record<string, string>), origin: own } });
    const code = new URL(s.connectLink()).hash.slice(3);
    expect(await claimCode(code, asTab)).toBe(TOKEN);
    expect(await claimCode(code, asTab)).toBeNull();
  });
});
