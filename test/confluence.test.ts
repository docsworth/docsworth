import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Confluence, confluenceCredentials, each, NoAnswer } from "../src/core/confluence.js";
import { ImportError } from "../src/core/import-pages.js";
import { AUTHORIZATION, CREDENTIALS, fakeConfluence, MEDIA, SITE } from "./fake-confluence-cloud.js";

// The Confluence client: what it sends, to whom, and what it makes of answers it can't use.

const Any = z.object({}).loose();
const ENV = { CONFLUENCE_BASE_URL: SITE, CONFLUENCE_EMAIL: CREDENTIALS.email, CONFLUENCE_API_TOKEN: CREDENTIALS.token };
const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), init);
/** A client whose requests `answer` answers, its waits written down and not waited. */
const client = (answer: (url: URL, n: number) => Response | Promise<Response>, credentials = CREDENTIALS) => {
  const sent: { url: string; init: RequestInit }[] = [];
  const waits: number[] = [];
  const c = new Confluence(credentials, {
    fetch: async (url, init = {}) => {
      sent.push({ url, init });
      return answer(new URL(url), sent.length);
    },
    sleep: async (ms) => void waits.push(ms),
  });
  const auth = () => sent.map((s) => [new URL(s.url).host, new Headers(s.init.headers).get("authorization")]);
  return { c, sent, waits, auth };
};
/** What a refused call says, every part of it, with no credential in it. */
const refusal = async (call: Promise<unknown>) => {
  const err = await call.then(() => undefined, (e: unknown) => e as Error);
  expect(err).toBeInstanceOf(Error);
  const all = `${err!.message} ${err!.stack} ${JSON.stringify(err)} ${String((err as { cause?: unknown }).cause ?? "")}`;
  for (const secret of [CREDENTIALS.token, CREDENTIALS.email, AUTHORIZATION.slice(6)]) expect(all).not.toContain(secret);
  return err!;
};

describe("Confluence's credentials", () => {
  it("come from the environment, each missing one named", () => {
    expect(confluenceCredentials({ ...ENV, CONFLUENCE_BASE_URL: ` ${SITE} ` })).toEqual(CREDENTIALS);
    expect(() => confluenceCredentials({ CONFLUENCE_EMAIL: "a", CONFLUENCE_API_TOKEN: " " })).toThrow("set CONFLUENCE_BASE_URL, CONFLUENCE_API_TOKEN to read from Confluence");
  });

  it.each([
    ["http://acme.atlassian.net", "CONFLUENCE_BASE_URL (http://acme.atlassian.net) must use https://"],
    ["https://ada:pw@site.example.com", "CONFLUENCE_BASE_URL (https://site.example.com) must not carry a user name or password"],
    ["acme", "CONFLUENCE_BASE_URL ((not a URL)) is not a valid URL"],
  ])("go to no address that isn't safe: %s", (url, message) => {
    expect(() => confluenceCredentials({ ...ENV, CONFLUENCE_BASE_URL: url })).toThrow(ImportError);
    expect(() => confluenceCredentials({ ...ENV, CONFLUENCE_BASE_URL: url })).toThrow(message);
  });

  it.each([
    [SITE, `${SITE}/wiki/x`],
    [`${SITE}/`, `${SITE}/wiki/x`],
    [`${SITE}/wiki`, `${SITE}/wiki/x`],
    [`${SITE}/wiki/`, `${SITE}/wiki/x`],
    ["https://api.atlassian.com/ex/confluence/1234", "https://api.atlassian.com/ex/confluence/1234/wiki/x"],
  ])("go with a GET and no redirect followed, to %s", async (baseUrl, url) => {
    const { c, sent } = client(() => json({}), { ...CREDENTIALS, baseUrl });
    await c.get("/wiki/x", Any);
    expect(sent.map((s) => [s.url, s.init.method, s.init.redirect, new Headers(s.init.headers).get("authorization")])).toEqual([[url, "GET", "manual", AUTHORIZATION]]);
  });

  it("never follow a paging link to another host: its cursor is asked of the site", async () => {
    const { c, auth, sent } = client((_, n) => json(n === 1 ? { results: [1], _links: { next: "https://evil.example/wiki/api?cursor=two%2B&x=1" } } : { results: [2], _links: {} }));
    expect(await c.list("/wiki/api/v2/things?limit=1", z.number())).toEqual([1, 2]);
    expect(auth()).toEqual([["acme.atlassian.net", AUTHORIZATION], ["acme.atlassian.net", AUTHORIZATION]]);
    expect(sent[1]!.url).toBe(`${SITE}/wiki/api/v2/things?limit=1&cursor=two%2B`);
  });

  it("never follow a redirect: an API answer that is one is refused", async () => {
    const { c, auth } = client(() => new Response(null, { status: 302, headers: { location: "https://evil.example/wiki/x?secret=1" } }));
    const err = await refusal(c.get("/wiki/x?q=1", Any));
    expect(err.message).toBe("Confluence sent the request on to https://evil.example, and import sends your credentials only to https://acme.atlassian.net (/wiki/x)");
    expect(auth()).toEqual([["acme.atlassian.net", AUTHORIZATION]]);
  });

  it("don't go along with a download to where the file is kept", async () => {
    const { fetch, sent } = fakeConfluence({ nodes: [{ id: "1", title: "A", files: [{ id: "att5", title: "a.png", bytes: Buffer.from("bytes") }] }] });
    const c = new Confluence(CREDENTIALS, { fetch });
    expect((await c.download("1", "att5", 100))?.toString()).toBe("bytes");
    expect(sent.map((s) => [s.host, s.authorization, s.redirect])).toEqual([["acme.atlassian.net", AUTHORIZATION, "manual"], ["api.media.atlassian.com", null, "manual"]]);
  });

  it("don't go to another host a download is sent on to twice, nor on to http", async () => {
    const hop = (to: string) => new Response(null, { status: 302, headers: { location: to } });
    const twice = client((url) => (url.host === "acme.atlassian.net" ? hop(`${MEDIA}/a`) : url.pathname === "/a" ? hop("https://cdn.example/b") : new Response("x")));
    expect((await twice.c.download("1", "att5", 100))?.toString()).toBe("x");
    expect(twice.auth().map(([, a]) => a)).toEqual([AUTHORIZATION, null, null]);
    for (const to of ["http://media.example/a", "http://127.0.0.1:8080/a", "file:///etc/passwd", "http://["]) {
      const http = client(() => hop(to));
      expect((await refusal(http.c.download("1", "att5", 100))).message).toContain("sent the download to an address that isn't https");
      expect(http.sent).toHaveLength(1);
    }
    const round = client(() => hop("/wiki/again"));
    expect((await refusal(round.c.download("1", "att5", 100))).message).toContain("sent the download on too many times");
    expect(round.sent).toHaveLength(6);
  });
});

describe("Confluence's answers", () => {
  it("a 401 stops the import, and says what to check", async () => {
    const { c, sent } = client(() => new Response("<html>401</html>", { status: 401 }));
    const err = await refusal(c.get("/wiki/x", Any));
    expect(err).toBeInstanceOf(ImportError);
    expect(err.message).toContain("Confluence refused the credentials (401): check CONFLUENCE_EMAIL and CONFLUENCE_API_TOKEN");
    expect(sent).toHaveLength(1);
  });

  it("a 429 waits as long as it's asked to, in seconds or by a date", async () => {
    const answers = [new Response("", { status: 429, headers: { "retry-after": "7" } }), new Response("", { status: 429, headers: { "retry-after": new Date(Date.now() + 20_000).toUTCString() } }), json({})];
    const { c, waits } = client((_, n) => answers[n - 1]!);
    await c.get("/wiki/x", Any);
    expect(waits[0]).toBeGreaterThanOrEqual(7000);
    expect(waits[0]).toBeLessThan(8000);
    expect(waits[1]).toBeGreaterThan(17_000);
    expect(waits[1]).toBeLessThan(22_000);
  });

  it("a 429 is waited for even where a 5xx isn't asked about twice", async () => {
    const limited = client((_, n) => (n === 1 ? new Response("", { status: 429, headers: { "retry-after": "1" } }) : json({ ok: 1 })));
    expect(await limited.c.get("/wiki/x", Any, { attempts: 1 })).toEqual({ ok: 1 });
    const down = client(() => new Response("", { status: 500 }));
    expect((await refusal(down.c.get("/wiki/x", Any, { attempts: 1 }))).message).toBe("Confluence answered 500 (/wiki/x)");
    expect(down.sent).toHaveLength(1);
  });

  it("a 429 that asks for longer than two minutes stops the import", async () => {
    const { c, sent } = client(() => new Response("", { status: 429, headers: { "retry-after": "3600" } }));
    const err = await refusal(c.get("/wiki/x", Any));
    expect(err).toBeInstanceOf(ImportError);
    expect(err.message).toBe("Confluence asks for 3600 s before the next request, its rate limit: run import again then");
    expect(sent).toHaveLength(1);
  });

  it("a 5xx and no answer are tried again, five times in all", async () => {
    const { c, waits } = client((_, n) => {
      if (n === 1) return new Response("", { status: 503 });
      if (n === 2) throw Object.assign(new TypeError(`fetch failed ${AUTHORIZATION}`), { cause: { code: "ECONNRESET" } });
      return json({ ok: 1 });
    });
    expect(await c.get("/wiki/x", Any)).toEqual({ ok: 1 });
    expect(waits).toHaveLength(2);
    const down = client(() => {
      throw Object.assign(new TypeError(`fetch failed ${AUTHORIZATION}`), { cause: { code: "ECONNREFUSED" } });
    });
    const err = await refusal(down.c.get("/wiki/x?email=1", Any));
    expect(err).toBeInstanceOf(NoAnswer);
    expect(err.message).toBe("Confluence gave no answer (ECONNREFUSED) (/wiki/x)");
    expect(down.sent).toHaveLength(5);
  });

  it("an answer that stops halfway is none, however well it began", async () => {
    const half = () => new Response(new ReadableStream({ start: (s) => s.enqueue(new TextEncoder().encode('{"results":[')), pull: (s) => s.error(Object.assign(new Error("x"), { cause: { code: "UND_ERR_SOCKET" } })) }));
    const { c, sent } = client(half);
    const err = await refusal(c.get("/wiki/x", Any));
    expect([(err as NoAnswer).status, sent.length, err.message]).toEqual([0, 5, "Confluence gave no answer (UND_ERR_SOCKET) (/wiki/x)"]);
  });

  it.each<[string, () => Response, string]>([
    ["a 404", () => new Response("", { status: 404 }), "Confluence answered 404 (/wiki/x)"],
    ["a page that isn't JSON", () => new Response("<html>"), "Confluence answered with something that isn't JSON (/wiki/x)"],
    ["a shape it doesn't know", () => json({ results: 5 }), "Confluence answered in a shape import doesn't know: results: Invalid input: expected array, received number (/wiki/x)"],
    ["more than it may hold", () => new Response(new ReadableStream({ pull: (s) => s.enqueue(new Uint8Array(1024 * 1024)) })), "Confluence answered with more than 20 MiB (/wiki/x)"],
  ])("%s is no answer, and says what was asked", async (_, answer, message) => {
    const err = await refusal(client(answer).c.list("/wiki/x?secret=q", Any));
    expect(err).toBeInstanceOf(NoAnswer);
    expect(err.message).toBe(message);
  });

  it.each([
    ["no cursor", "/wiki/api/v2/things?limit=1", 1],
    ["the same cursor again", "/wiki/api/v2/things?cursor=same", 2],
    ["no address", "http://[", 1],
  ])("a list whose next page has %s is refused, not cut short", async (_, next, asked) => {
    const { c, sent } = client(() => json({ results: [1], _links: { next } }));
    const err = await refusal(c.list("/wiki/x", z.number()));
    expect(err.message).toBe("Confluence answered with a list that doesn't end (/wiki/x)");
    expect(sent).toHaveLength(asked);
  });

  it("a download over the limit is given up, and read no further", async () => {
    let read = 0;
    const endless = () => new Response(new ReadableStream({ pull: (s) => void (read++, s.enqueue(new Uint8Array(1000))) }, { highWaterMark: 0 }));
    expect(await client(endless).c.download("1", "att5", 5000)).toBeNull();
    expect(read).toBeLessThan(10);
  });
});

describe("each", () => {
  it("runs at most so many at once, in order, and throws the first failure once the rest have stopped", async () => {
    let now = 0;
    let most = 0;
    const slow = async (n: number) => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 1));
      now--;
      if (n === 7) throw new Error("seven");
      return n * 2;
    };
    expect(await each([1, 2, 3, 4, 5], 2, slow)).toEqual([2, 4, 6, 8, 10]);
    expect(most).toBe(2);
    await expect(each(Array.from({ length: 50 }, (_, i) => i), 3, slow)).rejects.toThrow("seven");
    expect(now).toBe(0);
  });
});
