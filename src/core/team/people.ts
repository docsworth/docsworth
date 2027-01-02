import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { UserError } from "../errors.js";
import { guestLabel, guestName } from "../guest.js";
import { ensurePrivateDir, type Kept, readPrivateFile } from "../serve/private-file.js";
import { writeAtomic } from "../service/paths.js";

// Team mode's people: the personal tokens a team server accepts, and the invites that make
// them. One file in the service's state directory, written only by the server.
//
// - A token is `dwp_<id>_<secret>`. The id is public (audit, listing and revoking name it); the
//   secret is kept only as its SHA-256. A 256-bit random secret can't be guessed, so a slow
//   hash would protect nothing more. The hashes are compared in constant time.
// - A token belongs to one client (a browser, the extension), bound to the person's GitHub user
//   id, never their login: a renamed person keeps it, and whoever takes up the old login doesn't.
// - An invite is a 128-bit code, kept as its SHA-256, used once, until it expires. One is
//   outstanding per person. A used code's hash is kept until its expiry, so a second claim can
//   be told from a stranger's guess: the link reached someone else first, or came back from
//   history.
// - A token records the token whose self-invite made it (`parent`). Revoking a token revokes
//   what it minted, so someone who claimed an intercepted invite can't keep a second token. A
//   token that expires hands what it minted to its own parent, so that still holds after it.
// - A guest is someone with no GitHub account, let in by the admin by name. GitHub can't say who
//   they are or that they've left, so each has an end, and the repositories they're let into. Their
//   tokens and invites are kept apart in the file (`guests`): a Docsworth that knows no guests keeps
//   them there, and takes none of them for a person on GitHub.
// - A change is made to a copy, saved, and only then kept: one the disk refused didn't happen.

export const PEOPLE_FILE = "people.json";
/** `dwp_`, a 12-character id (9 random bytes) and a 43-character secret (32), base64url. */
export const PERSONAL_TOKEN = /^dwp_([A-Za-z0-9_-]{12})_([A-Za-z0-9_-]{43})$/;
/** 16 random bytes, base64url: the shape of `docsworth serve`'s single-use codes too. */
export const INVITE_CODE = /^[A-Za-z0-9_-]{22}$/;
/** Failed claims a minute before a bad code is answered `limited` (a valid one still claims). */
export const CLAIM_LIMIT = 30;
const MINUTE = 60_000;
const DAY = 86_400_000;

export class PeopleError extends UserError {}

export type ClientKind = "web" | "extension";

/** Someone on GitHub, by the id their account keeps: a login can pass to someone else. */
export interface OnGitHub {
  userId: number;
  login: string;
  guest?: undefined;
}
/** Someone with no GitHub account, whom the admin let in by name. The id is theirs alone, and stays theirs when they're renewed. */
export interface AsGuest {
  guest: { id: string; name: string };
  userId?: undefined;
  login?: undefined;
}
export type Who = OnGitHub | AsGuest;

/** Who a request is from, and which of their tokens. */
export type Person = Who & { tokenId: string };

/** What a person is counted and kept by: no guest's is an account's. */
export const whoKey = (w: Who): string => (w.guest ? `guest:${w.guest.id}` : `github:${w.userId}`);
/** A person as the admin and the log are told of them. */
export const nameFor = (w: Who): string => (w.guest ? guestLabel(w.guest.name) : `@${w.login}`);

/** A guest, as the admin let them in. */
export interface Guest {
  id: string;
  name: string;
  /** The GitHub repositories (`owner/name`, lowercase) they may read, where each takes guests: never the registry's name for one, which can be given to another. */
  repos: string[];
  since: string;
  /** Who let them in last, and until when. */
  by: string;
  until: string;
}

/** Whose an entry is: an account, or a guest by id alone, whose name is with the guest. */
type Subject = OnGitHub | { guest: string; userId?: undefined; login?: undefined };

type TokenEntry = Subject & {
  id: string;
  /** SHA-256 of the secret, hex. */
  hash: string;
  client: ClientKind;
  label: string;
  created: string;
  invitedBy: string;
  /** The token whose self-invite made this one, or null for the admin's invite. */
  parent: string | null;
  /** The day (UTC) it was last used: idle expiry counts from the start of that day. */
  lastUsed: string;
};

type InviteEntry = Subject & {
  /** SHA-256 of the code, hex. */
  hash: string;
  expires: string;
  issuedBy: string;
  parent: string | null;
  used: boolean;
};

interface PeopleData {
  tokens: TokenEntry[];
  invites: InviteEntry[];
  guests: Guest[];
}

/** On disk: guests and all that's theirs in a part of their own, there once anyone is one. */
interface PeopleFile {
  v: 1;
  tokens: TokenEntry[];
  invites: InviteEntry[];
  guests?: { people: Guest[]; tokens: TokenEntry[]; invites: InviteEntry[] };
}

export type Check =
  | { ok: true; person: Person }
  | { ok: false; code: "unauthorized" }
  /** `ended`: it's a guest's, whose time is over; else it went unused too long. */
  | { ok: false; code: "token_expired"; person: Person; ended?: true };
export type Claim =
  | { ok: true; token: string; person: Person }
  | { ok: false; code: "not_found" | "limited" }
  /** A guest's invite, taken by something other than a browser: it's still good. */
  | { ok: false; code: "browser_only" }
  /** A used invite presented again: whose it was, for the record. */
  | ({ ok: false; code: "again" } & Who);

/** What `service people` shows: never a hash, a secret or a code. */
export interface Listing {
  tokens: (Who & Omit<TokenEntry, "hash" | keyof OnGitHub>)[];
  invites: (Who & Omit<InviteEntry, "hash" | keyof OnGitHub>)[];
}

export interface PeopleOptions {
  idleDays: number;
  clock?: () => number;
  random?: (n: number) => Buffer;
  /** For tests: the comparison of two hashes (timingSafeEqual). */
  equal?: (a: Buffer, b: Buffer) => boolean;
  /** For tests: the file's writes (writeSync), to stand for a disk that writes a little at a time. */
  write?: (fd: number, buf: Buffer, off: number, len: number) => number;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const live = (i: InviteEntry, now: number) => Date.parse(i.expires) > now;

/** Forgets invites past their expiry, used or not. */
function prune(d: PeopleData, now: number): void {
  d.invites = d.invites.filter((i) => live(i, now));
}

/** What an entry of `who`'s names them by. */
const subjectOf = (who: Who): Subject => (who.guest ? { guest: who.guest.id } : { userId: who.userId, login: who.login });
const isOf = (e: Subject, who: Who): boolean => (who.guest ? e.guest === who.guest.id : e.guest === undefined && e.userId === who.userId);
/** Two spellings of one guest's name. */
const sameName = (a: string, b: string) => guestName(a).toLowerCase() === guestName(b).toLowerCase();

type InviteArgs = Who & {
  ttlMs: number;
  issuedBy: string;
};

function parse(file: string, text: string): PeopleData {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  const d = data as Partial<PeopleFile> | null;
  const g = d?.guests;
  if (!d || d.v !== 1 || !Array.isArray(d.tokens) || !Array.isArray(d.invites) || (g !== undefined && !(Array.isArray(g?.people) && Array.isArray(g.tokens) && Array.isArray(g.invites))))
    throw new PeopleError(`${file} isn't a people file this Docsworth can read; move it aside to start over (everyone then needs a new invite)`);
  return { tokens: [...d.tokens, ...(g?.tokens ?? [])], invites: [...d.invites, ...(g?.invites ?? [])], guests: g?.people ?? [] };
}

function fileOf({ tokens, invites, guests }: PeopleData): PeopleFile {
  const part = <T extends Subject>(xs: T[], theirs: boolean) => xs.filter((x) => (x.guest !== undefined) === theirs);
  const theirs = { people: guests, tokens: part(tokens, true), invites: part(invites, true) };
  const any = theirs.people.length || theirs.tokens.length || theirs.invites.length;
  return { v: 1, tokens: part(tokens, false), invites: part(invites, false), ...(any ? { guests: theirs } : {}) };
}

export class PeopleStore {
  readonly file: string;
  private data: PeopleData;
  private readonly kept: Kept;
  private readonly clock: () => number;
  private readonly random: (n: number) => Buffer;
  private readonly equal: (a: Buffer, b: Buffer) => boolean;
  private failures = { since: Number.NEGATIVE_INFINITY, count: 0 };

  constructor(
    private readonly dir: string,
    private readonly opts: PeopleOptions,
  ) {
    this.file = join(dir, PEOPLE_FILE);
    this.kept = { what: "the team's people file", fix: `run \`chmod 600 ${this.file}\` if no one else could have read it, else revoke everyone and invite them again`, error: PeopleError };
    this.clock = opts.clock ?? Date.now;
    this.random = opts.random ?? randomBytes;
    this.equal = opts.equal ?? timingSafeEqual;
    ensurePrivateDir(dir, this.kept);
    const text = readPrivateFile(this.file, this.kept);
    this.data = text === null ? { tokens: [], invites: [], guests: [] } : parse(this.file, text);
  }

  /**
   * Makes a change to a copy of the file, writes the copy whole and atomically, and only then
   * keeps it. A write the disk refuses (full, say) throws, and the change didn't happen: an
   * invite stays unused, a day's use is saved on the next check. Every change is synchronous, so
   * none interleaves.
   */
  private change<T>(f: (d: PeopleData) => T): T {
    const next = structuredClone(this.data);
    const out = f(next);
    ensurePrivateDir(this.dir, this.kept);
    writeAtomic(this.file, `${JSON.stringify(fileOf(next), null, 2)}\n`, 0o600, this.opts.write);
    this.data = next;
    return out;
  }

  /** Whose an entry is. A guest's entry whose guest is gone is no one's: revoking takes both, so only a file changed by hand has one. */
  private whoOf(e: Subject): Who | null {
    if (e.guest === undefined) return { userId: e.userId, login: e.login };
    const g = this.data.guests.find((x) => x.id === e.guest);
    return g ? { guest: { id: g.id, name: g.name } } : null;
  }

  /** The guest with this id, as let in now: what they may read is asked here each time, never kept. */
  guest(id: string): Guest | null {
    return this.data.guests.find((g) => g.id === id) ?? null;
  }

  /** The guest `id` while they're let in: null once revoked, or their time is over. */
  letInNow(id: string): Guest | null {
    const g = this.guest(id);
    return g && !this.ended(g) ? g : null;
  }

  /** Whether the guest's time is over. */
  ended(g: Pick<Guest, "until">): boolean {
    return !(Date.parse(g.until) > this.clock());
  }

  /** Every guest, those whose time is over too: kept until they're revoked, so that one renewed is the same person. */
  guests(): Guest[] {
    return structuredClone(this.data.guests);
  }

  guestNamed(name: string): Guest | null {
    return this.data.guests.find((g) => sameName(g.name, name)) ?? null;
  }

  newGuestId(): string {
    return this.random(8).toString("hex");
  }

  /**
   * Lets in the guest `id`, for `days` from now, with an invite; or renews them, where they're one already: the same
   * person, with these repositories and this end, whose browsers stay connected. One whose time was over comes
   * back with none of them: `ended`, their tokens. Null where that isn't so any more (`renews`), since this waited on the audit
   * log: the name is another guest's, or the one to renew was revoked, whose comments a new one must not be given.
   */
  letIn(args: { id: string; renews: boolean; name: string; repos: readonly string[]; days: number; ttlMs: number; issuedBy: string }): { guest: Guest; code: string; expires: string; ended: string[] } | null {
    const now = this.clock();
    const there = this.guestNamed(args.name);
    if (args.renews ? there?.id !== args.id : there) return null;
    const guest: Guest = {
      id: args.id,
      name: there?.name ?? guestName(args.name),
      repos: args.repos.map((r) => r.toLowerCase()),
      since: there?.since ?? new Date(now).toISOString(),
      by: args.issuedBy,
      until: new Date(now + args.days * DAY).toISOString(),
    };
    const over = there !== null && this.ended(there);
    const ended = over ? this.data.tokens.filter((t) => t.guest === guest.id).map((t) => t.id) : [];
    const code = this.random(16).toString("base64url");
    // The link never outlives what it's for.
    const expires = new Date(Math.min(now + args.ttlMs, Date.parse(guest.until))).toISOString();
    return this.change((d) => {
      prune(d, now);
      if (over) d.tokens = d.tokens.filter((t) => t.guest !== guest.id);
      d.guests = [...d.guests.filter((g) => g.id !== guest.id), guest];
      d.invites = d.invites.filter((i) => i.guest !== guest.id || (i.used && !over));
      d.invites.push({ hash: sha256(code), guest: guest.id, expires, issuedBy: args.issuedBy, parent: null, used: false });
      return { guest, code, expires, ended };
    });
  }

  /** Ends a guest's access now, and forgets them: a later guest of that name is someone else. */
  revokeGuest(id: string): string[] {
    const gone = this.data.tokens.filter((t) => t.guest === id).map((t) => t.id);
    this.change((d) => {
      d.tokens = d.tokens.filter((t) => t.guest !== id);
      d.invites = d.invites.filter((i) => i.guest !== id);
      d.guests = d.guests.filter((g) => g.id !== id);
    });
    return gone;
  }

  /**
   * A new invite for a person, replacing any they have outstanding. A self-invite (`parent`, the
   * token asking) is made only while that token is still the person's: one revoked while the
   * request waited on the audit log makes none (null), or it would outlive the revoke.
   */
  invite(args: InviteArgs & { parent?: null }): { code: string; expires: string };
  invite(args: InviteArgs & { parent: string }): { code: string; expires: string } | null;
  invite(args: InviteArgs & { parent?: string | null }): { code: string; expires: string } | null {
    const now = this.clock();
    const parent = args.parent ?? null;
    if (parent !== null && !this.data.tokens.some((t) => t.id === parent && isOf(t, args))) return null;
    // A guest's own link never outlives them.
    const g = args.guest ? this.guest(args.guest.id) : null;
    if (args.guest && (!g || this.ended(g))) return null;
    const code = this.random(16).toString("base64url");
    const expires = new Date(Math.min(now + args.ttlMs, g ? Date.parse(g.until) : Infinity)).toISOString();
    return this.change((d) => {
      prune(d, now);
      d.invites = d.invites.filter((i) => i.used || !isOf(i, args));
      d.invites.push({ hash: sha256(code), ...subjectOf(args), expires, issuedBy: args.issuedBy, parent, used: false });
      return { code, expires };
    });
  }

  /**
   * Trades an invite's code for a new token, once. A valid code is looked up before the limit
   * is counted, so a flood of bad codes can't stop anyone joining. The lookup compares SHA-256
   * hashes, so how long it takes says nothing about any code.
   */
  claim(code: string, client: ClientKind, label: string): Claim {
    const now = this.clock();
    const hash = INVITE_CODE.test(code) ? sha256(code) : null;
    const invite = hash === null ? undefined : this.data.invites.find((i) => i.hash === hash && live(i, now));
    const who = invite ? this.whoOf(invite) : null;
    const over = who?.guest !== undefined && this.ended(this.guest(who.guest.id)!);
    if (invite && !invite.used && who && !over) {
      // Before it's used: a guest who tries the extension has the link for their browser still.
      if (who.guest && client !== "web") return { ok: false, code: "browser_only" };
      const id = this.random(9).toString("base64url");
      const secret = this.random(32).toString("base64url");
      const entry: TokenEntry = {
        id,
        hash: sha256(secret),
        ...subjectOf(who),
        client,
        label: label.slice(0, 80),
        created: new Date(now).toISOString(),
        invitedBy: invite.issuedBy,
        parent: invite.parent,
        lastUsed: dayOf(now),
      };
      this.change((d) => {
        d.invites.find((i) => i.hash === hash)!.used = true;
        d.tokens.push(entry);
        prune(d, now);
      });
      return { ok: true, token: `dwp_${id}_${secret}`, person: { ...who, tokenId: id } };
    }
    // A failed claim writes nothing, so a flood of bad codes can't wear the disk either.
    if (now - this.failures.since >= MINUTE) this.failures = { since: now, count: 0 };
    this.failures.count++;
    if (this.failures.count > CLAIM_LIMIT) return { ok: false, code: "limited" };
    return invite?.used && who ? { ok: false, code: "again", ...who } : { ok: false, code: "not_found" };
  }

  /** Who a bearer token is, or why not. A token idle past the limit, or whose guest's time is over, is removed as it's refused, saying whose it was. */
  check(bearer: string | undefined): Check {
    const m = PERSONAL_TOKEN.exec(bearer ?? "");
    const entry = m ? this.data.tokens.find((t) => t.id === m[1]) : undefined;
    if (!m || !entry) return { ok: false, code: "unauthorized" };
    if (!this.equal(Buffer.from(entry.hash, "hex"), Buffer.from(sha256(m[2]!), "hex"))) return { ok: false, code: "unauthorized" };
    const now = this.clock();
    const who = this.whoOf(entry);
    if (!who) return { ok: false, code: "unauthorized" };
    const person: Person = { ...who, tokenId: entry.id };
    const ended = who.guest !== undefined && this.ended(this.guest(who.guest.id)!);
    if (ended || now - Date.parse(`${entry.lastUsed}T00:00:00Z`) > this.opts.idleDays * DAY) {
      this.change((d) => {
        d.tokens = d.tokens.filter((t) => t.id !== entry.id);
        // What it minted passes to its own parent, so revoking an ancestor still reaches it;
        // a self-invite it has outstanding goes with it.
        for (const t of d.tokens) if (t.parent === entry.id) t.parent = entry.parent;
        d.invites = d.invites.filter((i) => i.parent !== entry.id);
      });
      return { ok: false, code: "token_expired", person, ...(ended ? { ended: true as const } : {}) };
    }
    const today = dayOf(now);
    if (entry.lastUsed !== today)
      this.change((d) => {
        d.tokens.find((t) => t.id === entry.id)!.lastUsed = today;
      });
    return { ok: true, person };
  }

  /** Revokes a token and every token minted from it, with their outstanding self-invites. */
  revokeToken(id: string): string[] {
    if (!this.data.tokens.some((t) => t.id === id)) return [];
    const gone = new Set([id]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const t of this.data.tokens)
        if (t.parent !== null && gone.has(t.parent) && !gone.has(t.id)) {
          gone.add(t.id);
          grew = true;
        }
    }
    this.change((d) => {
      d.tokens = d.tokens.filter((t) => !gone.has(t.id));
      d.invites = d.invites.filter((i) => i.parent === null || !gone.has(i.parent));
    });
    return [...gone];
  }

  /** Revokes a person on GitHub: every token of theirs, and every invite outstanding for them. */
  revokePerson(userId: number): string[] {
    const gone = this.data.tokens.filter((t) => t.userId === userId).map((t) => t.id);
    this.change((d) => {
      d.tokens = d.tokens.filter((t) => t.userId !== userId);
      d.invites = d.invites.filter((i) => i.userId !== userId);
    });
    return gone;
  }

  /** Whose a token is, if it exists. */
  ownerOf(tokenId: string): Who | null {
    const t = this.data.tokens.find((e) => e.id === tokenId);
    return t ? this.whoOf(t) : null;
  }

  /** The user id a login names, by a token or an invite of theirs (any case), if any. */
  userIdOf(login: string): number | null {
    const l = login.toLowerCase();
    return [...this.data.tokens, ...this.data.invites].find((e) => e.login?.toLowerCase() === l)?.userId ?? null;
  }

  /** Records a person's current login, read from GitHub by their id (they may have renamed). */
  seen(userId: number, login: string): void {
    const stale = (e: Subject): e is Subject & OnGitHub => e.guest === undefined && e.userId === userId && e.login !== login;
    if (![...this.data.tokens, ...this.data.invites].some(stale)) return;
    this.change((d) => {
      for (const e of [...d.tokens, ...d.invites]) if (stale(e)) e.login = login;
    });
  }

  list(): Listing {
    const now = this.clock();
    // Each with whom it's of, in full: an entry of no one's isn't listed.
    const shown = <T extends Subject & { hash: string }>(xs: readonly T[]) =>
      xs.flatMap((x) => {
        const { hash: _, guest: __, userId: ___, login: ____, ...rest } = x;
        const who = this.whoOf(x);
        return who ? [{ ...who, ...rest }] : [];
      });
    return { tokens: shown(this.data.tokens), invites: shown(this.data.invites.filter((i) => !i.used && live(i, now))) };
  }
}
