import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { UserError } from "../errors.js";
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

/** Who a request is from: the person, by user id, and which of their tokens. */
export interface Person {
  userId: number;
  login: string;
  tokenId: string;
}

interface TokenEntry {
  id: string;
  /** SHA-256 of the secret, hex. */
  hash: string;
  userId: number;
  login: string;
  client: ClientKind;
  label: string;
  created: string;
  invitedBy: string;
  /** The token whose self-invite made this one, or null for the admin's invite. */
  parent: string | null;
  /** The day (UTC) it was last used: idle expiry counts from the start of that day. */
  lastUsed: string;
}

interface InviteEntry {
  /** SHA-256 of the code, hex. */
  hash: string;
  userId: number;
  login: string;
  expires: string;
  issuedBy: string;
  parent: string | null;
  used: boolean;
}

interface PeopleFile {
  v: 1;
  tokens: TokenEntry[];
  invites: InviteEntry[];
}

export type Check = { ok: true; person: Person } | { ok: false; code: "unauthorized" } | { ok: false; code: "token_expired"; person: Person };
export type Claim =
  | { ok: true; token: string; person: Person }
  | { ok: false; code: "not_found" | "limited" }
  /** A used invite presented again: whose it was, for the record. */
  | { ok: false; code: "again"; userId: number; login: string };

/** What `service people` shows: never a hash, a secret or a code. */
export interface Listing {
  tokens: Omit<TokenEntry, "hash">[];
  invites: Omit<InviteEntry, "hash">[];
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
function prune(d: PeopleFile, now: number): void {
  d.invites = d.invites.filter((i) => live(i, now));
}

interface InviteArgs {
  userId: number;
  login: string;
  ttlMs: number;
  issuedBy: string;
}

function parse(file: string, text: string): PeopleFile {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  const d = data as Partial<PeopleFile> | null;
  if (!d || d.v !== 1 || !Array.isArray(d.tokens) || !Array.isArray(d.invites))
    throw new PeopleError(`${file} isn't a people file this Docsworth can read; move it aside to start over (everyone then needs a new invite)`);
  return d as PeopleFile;
}

export class PeopleStore {
  readonly file: string;
  private data: PeopleFile;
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
    this.data = text === null ? { v: 1, tokens: [], invites: [] } : parse(this.file, text);
  }

  /**
   * Makes a change to a copy of the file, writes the copy whole and atomically, and only then
   * keeps it. A write the disk refuses (full, say) throws, and the change didn't happen: an
   * invite stays unused, a day's use is saved on the next check. Every change is synchronous, so
   * none interleaves.
   */
  private change<T>(f: (d: PeopleFile) => T): T {
    const next = structuredClone(this.data);
    const out = f(next);
    ensurePrivateDir(this.dir, this.kept);
    writeAtomic(this.file, `${JSON.stringify(next, null, 2)}\n`, 0o600, this.opts.write);
    this.data = next;
    return out;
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
    if (parent !== null && !this.data.tokens.some((t) => t.id === parent && t.userId === args.userId)) return null;
    const code = this.random(16).toString("base64url");
    const expires = new Date(now + args.ttlMs).toISOString();
    return this.change((d) => {
      prune(d, now);
      d.invites = d.invites.filter((i) => i.used || i.userId !== args.userId);
      d.invites.push({ hash: sha256(code), userId: args.userId, login: args.login, expires, issuedBy: args.issuedBy, parent, used: false });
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
    if (invite && !invite.used) {
      const id = this.random(9).toString("base64url");
      const secret = this.random(32).toString("base64url");
      const entry: TokenEntry = {
        id,
        hash: sha256(secret),
        userId: invite.userId,
        login: invite.login,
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
      return { ok: true, token: `dwp_${id}_${secret}`, person: { userId: entry.userId, login: entry.login, tokenId: id } };
    }
    // A failed claim writes nothing, so a flood of bad codes can't wear the disk either.
    if (now - this.failures.since >= MINUTE) this.failures = { since: now, count: 0 };
    this.failures.count++;
    if (this.failures.count > CLAIM_LIMIT) return { ok: false, code: "limited" };
    return invite ? { ok: false, code: "again", userId: invite.userId, login: invite.login } : { ok: false, code: "not_found" };
  }

  /** Who a bearer token is, or why not. A token idle past the limit is removed as it's refused, saying whose it was. */
  check(bearer: string | undefined): Check {
    const m = PERSONAL_TOKEN.exec(bearer ?? "");
    const entry = m ? this.data.tokens.find((t) => t.id === m[1]) : undefined;
    if (!m || !entry) return { ok: false, code: "unauthorized" };
    if (!this.equal(Buffer.from(entry.hash, "hex"), Buffer.from(sha256(m[2]!), "hex"))) return { ok: false, code: "unauthorized" };
    const now = this.clock();
    const person = { userId: entry.userId, login: entry.login, tokenId: entry.id };
    if (now - Date.parse(`${entry.lastUsed}T00:00:00Z`) > this.opts.idleDays * DAY) {
      this.change((d) => {
        d.tokens = d.tokens.filter((t) => t.id !== entry.id);
        // What it minted passes to its own parent, so revoking an ancestor still reaches it;
        // a self-invite it has outstanding goes with it.
        for (const t of d.tokens) if (t.parent === entry.id) t.parent = entry.parent;
        d.invites = d.invites.filter((i) => i.parent !== entry.id);
      });
      return { ok: false, code: "token_expired", person };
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

  /** Revokes a person: every token of theirs, and every invite outstanding for them. */
  revokePerson(userId: number): string[] {
    const gone = this.data.tokens.filter((t) => t.userId === userId).map((t) => t.id);
    this.change((d) => {
      d.tokens = d.tokens.filter((t) => t.userId !== userId);
      d.invites = d.invites.filter((i) => i.userId !== userId);
    });
    return gone;
  }

  /** Whose a token is, if it exists. */
  ownerOf(tokenId: string): { userId: number; login: string } | null {
    const t = this.data.tokens.find((e) => e.id === tokenId);
    return t ? { userId: t.userId, login: t.login } : null;
  }

  /** The user id a login names, by a token or an invite of theirs (any case), if any. */
  userIdOf(login: string): number | null {
    const l = login.toLowerCase();
    return [...this.data.tokens, ...this.data.invites].find((e) => e.login.toLowerCase() === l)?.userId ?? null;
  }

  /** Records a person's current login, read from GitHub by their id (they may have renamed). */
  seen(userId: number, login: string): void {
    const stale = (e: { userId: number; login: string }) => e.userId === userId && e.login !== login;
    if (![...this.data.tokens, ...this.data.invites].some(stale)) return;
    this.change((d) => {
      for (const e of [...d.tokens, ...d.invites]) if (stale(e)) e.login = login;
    });
  }

  list(): Listing {
    const now = this.clock();
    return {
      tokens: this.data.tokens.map(({ hash: _, ...t }) => t),
      invites: this.data.invites.filter((i) => !i.used && live(i, now)).map(({ hash: _, ...i }) => i),
    };
  }
}
