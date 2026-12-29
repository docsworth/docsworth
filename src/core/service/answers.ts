import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CONFIG_PATH, loadConfig } from "../config.js";
import { initWouldAdd } from "../init.js";
import { ServiceAnswer } from "./client.js";
import { BY_INVITE, look, ownPath, type ServiceDeps } from "./commands.js";
import { serviceStateDir } from "./paths.js";
import { keptFromServices, readRegistry, registeredAt } from "./registry.js";
import { type OlderService, olderService } from "./take-over.js";
import { findOnPath, recordedCommand, serviceEnv } from "./unit.js";

// What the Mac app asks the CLI, as JSON: how the service is, whether the server on its port is
// it (with a single-use code when the app needs one), and what a folder is before it's
// registered. The app has no copy of the token, and no answer here holds it. Each comes with
// the exit code: 0 when there's nothing in the way.

export interface Answered<T> {
  answer: T;
  code: 0 | 1;
}

export interface Refused {
  error: { code: string; message: string };
}

const refused = (code: string, message: string): Answered<Refused> => ({ answer: { error: { code, message } }, code: 1 });

/** `docsworth service status --json`: what `status` says, for a program. */
export async function status(d: ServiceDeps) {
  const l = await look(d);
  const at = (path: string) => ({ path, exists: existsSync(path) });
  return {
    answer: {
      installed: l.installed,
      /** null when launchctl didn't answer. */
      running: l.manager ? l.manager.running : null,
      pid: l.manager?.pid ?? null,
      port: l.reg.port,
      team: l.reg.team ? { origin: l.reg.team.origin } : null,
      /** null when the service has never run here, so there's no token to prove. */
      proven: l.proven,
      repos: l.state
        ? l.state.repos.map((r) => ({ ...r, path: l.reg.repos.find((x) => x.name === r.name)?.path ?? null }))
        : l.reg.repos.map(({ name, path }) => ({ name, path })),
      unit: l.unit ? { node: at(l.unit.node), cli: at(l.unit.cli) } : null,
    },
    code: l.healthy ? 0 : 1,
  } as const;
}

/** Times a proof is made again because the process changed under it: one is a service starting as it's asked. */
const PROOFS = 4;

/**
 * `docsworth service prove --json [--code]`: the origin and process of the server on the service's
 * port, once it has proved it holds the token. The process is read before the proof and after it
 * (and after a code is issued), so the pid is the one that proved itself: the app blocks its
 * pages when that process ends. `older`: only when an older docsworth than this one installed the service.
 */
export async function prove(d: ServiceDeps, opts: { code?: boolean } = {}): Promise<Answered<{ origin: string; pid: number; code?: string; older?: OlderService } | Refused>> {
  const reg = readRegistry(d.env);
  // A team server connects people at its own address, by invite: here it answers no page and issues no code.
  if (reg.team) return refused("team_mode", BY_INVITE);
  const m = d.manager();
  // With no token yet, nothing can prove it holds one: an answer is another program's.
  const token = existsSync(serviceStateDir(d.env)) ? d.token() : randomBytes(32).toString("base64url");
  const text = m.unitText();
  const older = olderService(d, { m, reg, unit: text ? recordedCommand(text, m.kind) : null });
  const answer = (pid: number) => ({ origin: `http://127.0.0.1:${reg.port}`, pid, ...(older ? { older } : {}) });
  let before = m.state().pid;
  for (let i = 0; i < PROOFS; i++) {
    const client = d.client(reg.port, token);
    const proven = await client.prove();
    if (proven === "unreachable") return refused(proven, `nothing answers on port ${reg.port}`);
    if (proven !== "ok") return refused(proven, `something on port ${reg.port} answers, but isn't the Docsworth service with this token`);
    const pid = m.state().pid;
    if (pid === null) return refused("not_a_service", `a Docsworth server started by hand has port ${reg.port}, not the login service`);
    if (pid === before) {
      if (!opts.code) return { answer: answer(pid), code: 0 };
      try {
        const code = await client.issueCode();
        if (m.state().pid === pid) return { answer: { ...answer(pid), code }, code: 0 };
      } catch (err) {
        // The service's own refusal, in its words. Anything else is a process that ended meanwhile.
        if (err instanceof ServiceAnswer) return refused(err.code, err.message);
      }
    }
    before = m.state().pid;
  }
  return refused("unreachable", "the service keeps restarting: see its log");
}

export interface FolderAnswer {
  path: string;
  /** Its name, when it's registered already. */
  registered: string | null;
  /** macOS keeps background services out of it, so nothing in it was read. */
  protected: boolean;
  config: "ok" | "none" | "broken" | null;
  /** Why the config doesn't load, or why the folder can't be set up. */
  problem?: string;
  /** With no config: the files `docsworth init --local` would add. */
  init?: string[];
  /** For a folder that reads its access rules from GitHub: whether the service will get a token from gh. */
  github: { repo: string; gh: "ok" | "missing" | "not_on_service_path" | "signed_out"; message?: string } | null;
}

/** `docsworth service check <dir> --json`: what a folder is, before anything is registered or written. */
export function check(d: ServiceDeps, dir: string): Answered<FolderAnswer | Refused> {
  const path = resolve(d.cwd, dir);
  const found: FolderAnswer = { path, registered: null, protected: false, config: null, github: null };
  // First, and with nothing in it read: reading it could have macOS ask the person for access.
  const home = d.env.HOME || homedir();
  if (d.platform === "darwin" && keptFromServices(path, home)) return { answer: { ...found, protected: true }, code: 1 };
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return refused("not_a_folder", `${path} isn't a folder`);
  found.registered = registeredAt(path, d.env)?.name ?? null;
  if (!existsSync(join(path, CONFIG_PATH))) {
    try {
      return { answer: { ...found, config: "none", init: initWouldAdd(path) }, code: 1 };
    } catch (err) {
      return { answer: { ...found, config: "none", problem: (err as Error).message }, code: 1 };
    }
  }
  let repo: string | undefined;
  try {
    repo = loadConfig(path).github.repo;
  } catch (err) {
    return { answer: { ...found, config: "broken", problem: (err as Error).message }, code: 1 };
  }
  found.config = "ok";
  if (repo) found.github = { repo, ...ghFor(d, path) };
  return { answer: found, code: found.github && found.github.gh !== "ok" ? 1 : 0 };
}

/**
 * Whether the service would get a token for this repo from gh, asked as it asks: on its PATH, without
 * a token from here. One whose Node or docsworth is gone never runs again as it is: installed again,
 * it has the PATH a new one would.
 */
function ghFor(d: ServiceDeps, root: string): Omit<NonNullable<FolderAnswer["github"]>, "repo"> {
  const m = d.manager();
  const text = m.unitText();
  const unit = text ? recordedCommand(text, m.kind) : null;
  const path = (unit && existsSync(unit.node) && existsSync(unit.cli) && unit.path) || ownPath(d);
  if (!findOnPath("gh", path)) {
    if (findOnPath("gh", ownPath(d))) return { gh: "not_on_service_path", message: "gh isn't on the installed service's PATH, so it can't get a token: run `docsworth service install` again" };
    return { gh: "missing", message: "gh isn't installed: it's what gives the service a GitHub token" };
  }
  const why = d.signedOut(root, { ...serviceEnv(d.env), PATH: path });
  return why === null ? { gh: "ok" } : { gh: "signed_out", message: why };
}
