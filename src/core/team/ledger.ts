import { join } from "node:path";
import { UserError } from "../errors.js";
import { ensurePrivateDir, type Kept, readPrivateFile } from "../serve/private-file.js";
import { writeAtomic } from "../service/paths.js";

// Team mode's record of whom each PR was opened for. Every PR the server opens has the server's
// account as its author, and a PR's body can be edited by anyone with triage on the repo, so
// neither says whose it is: this file does, and only the server writes it. It lives in the repo's
// state directory (`team-prs.json`), handled as the people file is: a 0700 directory that isn't
// a symlink, a 0600 file read without following links, written whole and atomically.

export const LEDGER_FILE = "team-prs.json";

export class LedgerError extends UserError {}

export interface LedgerEntry {
  number: number;
  /** The PR's head branch when it opened: a PR is a person's only while it still is. */
  branch: string;
  userId: number;
  /** The login it was opened for, as it was then: what `ui_page_prs` shows. */
  login: string;
  opened: string;
}

interface LedgerFile {
  v: 1;
  prs: LedgerEntry[];
}

export interface LedgerOptions {
  /** Stands in for writeSync in tests (a disk that writes a little at a time, say). */
  write?: (fd: number, buf: Buffer, off: number, len: number) => number;
}

export class PrLedger {
  readonly file: string;
  private data: LedgerFile;
  private readonly kept: Kept;

  constructor(
    private readonly dir: string,
    private readonly opts: LedgerOptions = {},
  ) {
    this.file = join(dir, LEDGER_FILE);
    this.kept = { what: "the team's PR ledger", fix: `run \`chmod 600 ${this.file}\` if no one else could have written it, else move it aside (open PRs then can't be added to)`, error: LedgerError };
    ensurePrivateDir(dir, this.kept);
    const text = readPrivateFile(this.file, this.kept);
    this.data = text === null ? { v: 1, prs: [] } : parse(this.file, text);
  }

  /** PR `n`'s entry, or null where the server didn't open it for anyone. */
  get(n: number): LedgerEntry | null {
    return this.data.prs.find((p) => p.number === n) ?? null;
  }

  /**
   * Notes PR `entry.number` as opened for a person. Saved before it's kept, so a write the disk
   * refuses throws and changes nothing; the PR then stands, and is nobody's to add to.
   */
  record(entry: LedgerEntry): void {
    const next: LedgerFile = { v: 1, prs: [...this.data.prs.filter((p) => p.number !== entry.number), entry] };
    ensurePrivateDir(this.dir, this.kept);
    writeAtomic(this.file, `${JSON.stringify(next, null, 2)}\n`, 0o600, this.opts.write);
    this.data = next;
  }
}

function parse(file: string, text: string): LedgerFile {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  const d = data as Partial<LedgerFile> | null;
  const entry = (p: unknown) => {
    const e = p as Partial<LedgerEntry> | null;
    return Boolean(e) && Number.isInteger(e!.number) && typeof e!.branch === "string" && Number.isInteger(e!.userId) && typeof e!.login === "string";
  };
  if (!d || d.v !== 1 || !Array.isArray(d.prs) || !d.prs.every(entry))
    throw new LedgerError(`${file} isn't a PR ledger this Docsworth can read; move it aside to start over (open PRs then can't be added to)`);
  return d as LedgerFile;
}
