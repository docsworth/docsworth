import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GUEST_NAME, guestName } from "../src/core/guest.js";
import { PEOPLE_FILE, PeopleStore } from "../src/core/team/people.js";

// Guests in team mode's people file: someone with no GitHub account, let in by name until a day, into some
// repositories. Renewed by the same name, they stay the same person; past their end nothing of theirs works, and
// nothing old comes back with a renewal; revoked, they're forgotten. An older Docsworth is left a file it can work with.

const DAY = 86_400_000;
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-31T10:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "docsworth-guests-"));
  dirs.push(dir);
  const clock = { now: T0 };
  const open = () => new PeopleStore(dir, { idleDays: 400, clock: () => clock.now });
  const store = open();
  const letIn = (name = "Sam Lee", o: { days?: number; repos?: string[]; ttlMs?: number; id?: string } = {}) =>
    store.letIn({ id: o.id ?? store.guestNamed(name)?.id ?? store.newGuestId(), renews: store.guestNamed(name) !== null, name, repos: o.repos ?? ["Acme/Knowledge"], days: o.days ?? 90, ttlMs: o.ttlMs ?? 24 * HOUR, issuedBy: "admin" })!;
  const claim = (code: string, client: "web" | "extension" = "web") => store.claim(code, client, "Safari");
  const connect = (name?: string, o?: Parameters<typeof letIn>[1]) => {
    const r = claim(letIn(name, o).code);
    if (!r.ok) throw new Error(r.code);
    return r;
  };
  return { dir, clock, store, open, letIn, claim, connect, file: () => JSON.parse(readFileSync(join(dir, PEOPLE_FILE), "utf8")) };
}

describe("a guest", () => {
  it("is let in by name, and their token checks as them: no account, and no login", () => {
    const t = setup();
    const { guest, code } = t.letIn();
    expect(guest).toEqual({ id: expect.stringMatching(/^[0-9a-f]{16}$/), name: "Sam Lee", repos: ["acme/knowledge"], since: new Date(T0).toISOString(), by: "admin", until: new Date(T0 + 90 * DAY).toISOString() });
    const r = t.claim(code);
    expect(r).toEqual({ ok: true, token: expect.stringMatching(/^dwp_/), person: { guest: { id: guest.id, name: "Sam Lee" }, tokenId: expect.any(String) } });
    expect(r.ok && t.store.check(r.token)).toEqual({ ok: true, person: r.ok && r.person });
    expect(t.open().guests()).toEqual([guest]);
  });

  it("renewed by the same name, however it's spaced or capitalised, is the same one, and stays connected", () => {
    const t = setup();
    const { token, person } = t.connect();
    t.clock.now += 80 * DAY;
    const again = t.letIn("  sam   LEE ", { repos: ["acme/other"], days: 30 });
    expect(again.guest).toMatchObject({ id: person.guest!.id, name: "Sam Lee", repos: ["acme/other"], since: new Date(T0).toISOString(), until: new Date(t.clock.now + 30 * DAY).toISOString() });
    expect(t.store.check(token)).toMatchObject({ ok: true });
    expect(t.store.guests()).toHaveLength(1);
  });

  it("past their end is refused, and what was theirs stays ended when they're renewed, looked at in between or not", () => {
    for (const looked of [true, false]) {
      const t = setup();
      const { token } = t.connect("Sam Lee", { days: 10 });
      const unused = t.letIn("Sam Lee", { days: 10 });
      t.clock.now += 10 * DAY;
      if (looked) {
        expect(t.store.check(token)).toMatchObject({ ok: false, code: "token_expired", ended: true, person: { guest: { name: "Sam Lee" } } });
        expect(t.store.check(token)).toEqual({ ok: false, code: "unauthorized" });
        expect(t.claim(unused.code)).toEqual({ ok: false, code: "not_found" });
      }
      const renewed = t.letIn("Sam Lee");
      expect(renewed.ended).toEqual(looked ? [] : [token.slice(4, 16)]);
      expect(renewed.guest.since).toBe(new Date(T0).toISOString());
      expect(t.store.check(token), `looked: ${looked}`).toEqual({ ok: false, code: "unauthorized" });
      expect(t.claim(unused.code)).toEqual({ ok: false, code: "not_found" });
      expect(t.claim(renewed.code)).toMatchObject({ ok: true });
    }
  });

  it("is let in to the last second, and not after it", () => {
    const t = setup();
    const { token, person } = t.connect("Sam Lee", { days: 1 });
    t.clock.now = T0 + DAY - 1;
    expect(t.store.letInNow(person.guest!.id)).not.toBeNull();
    expect(t.store.check(token)).toMatchObject({ ok: true });
    t.clock.now = T0 + DAY;
    expect(t.store.letInNow(person.guest!.id)).toBeNull();
    expect(t.store.check(token)).toMatchObject({ ok: false });
  });

  it("has no link that outlives them: neither the admin's, nor one of their own", () => {
    const t = setup();
    expect(t.letIn("Sam Lee", { days: 1, ttlMs: 7 * DAY }).expires).toBe(new Date(T0 + DAY).toISOString());
    const { person } = t.connect("Sam Lee", { days: 1 });
    t.clock.now = T0 + DAY - 60_000;
    const self = { guest: person.guest!, ttlMs: 10 * 60_000, issuedBy: "Sam Lee (guest)", parent: person.tokenId };
    expect(t.store.invite(self)!.expires).toBe(new Date(T0 + DAY).toISOString());
    t.clock.now = T0 + DAY;
    expect(t.store.invite(self)).toBeNull();
  });

  it("revoked, is forgotten with all they connected, and the next of that name is someone else", () => {
    const t = setup();
    const { token, person } = t.connect();
    const self = t.store.invite({ guest: person.guest!, ttlMs: HOUR, issuedBy: "x", parent: person.tokenId })!;
    const second = t.claim(self.code);
    expect(t.store.revokeGuest(person.guest!.id).sort()).toEqual([person.tokenId, second.ok && second.person.tokenId].sort());
    expect(t.store.check(token)).toEqual({ ok: false, code: "unauthorized" });
    expect(t.store.guests()).toEqual([]);
    expect(t.letIn().guest.id).not.toBe(person.guest!.id);
  });

  it("isn't let in over another of that name who was, or renewed once revoked, while that waited to be recorded", () => {
    const t = setup();
    const id = "a".repeat(16);
    const again = { name: "Sam Lee", repos: [], days: 1, ttlMs: HOUR, issuedBy: "admin" };
    t.letIn("Sam Lee", { id });
    expect(t.store.letIn({ ...again, id: "b".repeat(16), renews: false })).toBeNull();
    t.store.revokeGuest(id);
    // Else the next of that name would be the one revoked, whose comments are theirs to edit.
    expect(t.store.letIn({ ...again, id, renews: true })).toBeNull();
    expect(t.store.guests()).toEqual([]);
  });

  it("connects a browser only: the extension is told so, and the link still works", () => {
    const t = setup();
    const { code } = t.letIn();
    expect(t.claim(code, "extension")).toEqual({ ok: false, code: "browser_only" });
    const r = t.claim(code);
    expect(r).toMatchObject({ ok: true });
    const self = t.store.invite({ guest: r.ok ? r.person.guest! : (null as never), ttlMs: HOUR, issuedBy: "x", parent: r.ok ? r.person.tokenId : "" })!;
    expect(t.claim(self.code, "extension")).toEqual({ ok: false, code: "browser_only" });
    expect(t.claim(self.code)).toMatchObject({ ok: true });
  });
});

describe("the file, with guests in it", () => {
  it("is as it was while there are none", () => {
    const t = setup();
    t.store.invite({ userId: 101, login: "alice", ttlMs: HOUR, issuedBy: "admin" });
    expect(Object.keys(t.file())).toEqual(["v", "tokens", "invites"]);
  });

  it("keeps all that's theirs apart, so an older Docsworth lists and revokes its people, lets in no guest, and keeps them", () => {
    const t = setup();
    const { token } = t.connect();
    t.letIn("Ana");
    t.store.invite({ userId: 101, login: "alice", ttlMs: HOUR, issuedBy: "admin" });
    const file = t.file();
    // All that 0.10.0 reads: every entry there has a login, which it lowers the case of, and an account's id.
    expect(file.v).toBe(1);
    expect([...file.tokens, ...file.invites].map((e: { login: string; userId: number }) => [e.login.toLowerCase(), e.userId])).toEqual([["alice", 101]]);
    expect(JSON.stringify([file.tokens, file.invites])).not.toContain(token.slice(4, 16));
    // It writes back what it doesn't know.
    writeFileSync(join(t.dir, PEOPLE_FILE), JSON.stringify({ ...file, tokens: [], invites: [] }));
    expect(t.open().check(token)).toMatchObject({ ok: true, person: { guest: { name: "Sam Lee" } } });
  });

  it("is refused where its guests aren't ones", () => {
    const t = setup();
    writeFileSync(join(t.dir, PEOPLE_FILE), JSON.stringify({ v: 1, tokens: [], invites: [], guests: { people: [] } }), { mode: 0o600 });
    expect(() => t.open()).toThrow("isn't a people file this Docsworth can read");
  });
});

describe("a guest's name", () => {
  it("is words a person reads as they are", () => {
    for (const ok of ["Sam Lee", "José-María O'Brien", "李小龍", "J. R. R. Tolkien, Jr.", "0xalice", "a".repeat(60)]) expect(GUEST_NAME.test(ok), ok).toBe(true);
    expect(guestName("  Zoe\u0301   Lee ")).toBe("Zo\u00e9 Lee");
  });

  it("is refused where it could pass for a login or for `(guest)`, or holds what doesn't show", () => {
    const hidden = [0x200b, 0x202e, 0x2066, 0x3164, 0x115f, 0x00ad, 0xfe0f, 0xe0041].map((c) => `Sam${String.fromCodePoint(c)}Lee`);
    for (const no of ["", " ", "@alice", "Sam (guest)", "Sam\nLee", "Sam\tLee", "-Sam", "<b>", "`x`", "a".repeat(61), ...hidden]) expect(GUEST_NAME.test(no), JSON.stringify(no)).toBe(false);
  });
});
