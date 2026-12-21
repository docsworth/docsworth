import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLAIM_LIMIT, INVITE_CODE, PEOPLE_FILE, PeopleError, PeopleStore, PERSONAL_TOKEN } from "../src/core/team/people.js";

// Team mode's people (R6's storage, R8's claim, R9, R10, R12, R13's self-invite): personal
// tokens, kept as hashes; invites, single use; revoking a token with what it minted, or a
// person with everything; and a claim limit that a flood of bad codes can't turn on anyone.

const DAY = 86_400_000;
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-13T10:00:00Z");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(opts: { idleDays?: number; equal?: (a: Buffer, b: Buffer) => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "docsworth-people-"));
  dirs.push(dir);
  const clock = { now: T0 };
  const make = () => new PeopleStore(dir, { idleDays: opts.idleDays ?? 90, clock: () => clock.now, equal: opts.equal });
  return { dir, clock, store: make(), reopen: make };
}

const alice = { userId: 101, login: "alice", issuedBy: "admin" };
const bob = { userId: 202, login: "bob", issuedBy: "admin" };

function connect(store: PeopleStore, who: typeof alice, client: "web" | "extension" = "web") {
  const { code } = store.invite({ ...who, ttlMs: 24 * HOUR });
  const claimed = store.claim(code, client, "Chrome on macOS");
  if (!claimed.ok) throw new Error(`claim failed: ${claimed.code}`);
  return claimed;
}

describe("personal tokens and invites", () => {
  it("issues a single-use invite, and its claim gives a token that checks as the person", () => {
    const { store } = setup();
    const { code, expires } = store.invite({ ...alice, ttlMs: 24 * HOUR });
    expect(code).toMatch(INVITE_CODE);
    expect(expires).toBe(new Date(T0 + 24 * HOUR).toISOString());
    const claimed = store.claim(code, "web", "Chrome on macOS");
    expect(claimed).toMatchObject({ ok: true, person: { userId: 101, login: "alice" } });
    if (!claimed.ok) return;
    expect(claimed.token).toMatch(PERSONAL_TOKEN);
    expect(store.check(claimed.token)).toEqual({ ok: true, person: claimed.person });
    expect(store.check(`Bearer ${claimed.token}`)).toEqual({ ok: false, code: "unauthorized" });
  });

  it("keeps hashes only: the file never holds a token's secret or an invite's code, and is private", () => {
    const { dir, store } = setup();
    const { code } = store.invite({ ...bob, ttlMs: HOUR });
    const claimed = connect(store, alice);
    const text = readFileSync(join(dir, PEOPLE_FILE), "utf8");
    expect(text).not.toContain(claimed.token.slice(-43));
    expect(text).not.toContain(code);
    expect(text).toContain(claimed.person.tokenId); // the id is public: audit and revoke name it
    expect(statSync(join(dir, PEOPLE_FILE)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("refuses a wrong secret for a known id after comparing it, and anything else not shaped as a token", () => {
    let compared = 0;
    const { store } = setup({
      equal: (a, b) => {
        compared++;
        return a.equals(b);
      },
    });
    const { token, person } = connect(store, alice);
    const wrong = `dwp_${person.tokenId}_${"A".repeat(43)}`;
    expect(store.check(wrong)).toEqual({ ok: false, code: "unauthorized" });
    expect(compared).toBe(1);
    expect(store.check(token)).toMatchObject({ ok: true });
    expect(compared).toBe(2);
    for (const other of [`dwp_${"B".repeat(12)}_${token.slice(-43)}`, "A".repeat(43), "", undefined, `${token}x`, token.slice(0, -1)])
      expect(store.check(other)).toEqual({ ok: false, code: "unauthorized" });
  });

  it("expires a token unused for the idle days, and keeps one in use alive", () => {
    const { store, clock } = setup({ idleDays: 90 });
    const used = connect(store, alice);
    const idle = connect(store, bob);
    clock.now = T0 + 80 * DAY;
    expect(store.check(used.token)).toMatchObject({ ok: true });
    clock.now = T0 + 92 * DAY;
    expect(store.check(used.token)).toMatchObject({ ok: true }); // used on day 80: 12 days idle
    expect(store.check(idle.token)).toEqual({ ok: false, code: "token_expired", person: { userId: 202, login: "bob", tokenId: idle.token.slice(4, 16) } });
    expect(store.check(idle.token)).toEqual({ ok: false, code: "unauthorized" }); // and gone
  });

  it("refuses an expired invite, a used one (again), and keeps one outstanding per person", () => {
    const { store, clock } = setup();
    const first = store.invite({ ...alice, ttlMs: 24 * HOUR });
    const second = store.invite({ ...alice, ttlMs: 24 * HOUR });
    expect(store.claim(first.code, "web", "x")).toEqual({ ok: false, code: "not_found" });
    expect(store.claim(second.code, "web", "x")).toMatchObject({ ok: true });
    expect(store.claim(second.code, "web", "x")).toEqual({ ok: false, code: "again", userId: 101, login: "alice" });
    const late = store.invite({ ...bob, ttlMs: HOUR });
    clock.now = T0 + HOUR + 1;
    expect(store.claim(late.code, "web", "x")).toEqual({ ok: false, code: "not_found" });
    clock.now = T0 + 25 * HOUR;
    expect(store.claim(second.code, "web", "x")).toEqual({ ok: false, code: "not_found" }); // past its expiry, forgotten
  });

  it("lists an invite as outstanding only until it expires", () => {
    const { store, clock } = setup();
    store.invite({ ...bob, ttlMs: HOUR });
    expect(store.list().invites).toMatchObject([{ userId: 202, login: "bob", used: false }]);
    clock.now = T0 + HOUR + 1; // nothing written since: the file still holds it
    expect(store.list().invites).toEqual([]);
  });

  it("survives a restart: a new store on the same file knows every token and invite", () => {
    const { store, reopen } = setup();
    const { token } = connect(store, alice);
    const { code } = store.invite({ ...bob, ttlMs: HOUR });
    const again = reopen();
    expect(again.check(token)).toMatchObject({ ok: true, person: { login: "alice" } });
    expect(again.claim(code, "extension", "y")).toMatchObject({ ok: true, person: { login: "bob" } });
  });
});

describe("revoking (R12)", () => {
  it("takes a token's descendants with it: what it minted, and the self-invite it has outstanding", () => {
    const { store } = setup();
    const a = connect(store, alice);
    const minted = store.invite({ ...alice, issuedBy: "alice", parent: a.person.tokenId, ttlMs: 10 * 60_000 })!;
    const b = store.claim(minted.code, "extension", "the extension");
    if (!b.ok) throw new Error("claim failed");
    const pending = store.invite({ ...alice, issuedBy: "alice", parent: b.person.tokenId, ttlMs: 10 * 60_000 })!;
    const other = connect(store, bob);
    expect(store.revokeToken(a.person.tokenId).sort()).toEqual([a.person.tokenId, b.person.tokenId].sort());
    expect(store.check(a.token)).toEqual({ ok: false, code: "unauthorized" });
    expect(store.check(b.token)).toEqual({ ok: false, code: "unauthorized" });
    expect(store.claim(pending.code, "web", "x")).toEqual({ ok: false, code: "not_found" });
    expect(store.check(other.token)).toMatchObject({ ok: true });
    expect(store.revokeToken("nosuchtokenx")).toEqual([]);
  });

  it("makes no self-invite for a token that's gone, or that is someone else's", () => {
    const { store } = setup();
    const a = connect(store, alice);
    const b = connect(store, bob);
    // Revoked while the request waited (on the audit log, say): the invite would outlive it.
    store.revokePerson(alice.userId);
    expect(store.invite({ ...alice, issuedBy: "alice", parent: a.person.tokenId, ttlMs: 10 * 60_000 })).toBeNull();
    expect(store.invite({ ...alice, issuedBy: "alice", parent: b.person.tokenId, ttlMs: 10 * 60_000 })).toBeNull();
    expect(store.list().invites).toEqual([]);
    expect(store.invite({ ...alice, ttlMs: 24 * HOUR })).not.toBeNull(); // the admin's needs no token
  });

  it("still reaches what a token minted after the token between them expired", () => {
    const { store, clock } = setup({ idleDays: 90 });
    const a = connect(store, alice);
    const mid = store.invite({ ...alice, issuedBy: "alice", parent: a.person.tokenId, ttlMs: 10 * 60_000 })!;
    const b = store.claim(mid.code, "extension", "the extension");
    if (!b.ok) throw new Error("claim failed");
    const low = store.invite({ ...alice, issuedBy: "alice", parent: b.person.tokenId, ttlMs: 10 * 60_000 })!;
    const c = store.claim(low.code, "web", "another browser");
    if (!c.ok) throw new Error("claim failed");
    clock.now = T0 + 80 * DAY;
    expect(store.check(a.token)).toMatchObject({ ok: true });
    expect(store.check(c.token)).toMatchObject({ ok: true });
    // b, idle, has a self-invite outstanding as it expires: it goes with b.
    const pending = store.invite({ ...alice, issuedBy: "alice", parent: b.person.tokenId, ttlMs: 30 * DAY })!;
    clock.now = T0 + 92 * DAY;
    expect(store.check(b.token)).toMatchObject({ ok: false, code: "token_expired" });
    expect(store.claim(pending.code, "web", "x")).toEqual({ ok: false, code: "not_found" });
    expect(store.revokeToken(a.person.tokenId).sort()).toEqual([a.person.tokenId, c.person.tokenId].sort());
    expect(store.check(c.token)).toEqual({ ok: false, code: "unauthorized" });
  });

  it("revokes a person: every token, and the admin's invite they haven't claimed, with or without a token", () => {
    const { store } = setup();
    const unclaimed = store.invite({ ...bob, ttlMs: 24 * HOUR });
    expect(store.revokePerson(bob.userId)).toEqual([]);
    expect(store.claim(unclaimed.code, "web", "x")).toEqual({ ok: false, code: "not_found" });
    const one = connect(store, alice);
    const two = connect(store, alice, "extension");
    const reinvite = store.invite({ ...alice, ttlMs: HOUR });
    expect(store.revokePerson(alice.userId).sort()).toEqual([one.person.tokenId, two.person.tokenId].sort());
    expect(store.check(one.token)).toEqual({ ok: false, code: "unauthorized" });
    expect(store.check(two.token)).toEqual({ ok: false, code: "unauthorized" });
    expect(store.claim(reinvite.code, "web", "x")).toEqual({ ok: false, code: "not_found" });
  });

  it("finds a person by login, whatever its case, from a token or an invite", () => {
    const { store } = setup();
    connect(store, alice);
    store.invite({ ...bob, ttlMs: HOUR });
    expect(store.userIdOf("ALICE")).toBe(101);
    expect(store.userIdOf("bob")).toBe(202);
    expect(store.userIdOf("carol")).toBeNull();
    const { person } = connect(store, alice, "extension");
    expect(store.ownerOf(person.tokenId)).toEqual({ userId: 101, login: "alice" });
    expect(store.ownerOf("nosuchtokenx")).toBeNull();
  });
});

describe("the claim limit (R8)", () => {
  it("answers bad codes with limited past the limit, while a valid invite still claims", () => {
    const { store, clock } = setup();
    const { code } = store.invite({ ...alice, ttlMs: HOUR });
    const answers = Array.from({ length: CLAIM_LIMIT + 5 }, () => store.claim("Z".repeat(22), "web", "x"));
    expect(answers.slice(0, CLAIM_LIMIT).every((a) => !a.ok && a.code === "not_found")).toBe(true);
    expect(answers.slice(CLAIM_LIMIT).every((a) => !a.ok && a.code === "limited")).toBe(true);
    expect(store.claim(code, "web", "x")).toMatchObject({ ok: true, person: { login: "alice" } });
    clock.now += 60_000;
    expect(store.claim("Z".repeat(22), "web", "x")).toEqual({ ok: false, code: "not_found" });
  });
});

describe("the file", () => {
  it("keeps nothing the disk refused: a claim or a day's use that couldn't be saved didn't happen", () => {
    const { dir, store, reopen, clock } = setup();
    const a = connect(store, alice);
    const { code } = store.invite({ ...bob, ttlMs: 48 * HOUR });
    clock.now = T0 + DAY;
    chmodSync(dir, 0o500); // the disk refuses every write, as when it's full
    try {
      expect(() => store.claim(code, "web", "x")).toThrow(/EACCES/);
      expect(() => store.check(a.token)).toThrow(/EACCES/);
    } finally {
      chmodSync(dir, 0o700);
    }
    // The invite is still unused, and the day's use is saved when it next can be.
    expect(store.claim(code, "web", "x")).toMatchObject({ ok: true });
    expect(store.check(a.token)).toMatchObject({ ok: true });
    const saved = JSON.parse(readFileSync(join(dir, PEOPLE_FILE), "utf8"));
    expect(saved.tokens.find((t: { id: string }) => t.id === a.person.tokenId).lastUsed).toBe("2026-12-14");
    expect(reopen().list()).toEqual(store.list());
  });

  it("survives a disk that writes a little at a time: what it reports saved, a reopen reads", () => {
    const dir = mkdtempSync(join(tmpdir(), "docsworth-people-"));
    dirs.push(dir);
    const write = (fd: number, buf: Buffer, off: number, len: number) => writeSync(fd, buf, off, Math.min(len, 20));
    const store = new PeopleStore(dir, { idleDays: 90, clock: () => T0, write });
    const a = connect(store, alice);
    connect(store, bob);
    store.revokeToken(a.person.tokenId);
    let reopened!: PeopleStore;
    expect(() => (reopened = new PeopleStore(dir, { idleDays: 90, clock: () => T0 }))).not.toThrow();
    expect(reopened.list()).toEqual(store.list());
    expect(reopened.list().tokens.map((t) => t.login)).toEqual(["bob"]);
  });

  it("refuses a people file others can read, and one it can't read, saying what to do", () => {
    const { dir, store } = setup();
    connect(store, alice);
    const file = join(dir, PEOPLE_FILE);
    chmodSync(file, 0o644);
    expect(() => new PeopleStore(dir, { idleDays: 90 })).toThrow(PeopleError);
    expect(() => new PeopleStore(dir, { idleDays: 90 })).toThrow(/can be read by other users; run `chmod 600/);
    chmodSync(file, 0o600);
    writeFileSync(file, "{ not json");
    expect(() => new PeopleStore(dir, { idleDays: 90 })).toThrow(PeopleError);
    expect(() => new PeopleStore(dir, { idleDays: 90 })).toThrow(`${file} isn't a people file this Docsworth can read`);
  });
});
