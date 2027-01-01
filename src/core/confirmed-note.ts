import { createHash, randomBytes } from "node:crypto";
import { readdirSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./audit-log.js";
import { logToStderr } from "./printable.js";
import { ensurePrivateDir, type Kept, readPrivateFile } from "./serve/private-file.js";

// That GitHub confirmed this token can read this repository, on this machine, and when it was asked. While
// GitHub can't be reached it's what stands between "we can't ask" and "anyone may read"
// (`policy.github_unreachable`): without it nothing is answered, and after a no from GitHub it no longer counts. It's a
// safeguard, not a wall: whoever can write these files can read the clone beside them.
//
// A no is kept too, with its time. Several servers run on one machine, and one may hear a no while another
// waits for the end of a yes it asked for before: that yes is written after, and must not count. A yes counts
// only if it was asked for after the last no, whichever was written last. Each no is an empty file named by its
// time, so two heard at once can't write over each other, and the last is the one with the highest name.

/** How long GitHub's last yes counts: what a team server gives a token nobody uses. */
export const CONFIRMED_DAYS = 90;
const DAY_MS = 86_400_000;
const NOTE = "github-confirmed.json";
const KEPT: Kept = { what: "what GitHub last said of you", fix: "remove it: the next start that reaches GitHub writes it again" };

interface Note {
  api: string;
  repo: string;
  /** The token's SHA-256. The token is random, so its hash gives nothing of it away. */
  token: string;
  login: string;
  /** When GitHub was asked: before it answered. */
  asked: string;
}

export class ConfirmedNote {
  private readonly dir: string;
  private readonly of: Pick<Note, "api" | "repo" | "token">;
  /** What the files of a no to this token are named, before its time in milliseconds: another account's no is its own. */
  private readonly no: string;
  /** GitHub said no since it last said yes. Kept here too, for files that couldn't be written. */
  private refused = false;

  constructor(
    root: string,
    of: { api: string; repo: string; token: string },
    private readonly log: (msg: string) => void = logToStderr,
  ) {
    this.dir = stateDir(root);
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    this.of = { api: of.api.replace(/\/+$/, ""), repo: of.repo.toLowerCase(), token: sha(of.token) };
    this.no = `github-refused-${sha(JSON.stringify(this.of)).slice(0, 16)}-`;
  }

  /** The note, if it's of this token, on this repository, at this API; null for any other, for none, and for one that can't be read. */
  private note(): Note | null {
    try {
      const text = readPrivateFile(join(this.dir, NOTE), KEPT);
      const n = text ? (JSON.parse(text) as Partial<Note> | null) : null;
      if (!n || typeof n.login !== "string" || typeof n.asked !== "string") return null;
      return n.api === this.of.api && n.repo === this.of.repo && n.token === this.of.token ? (n as Note) : null;
    } catch {
      return null;
    }
  }

  /** The files of this token's noes, and when each was heard. */
  private noes(): { name: string; at: number }[] {
    return readdirSync(this.dir)
      .filter((name) => name.startsWith(this.no))
      .map((name) => ({ name, at: Number(name.slice(this.no.length) || NaN) }));
  }

  /** Whether a yes asked for at `asked` still counts: after every no. One whose time can't be told is a no at any time. */
  private stands(asked: number): boolean {
    try {
      return this.noes().every((no) => asked > no.at);
    } catch {
      return false;
    }
  }

  /** GitHub, asked at `asked`, confirmed `login`. Written once a day. One that can't be written costs only the answers it would have allowed. */
  keep(login: string, asked: number): void {
    this.refused = false;
    const was = this.note();
    if (was?.login === login && was.asked.slice(0, 10) === new Date(asked).toISOString().slice(0, 10) && this.stands(Date.parse(was.asked))) return;
    const file = join(this.dir, NOTE);
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
    try {
      ensurePrivateDir(this.dir, KEPT);
      writeFileSync(tmp, `${JSON.stringify({ ...this.of, login, asked: new Date(asked).toISOString() } satisfies Note)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
    } catch (err) {
      rmSync(tmp, { force: true });
      this.log(`couldn't note that GitHub confirmed you (${(err as Error).message}), so nothing will be answered here while GitHub can't be reached`);
    }
  }

  /** GitHub said no to this token, at `now`. The note itself is left: it no longer counts, and by now it may be a newer one another server wrote. */
  forget(now: number): void {
    this.refused = true;
    try {
      ensurePrivateDir(this.dir, KEPT);
      writeFileSync(join(this.dir, `${this.no}${now}`), "", { mode: 0o600 });
    } catch {
      // In a directory that can't be written, a file can still be emptied; and no server can put a newer one there.
      if (!this.note()) return;
      const file = join(this.dir, NOTE);
      try {
        truncateSync(file);
      } catch (err) {
        this.log(`couldn't empty ${file} (${(err as Error).message}): remove it, or a later start may answer internal pages while GitHub can't be reached`);
      }
      return;
    }
    try {
      for (const no of this.noes()) if (no.at < now) rmSync(join(this.dir, no.name), { force: true }); // this one says all they did
    } catch {
      /* they say nothing this one doesn't */
    }
  }

  /** Who GitHub last said this token is, if that was within CONFIRMED_DAYS of `now` and it hasn't said no since; else null. */
  login(now: number): string | null {
    if (this.refused) return null;
    const note = this.note();
    if (!note) return null;
    const asked = Date.parse(note.asked);
    // One from the future is a clock that was moved: it says nothing. (Nor does a time that isn't one: every comparison is false.)
    return asked <= now && now - asked <= CONFIRMED_DAYS * DAY_MS && this.stands(asked) ? note.login : null;
  }
}
