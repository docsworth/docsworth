import { randomBytes } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { writeAll } from "../audit-log.js";

// Where the login service keeps what it needs between runs. The registry is configuration
// ($XDG_CONFIG_HOME); the token is state ($XDG_STATE_HOME), beside each repo's own state dir.
// The unit records XDG_CONFIG_HOME and XDG_STATE_HOME when they're set, so the service and
// the CLI always agree on both.

const home = (env: NodeJS.ProcessEnv) => env.HOME || homedir();

export function configHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_CONFIG_HOME || join(home(env), ".config");
}

/** The registry: which repos the service serves, and its port. */
export function registryPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configHome(env), "docsworth", "service.yaml");
}

/** The service's state: its token. As audit-log.ts's stateDir reads XDG_STATE_HOME. */
export function serviceStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "docsworth", "service");
}

/** Where launchd writes the service's output, on macOS. */
export function launchdLogPath(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(home(env), "Library", "Logs", "docsworth", `${name}.log`);
}

/** Writes `text` to `file` through a new file in the same directory, renamed over it. */
export function writeAtomic(file: string, text: string, mode: number, write: (fd: number, buf: Buffer, off: number, len: number) => number = writeSync): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    // A write may take only part of the text (a disk filling up, say): this goes on from there,
    // and throws if one makes no progress, so a short file is never renamed into place.
    writeAll(fd, text, write);
  } catch (err) {
    closeSync(fd);
    unlinkSync(tmp);
    throw err;
  }
  closeSync(fd);
  renameSync(tmp, file);
}
