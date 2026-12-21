import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { isMap, isSeq, LineCounter, parseDocument } from "yaml";
import type { Identity } from "./acl.js";
import { IdentityError } from "./errors.js";
import { withoutGitRedirects } from "./git.js";
import { configHome } from "./service/paths.js";

// Imported by identity.ts, so it imports nothing that leads back there (store.ts and writes.ts do,
// through verifications.ts): a cycle left a constant read before it was set.

// Who the local person is, in local mode (no github.repo): a name, and the teams they say they're
// on for this folder. It's read from a file of the person's own, never from the folder, so a folder
// someone sent can't grant itself teams and unhide its own team pages to their agents.

/** `$XDG_CONFIG_HOME/docsworth/local.yaml`, else `~/.config/docsworth/local.yaml`. */
export function localFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configHome(env), "docsworth", "local.yaml");
}

/** A team as GitHub names one (a slug), lowercased. */
const TEAM = /^[a-z0-9][a-z0-9-]*$/;
/** A name: one line, as a history's author and the audit log carry it. */
const NAME_MAX = 100;
const LOCAL_FILE_MAX = 64 * 1024;

export interface LocalFile {
  name: string | null;
  repos: { path: string; teams: string[] }[];
}

/**
 * The local file can't be used: the server doesn't start, and a call made after it broke is refused
 * as `unavailable`, an identity failure, the message naming the file and the line.
 */
export class LocalFileError extends IdentityError {}

/**
 * A small file's bytes, read through one descriptor that refuses a link at its last part and doesn't
 * wait on a FIFO; null when there's no regular file there, and `cap` exceeded is said.
 */
function readSmall(abs: string, cap: number): Buffer | null | "too big" {
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return null;
    throw err;
  }
  try {
    const s = fstatSync(fd);
    if (!s.isFile()) throw Object.assign(new Error("it isn't a regular file"), { code: "not a regular file" });
    return s.size > cap ? "too big" : readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The local file, read and checked; an error names the file and the line. A missing file is no name and no teams. */
export function readLocalFile(env: NodeJS.ProcessEnv = process.env): LocalFile {
  const file = localFilePath(env);
  const fail = (line: number | null, why: string) => new LocalFileError(`${file}${line ? `, line ${line}` : ""}: ${why}`);
  let bytes: ReturnType<typeof readSmall>;
  try {
    bytes = readSmall(file, LOCAL_FILE_MAX);
  } catch (err) {
    throw fail(null, `can't be read (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
  }
  if (!bytes) return { name: null, repos: [] };
  if (bytes === "too big") throw fail(null, `is over ${LOCAL_FILE_MAX / 1024} KB`);
  const lines = new LineCounter();
  const doc = parseDocument(bytes.toString("utf8"), { schema: "core", lineCounter: lines, uniqueKeys: true });
  if (doc.errors.length) {
    const e = doc.errors[0]!;
    throw fail(e.linePos?.[0]?.line ?? null, `isn't valid YAML: ${e.message.split("\n")[0]}`);
  }
  const lineOf = (node: unknown) => {
    const range = (node as { range?: [number, number] } | null)?.range;
    return range ? lines.linePos(range[0]).line : null;
  };
  const root = doc.contents;
  if (root === null) return { name: null, repos: [] };
  if (!isMap(root)) throw fail(lineOf(root), "should be a mapping with `name` and `repos`");
  for (const pair of root.items) {
    const key = (pair.key as { value?: unknown } | null)?.value;
    if (key !== "name" && key !== "repos") throw fail(lineOf(pair.key), `unknown key ${JSON.stringify(String(key))}: only \`name\` and \`repos\``);
  }
  let name: string | null = null;
  const nameNode = root.get("name", true);
  if (nameNode !== undefined) {
    const v = (nameNode as { value?: unknown }).value;
    if (!isName(v)) throw fail(lineOf(nameNode), `\`name\` should be one line of 1 to ${NAME_MAX} characters`);
    name = v.trim();
  }
  const repos: LocalFile["repos"] = [];
  const reposNode = root.get("repos", true);
  if (reposNode !== undefined && (reposNode as { value?: unknown }).value !== null) {
    if (!isSeq(reposNode)) throw fail(lineOf(reposNode), "`repos` should be a list of `path` and `teams`");
    for (const item of reposNode.items) {
      if (!isMap(item)) throw fail(lineOf(item), "each of `repos` should have a `path` and `teams`");
      for (const pair of item.items) {
        const key = (pair.key as { value?: unknown } | null)?.value;
        if (key !== "path" && key !== "teams") throw fail(lineOf(pair.key), `unknown key ${JSON.stringify(String(key))} in \`repos\`: only \`path\` and \`teams\``);
      }
      const pathNode = item.get("path", true);
      const path = (pathNode as { value?: unknown } | undefined)?.value;
      if (typeof path !== "string" || !isAbsolute(path)) throw fail(lineOf(pathNode ?? item), "`path` should be the folder's absolute path");
      const teamsNode = item.get("teams", true);
      const teams: string[] = [];
      if (teamsNode !== undefined && (teamsNode as { value?: unknown }).value !== null) {
        if (!isSeq(teamsNode)) throw fail(lineOf(teamsNode), "`teams` should be a list of team names");
        for (const t of teamsNode.items) {
          const v = (t as { value?: unknown }).value;
          const team = typeof v === "string" ? v.trim().toLowerCase() : "";
          if (!TEAM.test(team)) throw fail(lineOf(t), `${JSON.stringify(typeof v === "string" ? v : String(v))} isn't a team name (letters, digits and hyphens, as GitHub's team slugs)`);
          teams.push(team);
        }
      }
      repos.push({ path, teams });
    }
  }
  return { name, repos };
}

const isName = (v: unknown): v is string => typeof v === "string" && Boolean(v.trim()) && v.length <= NAME_MAX && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v);

/** A path's real path, or null where it doesn't resolve (gone, or not readable). */
function real(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** `git config user.name` as git reads it in `root` (outside a repository too: the person's own config); null without one. */
function gitUserName(root: string, env: NodeJS.ProcessEnv): string | null {
  const git = spawnSync("git", ["-C", root, "config", "--get", "user.name"], { encoding: "utf8", timeout: 5000, env: withoutGitRedirects(env) });
  const name = git.status === 0 ? git.stdout.trim() : "";
  return isName(name) ? name : null;
}

/**
 * The local person's identity for the folder at `root`: their name (the local file's, else git's
 * `user.name`, else the OS user's), and the teams the local file gives the folder's real path.
 * With none, the person sees `internal` pages only, as local mode always has. They can write.
 */
export function localIdentity(root: string, env: NodeJS.ProcessEnv = process.env): Identity {
  const file = readLocalFile(env);
  const here = real(root);
  const teams = new Set<string>();
  if (here) for (const r of file.repos) if (real(r.path) === here) for (const t of r.teams) teams.add(t);
  const os = (() => {
    try {
      return userInfo().username || null;
    } catch {
      return null;
    }
  })();
  const login = file.name ?? gitUserName(root, env) ?? (isName(os) ? os : null);
  return { mode: "local", login, teams, repoAccess: true, canWrite: true };
}
