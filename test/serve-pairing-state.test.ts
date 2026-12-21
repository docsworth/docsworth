import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Ask, DialogResult, Requester } from "../src/core/serve/dialog.js";
import { CODE_ALPHABET, type CreateResult, type PairStep, Pairings, proof, REQUEST_ID } from "../src/core/serve/pairing.js";

// The pairing state machine, without HTTP: a fake clock, fake timers and a fake dialog.

const TOKEN = "t".repeat(43);
const ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

function harness(opts: { ask?: Ask | null } = {}) {
  let now = 1_000_000;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 0;
  const dialogs: { script: string; resolve: (r: DialogResult) => void; reject: (e: Error) => void; kill: ReturnType<typeof vi.fn> }[] = [];
  const ask: Ask = (script) => {
    let resolve!: (r: DialogResult) => void;
    let reject!: (e: Error) => void;
    const done = new Promise<DialogResult>((res, rej) => ((resolve = res), (reject = rej)));
    const kill = vi.fn();
    dialogs.push({ script, resolve, reject, kill });
    return { done, kill };
  };
  const steps: PairStep[] = [];
  const origins: string[] = [];
  const p = new Pairings({
    token: TOKEN,
    label: "acme/knowledge",
    port: () => 4747,
    ask: opts.ask === null ? undefined : (opts.ask ?? ask),
    onStep: (s, origin) => (steps.push(s), origins.push(origin)),
    clock: () => now,
    setTimer: (fn, ms) => {
      const id = ++nextId;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimer: (id) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  const advance = async (ms: number) => {
    now += ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      due.fn();
    }
    await flush();
  };
  const create = (replaces?: string, onRequested = async () => {}, requester: Requester = "extension") => p.create(ORIGIN, requester, replaces, onRequested);
  return { p, dialogs, steps, origins, advance, create };
}

const flush = () => new Promise((r) => setImmediate(r));
const created = (r: CreateResult) => {
  if (r.kind !== "created") throw new Error(`expected created, got ${r.kind}`);
  return r;
};
const ALLOW: DialogResult = { exitCode: 0, stdout: "Allow\nfalse\n", stderr: "" };
const NOT_NOW: DialogResult = { exitCode: 1, stdout: "", stderr: "0:312: execution error: User canceled. (-128)\n" };
const GAVE_UP: DialogResult = { exitCode: 0, stdout: "\ntrue\n", stderr: "" };

describe("a request", () => {
  // The code is checked by no one: it is still sent so an extension built before the dialog lost
  // its field still pairs (the owner's choice, 2026-12-13).
  it("has a 22-character id and an unchecked 4-character code from the alphabet", async () => {
    for (let i = 0; i < 20; i++) {
      const r = created(await harness().create());
      expect(r.request).toMatch(REQUEST_ID);
      expect(r.code).toMatch(new RegExp(`^[${CODE_ALPHABET}]{4}$`));
    }
  });

  it("shows the dialog for this repo and port, naming what asked, without the code", async () => {
    const h = harness();
    const r = created(await h.create());
    expect(h.dialogs).toHaveLength(1);
    expect(h.dialogs[0]!.script).toContain('The Docsworth browser extension asks to connect to \\"acme/knowledge\\" on port 4747');
    expect(h.dialogs[0]!.script).not.toContain(r.code);
    const page = harness();
    created(await page.create(undefined, async () => {}, "page"));
    expect(page.dialogs[0]!.script).toContain('Docsworth in your browser asks to connect to \\"acme/knowledge\\" on port 4747');
  });

  it("can't be made without a dialog, and that takes no slot and doesn't count", async () => {
    const h = harness({ ask: null });
    for (let i = 0; i < 5; i++) expect((await h.create()).kind).toBe("cannot_open");
    expect(h.steps).toEqual([]);
  });
});

describe("the state table", () => {
  it("pending → approved: the token once, then the request is gone", async () => {
    const h = harness();
    const r = created(await h.create());
    expect(h.p.status(r.request)).toEqual({ state: "pending" });
    h.dialogs[0]!.resolve(ALLOW);
    await flush();
    expect(h.p.status(r.request)).toEqual({ state: "approved", token: TOKEN });
    expect(h.p.status(r.request)).toBeUndefined();
    expect(h.steps).toEqual(["approved"]);
  });

  it("pending → declined, expired, failed, each answered for 2 minutes and then gone", async () => {
    const cases: [DialogResult | Error, string][] = [
      [{ exitCode: 0, stdout: "Allow\nfalse\nWXYZ\n", stderr: "" }, "failed"], // the earlier dialog's shape, a code typed
      [NOT_NOW, "declined"],
      [GAVE_UP, "expired"],
      [new Error("osascript broke"), "failed"],
    ];
    for (const [result, state] of cases) {
      const h = harness();
      const r = created(await h.create());
      if (result instanceof Error) h.dialogs[0]!.reject(result);
      else h.dialogs[0]!.resolve(result);
      await flush();
      expect(h.p.status(r.request)).toEqual({ state });
      await h.advance(119_000);
      expect(h.p.status(r.request)).toEqual({ state });
      await h.advance(1_000);
      expect(h.p.status(r.request)).toBeUndefined();
      expect(h.steps).toEqual([state]);
      expect(h.origins).toEqual([ORIGIN]);
    }
  });

  it("pending → cancelled closes the dialog", async () => {
    const h = harness();
    const r = created(await h.create());
    expect(h.p.cancel(r.request)).toEqual({ state: "cancelled" });
    expect(h.dialogs[0]!.kill).toHaveBeenCalledOnce();
    expect(h.p.status(r.request)).toEqual({ state: "cancelled" });
  });

  it("approved but never collected: expired at 2 minutes, with no token, gone at 4", async () => {
    const h = harness();
    const r = created(await h.create());
    h.dialogs[0]!.resolve(ALLOW);
    await flush();
    await h.advance(120_000);
    expect(h.p.status(r.request)).toEqual({ state: "expired" });
    await h.advance(119_000);
    expect(h.p.status(r.request)).toEqual({ state: "expired" });
    await h.advance(1_000);
    expect(h.p.status(r.request)).toBeUndefined();
    expect(h.steps).toEqual(["approved", "expired"]);
  });

  it("an unknown or malformed id is unknown", async () => {
    const h = harness();
    for (const id of ["", "x", "__proto__", "constructor", "A".repeat(22), "A".repeat(23)]) {
      expect(h.p.status(id)).toBeUndefined();
      expect(h.p.cancel(id)).toBeUndefined();
    }
  });
});

describe("one at a time", () => {
  it("refuses a second request while one is pending", async () => {
    const h = harness();
    created(await h.create());
    expect((await h.create()).kind).toBe("busy");
    expect((await h.create("A".repeat(22))).kind).toBe("busy");
    expect(h.dialogs).toHaveLength(1);
  });

  it("a replace cancels the pending request and starts the new one", async () => {
    const h = harness();
    const a = created(await h.create());
    const b = created(await h.create(a.request));
    expect(h.dialogs[0]!.kill).toHaveBeenCalledOnce();
    expect(h.p.status(a.request)).toEqual({ state: "cancelled" });
    expect(h.p.status(b.request)).toEqual({ state: "pending" });
  });

  it("a replace naming an ended request is ignored", async () => {
    const h = harness();
    const a = created(await h.create());
    h.p.cancel(a.request);
    const b = created(await h.create(a.request));
    expect(h.p.status(b.request)).toEqual({ state: "pending" });
  });

  it("a refused replace changes nothing", async () => {
    const h = harness();
    const a = created(await h.create());
    expect((await h.create("B".repeat(22))).kind).toBe("busy");
    expect(h.p.status(a.request)).toEqual({ state: "pending" });
    expect(h.dialogs[0]!.kill).not.toHaveBeenCalled();
  });

  it("cancelling an ended request changes nothing; an approved one yields no token", async () => {
    const h = harness();
    const a = created(await h.create());
    h.dialogs[0]!.resolve(NOT_NOW);
    await flush();
    expect(h.p.cancel(a.request)).toEqual({ state: "declined" });
    const b = created(await h.create());
    h.dialogs[1]!.resolve(ALLOW);
    await flush();
    expect(h.p.cancel(b.request)).toEqual({ state: "approved" });
    expect(h.p.status(b.request)).toEqual({ state: "approved", token: TOKEN });
  });
});

describe("the back-off", () => {
  it("one request and three replaces: three dialogs, the third cancelled, then paused", async () => {
    const h = harness();
    const a = created(await h.create());
    const b = created(await h.create(a.request));
    const c = created(await h.create(b.request));
    const d = await h.create(c.request);
    expect(h.dialogs).toHaveLength(3);
    expect(h.p.status(c.request)).toEqual({ state: "cancelled" });
    expect(d).toEqual({ kind: "paused", retryAfter: 600 });
    expect(h.steps).toEqual(["cancelled", "cancelled", "cancelled", "paused"]);
    expect(h.origins).toEqual([ORIGIN, ORIGIN, ORIGIN, ORIGIN]);
    expect((await h.create()).kind).toBe("paused");
  });

  it("three ends in a row pause it for 10 minutes; then the count starts again", async () => {
    const h = harness();
    for (let i = 0; i < 3; i++) {
      const r = created(await h.create());
      h.dialogs[i]!.resolve(NOT_NOW);
      await flush();
      expect(h.p.status(r.request)?.state).toBe("declined");
    }
    expect(await h.create()).toEqual({ kind: "paused", retryAfter: 600 });
    await h.advance(599_000);
    expect(await h.create()).toEqual({ kind: "paused", retryAfter: 1 });
    await h.advance(1_000);
    const r = created(await h.create());
    h.dialogs[3]!.resolve(NOT_NOW); // one failure after a pause doesn't pause it again
    await flush();
    expect(h.p.status(r.request)?.state).toBe("declined");
    created(await h.create());
  });

  it("an approval resets the count, and an unclaimed approval doesn't count", async () => {
    const h = harness();
    for (const i of [0, 1]) {
      created(await h.create());
      h.dialogs[i]!.resolve(NOT_NOW);
      await flush();
    }
    const ok = created(await h.create());
    h.dialogs[2]!.resolve(ALLOW);
    await flush();
    await h.advance(120_000); // never collected
    for (const i of [3, 4]) {
      created(await h.create());
      h.dialogs[i]!.resolve(NOT_NOW);
      await flush();
    }
    created(await h.create()); // two misses since the approval: not paused
  });
});

describe("dialogs that misbehave", () => {
  it("one that never finishes is killed at 125 s and fails", async () => {
    const h = harness();
    const r = created(await h.create());
    await h.advance(124_999);
    expect(h.p.status(r.request)).toEqual({ state: "pending" });
    await h.advance(1);
    expect(h.p.status(r.request)).toEqual({ state: "failed" });
    expect(h.dialogs[0]!.kill).toHaveBeenCalledOnce();
  });

  it("one that throws when started fails", async () => {
    const h = harness({
      ask: () => {
        throw new Error("spawn EACCES");
      },
    });
    const r = created(await h.create());
    expect(h.p.status(r.request)).toEqual({ state: "failed" });
    expect(h.steps).toEqual(["failed"]);
  });

  it("an answer that arrives after a cancel changes nothing: the first end wins", async () => {
    const h = harness();
    const r = created(await h.create());
    h.p.cancel(r.request);
    h.dialogs[0]!.resolve(ALLOW);
    await flush();
    expect(h.p.status(r.request)).toEqual({ state: "cancelled" });
    expect(h.steps).toEqual(["cancelled"]);
    // It counted once: two more ends pause it.
    for (const i of [1, 2]) {
      created(await h.create());
      h.dialogs[i]!.resolve(NOT_NOW);
      await flush();
    }
    expect((await h.create()).kind).toBe("paused");
  });
});

describe("creating while the audit log is written", () => {
  it("a failed audit write during a replace leaves the old request pending and uncounted", async () => {
    const h = harness();
    const a = created(await h.create());
    const r = await h.create(a.request, async () => {
      throw new Error("audit sink down");
    });
    expect(r).toEqual({ kind: "audit_failed" });
    expect(h.p.status(a.request)).toEqual({ state: "pending" });
    expect(h.dialogs).toHaveLength(1);
    expect(h.dialogs[0]!.kill).not.toHaveBeenCalled();
    expect(h.steps).toEqual([]);
  });

  it("a replace that trips the pause doesn't record a request", async () => {
    const h = harness();
    let requested = 0;
    const onRequested = async () => void requested++;
    const a = created(await h.create(undefined, onRequested));
    const b = created(await h.create(a.request, onRequested));
    const c = created(await h.create(b.request, onRequested));
    expect((await h.create(c.request, onRequested)).kind).toBe("paused");
    expect(requested).toBe(3);
  });

  it("a second request while the first is being recorded is busy", async () => {
    const h = harness();
    let release!: () => void;
    const slow = () => new Promise<void>((r) => (release = r));
    const first = h.create(undefined, slow);
    expect((await h.create()).kind).toBe("busy");
    release();
    created(await first);
    expect(h.dialogs).toHaveLength(1);
  });
});

describe("stopping", () => {
  it("closes every dialog and forgets every request", async () => {
    const h = harness();
    const r = created(await h.create());
    h.p.close();
    expect(h.dialogs[0]!.kill).toHaveBeenCalledOnce();
    expect(h.p.status(r.request)).toBeUndefined();
  });

  it("shows no dialog when serve closes while the request is being recorded", async () => {
    const h = harness();
    let release!: () => void;
    const pending = h.create(undefined, () => new Promise<void>((r) => (release = r)));
    h.p.close();
    release();
    expect((await pending).kind).toBe("cannot_open");
    expect(h.dialogs).toHaveLength(0);
  });

  it("shows no dialog once it has closed: serve is stopping", async () => {
    const h = harness();
    h.p.close();
    expect((await h.create()).kind).toBe("cannot_open");
    expect(h.dialogs).toHaveLength(0);
  });
});

describe("the proof", () => {
  it("matches the shared vector", () => {
    const v = JSON.parse(readFileSync("test/proof-vector.json", "utf8")) as { token: string; port: number; nonce: string; proof: string };
    expect(proof(v.token, v.port, v.nonce)).toBe(v.proof);
  });

  it("depends on the port", () => {
    expect(proof(TOKEN, 4747, "n".repeat(43))).not.toBe(proof(TOKEN, 4748, "n".repeat(43)));
  });
});
