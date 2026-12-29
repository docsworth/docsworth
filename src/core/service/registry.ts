import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { Document, isMap, isSeq, parseDocument, YAMLMap, YAMLSeq } from "yaml";
import { loadConfig } from "../config.js";
import { UserError } from "../errors.js";
import { REPO_NAME, repoName } from "../serve/repo-host.js";
import { DEFAULT_PORT } from "../serve/server.js";
import { registryPath, writeAtomic } from "./paths.js";

// The registry: the knowledge repos the login service serves, and its port, in one YAML file a
// person can read and edit (`$XDG_CONFIG_HOME/docsworth/service.yaml`). `docsworth service
// add` and `remove` change it through the YAML document, so comments and order survive. The
// service reads it once, when it starts.

export class RegistryError extends UserError {}

export interface RegisteredRepo {
  name: string;
  path: string;
}

/**
 * Team mode: one server that several people reach from their own machines, through a TLS front
 * at `origin` that forwards to this server on 127.0.0.1. Absent, the service is one person's
 * (local mode), as it always was.
 */
export interface TeamConfig {
  /** The https:// address people use: scheme, host and port only. */
  origin: string;
  /** The Host a browser names for it: the origin's host, with its port unless it's 443. */
  host: string;
  /** A personal token unused for this many days stops working. */
  tokenIdleDays: number;
  /** How long an invite the admin issues works, unless the command says otherwise. */
  inviteHours: number;
}

export interface Registry {
  file: string;
  port: number;
  repos: RegisteredRepo[];
  team?: TeamConfig;
}

const ORIGIN_RULE =
  "team.origin must be an https:// address with nothing after the host and port (no path, query, fragment or credentials), like https://docs.example.com";

/** `team:`, checked: an https origin and nothing after it, and whole numbers in range. */
function readTeam(file: string, raw: unknown): TeamConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RegistryError(`${file}: team must be a mapping with an origin`);
  const { origin, token_idle_days = 90, invite_hours = 24 } = raw as { origin?: unknown; token_idle_days?: unknown; invite_hours?: unknown };
  let u: URL;
  try {
    u = new URL(String(origin));
  } catch {
    throw new RegistryError(`${file}: ${ORIGIN_RULE}`);
  }
  if (typeof origin !== "string" || u.protocol !== "https:" || u.username || u.password || u.pathname !== "/" || u.search || u.hash || /[?#]/.test(origin))
    throw new RegistryError(`${file}: ${ORIGIN_RULE}`);
  const whole = (v: unknown, max: number) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max;
  if (!whole(token_idle_days, 3650)) throw new RegistryError(`${file}: team.token_idle_days must be a whole number of days, 1 to 3650`);
  if (!whole(invite_hours, 168)) throw new RegistryError(`${file}: team.invite_hours must be a whole number of hours, 1 to 168`);
  return { origin: u.origin, host: u.host, tokenIdleDays: token_idle_days as number, inviteHours: invite_hours as number };
}

const HEADER = [
  " The knowledge repos the Docsworth login service serves, and its port.",
  " `docsworth service add <dir>` and `docsworth service remove <name>` change it; after",
  " editing it by hand, run `docsworth service install` to apply it.",
].join("\n");

function load(file: string): Document {
  if (!existsSync(file)) {
    const doc = new Document({ port: DEFAULT_PORT, repos: [] });
    doc.commentBefore = HEADER;
    return doc;
  }
  const doc = parseDocument(readFileSync(file, "utf8"));
  if (doc.errors.length) throw new RegistryError(`${file} isn't valid YAML: ${doc.errors[0]!.message.split("\n")[0]}`);
  if (doc.contents === null) doc.contents = doc.createNode({ port: DEFAULT_PORT, repos: [] }) as never;
  if (!isMap(doc.contents)) throw new RegistryError(`${file} must hold a mapping with port and repos`);
  return doc;
}

/** The registry, checked: the port, and each repo with an absolute path and a unique name. */
function read(file: string, doc: Document): Registry {
  const raw = (doc.toJS() ?? {}) as { port?: unknown; repos?: unknown; team?: unknown };
  const port = raw.port ?? DEFAULT_PORT;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new RegistryError(`${file}: port must be a port number, 1 to 65535`);
  const list = raw.repos ?? [];
  if (!Array.isArray(list)) throw new RegistryError(`${file}: repos must be a list`);
  const repos: RegisteredRepo[] = [];
  for (const [i, r] of list.entries()) {
    const { path, name } = (r ?? {}) as { path?: unknown; name?: unknown };
    if (typeof path !== "string" || !isAbsolute(path)) throw new RegistryError(`${file}: repos[${i}].path must be an absolute path`);
    if (name !== undefined && (typeof name !== "string" || !REPO_NAME.test(name)))
      throw new RegistryError(`${file}: repos[${i}].name must be lowercase letters, digits and hyphens, at most 40`);
    const entry = { name: (name as string | undefined) ?? repoName(path), path };
    const twin = repos.find((o) => o.name === entry.name || o.path === entry.path);
    if (twin) throw new RegistryError(`${file}: ${twin.name === entry.name ? `two repos are named ${entry.name}` : `${entry.path} is listed twice`}; give one a name of its own`);
    repos.push(entry);
  }
  return raw.team === undefined ? { file, port, repos } : { file, port, repos, team: readTeam(file, raw.team) };
}

export function readRegistry(env: NodeJS.ProcessEnv = process.env): Registry {
  const file = registryPath(env);
  return read(file, load(file));
}

function save(file: string, doc: Document): void {
  read(file, doc); // never write a registry the service would refuse
  writeAtomic(file, doc.toString(), 0o600);
}

const same = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
};

/** The registered repo at `dir` (the same directory, through any link), if any. */
export function registeredAt(dir: string, env: NodeJS.ProcessEnv = process.env): RegisteredRepo | undefined {
  return readRegistry(env).repos.find((r) => same(r.path, resolve(dir)));
}

/**
 * The web app's address for page `id` of the folder at `dir`, on this machine's login service, or
 * null: a folder it doesn't serve, a team server (its address is each person's, not this one), or a
 * registry that can't be read. It holds no token, and doesn't say the service is running.
 */
export function pageLinkAt(dir: string, id: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const { port, repos, team } = readRegistry(env);
    const repo = team ? undefined : repos.find((r) => same(r.path, resolve(dir)));
    return repo ? `http://127.0.0.1:${port}/r/${repo.name}/p/${encodeURIComponent(id)}` : null;
  } catch {
    return null;
  }
}

/** The folders macOS keeps background services out of (TCC), unless node is given access. */
export function privacyProtected(path: string, home = homedir()): boolean {
  return ["Documents", "Desktop", "Downloads", "Library/Mobile Documents"].some((d) => path === resolve(home, d) || path.startsWith(resolve(home, d) + sep));
}

const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Whether macOS keeps background services out of a folder, by its own path or where a link to it leads. Nothing in it is read. */
export const keptFromServices = (path: string, home = homedir()): boolean => privacyProtected(path, home) || privacyProtected(realOr(path), realOr(home));

/** Adds a knowledge repo: its `.knowledge/config.yaml` must load. Returns it as registered. */
export function addRepo(dir: string, opts: { name?: string; env?: NodeJS.ProcessEnv } = {}): RegisteredRepo {
  const env = opts.env ?? process.env;
  const path = resolve(dir);
  try {
    loadConfig(path);
  } catch (err) {
    throw new RegistryError(`${path} isn't a knowledge repo Docsworth can load: ${(err as Error).message}`);
  }
  const name = opts.name ?? repoName(path);
  if (!REPO_NAME.test(name)) throw new RegistryError(`${name} isn't a name: use lowercase letters, digits and hyphens, at most 40`);
  const file = registryPath(env);
  const doc = load(file);
  const current = read(file, doc);
  const twin = current.repos.find((r) => same(r.path, path));
  if (twin) throw new RegistryError(`${path} is registered already, as ${twin.name}`);
  if (current.repos.some((r) => r.name === name)) throw new RegistryError(`a repo named ${name} is registered already: give this one another with --name`);
  let repos = doc.get("repos", true);
  if (!isSeq(repos)) {
    repos = new YAMLSeq();
    doc.set("repos", repos);
  }
  const item = new YAMLMap();
  item.set("path", path);
  if (opts.name !== undefined) item.set("name", name);
  (repos as YAMLSeq).add(item);
  save(file, doc);
  return { name, path };
}

/** Removes a repo by its name or its path. Returns it as it was registered. */
export function removeRepo(nameOrDir: string, env: NodeJS.ProcessEnv = process.env): RegisteredRepo {
  const file = registryPath(env);
  const doc = load(file);
  const current = read(file, doc);
  const i = current.repos.findIndex((r) => r.name === nameOrDir || same(r.path, resolve(nameOrDir)));
  if (i < 0) throw new RegistryError(`no repo named or at ${nameOrDir} is registered (see docsworth service status)`);
  (doc.get("repos", true) as YAMLSeq).delete(i);
  save(file, doc);
  return current.repos[i]!;
}

/** Sets the port the service listens on. */
export function setPort(port: number, env: NodeJS.ProcessEnv = process.env): void {
  const file = registryPath(env);
  const doc = load(file);
  doc.set("port", port);
  save(file, doc);
}
