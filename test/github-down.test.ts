import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { type AuditEvent, AuditLog, type AuditSink } from "../src/core/audit-log.js";
import { inCall, perCall, takeCall, thisCall, type ToolCall } from "../src/core/call-identity.js";
import { loadConfig } from "../src/core/config.js";
import { ConfirmedNote } from "../src/core/confirmed-note.js";
import { GitHubClient } from "../src/core/github.js";
import { ASK_AGAIN_MS, GitHubUnreachable, IdentityError, IdentityProvider, TokenRejected } from "../src/core/identity.js";
import { auditTransport } from "../src/core/mcp/audit-transport.js";
import { createMcpServer } from "../src/core/mcp/server.js";
import { loadRepo } from "../src/core/repo.js";
import { RebuildingIdentity } from "../src/core/serve/rebuilding-identity.js";
import { type IdentitySource, KnowledgeService } from "../src/core/service.js";
import { TOOLS, WRITE_TOOLS } from "../src/core/tool-registry.js";
import { acmeWithOutages, type Answer, type Question } from "./github-down-fixture.js";
import { gitAt } from "./git-fixture.js";
import { NOW } from "./helpers.js";

// While GitHub can't be reached (docs/security-model.md): who is answered, what they get, and how it
// ends. In this process, through the real provider, note, service, MCP server and audit log; the
// real `mcp` and `serve` are in github-down-cli.test.ts.

const cleanups: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.parse("2026-12-30T12:00:00Z") });
});
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
  vi.useRealTimers();
});

type World = ReturnType<typeof acmeWithOutages>;
function world(policy?: string[]): World {
  const w = acmeWithOutages(policy);
  cleanups.push(w.cleanup);
  return w;
}

/** A server's identity, as `mcp` and `serve` build it: a new one is a restart. */
function identity(w: World, o: { token?: string; env?: Record<string, string>; offline?: boolean } = {}): IdentityProvider {
  const env = { DOCSWORTH_NO_GH_CLI: "1", GITHUB_TOKEN: o.token ?? "alice", ...o.env };
  return IdentityProvider.fromEnv(loadConfig(w.root), env, { fetch: w.gh.fetch, sleep: async () => {}, timeoutMs: 50 }, w.root, { offline: o.offline ?? true });
}

/** What's kept of GitHub's noes. */
const noes = (w: World) => readdirSync(dirname(w.note())).filter((f) => f.startsWith("github-refused-"));

const UNCONFIRMED = { mode: "github", login: "alice", teams: new Set(), repoAccess: true, canWrite: false, unconfirmed: { since: expect.stringMatching(/^2026-12-30T/) } };
/** What refused it, or the identity it gave instead. */
const refusal = (p: Promise<Identity>) => p.then((who) => ({ gave: who }), (err: Error) => err);

const says = (say: Partial<Record<Question, Answer>>) => ({ say, rest: "up" as Answer });
const all = (rest: Answer) => ({ say: {}, rest });
function set(w: World, a: { say: Partial<Record<Question, Answer>>; rest: Answer }): void {
  w.gh.say = a.say;
  w.gh.rest = a.rest;
}

describe("who is answered while GitHub can't be reached", () => {
  const OUT: Record<string, ReturnType<typeof all>> = {
    "no connection": all(0),
    "no answer in time": all("silent"),
    "a 500": all(500),
    "a 503": all(503),
    "a 503 for the account alone": says({ user: 503 }),
    "a 502 for the repository alone": says({ repo: 502 }),
    "no answer for the teams alone": says({ teams: 0 }),
  };
  for (const [name, out] of Object.entries(OUT))
    it(`${name}: someone GitHub confirmed here, as a reader on no team, at a start and in a session that loses it`, async () => {
      const w = world();
      const open = identity(w);
      expect(await open.get()).toMatchObject({ login: "alice", teams: new Set(["platform", "payments", "security"]), canWrite: true });
      set(w, out);
      expect(await identity(w).get()).toEqual(UNCONFIRMED);
      // The open session: its teams for the rest of the window, then none.
      expect((await open.get()).teams.size).toBe(3);
      vi.setSystemTime(Date.now() + 301_000);
      expect(await open.get()).toEqual(UNCONFIRMED);
    });

  const NO: Record<string, { say: ReturnType<typeof all>; env?: Record<string, string>; as: RegExp }> = {
    "a 401": { say: all(401), as: /rejected the token \(401\)/ },
    "a 404 for the repository": { say: says({ repo: 404 }), as: /no access to acme\/knowledge .*404/ },
    "a 403 for the repository": { say: says({ repo: 403 }), as: /no access to acme\/knowledge .*403/ },
    "single sign-on needed": { say: says({ repo: "sso" }), as: /single sign-on/ },
    "single sign-on needed for the teams": { say: says({ teams: "sso" }), as: /single sign-on/ },
    "a 404 for the repository, beside a 503 for the account": { say: says({ user: 503, repo: 404 }), as: /no access to acme\/knowledge .*404/ },
    "a 404 for the repository, beside silence": { say: says({ user: "silent", repo: 404 }), as: /no access to acme\/knowledge .*404/ },
    "a 401 for the account, beside no connection": { say: says({ user: 401, repo: 0 }), as: /rejected the token \(401\)/ },
    "a 404 for the repository, beside a rate limit": { say: says({ user: "limited", repo: 404 }), as: /no access to acme\/knowledge .*404/ },
    "a 404 for the repository, beside a proxy's page": { say: says({ user: "page", repo: 404 }), as: /no access to acme\/knowledge .*404/ },
    "a 401 for the account, beside a rate limit": { say: says({ user: 401, repo: "limited" }), as: /rejected the token \(401\)/ },
    "a 404 whose body never ends": { say: says({ repo: "stalled-404" }), as: /no access to acme\/knowledge .*404/ },
    "another account than the pinned one": { say: all("up"), env: { DOCSWORTH_GITHUB_USER: "bob" }, as: /uses the GitHub account bob/ },
  };
  for (const [name, no] of Object.entries(NO))
    it(`${name}: a no, which an outage after it doesn't undo, here or after a restart`, async () => {
      const w = world();
      expect((await identity(w).get()).teams.size).toBe(3);
      expect(existsSync(w.note())).toBe(true);
      const p = identity(w, { env: no.env });
      set(w, no.say);
      const said = await refusal(p.get());
      expect(said).toBeInstanceOf(IdentityError);
      expect(said).not.toBeInstanceOf(GitHubUnreachable);
      expect((said as Error).message).toMatch(no.as);
      expect(noes(w)).toHaveLength(1);
      w.gh.down();
      expect(await refusal(p.get())).toBeInstanceOf(GitHubUnreachable);
      expect(await refusal(identity(w).get())).toBeInstanceOf(GitHubUnreachable);
      // And a yes asked for after it puts it back.
      vi.setSystemTime(Date.now() + 1000);
      w.gh.up();
      expect((await identity(w).get()).teams.size).toBe(3);
      w.gh.down();
      expect(await identity(w).get()).toEqual(UNCONFIRMED);
    });

  it("a no holds where the state directory can't be written: its note is emptied in place, so a restart is refused too", async () => {
    const w = world();
    const p = identity(w);
    await p.get();
    const dir = dirname(w.note());
    chmodSync(dir, 0o500);
    cleanups.push(() => chmodSync(dir, 0o700));
    w.gh.down(404);
    vi.setSystemTime(Date.now() + 301_000);
    await expect(p.get()).rejects.toThrow(/no access/);
    expect(readFileSync(w.note(), "utf8")).toBe(""); // still there, which is the case this is about: root would have removed it
    w.gh.down();
    expect(await refusal(p.get())).toBeInstanceOf(GitHubUnreachable);
    expect(await refusal(identity(w).get())).toBeInstanceOf(GitHubUnreachable);
  });

  it("a no holds in the process that heard it, where nothing of it could be kept", async () => {
    const w = world();
    const p = identity(w);
    await p.get();
    w.gh.down(404);
    await refusal(p.fresh());
    // As if it hadn't been written, nor the note emptied.
    for (const f of noes(w)) rmSync(join(dirname(w.note()), f));
    w.gh.down();
    expect(await refusal(p.get())).toBeInstanceOf(GitHubUnreachable);
    expect(await identity(w).get()).toEqual(UNCONFIRMED); // what this process alone remembers
  });

  it("a yes asked for before another process's no, and written after it, doesn't count", async () => {
    const w = world();
    const of = { api: "https://api.github.com", repo: "acme/knowledge", token: "alice" };
    const [a, b] = [new ConfirmedNote(w.root, of), new ConfirmedNote(w.root, of)];
    const t = Date.now();
    a.keep("alice", t - 5000);
    b.forget(t); // while `a` waits for the end of an answer it asked for at t - 100
    a.keep("alice", t - 100);
    expect(existsSync(w.note())).toBe(true); // it's written, and says nothing
    for (const n of [a, b, new ConfirmedNote(w.root, of)]) expect(n.login(t + 1)).toBeNull();
    // The same through two servers: one waits for its teams while the other is told no.
    vi.setSystemTime(t + 10_000);
    let teams = () => {};
    const waits: typeof w.gh.fetch = (url, init) => (new URL(url).pathname === "/user/teams" ? new Promise<void>((r) => (teams = r)).then(() => w.gh.inner.fetch(url, init)) : w.gh.fetch(url, init));
    const slow = IdentityProvider.fromEnv(loadConfig(w.root), { DOCSWORTH_NO_GH_CLI: "1", GITHUB_TOKEN: "alice" }, { fetch: waits }, w.root, { offline: true });
    const yes = slow.get();
    await vi.waitFor(() => expect(w.gh.requests.filter((r) => r.path === "/repos/acme/knowledge")).toHaveLength(1));
    vi.setSystemTime(t + 11_000);
    w.gh.down(404);
    await refusal(identity(w).get());
    vi.setSystemTime(t + 12_000);
    teams();
    expect((await yes).teams.size).toBe(3);
    w.gh.down();
    expect(await refusal(identity(w).get())).toBeInstanceOf(GitHubUnreachable);
    // Nor does a no take away a yes asked for after it, which another server wrote before the no was dealt with.
    a.keep("alice", t + 12_600);
    b.forget(t + 12_500);
    expect(new ConfirmedNote(w.root, of).login(t + 12_700)).toBe("alice");
    // Another token's no is its own.
    new ConfirmedNote(w.root, { ...of, token: "bob" }).forget(t + 14_000);
    a.keep("alice", t + 13_000);
    expect(new ConfirmedNote(w.root, of).login(t + 15_000)).toBe("alice");
    // Two noes heard at once, and written in either order: the later one stands, and is all that's left.
    const mine = () => noes(w).filter((f) => !f.endsWith(String(t + 14_000)));
    for (const [first, second] of [[t + 16_000, t + 18_000], [t + 28_000, t + 26_000]] as const) {
      a.forget(first);
      b.forget(second);
      const last = Math.max(first, second);
      a.keep("alice", last - 1000); // asked for between them
      expect(new ConfirmedNote(w.root, of).login(last + 1000)).toBeNull();
      a.keep("alice", last + 1);
      expect(new ConfirmedNote(w.root, of).login(last + 1000)).toBe("alice");
      a.forget(last + 2);
      expect(mine()).toEqual([expect.stringMatching(new RegExp(`-${last + 2}$`))]);
    }
    // A no whose time can't be told is one at any time.
    a.keep("alice", t + 40_000);
    expect(new ConfirmedNote(w.root, of).login(t + 41_000)).toBe("alice");
    const known = mine()[0]!;
    for (const time of ["soon", ""]) {
      const odd = join(dirname(w.note()), known.replace(/\d+$/, time));
      writeFileSync(odd, "");
      expect(new ConfirmedNote(w.root, of).login(t + 41_000)).toBeNull();
      rmSync(odd);
      expect(new ConfirmedNote(w.root, of).login(t + 41_000)).toBe("alice");
    }
  });

  for (const [name, answer] of [["a rate limit", all("limited")], ["a proxy's page", all("page")], ["a 422", all(422)], ["a rate limit for the repository, beside a 503 for the account", says({ user: 503, repo: "limited" })]] as const)
    it(`${name}: neither a no nor an outage: refused, and the note stays`, async () => {
      const w = world();
      await identity(w).get();
      set(w, answer);
      const said = await refusal(identity(w).get());
      expect(said).toBeInstanceOf(IdentityError);
      expect(said).not.toBeInstanceOf(GitHubUnreachable);
      w.gh.down();
      expect(await identity(w).get()).toEqual(UNCONFIRMED);
    });

  it("a token that can't list teams is a confirmed reader on no team, not an outage", async () => {
    const w = world();
    const who = await identity(w, { token: "noorg" }).get();
    expect(who).toMatchObject({ login: "noorg", teams: new Set(), canWrite: true });
    expect(who).not.toHaveProperty("unconfirmed");
  });

  describe("the note", () => {
    /** Confirmed, then down: what a start says, with the note as `change` leaves it. */
    async function after(change: (note: Record<string, string>) => Record<string, string>, o: Parameters<typeof identity>[1] = {}, w = world()) {
      await identity(w).get();
      const note = JSON.parse(readFileSync(w.note(), "utf8")) as Record<string, string>;
      writeFileSync(w.note(), JSON.stringify(change(note)));
      w.gh.down();
      return refusal(identity(w, o).get());
    }
    const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

    it("holds the API, repository, login, when GitHub was asked and the token's hash, never the token, and is the person's alone to read", async () => {
      const w = world();
      await identity(w, { token: "alice" }).get();
      expect(JSON.parse(readFileSync(w.note(), "utf8"))).toEqual({
        api: "https://api.github.com",
        repo: "acme/knowledge",
        login: "alice",
        token: "2bd806c97f0e00af1a1fc3328fa763a9269723c8db8fac4f93af71db186d6e90", // sha256 of "alice"
        asked: "2026-12-30T12:00:00.000Z",
      });
      expect(statSync(w.note()).mode & 0o777).toBe(0o600);
    });

    it("counts for 90 days, and not one more", async () => {
      expect(await after((n) => ({ ...n, asked: days(90) }))).toEqual({ gave: UNCONFIRMED });
      expect(await after((n) => ({ ...n, asked: days(90.001) }))).toBeInstanceOf(GitHubUnreachable);
    });

    for (const [name, change] of Object.entries({
      "a time still to come": (n) => ({ ...n, asked: days(-0.001) }),
      "a time that isn't one": (n) => ({ ...n, asked: "soon" }),
      "another token's": (n) => ({ ...n, token: "0".repeat(64) }),
      "another repository's": (n) => ({ ...n, repo: "acme/other" }),
      "another API's": (n) => ({ ...n, api: "https://ghe.example.com/api/v3" }),
    } satisfies Record<string, (n: Record<string, string>) => Record<string, string>>))
      it(`says nothing: ${name}`, async () => expect(await after(change)).toBeInstanceOf(GitHubUnreachable));

    it("says nothing of an account the repo isn't pinned to", async () => {
      expect(await after((n) => n, { env: { DOCSWORTH_GITHUB_USER: "bob" } })).toBeInstanceOf(GitHubUnreachable);
      expect(await after((n) => n, { env: { DOCSWORTH_GITHUB_USER: "Alice" } })).toEqual({ gave: UNCONFIRMED });
    });

    it("says nothing when others could have written it, or when there's none", async () => {
      const w = world();
      await identity(w).get();
      w.gh.down();
      chmodSync(w.note(), 0o644);
      expect(await refusal(identity(w).get())).toBeInstanceOf(GitHubUnreachable);
      const never = world();
      never.gh.down();
      const said = (await refusal(identity(never).get())) as Error;
      expect(said).toBeInstanceOf(GitHubUnreachable);
      expect(said.message).toMatch(/only to someone GitHub has confirmed on this machine, with this token, in the last 90 days$/);
    });

    it("isn't removed by a no to another token", async () => {
      const w = world();
      await identity(w).get();
      w.gh.down(404);
      await refusal(identity(w, { token: "bob" }).get());
      w.gh.down();
      expect(await identity(w).get()).toEqual(UNCONFIRMED);
      expect(await refusal(identity(w, { token: "bob" }).get())).toBeInstanceOf(GitHubUnreachable);
    });
  });

  describe("the policy", () => {
    it("off, the default: refused in today's words, and the key named only where it would help", async () => {
      for (const policy of [[], ["github_unreachable: refuse"]]) {
        const w = world(policy);
        w.gh.down();
        expect(((await refusal(identity(w).get())) as Error).message).toBe("could not resolve identity from GitHub: GitHub GET /user → no answer: network error (fetch failed)");
        w.gh.up();
        await identity(w).get();
        w.gh.down();
        const said = await refusal(identity(w).get());
        expect(said).toBeInstanceOf(GitHubUnreachable);
        expect((said as Error).message).toMatch(/network error \(fetch failed\); a team can have its internal pages answered meanwhile, read-only, with policy\.github_unreachable in \.knowledge\/config\.yaml$/);
        // Turned on in the incident, it works.
        w.setPolicy(["github_unreachable: internal"]);
        expect(await identity(w).get()).toEqual(UNCONFIRMED);
      }
    });

    it("turned off, or a config that names another repository or no longer parses, ends it at the next call", async () => {
      const w = world();
      await identity(w).get();
      w.gh.down();
      const p = identity(w);
      const config = join(w.root, ".knowledge/config.yaml");
      const on = readFileSync(config, "utf8");
      for (const off of [on.replace("github_unreachable: internal", "github_unreachable: refuse"), on.replace("repo: acme/knowledge", "repo: acme/other"), "policy: ["]) {
        expect(off).not.toBe(on);
        writeFileSync(config, on);
        expect(await p.get()).toEqual(UNCONFIRMED);
        writeFileSync(config, off);
        expect(await refusal(p.get())).toBeInstanceOf(GitHubUnreachable);
        expect(p.known()).toBeNull();
      }
    });

    it("does nothing for a server that isn't one person's: a team server's own identity never falls back", async () => {
      const w = world();
      await identity(w).get();
      w.gh.down();
      const said = await refusal(identity(w, { offline: false }).get());
      expect(said).toBeInstanceOf(GitHubUnreachable);
      expect((said as Error).message).not.toMatch(/internal/);
    });
  });
});

describe("how it ends", () => {
  async function lost(w = world()) {
    await identity(w).get();
    w.gh.down();
    const p = identity(w);
    expect(await p.get()).toEqual(UNCONFIRMED);
    return { w, p };
  }

  it("asks GitHub again every 30 s, calls or not, and no call waits for it", async () => {
    const { w, p } = await lost();
    const asked = () => w.gh.requests.filter((r) => r.path === "/user").length;
    const before = asked();
    for (let i = 0; i < 20; i++) expect(await p.get()).toEqual(UNCONFIRMED);
    expect(asked()).toBe(before);
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
    expect(asked()).toBeGreaterThan(before);
    const since = (await p.get()).unconfirmed!.since;
    const again = asked();
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
    expect(asked()).toBeGreaterThan(again);
    expect((await p.get()).unconfirmed!.since).toBe(since); // since it was lost, not since it was last asked
  });

  it("a yes gives everything back, with nobody calling", async () => {
    const { w, p } = await lost();
    w.gh.up();
    expect(p.known()).toEqual(UNCONFIRMED);
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
    expect(p.known()).toMatchObject({ teams: new Set(["platform", "payments", "security"]), canWrite: true });
    expect(p.known()).not.toHaveProperty("unconfirmed");
  });

  it("a no refuses, and it isn't asked for on its own any more", async () => {
    const { w, p } = await lost();
    w.gh.down(404);
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
    expect(p.known()).toBeNull();
    expect(noes(w)).toHaveLength(1);
    const asked = w.gh.requests.length;
    await vi.advanceTimersByTimeAsync(10 * ASK_AGAIN_MS);
    expect(w.gh.requests.length).toBe(asked);
    await expect(p.get()).rejects.toThrow(/no access to acme\/knowledge/);
  });

  it("a write's no ends the asking too, with the next turn already set", async () => {
    const { w, p } = await lost();
    w.gh.down(404);
    await refusal(p.fresh());
    const asked = w.gh.requests.length;
    await vi.advanceTimersByTimeAsync(10 * ASK_AGAIN_MS);
    expect(w.gh.requests.length).toBe(asked);
  });

  it("a no applies as its status comes: reads stop though its body, or the other answer, never ends", async () => {
    for (const no of [says({ user: "silent", repo: 404 }), says({ user: "silent", repo: "stalled-404" })]) {
      const w = world();
      await identity(w).get();
      w.gh.down();
      // With all the time in the world: nothing here ends by a timeout but the wait for a refusal's reason.
      const p = IdentityProvider.fromEnv(loadConfig(w.root), { DOCSWORTH_NO_GH_CLI: "1", GITHUB_TOKEN: "alice" }, { fetch: w.gh.fetch, sleep: async () => {} }, w.root, { offline: true });
      expect(await p.get()).toEqual(UNCONFIRMED);
      set(w, no);
      const ended = vi.fn();
      void refusal(p.fresh()).then(ended);
      await vi.advanceTimersByTimeAsync(2000);
      expect(p.known()).toBeNull();
      expect(noes(w)).toHaveLength(1);
      expect(ended).not.toHaveBeenCalled(); // the account's answer is still to come
      w.gh.down();
      expect(await refusal(identity(w).get())).toBeInstanceOf(GitHubUnreachable);
      p.close();
    }
  });

  it("an answer that's neither refuses too, until GitHub gives one or is gone again", async () => {
    const { w, p } = await lost();
    w.gh.down("limited");
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
    await expect(p.get()).rejects.toThrow(/rate limit/);
    w.gh.down();
    expect(await p.get()).toEqual(UNCONFIRMED);
  });

  it("a server that's done with it doesn't leave it asking", async () => {
    const { w, p } = await lost();
    p.close();
    const asked = w.gh.requests.length;
    await vi.advanceTimersByTimeAsync(10 * ASK_AGAIN_MS);
    expect(w.gh.requests.length).toBe(asked);
    await refusal(p.fresh()); // nor does one that's asked once more
    const then = w.gh.requests.length;
    await vi.advanceTimersByTimeAsync(10 * ASK_AGAIN_MS);
    expect(w.gh.requests.length).toBe(then);
  });

  it("an identity built again closes the one it replaces, and one that isn't kept", async () => {
    const who: Identity = { mode: "github", login: "alice", teams: new Set(), repoAccess: true, canWrite: true };
    const closed: string[] = [];
    const source = (name: string, answer: () => Promise<Identity>): IdentitySource => ({ get: answer, fresh: answer, github: null, close: () => void closed.push(name) });
    const rejected = source("old", () => Promise.reject(new TokenRejected("401")));
    await new RebuildingIdentity(rejected, () => source("new", async () => who)).get();
    expect(closed.splice(0)).toEqual(["old"]);
    await refusal(new RebuildingIdentity(rejected, () => source("new", () => Promise.reject(new GitHubUnreachable("down")))).get());
    expect(closed.splice(0)).toEqual(["new"]);
    // Another account than a team server's own.
    let live = true;
    const mine = new RebuildingIdentity(source("old", async () => (live ? who : Promise.reject(new TokenRejected("401")))), () => source("other", async () => ({ ...who, login: "bob" })), undefined, { sameAccount: true });
    await mine.get();
    live = false;
    expect(((await refusal(mine.get())) as Error).message).toContain("not @alice");
    expect(closed.splice(0)).toEqual(["other"]);
    mine.close();
    expect(closed).toEqual(["old"]);
  });

  it("another process's no ends it here at the next call", async () => {
    const { w, p } = await lost();
    w.gh.down(404);
    await refusal(identity(w).fresh());
    w.gh.down();
    expect(await refusal(p.get())).toBeInstanceOf(GitHubUnreachable);
  });

  it("an answer that comes late doesn't undo a newer one", async () => {
    const w = world();
    await identity(w).get();
    /** GitHub, holding each request until it's told what to answer. */
    const held: ((a: Answer) => void)[] = [];
    const fetch = (url: string, init?: RequestInit) =>
      new Promise<Response>((ok, no) => held.push((a) => (w.gh.down(a), void w.gh.fetch(url, init).then(ok, no))));
    const note = new ConfirmedNote(w.root, { api: "https://api.github.com", repo: "acme/knowledge", token: "alice" });
    const slow = new IdentityProvider(loadConfig(w.root), new GitHubClient("alice", { fetch, sleep: async () => {} }), undefined, () => {}, undefined, undefined, note, { root: w.root });
    // A yes begun before a no: its caller has it, and it isn't kept.
    const first = refusal(slow.fresh());
    const second = refusal(slow.fresh());
    expect(held).toHaveLength(4);
    for (const answer of held.slice(2, 4)) answer(404);
    expect(await second).toBeInstanceOf(IdentityError);
    for (const answer of held.slice(0, 2)) answer("up");
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(4)); // the teams
    held[4]!("up");
    expect(await first).toHaveProperty("gave.login", "alice");
    expect(slow.known()).toBeNull();
    expect(noes(w)).toHaveLength(1);

    // An outage begun before a yes: it isn't taken for one that came after it.
    w.gh.up();
    await identity(w).get();
    held.length = 0;
    let ended = false;
    const early = refusal(slow.fresh()).finally(() => (ended = true));
    const later = refusal(slow.fresh());
    for (const answer of held.splice(2, 2)) answer("up");
    await vi.waitFor(() => expect(held).toHaveLength(3)); // the later one's teams
    held.splice(2, 1)[0]!("up");
    expect(await later).toHaveProperty("gave.login", "alice");
    // Each is tried three times.
    while (!ended) {
      for (const answer of held.splice(0)) answer(0);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(await early).toBeInstanceOf(GitHubUnreachable);
    expect(slow.known()).toMatchObject({ login: "alice", canWrite: true });
    expect(slow.known()).not.toHaveProperty("unconfirmed");
  });

  it("`fresh`, which every write asks, is never unconfirmed", async () => {
    const { p } = await lost();
    const said = await refusal(p.fresh());
    expect(said).toBeInstanceOf(GitHubUnreachable);
    expect((said as Error).message).toMatch(/until it answers, internal pages can still be read, and nothing can be changed$/);
    expect(await p.get()).toEqual(UNCONFIRMED); // and the reads go on
  });
});

class Kept implements AuditSink {
  readonly name = "kept";
  readonly required = false;
  readonly events: AuditEvent[] = [];
  async write(event: AuditEvent) {
    this.events.push(event);
  }
}

describe("what they're given", () => {
  /** A server over `source`, as `serve` runs one, its audit log kept. */
  async function serving(w: World, source: IdentitySource, o: { surface?: "stdio" | "http"; audit?: boolean; sink?: AuditSink } = {}) {
    const service = new KnowledgeService(w.root, source, () => NOW);
    const sink = new Kept();
    const audit = new AuditLog([o.sink ?? sink], { session: "s1", server: { version: "0", repo: null, commit: null } }, () => NOW, () => {});
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const whoami = () => source.get();
    const server = createMcpServer(service, { who: await source.get(), whoami, surface: o.surface ?? "http" });
    await server.connect(o.audit === false ? serverSide : auditTransport(serverSide, audit, whoami, { includeQueries: false, log: () => {} }));
    const client = new Client({ name: "t", version: "1" });
    await client.connect(clientSide);
    cleanups.push(() => (void client.close(), service.close()));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { error: Boolean(r.isError), data: (r.structuredContent ?? {}) as Record<string, any>, text: JSON.stringify(r) };
    };
    return { service, client, call, events: async () => (await audit.flush(), sink.events) };
  }

  async function outage(policy?: string[]) {
    const w = world(policy);
    await identity(w).get();
    w.gh.down();
    const source = identity(w);
    return { w, source };
  }

  const MARK = { since: "2026-12-30T12:00:00.000Z", note: expect.stringContaining("Pages kept to a team are left out") };
  const PAGE = "rb-rollback-deploy";
  const HIDDEN = "rb-rotate-db-creds";
  /** A plain old version of the page, one that names a team's page, and the page's version now: put in once the checkout has them. */
  const [OLD, NAMING, VERSION] = ["OLD", "NAMING", "VERSION"];
  /** Every tool, with what to ask it about a page everyone may read, about one for a team, and about everything. A new tool has to be added. */
  const ASKED: Record<string, Record<string, unknown>[]> = {
    search: [{ query: "rotate database credentials ledger secrets" }, { query: "rollback", include_stale: true }],
    read: [{ id: PAGE }, { id: HIDDEN }, { id: HIDDEN, include_stale: true }],
    list: [{}, { path: "security" }, { type: "policy" }],
    stale: [{}, { owner_team: "security" }],
    check_pr: [{ pr_number: 1 }],
    ui_capabilities: [{}],
    ui_overview: [{ due_all: true, stale_all: true, recent_all: true, changed_all: true, drafts_all: true, comments_all: true, long_all: true }],
    ui_graph: [{}, { around: HIDDEN }],
    ui_tree: [{}, { path: "security" }, { with_acl: "security" }, { current: HIDDEN }],
    ui_pages: [{}, { owner_team: "security" }, { path: "security" }],
    ui_folder: [{ path: "security", all: true }, { path: "runbooks", all: true }],
    ui_tasks: [{ all: true }],
    ui_dead_links: [{ all: true }],
    ui_filters: [{ all: true }],
    ui_titles: [{ ids: [HIDDEN, "svc-ledger", PAGE], with_acl: "security", changes: true }],
    ui_backlinks: [{ id: PAGE, all: true }, { id: HIDDEN }],
    ui_related: [{ id: PAGE, all: true }, { id: HIDDEN }],
    ui_links_out: [{ id: "index", all: true }, { id: HIDDEN }],
    ui_history: [{ id: PAGE }, { id: PAGE, at: OLD }, { id: PAGE, at: NAMING }, { id: HIDDEN }],
    ui_byline: [{ id: PAGE }, { id: HIDDEN }],
    ui_gone: [{ id: PAGE }, { id: HIDDEN }],
    ui_sources: [{ id: PAGE }, { id: HIDDEN }],
    ui_since_verified: [{ id: PAGE }, { id: HIDDEN }],
    ui_source_changes: [{ all: true }],
    ui_source_change: [{ id: PAGE, source: 0 }, { id: HIDDEN, source: 0 }],
    ui_search: [{ query: "rotate database credentials ledger secrets", include_stale: true }],
    ui_page: [{ id: PAGE, all: true }, { id: HIDDEN }],
    ui_link_targets: [{ id: PAGE }, { id: HIDDEN }],
    ui_link_check: [{ paths: ["security/rotate-db-credentials.md", "runbooks/nothing.md"] }],
    ui_templates: [{}],
    ui_copy_links: [{ path: "knowledge/index.md", type: "guide", body: "[a](guides/onboarding.md)" }],
    ui_page_prs: [{ id: PAGE }, { id: HIDDEN }],
    ui_my_changes: [{ reviews: true }],
    ui_comments: [{ id: PAGE, all: true }, { id: HIDDEN }],
    ui_for_you: [{ all: true }],
    ui_attachment: [{ id: PAGE, src: "a.png" }, { id: HIDDEN, src: "a.png" }, { id: PAGE, src: "a.png", pr_number: 1 }],
    ui_pr_page: [{ id: PAGE, pr_number: 1 }, { id: HIDDEN, pr_number: 1 }],
    propose_edit: [{ id: PAGE, append: "More.", reason: "r" }, { id: HIDDEN, append: "More.", reason: "r" }],
    verify: [{ id: PAGE }, { id: HIDDEN }],
    draft_page: [{ type: "guide", title: "A new page", owner_team: "platform", body: "Text.", reason: "r" }],
    report_problem: [{ id: PAGE, text: "Step 2 fails." }],
    ui_restore: [{ id: PAGE, at: OLD, reason: "r", version: VERSION }],
    ui_move_folder: [{ from: "runbooks", to: "books", reason: "r" }],
    ui_comment: [{ action: "add", id: PAGE, text: "Hello." }],
    ui_followed: [{ id: PAGE, version: "x" }],
  };

  it("every tool: marked, with nothing of a team's page, and what a reader on no team gets; the writes refused, with nothing sent", async () => {
    const w = world();
    // With a history, one of whose changes names a team's page.
    const g = gitAt(w.root);
    const file = "knowledge/runbooks/rollback-deploy.md";
    const was = readFileSync(join(w.root, file), "utf8");
    g.write({ [file]: `${was}\nAn older line.\n` });
    const old = g.commit("2026-10-19");
    g.write({ [file]: `${was}\nSee [Rotate database credentials](../security/rotate-db-credentials.md).\n` });
    const naming = g.commit("2026-10-20", "Rotate database credentials");
    g.write({ [file]: was });
    g.commit("2026-10-21");
    const real = { [OLD]: old, [NAMING]: naming, [VERSION]: g.git(["rev-parse", `HEAD:${file}`]).trim() } as Record<string, string>;
    await identity(w).get();
    w.gh.down();
    const source = identity(w);
    const s = await serving(w, source);
    // The same person on no team, whom GitHub did confirm, their GitHub as silent.
    const nobody: Identity = { mode: "github", login: "alice", teams: new Set(), repoAccess: true, canWrite: false };
    const dead = new GitHubClient("alice", { fetch: w.gh.fetch, sleep: async () => {} });
    const reader = await serving(w, { get: async () => nobody, fresh: async () => nobody, github: dead });
    const repo = loadRepo(w.root);
    const secrets = repo.pages.filter((p) => p.acl !== "internal").flatMap((p) => [p.title, p.path.replace("knowledge/", ""), ...p.body.split("\n").filter((l) => l.length > 40)]);
    expect(secrets.length).toBeGreaterThan(15);
    /** What was typed comes back in an answer: it tells nothing. */
    const untyped = (text: string, args: object) => Object.values(args).flat().filter((v) => typeof v === "string").reduce((t, v) => t.replaceAll(JSON.stringify(v).slice(1, -1), "…"), text);

    const listed = (await s.client.listTools()).tools.map((t) => t.name);
    const github = TOOLS.filter((t) => !t.local).map((t) => t.name);
    expect(listed.sort()).toEqual([...github].sort());
    expect(Object.keys(ASKED).sort()).toEqual([...github].sort());

    const before = w.gh.requests.length;
    for (const [tool, asks] of Object.entries(ASKED))
      for (const asked of asks) {
        const args = Object.fromEntries(Object.entries(asked).map(([k, v]) => [k, typeof v === "string" ? (real[v] ?? v) : v]));
        const said = await s.call(tool, args);
        const what = `${tool} ${JSON.stringify(args)}`;
        expect(said.text, what).not.toContain("Input validation error"); // it reached the tool
        expect(said.data.github_unreachable, what).toEqual(MARK);
        const text = untyped(said.text, args);
        for (const secret of secrets) expect(text.includes(JSON.stringify(secret).slice(1, -1)), `${what} gave ${secret}`).toBe(false);
        const { github_unreachable: _, ...rest } = said.data;
        if (WRITE_TOOLS.has(tool)) {
          expect(rest, what).toMatchObject({ error: { code: "unavailable", message: expect.stringContaining("nothing can be changed") } });
          continue;
        }
        const theirs = await reader.call(tool, args);
        expect(theirs.data, what).not.toHaveProperty("github_unreachable");
        // The two say apart only that GitHub is why: a capability that's off, and a request that failed.
        const same = (d: object) => JSON.stringify(d).replaceAll("network error (fetch failed)", "network error (GitHub can't be reached)").replace(/"writes_off":"[^"]*"/, "");
        expect(same(rest), what).toBe(same(theirs.data));
      }
    // Its own asking for who the writes' caller is, and never anything else, nor a write.
    expect(new Set(w.gh.requests.slice(before).map((r) => r.method))).toEqual(new Set(["GET"]));
    expect((await s.call("ui_capabilities")).data).toMatchObject({ writes: false, write_tools: [], writes_off: "GitHub can't be reached, so nothing can be changed until it answers" });
  }, 60_000);

  it("a team's page and one that isn't there get the same answer, but for the id asked for", async () => {
    const { w, source } = await outage();
    const s = await serving(w, source);
    for (const tool of ["read", "ui_page", "ui_history", "ui_page_prs"]) {
      const hidden = await s.call(tool, { id: HIDDEN });
      const none = await s.call(tool, { id: "rb-never-was" });
      expect(hidden.error).toBe(true);
      expect(hidden.text.replaceAll(HIDDEN, "ID")).toBe(none.text.replaceAll("rb-never-was", "ID"));
    }
  });

  it("what asks GitHub says at once that it can't, sending nothing", async () => {
    const { w, source } = await outage();
    const s = await serving(w, source);
    const before = w.gh.requests.length;
    expect((await s.call("check_pr", { pr_number: 3 })).data).toMatchObject({ error: { code: "upstream", message: expect.stringContaining("GitHub can't be reached") } });
    expect(w.gh.requests.length).toBe(before);
  });

  it("the SDK's own refusals carry the mark too: arguments that don't fit, and a tool that isn't there", async () => {
    const { w, source } = await outage();
    const s = await serving(w, source);
    for (const [tool, args] of [["read", {}], ["no_such_tool", {}]] as const) {
      const said = await s.call(tool, args);
      expect(said.error).toBe(true);
      expect(said.data).toEqual({ github_unreachable: MARK });
    }
  });

  it("one that finds the outage out: marked and recorded alike", async () => {
    const w = world();
    const s = await serving(w, identity(w));
    w.gh.down();
    vi.setSystemTime(Date.now() + 301_000); // the identity it had is past its window
    expect((await s.call("read", {})).data).toHaveProperty("github_unreachable");
    expect((await s.events()).at(-1)!.actor).toEqual({ login: "alice", mode: "github", teams: [], confirmed: false });
  });

  it("an answer the audit log makes itself carries it too: a read it can't record, and a write", async () => {
    const { w, source } = await outage();
    const s = await serving(w, source, { sink: { name: "full", required: true, write: async () => Promise.reject(new Error("disk full")) } });
    for (const [tool, args] of [["read", { id: PAGE }], ["propose_edit", { id: PAGE, append: "x", reason: "r" }]] as const)
      expect((await s.call(tool, args)).data).toMatchObject({ github_unreachable: MARK, error: { code: "unavailable", message: expect.stringContaining("disk full") } });
    w.gh.up();
    vi.setSystemTime(Date.now() + 1000);
    await source.fresh();
    expect((await s.call("read", { id: PAGE })).data).not.toHaveProperty("github_unreachable");
  });

  it("a tool the policy keeps to some teams leaves the list and is refused, marked, and is back with GitHub", async () => {
    const { w, source } = await outage(["github_unreachable: internal", "tools:", "  read: { teams: [platform] }"]);
    const s = await serving(w, source, { surface: "stdio" });
    const names = async () => (await s.client.listTools()).tools.map((t) => t.name);
    expect(await names()).not.toContain("read");
    expect(await names()).toContain("search");
    expect(await s.call("read", { id: PAGE })).toMatchObject({ error: true, data: { github_unreachable: MARK } });
    // Were the list ignored, the service would refuse it all the same.
    await expect(s.service.read({ id: PAGE })).rejects.toThrow(/policy allows `read` only for @acme\/platform/);
    w.gh.up();
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
    await s.call("search", { query: "deploy" }); // each call brings the list up to date
    expect(await names()).toContain("read");
    expect((await s.call("read", { id: PAGE })).data).not.toHaveProperty("github_unreachable");
  });

  it("without an audit log, and for an agent over stdio, it's the same", async () => {
    const { w, source } = await outage();
    const s = await serving(w, source, { surface: "stdio", audit: false });
    expect((await s.call("read", { id: PAGE })).data).toMatchObject({ github_unreachable: MARK, id: PAGE, citable: true, content: expect.stringContaining("roll") });
    expect((await s.call("read", { id: HIDDEN })).data).toMatchObject({ github_unreachable: MARK, error: { code: "not_found" } });
  });

  it("a confirmed caller's answers carry no mark, and their events nothing new", async () => {
    const w = world();
    const s = await serving(w, identity(w));
    for (const [tool, args] of [["read", { id: HIDDEN }], ["read", { id: "none" }], ["search", { query: "deploy" }], ["read", {}]] as const) expect((await s.call(tool, args)).text).not.toContain("github_unreachable");
    for (const e of await s.events()) expect(e.actor).toEqual({ login: "alice", mode: "github", teams: ["payments", "platform", "security"] });
  });

  describe("GitHub changing in the middle of a call", () => {
    /** Starts a `read` and holds it after its first look at who calls, while `meanwhile` runs. */
    async function during(w: World, source: IdentityProvider, id: string, meanwhile: () => Promise<unknown>) {
      const s = await serving(w, source);
      let release = () => {};
      let reached = () => {};
      const held = new Promise<void>((r) => (release = r));
      const at = new Promise<void>((r) => (reached = r));
      (s.service as unknown as { askGone: () => Promise<null> }).askGone = async () => (reached(), await held, null);
      const answer = s.call("read", { id });
      await at;
      await meanwhile();
      release();
      const said = await answer;
      return { said, actor: (await s.events()).at(-1)!.actor, now: source.known() };
    }
    const FULL = { login: "alice", mode: "github", teams: ["payments", "platform", "security"] };

    it("goes: the call it began for a confirmed caller ends as theirs", async () => {
      const w = world();
      const source = identity(w);
      const r = await during(w, source, PAGE, async () => {
        w.gh.down();
        await refusal(source.fresh());
      });
      expect(r.now).toEqual(UNCONFIRMED);
      expect(r.said.text).not.toContain("github_unreachable");
      expect(r.actor).toEqual(FULL);
    });

    it("comes back: the call it began unconfirmed ends marked, and is recorded so", async () => {
      const { w, source } = await outage();
      const r = await during(w, source, PAGE, async () => {
        w.gh.up();
        await source.fresh();
      });
      expect(r.now).not.toHaveProperty("unconfirmed");
      expect(r.said.data).toMatchObject({ id: PAGE, github_unreachable: MARK });
      expect(r.actor).toEqual({ login: "alice", mode: "github", teams: [], confirmed: false });
    });

    it("says no: the call under way ends as it began, and the next is refused", async () => {
      const { w, source } = await outage();
      const r = await during(w, source, PAGE, async () => {
        w.gh.down(404);
        await refusal(source.fresh());
      });
      expect(r.said.data).toMatchObject({ id: PAGE, github_unreachable: MARK });
      expect(r.actor).toMatchObject({ confirmed: false });
      expect(r.now).toBeNull();
      const s = await serving(w, { get: () => source.get(), fresh: () => source.fresh(), github: source.github, known: () => source.known() }).catch((e: Error) => e);
      expect((s as Error).message).toMatch(/no access to acme\/knowledge/);
    });
  });

  it("each event says nobody was confirmed, a write's intent and refusal too, and holds no token", async () => {
    const { w, source } = await outage();
    const s = await serving(w, source);
    await s.call("read", { id: PAGE });
    await s.call("propose_edit", { id: PAGE, append: "x", reason: "r" });
    const events = await s.events();
    expect(events.map((e) => [e.kind, e.tool, e.outcome])).toEqual([["tool_call", "read", "ok"], ["tool_intent", "propose_edit", undefined], ["tool_call", "propose_edit", "error"]]);
    for (const e of events) expect(e.actor).toEqual({ login: "alice", mode: "github", teams: [], confirmed: false });
    // The token in these tests is the word "alice", which is the login too: another one, looked for in all that's kept.
    const other = world();
    other.gh.inner.users["ghp_" + "Zz9".repeat(12)] = { login: "alice", teams: [], push: true };
    await identity(other, { token: "ghp_" + "Zz9".repeat(12) }).get();
    expect(readFileSync(other.note(), "utf8")).not.toContain("Zz9");
  });
});

describe("one identity for a whole call", () => {
  const who = (login: string, unconfirmed = false): Identity => ({ mode: "github", login, teams: new Set(), repoAccess: true, canWrite: true, ...(unconfirmed ? { unconfirmed: { since: "x" } } : {}) });

  it("a call goes by the first answer, a write by GitHub's own from then on, and outside a call each asks again", async () => {
    let n = 0;
    const source = perCall({ get: async () => who(`get${++n}`), fresh: async () => who(`fresh${++n}`), github: null });
    const call: ToolCall = {};
    await inCall(call, async () => {
      const both = await Promise.all([source.get(), source.get()]);
      expect(both[0]).toBe(both[1]);
      expect((await source.get()).login).toBe(both[0]!.login);
      const fresh = await source.fresh();
      expect(await source.get()).toBe(fresh);
    });
    expect(call.who!.login).toMatch(/^fresh/);
    expect((await source.get()).login).not.toBe((await source.get()).login);
  });

  it("the server takes up the call the audit log began, once: one already under way is another call's", async () => {
    const begun: ToolCall = {};
    await inCall(begun, async () => {
      takeCall(() => expect(thisCall()).toBe(begun));
      takeCall(() => expect(thisCall()).not.toBe(begun));
      takeCall(() => takeCall(() => expect(thisCall()!.who).toBeUndefined()));
    });
    takeCall(() => expect(thisCall()).toEqual({ begun: true }));
  });

  it("an unconfirmed caller's GitHub client sends nothing", async () => {
    let sent = 0;
    const github = new GitHubClient("t", { fetch: async () => (sent++, new Response("{}")) });
    const source = perCall({ get: async () => who("alice", true), fresh: async () => who("alice"), github });
    await inCall({}, async () => {
      await source.get();
      await expect(source.github!.getUser()).rejects.toThrow(/GitHub can't be reached/);
      expect(sent).toBe(0);
      await source.fresh();
      await source.github!.getUser();
      expect(sent).toBe(1);
    });
  });
});
