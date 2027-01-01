import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * `bytes` written beside `abs`, then renamed over it; or, for a new file, linked to its name, which
 * fails if one is there. `mode`: the permissions to keep (the file's own, or the one it was moved
 * from); null for a new file, which takes the umask.
 */
export function writeAtomically(abs: string, bytes: Buffer, mode: number | null, create: boolean): void {
  const tmp = join(dirname(abs), `.docsworth-${randomBytes(6).toString("hex")}.tmp`);
  try {
    // Inside the try: a write cut short (a full disk) leaves its file, which goes with the rest.
    writeFileSync(tmp, bytes, { flag: "wx", mode: mode === null ? 0o666 : 0o600 });
    if (mode !== null) chmodSync(tmp, mode & 0o777);
    if (create) {
      linkSync(tmp, abs);
      unlinkSync(tmp);
    } else renameSync(tmp, abs);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* gone already */
    }
    throw err;
  }
}
