import { describe, expect, it } from "vitest";
import type { Identity } from "../src/core/acl.js";
import { IdentityError, LOCAL_IDENTITY, TokenRejected } from "../src/core/identity.js";
import { REBUILD_EVERY_MS, RebuildingIdentity } from "../src/core/serve/rebuilding-identity.js";
import { ManagedRepo, RETRY_FIRST_MS, RETRY_MAX_MS, type Stoppable } from "../src/core/serve/repo-host.js";
import type { SessionTable } from "../src/core/serve/sessions.js";

// A service repo's life (R14) and its identity's (R15), on a fake clock and fake timers.

const WHO: Identity = { mode: "github", login: "alice", teams: new Set(), repoAccess: true, canWrite: false };

function harness(outcomes: (string | null)[]) {
  let now = 0;
  const timers: { fn: () => void; ms: number }[] = [];
  const stopped: number[] = [];
  let starts = 0;
  let release: (() => void) | null = null;
  let hold = false;
  const repo = new ManagedRepo("a", {
    clock: () => now,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    clearTimer: () => undefined,
    start: async (): Promise<Stoppable> => {
      const n = starts++;
      if (hold) await new Promise<void>((r) => (release = r));
      const why = outcomes[n] ?? null;
      if (why) throw new IdentityError(why);
      return { sessions: { close: async () => undefined } as unknown as SessionTable, who: WHO, audit: null, stop: async () => void stopped.push(n) };
    },
  });
  return {
    repo,
    timers,
    stopped,
    starts: () => starts,
    advance: (ms: number) => (now += ms),
    holdStarts: () => (hold = true),
    release: () => release?.(),
  };
}

const tick = () => new Promise((r) => setImmediate(r));

describe("a service repo's start, and its tries again (R14)", () => {
  it("is starting, then unavailable with the reason, then ready with its identity", async () => {
    const h = harness(["no access to acme/a with this token (GitHub said 404)", null]);
    expect(h.repo.info()).toEqual({ name: "a", state: "starting" });
    h.repo.begin();
    await tick();
    expect(h.repo.info()).toEqual({ name: "a", state: "unavailable", reason: "no access to acme/a with this token (GitHub said 404)" });
    h.timers[0]!.fn();
    await tick();
    expect(h.repo.info()).toEqual({ name: "a", state: "ready", mode: "github", login: "alice" });
    expect(h.repo.started()?.who).toBe(WHO);
  });

  it("tries again after 15 s, doubling to 10 min", async () => {
    const h = harness(Array(12).fill("down"));
    h.repo.begin();
    for (let i = 0; i < 9; i++) {
      await tick();
      h.timers.at(-1)!.fn();
    }
    await tick();
    expect(h.timers.map((t) => t.ms)).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000, 600_000]);
    expect([RETRY_FIRST_MS, RETRY_MAX_MS]).toEqual([15_000, 600_000]);
  });

  it("a request tries at once when the last try is 15 s old, and not before", async () => {
    const h = harness(["down", "down", null]);
    h.repo.begin();
    await tick();
    expect(await h.repo.ready()).toEqual({ unavailable: "down" });
    expect(h.starts()).toBe(1);
    h.advance(14_999);
    expect(await h.repo.ready()).toEqual({ unavailable: "down" });
    expect(h.starts()).toBe(1);
    h.advance(1);
    expect(await h.repo.ready()).toEqual({ unavailable: "down" });
    expect(h.starts()).toBe(2);
    h.advance(15_000);
    expect((await h.repo.ready()) as Stoppable).toMatchObject({ who: WHO });
    expect(h.starts()).toBe(3);
  });

  it("shares one try between everyone waiting", async () => {
    const h = harness([null]);
    h.holdStarts();
    h.repo.begin();
    const waiting = [h.repo.ready(), h.repo.ready(), h.repo.ready()];
    await tick();
    h.release();
    const all = await Promise.all(waiting);
    expect(new Set(all).size).toBe(1);
    expect(h.starts()).toBe(1);
  });

  it("stops what a try started if the server stopped meanwhile, and tries no more", async () => {
    const h = harness([null]);
    h.holdStarts();
    h.repo.begin();
    await tick();
    const closing = h.repo.close();
    h.release();
    await closing;
    expect(h.stopped).toEqual([0]);
    expect(h.repo.started()).toBeNull();
    expect(await h.repo.ready()).toEqual({ unavailable: "the server is stopping" });
    expect(h.starts()).toBe(1);
  });

  it("makes a second stop wait for the first, which records the repo's server_stop", async () => {
    let release!: () => void;
    let stopped = false;
    const repo = new ManagedRepo("a", {
      start: async (): Promise<Stoppable> => ({
        sessions: { close: async () => undefined } as unknown as SessionTable,
        who: WHO,
        audit: null,
        stop: () => new Promise<void>((r) => (release = () => ((stopped = true), r()))),
      }),
    });
    repo.begin();
    await tick();
    const first = repo.close();
    let secondDone = false;
    const second = repo.close().then(() => (secondDone = true));
    await tick();
    expect(secondDone).toBe(false); // still waiting on the first stop
    release();
    await Promise.all([first, second]);
    expect([stopped, secondDone]).toEqual([true, true]);
  });

  it("stops a started repo when the server stops", async () => {
    const h = harness([null]);
    h.repo.begin();
    await tick();
    await h.repo.close();
    expect(h.stopped).toEqual([0]);
  });
});

describe("an identity whose token GitHub rejects (R15)", () => {
  function provider(answers: (Identity | Error)[]) {
    let n = 0;
    return {
      github: null,
      get: async () => {
        const a = answers[Math.min(n++, answers.length - 1)]!;
        if (a instanceof Error) throw a;
        return a;
      },
      fresh: async function () {
        return this.get();
      },
    };
  }

  it("builds the identity again after a 401, keeps the new one, and asks it from then on", async () => {
    const rejected = provider([WHO, new TokenRejected("GitHub rejected the token (401)")]);
    const renewed = provider([WHO]);
    let builds = 0;
    const id = new RebuildingIdentity(rejected, () => (builds++, renewed), () => 0);
    expect(await id.get()).toBe(WHO);
    expect(await id.get()).toBe(WHO);
    expect(builds).toBe(1);
    expect(await id.get()).toBe(WHO);
    expect(builds).toBe(1);
  });

  it("doesn't rebuild on a 403 or 404, or on any other error", async () => {
    for (const err of [new IdentityError("no access to acme/a with this token (GitHub said 404)"), new Error("socket hang up")]) {
      let builds = 0;
      const id = new RebuildingIdentity(provider([err]), () => (builds++, provider([WHO])), () => 0);
      await expect(id.get()).rejects.toBe(err);
      expect(builds).toBe(0);
    }
  });

  it("rebuilds at most once a minute, and keeps the old provider when the new one fails too", async () => {
    let now = 0;
    const rejected = new TokenRejected("GitHub rejected the token (401)");
    let builds = 0;
    const id = new RebuildingIdentity(provider([rejected]), () => (builds++, provider([new TokenRejected("GitHub rejected the token (401)")])), () => now);
    await expect(id.get()).rejects.toThrow("GitHub rejected the token (401)");
    expect(builds).toBe(1);
    now += REBUILD_EVERY_MS - 1;
    await expect(id.get()).rejects.toBe(rejected); // the old provider's own refusal, no new build
    expect(builds).toBe(1);
    now += 1;
    await expect(id.get()).rejects.toThrow("GitHub rejected the token (401)");
    expect(builds).toBe(2);
  });

  it("reads `github` from the provider it holds now", async () => {
    const first = { ...provider([new TokenRejected("GitHub rejected the token (401)")]), github: "first" as never };
    const second = { ...provider([LOCAL_IDENTITY]), github: "second" as never };
    const id = new RebuildingIdentity(first, () => second, () => 0);
    expect(id.github).toBe("first");
    await id.fresh();
    expect(id.github).toBe("second");
  });
});
